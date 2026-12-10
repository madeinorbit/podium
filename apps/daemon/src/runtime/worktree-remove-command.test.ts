import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorktreeRemoveCommandBody } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { withRepoLock } from '../git/repo-lock'
import { type CommandRunContext, NO_COMMAND_FILES } from '../machine-commands/kinds'
import { localRepoOp } from '../repo-op-exec'
import { worktreeFreeCommand } from './worktree-free-command'
import { type WorktreeRemoveCommandDeps, worktreeRemoveCommand } from './worktree-remove-command'

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8' }).trim()
let root: string
let repo: string
let wt: string
let body: WorktreeRemoveCommandBody
const context = (): CommandRunContext => ({
  commandId: 'cleanup-test',
  partition: `worktree:${wt}`,
  signal: new AbortController().signal,
  repeated: false,
  ...NO_COMMAND_FILES,
})
const kind = (extra: Partial<WorktreeRemoveCommandDeps> = {}) =>
  worktreeRemoveCommand({
    heldFolders: () => [],
    runOpen: () => false,
    processInUse: async () => false,
    ...extra,
  })
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-remove-')))
  repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'base')
  wt = join(root, 'worktree')
  git(repo, 'worktree', 'add', '-qb', 'issue/test', wt)
  body = {
    issueId: 'iss_test',
    repoPath: repo,
    worktreePath: wt,
    branch: 'issue/test',
    parentBranch: 'main',
    sessionIds: ['session-test'],
    closedAt: '2026-12-10T00:00:00.000Z',
  }
})
afterEach(() => rmSync(root, { force: true, recursive: true }))

describe('one whole cleanup on the daemon', () => {
  it('removes a merged worktree and branch, including duplicate delivery and restart', async () => {
    expect(await kind().run(body, context())).toMatchObject({
      state: 'succeeded',
      result: { outcome: 'removed', worktreeRemoved: true, branchDeleted: true },
    })
    expect(existsSync(wt)).toBe(false)
    expect(git(repo, 'branch', '--list', 'issue/test')).toBe('')
    expect(kind().onRestart).toBe('repeat')
    expect(await kind().run(body, { ...context(), repeated: true })).toMatchObject({
      state: 'succeeded',
      result: { outcome: 'gone', worktreeRemoved: true, branchDeleted: true },
    })
  })
  it('keeps dirty files and reports them', async () => {
    writeFileSync(join(wt, 'a.txt'), 'dirty')
    expect(await kind().run(body, context())).toMatchObject({
      result: { outcome: 'kept-dirty', worktreeRemoved: false, changes: [' M a.txt'] },
    })
    expect(existsSync(wt)).toBe(true)
  })
  it('checks merged before dirty', async () => {
    writeFileSync(join(wt, 'b.txt'), 'new')
    git(wt, 'add', '.')
    git(wt, 'commit', '-qm', 'unmerged')
    writeFileSync(join(wt, 'a.txt'), 'dirty')
    expect(await kind().run(body, context())).toMatchObject({
      result: { outcome: 'not-merged', worktreeRemoved: false },
    })
  })
  it.each([
    'held',
    'process',
    'starting',
  ])('does not remove a worktree used by a %s session', async (what) => {
    const deps =
      what === 'held'
        ? { heldFolders: () => [join(wt, 'sub')] }
        : what === 'process'
          ? { processInUse: async () => true }
          : { runOpen: () => true }
    expect(await kind(deps).run(body, context())).toMatchObject({
      result: { outcome: 'in-use', worktreeRemoved: false },
    })
    expect(existsSync(wt)).toBe(true)
  })
  it('refuses detached HEAD even when another ref protects it', async () => {
    git(wt, 'checkout', '--detach', '-q')
    expect(await kind().run(body, context())).toMatchObject({
      result: { outcome: 'detached', worktreeRemoved: false },
    })
  })
  it('continues branch deletion after a crash between the two removals', async () => {
    git(repo, 'worktree', 'remove', wt)
    expect(await kind().run(body, { ...context(), repeated: true })).toMatchObject({
      result: { outcome: 'gone', worktreeRemoved: true, branchDeleted: true },
    })
  })
  it('a branch-only retry verifies ancestry and deletes with -d', async () => {
    git(repo, 'worktree', 'remove', wt)
    expect(await kind().run({ ...body, worktreePath: undefined }, context())).toMatchObject({
      result: { outcome: 'removed', branchDeleted: true },
    })
  })
  it('an already gone folder skips ancestry; git -d can still refuse the branch', async () => {
    writeFileSync(join(wt, 'b.txt'), 'new')
    git(wt, 'add', '.')
    git(wt, 'commit', '-qm', 'unmerged')
    git(repo, 'worktree', 'remove', wt)
    const ops: string[] = []
    expect(
      await kind({
        repoOp: async (op, cwd, args) => {
          ops.push(op)
          return await localRepoOp(op, cwd, args)
        },
      }).run(body, context()),
    ).toMatchObject({ result: { outcome: 'refused', worktreeRemoved: true, branchDeleted: false } })
    expect(ops).not.toContain('isMergedInto')
    expect(git(repo, 'branch', '--list', 'issue/test')).toContain('issue/test')
  })
  it('refuses primary and unrelated repositories', async () => {
    expect(await kind().run({ ...body, worktreePath: repo }, context())).toMatchObject({
      result: { outcome: 'refused', worktreeRemoved: false },
    })
    const other = join(root, 'other')
    mkdirSync(other)
    git(other, 'init', '-qb', 'main')
    expect(await kind().run({ ...body, worktreePath: other }, context())).toMatchObject({
      result: { outcome: 'refused', worktreeRemoved: false },
    })
  })
  it('cancels before touching git', async () => {
    const controller = new AbortController()
    controller.abort()
    expect(await kind().run(body, { ...context(), signal: controller.signal })).toEqual({
      state: 'cancelled',
    })
    expect(existsSync(wt)).toBe(true)
  })
  it('answers repo-busy without touching the worktree when the repository remains locked', async () => {
    let unlock!: () => void
    let acquired!: () => void
    const ready = new Promise<void>((resolve) => {
      acquired = resolve
    })
    const held = withRepoLock(repo, async () => {
      acquired()
      await new Promise<void>((resolve) => {
        unlock = resolve
      })
    })
    await ready
    try {
      expect(await kind({ lock: { waitMs: 5 } }).run(body, context())).toMatchObject({
        state: 'failed',
        reason: 'repo-busy',
      })
      expect(existsSync(wt)).toBe(true)
    } finally {
      unlock()
      await held
    }
  })
  it('keeps a git lock file and records partial removal facts', async () => {
    const lockFile = join(repo, '.git', 'refs', 'heads', 'issue', 'test.lock')
    writeFileSync(lockFile, '')
    expect(await kind({ retry: { delayMs: 0 } }).run(body, context())).toMatchObject({
      state: 'failed',
      reason: 'git-locked',
      result: { worktreeRemoved: true, branchDeleted: false, lockFile },
    })
    expect(existsSync(lockFile)).toBe(true)
  })
  it('--force discards dirty files for a free and keeps the branch', async () => {
    writeFileSync(join(wt, 'a.txt'), 'dirty')
    const free = worktreeFreeCommand({ heldFolders: () => [], runOpen: () => false })
    expect(await free.run({ ...body, worktreePath: wt, forced: true }, context())).toMatchObject({
      state: 'succeeded',
      result: { outcome: 'freed' },
    })
    expect(git(repo, 'branch', '--list', 'issue/test')).toContain('issue/test')
  })
})
