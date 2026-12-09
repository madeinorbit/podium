/**
 * THE REPOSITORY LOCK, THE LOCK-FILE RETRY AND THE OUTPUT CUT (POD-8176), on real temporary
 * repositories where git is involved.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gitLockFile, gitWithLockRetry, isGitLocked } from './git-lock-retry'
import { cutGitOutput, GIT_OUTPUT_KEEP_BYTES } from './output'
import {
  REPO_LOCK_WAIT_MS,
  RepoBusyError,
  repoLockKey,
  repoLockWaiting,
  withRepoLock,
  withRepoLockKey,
  withWorktreePathLock,
} from './repo-lock'

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
}
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, encoding: 'utf8' }).trim()

let root: string
let repo: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-lock-')))
  repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', 'a.txt')
  git(repo, 'commit', '-q', '-m', 'first')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(root, { recursive: true, force: true })
})

/** A promise and its resolver. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => undefined
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
/** Real time passing, long enough for a key's path look-ups to have run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100))

describe('the repository lock', () => {
  it('keys a checkout and its linked worktrees by one common git directory', async () => {
    const linked = join(root, 'linked')
    git(repo, 'worktree', 'add', '-q', '-b', 'side', linked)
    const key = await repoLockKey(repo)
    expect(key).toBe(realpathSync(join(repo, '.git')))
    expect(await repoLockKey(linked)).toBe(key)
    expect(await repoLockKey(root)).toBeUndefined()
  })

  it('serves waiters in arrival order, one at a time', async () => {
    const order: string[] = []
    const first = gate()
    const holder = withRepoLock(repo, async () => {
      order.push('first:start')
      await first.promise
      order.push('first:end')
    })
    // The holder has the lock before anyone else asks: key look-ups run in parallel.
    while (!order.includes('first:start')) await tick()
    const linked = join(root, 'linked')
    git(repo, 'worktree', 'add', '-q', '-b', 'side', linked)
    // Through a linked worktree: the same repository, the same lock.
    const second = withRepoLock(linked, async () => {
      order.push('second')
    })
    const key = (await repoLockKey(repo)) as string
    while (repoLockWaiting(key) < 1) await tick()
    const third = withRepoLock(repo, async () => {
      order.push('third')
    })
    await settle()
    expect(order).toEqual(['first:start'])
    first.open()
    await Promise.all([holder, second, third])
    expect(order).toEqual(['first:start', 'first:end', 'second', 'third'])
  })

  it('is released when the work throws', async () => {
    await expect(
      withRepoLock(repo, async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await withRepoLock(repo, () => 'next')).toBe('next')
  })

  it('a wait longer than 60 s throws RepoBusyError and leaves the queue (fake clock)', async () => {
    const key = (await repoLockKey(repo)) as string
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const held = gate()
    const holder = withRepoLockKey(key, () => held.promise)
    let ran = false
    const waiter = withRepoLockKey(key, () => {
      ran = true
    })
    const settled = waiter.then(
      () => 'resolved',
      (error: unknown) => error,
    )
    await vi.advanceTimersByTimeAsync(REPO_LOCK_WAIT_MS - 1)
    let done: unknown = 'pending'
    void settled.then((value) => {
      done = value
    })
    await tick()
    expect(done).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    const error = await settled
    expect(error).toBeInstanceOf(RepoBusyError)
    expect((error as RepoBusyError).message).toBe('The repository was busy; try again')
    expect(ran).toBe(false)
    // The timed-out waiter is gone: the next one gets the lock when the holder lets go.
    held.open()
    await holder
    expect(await withRepoLockKey(key, () => 'free')).toBe('free')
  })

  it('a path lock keeps two runs for one path apart, a link included', async () => {
    const target = join(root, 'target')
    mkdirSync(target)
    const link = join(root, 'link')
    execFileSync('ln', ['-s', target, link])
    const order: string[] = []
    const first = gate()
    const a = withWorktreePathLock(join(target, 'wt'), async () => {
      order.push('a:start')
      await first.promise
      order.push('a:end')
    })
    while (!order.includes('a:start')) await tick()
    const b = withWorktreePathLock(join(link, 'wt'), async () => {
      order.push('b')
    })
    await settle()
    expect(order).toEqual(['a:start'])
    first.open()
    await Promise.all([a, b])
    expect(order).toEqual(['a:start', 'a:end', 'b'])
  })
})

describe('the lock-file retry', () => {
  it('succeeds on a retry when another process holds a ref lock for 300 ms', async () => {
    const lockFile = join(repo, '.git', 'refs', 'heads', 'feature.lock')
    // Another process makes the lock file, holds it 300 ms and lets it go, as a git would.
    const other = spawn('sh', ['-c', ': > "$1"; sleep 0.3; rm -f "$1"', 'sh', lockFile])
    const exited = new Promise((resolve) => other.on('exit', resolve))
    while (!existsSync(lockFile)) await tick()
    const started = Date.now()
    const res = await gitWithLockRetry(['branch', 'feature'], { cwd: repo })
    expect(res.ok).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(git(repo, 'branch', '--list', 'feature')).toContain('feature')
    await exited
  })

  it('an index lock that stays fails git-locked after three retries; the file is still there', async () => {
    const lockFile = join(repo, '.git', 'index.lock')
    writeFileSync(lockFile, '')
    writeFileSync(join(repo, 'b.txt'), 'b\n')
    const pauses: number[] = []
    const res = await gitWithLockRetry(['add', 'b.txt'], {
      cwd: repo,
      sleep: async (ms) => {
        pauses.push(ms)
      },
    })
    expect(isGitLocked(res)).toBe(true)
    expect(res.ok).toBe(false)
    expect(isGitLocked(res) && res.lockFile).toBe(lockFile)
    expect(pauses).toEqual([1000, 1000, 1000])
    expect(existsSync(lockFile)).toBe(true)
  })

  it('answers any other failure at once', async () => {
    const sleep = vi.fn(async () => undefined)
    const res = await gitWithLockRetry(['rev-parse', '--verify', 'refs/heads/nope'], {
      cwd: repo,
      sleep,
    })
    expect(res.ok).toBe(false)
    expect(isGitLocked(res)).toBe(false)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('reads the lock file from git’s messages', () => {
    expect(
      gitLockFile(
        "fatal: Unable to create '/r/.git/index.lock': File exists.\n\nAnother git process seems to be running",
      ),
    ).toBe('/r/.git/index.lock')
    expect(gitLockFile('error: could not lock config file /r/.git/config: File exists')).toBe(
      '/r/.git/config.lock',
    )
  })
})

describe('the git output cut', () => {
  it('keeps the last 32 KB of a 1 MiB output and says truncated', () => {
    const big = `${'x'.repeat(1024 * 1024 - 5)}tail!`
    const kept = cutGitOutput(big)
    expect(kept.truncated).toBe(true)
    expect(Buffer.byteLength(kept.output)).toBe(GIT_OUTPUT_KEEP_BYTES)
    expect(kept.output.endsWith('tail!')).toBe(true)
  })

  it('keeps a short output whole, and never opens inside a character', () => {
    expect(cutGitOutput('fatal: no')).toEqual({ output: 'fatal: no' })
    const kept = cutGitOutput(`${'é'.repeat(20)}`, 7)
    expect(kept).toEqual({ output: 'ééé', truncated: true })
  })
})

describe('the lock keys a folder that is not a repository by its path', () => {
  it('two callers on one gone folder still never overlap', async () => {
    const gone = join(dirname(repo), 'gone')
    const order: string[] = []
    const first = gate()
    const a = withRepoLock(gone, async () => {
      order.push('a:start')
      await first.promise
      order.push('a:end')
    })
    while (!order.includes('a:start')) await tick()
    const b = withRepoLock(gone, async () => {
      order.push('b')
    })
    await settle()
    expect(order).toEqual(['a:start'])
    first.open()
    await Promise.all([a, b])
    expect(order).toEqual(['a:start', 'a:end', 'b'])
  })
})
