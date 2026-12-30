/**
 * THE ONE WORK-FOLDER FUNCTION (POD-8176), on real temporary repositories: every decision, two
 * runs for one path, the repository lock against another command and against `worktree.free`,
 * and git lock files that are waited out or stay (never deleted).
 */
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IssueId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REPO_LOCK_WAIT_MS, repoLockKey, repoLockWaiting, withRepoLockKey } from '../git/repo-lock'
import { type GitRunner, runGit } from '../git/run-git'
import { type CommandRunContext, NO_COMMAND_LINK } from '../machine-commands/kinds'
import { localRepoOp } from '../repo-op-exec'
import { makeWorkFolder } from './session-run-command'
import { ensureWorkFolder, type WorkFolderPlan } from './work-folder'
import { worktreeFreeCommand } from './worktree-free-command'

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
let first: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'work-folder-')))
  repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', 'a.txt')
  git(repo, 'commit', '-q', '-m', 'first')
  first = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'branch', 'dev')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(root, { recursive: true, force: true })
})

const wt = (name: string): string => join(repo, '.worktrees', name)

const plan = (over: Partial<WorkFolderPlan> = {}): WorkFolderPlan => ({
  issueId: 'iss_7',
  repoPath: repo,
  path: wt('issue-7-x'),
  branch: 'issue/7-x',
  ...over,
})

/** The worktrees git lists for a path, with their branch. */
function listedAt(path: string): string[] {
  const out = git(repo, 'worktree', 'list', '--porcelain')
  return out
    .split('\n\n')
    .filter((block) => block.startsWith(`worktree ${path}\n`))
    .map((block) => block.match(/^branch refs\/heads\/(.*)$/m)?.[1] ?? 'detached')
}

const branchExists = (branch: string): boolean =>
  git(repo, 'branch', '--list', branch).trim() !== ''

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** No pause between lock-file tries, for the tests where a lock stays. */
const fastRetry = { retry: { sleep: async () => undefined } }

describe('ensureWorkFolder, every decision', () => {
  it('a: a repository path that is not a git repository is missing-repository', async () => {
    const outcome = await ensureWorkFolder(plan({ repoPath: join(root, 'nothing') }))
    expect(outcome).toMatchObject({ ok: false, reason: 'missing-repository' })
    const plain = join(root, 'plain')
    mkdirSync(plain)
    expect(await ensureWorkFolder(plan({ repoPath: plain }))).toMatchObject({
      ok: false,
      reason: 'missing-repository',
    })
  })

  it('b: a worktree on this branch is adopted, not added again', async () => {
    git(repo, 'worktree', 'add', '-q', '-b', 'issue/7-x', wt('issue-7-x'))
    const outcome = await ensureWorkFolder(plan())
    expect(outcome).toEqual({
      ok: true,
      workFolder: wt('issue-7-x'),
      branch: 'issue/7-x',
      created: false,
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
    })
    expect(listedAt(wt('issue-7-x'))).toEqual(['issue/7-x'])
  })

  it('c: a worktree on another branch is path-in-use and untouched', async () => {
    git(repo, 'worktree', 'add', '-q', '-b', 'issue/8-other', wt('issue-7-x'))
    writeFileSync(join(wt('issue-7-x'), 'work.txt'), 'unsaved\n')
    const outcome = await ensureWorkFolder(plan())
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'path-in-use',
      detail: { path: wt('issue-7-x'), branch: 'issue/7-x', foundBranch: 'issue/8-other' },
    })
    expect(listedAt(wt('issue-7-x'))).toEqual(['issue/8-other'])
    expect(readFileSync(join(wt('issue-7-x'), 'work.txt'), 'utf8')).toBe('unsaved\n')
    expect(branchExists('issue/7-x')).toBe(false)
  })

  it('c: a worktree on a detached HEAD is path-in-use', async () => {
    git(repo, 'worktree', 'add', '-q', '--detach', wt('issue-7-x'))
    expect(await ensureWorkFolder(plan({ create: {} }))).toMatchObject({
      ok: false,
      reason: 'path-in-use',
    })
    expect(listedAt(wt('issue-7-x'))).toEqual(['detached'])
  })

  it('c: a folder that is not a worktree is path-in-use and untouched; an empty one is used', async () => {
    mkdirSync(wt('issue-7-x'), { recursive: true })
    writeFileSync(join(wt('issue-7-x'), 'notes.txt'), 'mine\n')
    expect(await ensureWorkFolder(plan({ create: {} }))).toMatchObject({
      ok: false,
      reason: 'path-in-use',
    })
    expect(readFileSync(join(wt('issue-7-x'), 'notes.txt'), 'utf8')).toBe('mine\n')
    expect(branchExists('issue/7-x')).toBe(false)

    mkdirSync(wt('issue-9-empty'), { recursive: true })
    expect(
      await ensureWorkFolder(plan({ path: wt('issue-9-empty'), branch: 'issue/9', create: {} })),
    ).toMatchObject({ ok: true, created: true })
  })

  it('c: a worktree of ANOTHER repository at the path is path-in-use', async () => {
    const other = join(root, 'other')
    mkdirSync(other)
    git(other, 'init', '-q', '-b', 'main')
    git(other, 'commit', '-q', '--allow-empty', '-m', 'o')
    git(other, 'worktree', 'add', '-q', '-b', 'issue/7-x', wt('issue-7-x'))
    expect(await ensureWorkFolder(plan({ create: {} }))).toMatchObject({
      ok: false,
      reason: 'path-in-use',
    })
  })

  it('d: create makes the branch from its start point', async () => {
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'second on main')
    const outcome = await ensureWorkFolder(plan({ create: { startPoint: 'dev' } }))
    expect(outcome).toEqual({
      ok: true,
      workFolder: wt('issue-7-x'),
      branch: 'issue/7-x',
      created: true,
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
    })
    expect(listedAt(wt('issue-7-x'))).toEqual(['issue/7-x'])
    expect(git(repo, 'rev-parse', 'issue/7-x')).toBe(first)
  })

  it('d: a start point that does not exist is missing-parent-branch, nothing made', async () => {
    const outcome = await ensureWorkFolder(plan({ create: { startPoint: 'refs/heads/gone' } }))
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'missing-parent-branch',
      detail: { startPoints: ['refs/heads/gone'] },
    })
    expect(existsSync(wt('issue-7-x'))).toBe(false)
    expect(branchExists('issue/7-x')).toBe(false)
  })

  describe('d: a repository without a commit (a clone of an empty GitHub repository)', () => {
    let empty: string
    const start = (startPoint?: string, repoPath = empty): WorkFolderPlan =>
      plan({
        repoPath,
        path: join(repoPath, '.worktrees', 'issue-7-x'),
        create: startPoint ? { startPoint } : {},
      })

    beforeEach(() => {
      empty = join(root, 'empty')
      git(root, 'init', '-q', '-b', 'main', empty)
    })

    it('gets a first commit on the parent branch, and the worktree from it', async () => {
      const outcome = await ensureWorkFolder(start('refs/heads/main'))
      expect(outcome).toMatchObject({ ok: true, created: true, branch: 'issue/7-x' })
      expect(git(empty, 'rev-list', '--count', 'main')).toBe('1')
      expect(git(empty, 'merge-base', 'main', 'issue/7-x')).toBe(git(empty, 'rev-parse', 'main'))
      // The next issue starts from the same commit; nothing is made twice.
      expect(
        await ensureWorkFolder({
          ...start('refs/heads/main'),
          path: join(empty, '.worktrees', 'issue-8-y'),
          branch: 'issue/8-y',
        }),
      ).toMatchObject({ ok: true, created: true })
      expect(git(empty, 'rev-list', '--count', '--all')).toBe('1')
    })

    it('leaves the files and the index of the checkout alone', async () => {
      writeFileSync(join(empty, 'staged.txt'), 'staged\n')
      writeFileSync(join(empty, 'loose.txt'), 'loose\n')
      git(empty, 'add', 'staged.txt')
      expect(await ensureWorkFolder(start('refs/heads/main'))).toMatchObject({ ok: true })
      expect(git(empty, 'ls-tree', '--name-only', 'main')).toBe('')
      expect(git(empty, 'status', '--porcelain', '--', 'staged.txt', 'loose.txt')).toBe(
        'A  staged.txt\n?? loose.txt',
      )
    })

    it('makes the same commit in every clone, so their histories stay related', async () => {
      const second = join(root, 'second')
      git(root, 'init', '-q', '-b', 'main', second)
      await ensureWorkFolder(start('refs/heads/main'))
      await ensureWorkFolder(start('refs/remotes/origin/main', second))
      expect(git(second, 'rev-parse', 'main')).toBe(git(empty, 'rev-parse', 'main'))
    })

    it('starts from HEAD, and from a parent that is not the checked-out branch', async () => {
      expect(await ensureWorkFolder(start())).toMatchObject({ ok: true, created: true })
      const other = join(root, 'other-parent')
      git(root, 'init', '-q', '-b', 'main', other)
      expect(await ensureWorkFolder(start('refs/heads/dev', other))).toMatchObject({ ok: true })
      expect(git(other, 'rev-parse', 'dev')).toBe(git(other, 'rev-parse', 'main'))
    })

    it('is not touched for a start point that is no branch', async () => {
      expect(await ensureWorkFolder(start('0123456789012345678901234567890123456789'))).toMatchObject(
        { ok: false, reason: 'missing-parent-branch' },
      )
      expect(git(empty, 'for-each-ref')).toBe('')
    })
  })

  it('e: an existing branch is attached; with create too (a branch left by an earlier attempt)', async () => {
    git(repo, 'branch', 'issue/7-x')
    expect(await ensureWorkFolder(plan())).toMatchObject({ ok: true, created: true })
    expect(listedAt(wt('issue-7-x'))).toEqual(['issue/7-x'])

    git(repo, 'branch', 'issue/8-y')
    expect(
      await ensureWorkFolder(
        plan({ path: wt('issue-8-y'), branch: 'issue/8-y', create: { startPoint: 'dev' } }),
      ),
    ).toMatchObject({ ok: true, created: true })
    expect(listedAt(wt('issue-8-y'))).toEqual(['issue/8-y'])
  })

  it('f: a missing branch without create is missing-branch with the issue and branch', async () => {
    const outcome = await ensureWorkFolder(plan({ commit: first }))
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'missing-branch',
      detail: { issueId: 'iss_7', branch: 'issue/7-x', commit: first },
    })
    expect(existsSync(wt('issue-7-x'))).toBe(false)
    // mustExist wins over create.
    expect(
      await ensureWorkFolder(plan({ create: { startPoint: 'dev' }, mustExist: 'branch' })),
    ).toMatchObject({ ok: false, reason: 'missing-branch' })
    expect(branchExists('issue/7-x')).toBe(false)
  })

  it('g: "already exists" from git with the right branch (an agent raced us) is adopted', async () => {
    let raced = false
    const racing: GitRunner = async (argv, cwd) => {
      if (!raced && argv[0] === 'worktree' && argv[1] === 'add') {
        raced = true
        // The agent's own git adds the same worktree just before ours.
        git(repo, 'worktree', 'add', '-q', '-b', 'issue/7-x', wt('issue-7-x'))
      }
      return await runGit(argv, cwd)
    }
    const outcome = await ensureWorkFolder(plan({ create: {} }), { git: racing })
    expect(raced).toBe(true)
    expect(outcome).toEqual({
      ok: true,
      workFolder: wt('issue-7-x'),
      branch: 'issue/7-x',
      created: false,
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
    })
  })

  it('a branch checked out in another worktree is branch-in-use', async () => {
    const outcome = await ensureWorkFolder(plan({ branch: 'main' }))
    expect(outcome).toMatchObject({ ok: false, reason: 'branch-in-use' })
    expect(existsSync(wt('issue-7-x'))).toBe(false)
  })
})

describe('two runs at once', () => {
  it('two runs for one path: one worktree, one adds, one adopts', async () => {
    const [a, b] = await Promise.all([
      ensureWorkFolder(plan({ create: { startPoint: 'dev' } })),
      ensureWorkFolder(plan({ create: { startPoint: 'dev' } })),
    ])
    expect([a, b].map((o) => o.ok && o.created).sort()).toEqual([false, true])
    expect(listedAt(wt('issue-7-x'))).toEqual(['issue/7-x'])
  })

  it('a second command for the same repository waits for the first', async () => {
    const events: string[] = []
    const slow =
      (name: string): GitRunner =>
      async (argv, cwd) => {
        if (argv[0] !== 'worktree' || argv[1] !== 'add') return await runGit(argv, cwd)
        events.push(`${name}:start`)
        await delay(150)
        const res = await runGit(argv, cwd)
        events.push(`${name}:end`)
        return res
      }
    git(repo, 'worktree', 'add', '-q', '-b', 'side', wt('side'))
    const a = ensureWorkFolder(plan({ create: {} }), { git: slow('a') })
    while (!events.includes('a:start')) await tick()
    // Through a linked worktree of the same repository: the same lock.
    const b = ensureWorkFolder(
      plan({ repoPath: wt('side'), path: wt('issue-8-y'), branch: 'issue/8-y', create: {} }),
      { git: slow('b') },
    )
    expect((await a).ok && (await b).ok).toBe(true)
    expect(events).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
  })

  it('one that waits more than 60 s ends repo-busy and changed nothing (fake clock)', async () => {
    const key = (await repoLockKey(repo)) as string
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const holder = withRepoLockKey(key, () => held)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const waiting = ensureWorkFolder(plan({ create: { startPoint: 'dev' } }))
    while (repoLockWaiting(key) < 1) await tick()
    await vi.advanceTimersByTimeAsync(REPO_LOCK_WAIT_MS)
    const outcome = await waiting
    vi.useRealTimers()
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'repo-busy',
      message: 'The repository was busy; try again',
    })
    expect(existsSync(wt('issue-7-x'))).toBe(false)
    expect(branchExists('issue/7-x')).toBe(false)
    release()
    await holder
  })
})

describe('git lock files', () => {
  it('a ref lock held 300 ms by another process: the add succeeds on a retry', async () => {
    mkdirSync(join(repo, '.git', 'refs', 'heads', 'issue'), { recursive: true })
    const lockFile = join(repo, '.git', 'refs', 'heads', 'issue', '7-x.lock')
    const other = spawn('sh', ['-c', ': > "$1"; sleep 0.3; rm -f "$1"', 'sh', lockFile])
    const exited = new Promise((resolve) => other.on('exit', resolve))
    while (!existsSync(lockFile)) await tick()
    const outcome = await ensureWorkFolder(plan({ create: { startPoint: 'dev' } }))
    expect(outcome).toMatchObject({ ok: true, created: true })
    expect(listedAt(wt('issue-7-x'))).toEqual(['issue/7-x'])
    await exited
  })

  it('a lock file that stays: git-locked with its path, the file still there, nothing added', async () => {
    mkdirSync(join(repo, '.git', 'refs', 'heads', 'issue'), { recursive: true })
    const lockFile = join(repo, '.git', 'refs', 'heads', 'issue', '7-x.lock')
    writeFileSync(lockFile, '')
    const outcome = await ensureWorkFolder(plan({ create: { startPoint: 'dev' } }), fastRetry)
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'git-locked',
      detail: { lockFile },
    })
    expect(existsSync(lockFile)).toBe(true)
    expect(branchExists('issue/7-x')).toBe(false)
    expect(listedAt(wt('issue-7-x'))).toEqual([])
  })
})

describe('the resume (step a of session.run) over the work-folder function', () => {
  const resumePlan = () => ({
    issueId: 'iss_7' as IssueId,
    repoPath: repo,
    path: wt('issue-7-x'),
    branch: 'issue/7-x',
    fallback: {
      branch: 'resume/issue/7-x',
      path: wt('resume-issue-7-x'),
      startPoints: ['refs/heads/gone', 'refs/heads/dev', 'HEAD'],
    },
  })

  it('a resume onto a folder that is a worktree on another branch is path-in-use; the folder is untouched', async () => {
    git(repo, 'worktree', 'add', '-q', '-b', 'issue/8-other', wt('issue-7-x'))
    writeFileSync(join(wt('issue-7-x'), 'work.txt'), 'unsaved\n')
    const outcome = await makeWorkFolder({}, resumePlan())
    expect(outcome).toMatchObject({ ok: false, reason: 'path-in-use' })
    expect(listedAt(wt('issue-7-x'))).toEqual(['issue/8-other'])
    expect(readFileSync(join(wt('issue-7-x'), 'work.txt'), 'utf8')).toBe('unsaved\n')
    expect(existsSync(wt('resume-issue-7-x'))).toBe(false)
  })

  it('a resume whose branch is gone makes resume/<branch> from the first start point that exists', async () => {
    const outcome = await makeWorkFolder({}, resumePlan())
    expect(outcome).toEqual({
      ok: true,
      folder: {
        path: wt('resume-issue-7-x'),
        branch: 'resume/issue/7-x',
        created: true,
        requestedBranch: 'issue/7-x',
        fallbackReason: "Branch 'issue/7-x' was unavailable",
      },
    })
    expect(git(repo, 'rev-parse', 'resume/issue/7-x')).toBe(first)
    // Again: the resume worktree is adopted.
    expect(await makeWorkFolder({}, resumePlan())).toMatchObject({
      ok: true,
      folder: { branch: 'resume/issue/7-x', created: false },
    })
  })

  it('no start point exists: missing-parent-branch', async () => {
    const outcome = await makeWorkFolder(
      {},
      { ...resumePlan(), fallback: { ...resumePlan().fallback, startPoints: ['refs/heads/gone'] } },
    )
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'missing-parent-branch',
      detail: { branch: 'issue/7-x', startPoints: ['refs/heads/gone'] },
    })
  })
})

describe('worktree.free takes the repository lock', () => {
  const context = (): CommandRunContext => ({
    commandId: 'free:issue:1',
    partition: 'worktree:x',
    signal: new AbortController().signal,
    repeated: false,
    ...NO_COMMAND_LINK,
  })

  it('a free and a work-folder step of one repository never overlap (slow fake git)', async () => {
    git(repo, 'worktree', 'add', '-q', '-b', 'issue/1-done', wt('issue-1-done'))
    const events: string[] = []
    const kind = worktreeFreeCommand({
      heldFolders: () => [],
      runOpen: () => false,
      repoOp: async (op, cwd, args) => {
        events.push(`free:${op}:start`)
        await delay(60)
        const res = await localRepoOp(op, cwd, args)
        events.push(`free:${op}:end`)
        return res
      },
    })
    const recording: GitRunner = async (argv, cwd) => {
      if (argv[0] === 'worktree') events.push(`folder:${argv[1]}`)
      return await runGit(argv, cwd)
    }
    const freed = kind.run(
      {
        issueId: 'iss_1',
        repoPath: repo,
        worktreePath: wt('issue-1-done'),
        branch: 'issue/1-done',
        sessionIds: [],
      },
      context(),
    )
    while (!events.includes('free:status:start')) await tick()
    const made = ensureWorkFolder(plan({ create: {} }), { git: recording })
    expect(await freed).toEqual({
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/1-done' },
    })
    expect(await made).toMatchObject({ ok: true, created: true })
    const lastFree = events.findLastIndex((event) => event.startsWith('free:'))
    const firstFolder = events.findIndex((event) => event.startsWith('folder:'))
    expect(events.at(lastFree)).toBe('free:worktreeRemove:end')
    expect(firstFolder).toBeGreaterThan(lastFree)

    // And the other way round: a free asked while a work-folder step runs waits for it.
    events.length = 0
    git(repo, 'worktree', 'add', '-q', '-b', 'issue/2-done', wt('issue-2-done'))
    const slowFolder: GitRunner = async (argv, cwd) => {
      if (argv[0] === 'worktree' && argv[1] === 'add') {
        events.push('folder:add:start')
        await delay(150)
        const res = await runGit(argv, cwd)
        events.push('folder:add:end')
        return res
      }
      return await runGit(argv, cwd)
    }
    const made2 = ensureWorkFolder(plan({ path: wt('issue-3'), branch: 'issue/3', create: {} }), {
      git: slowFolder,
    })
    while (!events.includes('folder:add:start')) await tick()
    const freed2 = kind.run(
      {
        issueId: 'iss_2',
        repoPath: repo,
        worktreePath: wt('issue-2-done'),
        branch: 'issue/2-done',
        sessionIds: [],
      },
      context(),
    )
    await Promise.all([made2, freed2])
    expect(events.slice(0, 3)).toEqual(['folder:add:start', 'folder:add:end', 'free:status:start'])
  })

  it('a free that waits more than its limit ends failed repo-busy, touching nothing', async () => {
    git(repo, 'worktree', 'add', '-q', '-b', 'issue/1-done', wt('issue-1-done'))
    const key = (await repoLockKey(repo)) as string
    let release = (): void => undefined
    const holder = withRepoLockKey(
      key,
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const kind = worktreeFreeCommand({
      heldFolders: () => [],
      runOpen: () => false,
      lock: { waitMs: 50 },
    })
    const outcome = await kind.run(
      {
        issueId: 'iss_1',
        repoPath: repo,
        worktreePath: wt('issue-1-done'),
        branch: 'issue/1-done',
        sessionIds: [],
      },
      context(),
    )
    expect(outcome).toMatchObject({ state: 'failed', reason: 'repo-busy' })
    expect(listedAt(wt('issue-1-done'))).toEqual(['issue/1-done'])
    release()
    await holder
  })

  it('a removal blocked by a lock file that stays ends failed git-locked; the file stays', async () => {
    git(repo, 'worktree', 'add', '-q', '-b', 'issue/1-done', wt('issue-1-done'))
    const lockFile = join(repo, '.git', 'worktrees', 'issue-1-done', 'locked-by-test.lock')
    const kind = worktreeFreeCommand({
      heldFolders: () => [],
      runOpen: () => false,
      retry: { sleep: async () => undefined },
      repoOp: async (op, cwd, args) =>
        op === 'worktreeRemove'
          ? { ok: false, output: `fatal: Unable to create '${lockFile}': File exists.` }
          : await localRepoOp(op, cwd, args),
    })
    writeFileSync(lockFile, '')
    const outcome = await kind.run(
      {
        issueId: 'iss_1',
        repoPath: repo,
        worktreePath: wt('issue-1-done'),
        branch: 'issue/1-done',
        sessionIds: [],
      },
      context(),
    )
    expect(outcome).toMatchObject({ state: 'failed', reason: 'git-locked', result: { lockFile } })
    expect(existsSync(lockFile)).toBe(true)
    expect(listedAt(wt('issue-1-done'))).toEqual(['issue/1-done'])
  })
})
