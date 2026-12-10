/**
 * A CLOSED ISSUE'S WORKTREE FREED ON THE DAEMON (POD-7674).
 *
 * The `worktree.free` kind on its own, against a real git repository in a temporary folder: every
 * check of the free and its result. The runner, its store and its restart rules are the machine
 * command tests' (`machine-commands.test.ts`).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorktreeFreeCommandBody } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type CommandRunContext, NO_COMMAND_FILES } from '../machine-commands/kinds'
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

function context(opts: { aborted?: boolean } = {}): CommandRunContext {
  const controller = new AbortController()
  if (opts.aborted) controller.abort()
  return {
    commandId: 'free:issue:1',
    partition: 'worktree:x',
    signal: controller.signal,
    repeated: false,
    ...NO_COMMAND_FILES,
  }
}

let root: string
let repo: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-free-')))
  repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', 'a.txt')
  git(repo, 'commit', '-q', '-m', 'first')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A linked worktree on a new branch. */
function linked(name: string): string {
  const path = join(repo, '.worktrees', name)
  git(repo, 'worktree', 'add', '-q', '-b', `issue/${name}`, path)
  return path
}

const body = (
  worktreePath: string,
  branch?: string,
  sessionIds: string[] = [],
): WorktreeFreeCommandBody => ({
  issueId: 'iss_1',
  repoPath: repo,
  worktreePath,
  ...(branch ? { branch } : {}),
  sessionIds,
})

const free = (
  held: readonly string[] = [],
  runOpen: (sessionId: string) => boolean = () => false,
) => worktreeFreeCommand({ heldFolders: () => held, runOpen })

describe('the worktree.free kind on the daemon', () => {
  it('removes a clean linked worktree and keeps its branch', async () => {
    const path = linked('clean')
    let looks = 0
    const kind = worktreeFreeCommand({
      heldFolders: () => [],
      runOpen: () => false,
      checkoutsChanged: async () => {
        expect(existsSync(path)).toBe(false)
        looks++
      },
    })
    const outcome = await kind.run(body(path, 'issue/clean'), context())
    expect(outcome).toEqual({
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/clean' },
    })
    expect(existsSync(path)).toBe(false)
    expect(git(repo, 'branch', '--list', 'issue/clean')).toContain('issue/clean')
    expect(looks).toBe(1)
    await kind.run(body(path, 'issue/clean'), context())
    expect(looks).toBe(1)
  })

  it('takes the branch git lists when the issue records none', async () => {
    const path = linked('unrecorded')
    expect(await free().run(body(path), context())).toEqual({
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/unrecorded' },
    })
  })

  it('answers gone for a folder that is not there, and again after a restart repeats it', async () => {
    const path = linked('twice')
    const kind = free()
    expect((await kind.run(body(path, 'issue/twice'), context())).state).toBe('succeeded')
    expect(kind.onRestart).toBe('repeat')
    expect(await kind.run(body(path, 'issue/twice'), context())).toEqual({
      state: 'succeeded',
      result: { outcome: 'gone' },
    })
  })

  it('keeps a worktree with unsaved changes and lists them', async () => {
    const path = linked('dirty')
    writeFileSync(join(path, 'a.txt'), 'changed\n')
    writeFileSync(join(path, 'new.txt'), 'new\n')
    const outcome = await free().run(body(path, 'issue/dirty'), context())
    expect(outcome).toEqual({
      state: 'succeeded',
      result: { outcome: 'kept-dirty', changes: [' M a.txt', '?? new.txt'] },
    })
    expect(existsSync(path)).toBe(true)
  })

  it('touches nothing while a session it holds runs in the worktree', async () => {
    const path = linked('busy')
    const outcome = await free([join(path, 'sub')]).run(body(path, 'issue/busy'), context())
    expect(outcome).toEqual({ state: 'succeeded', result: { outcome: 'in-use' } })
    expect(existsSync(path)).toBe(true)
    // A held session elsewhere does not count.
    expect(await free([repo]).run(body(path, 'issue/busy'), context())).toEqual({
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/busy' },
    })
  })

  it('skips while a session.run of a session in the worktree has not ended here', async () => {
    const path = linked('starting')
    const running = new Set(['ses_wt'])
    const kind = free([], (id) => running.has(id))
    expect(
      await kind.run(body(path, 'issue/starting', ['ses_other', 'ses_wt']), context()),
    ).toEqual({ state: 'skipped', reason: 'session ses_wt is being started in the worktree' })
    expect(existsSync(path)).toBe(true)
    // A run of a session the body does not name is not this worktree's.
    expect(await kind.run(body(path, 'issue/starting', ['ses_other']), context())).toEqual({
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/starting' },
    })
  })

  it('looks at the open runs again just before the removal', async () => {
    const path = linked('late-run')
    // The run arrives while git is being asked: the first look sees none, the last one sees it.
    let looks = 0
    const kind = free([], () => ++looks > 1)
    expect(await kind.run(body(path, 'issue/late-run', ['ses_late']), context())).toEqual({
      state: 'skipped',
      reason: 'session ses_late is being started in the worktree',
    })
    expect(looks).toBe(2)
    expect(existsSync(path)).toBe(true)
  })

  it('refuses git’s primary working tree and a folder that is no linked worktree', async () => {
    expect(await free().run(body(repo, 'main'), context())).toEqual({
      state: 'succeeded',
      result: {
        outcome: 'refused',
        reason: `refusing removal: ${repo} is git's primary working tree`,
      },
    })
    const other = join(root, 'other')
    mkdirSync(other)
    git(other, 'init', '-q', '-b', 'main')
    expect(await free().run(body(other, 'main'), context())).toEqual({
      state: 'succeeded',
      result: {
        outcome: 'refused',
        reason: `refusing removal: ${other} is not registered as a linked git worktree`,
      },
    })
    expect(existsSync(other)).toBe(true)
  })

  it('frees a detached HEAD only when another ref holds its commits', async () => {
    const path = join(repo, '.worktrees', 'detached')
    git(repo, 'worktree', 'add', '-q', '--detach', path)
    const head = git(path, 'rev-parse', 'HEAD')
    writeFileSync(join(path, 'b.txt'), 'b\n')
    git(path, 'add', 'b.txt')
    git(path, 'commit', '-q', '-m', 'stranded')
    const refused = await free().run(body(path), context())
    expect(refused).toEqual({
      state: 'succeeded',
      result: {
        outcome: 'refused',
        reason:
          'refusing removal: detached HEAD carries 1 commit reachable from no other ref; removing it would strand that work',
      },
    })
    expect(existsSync(path)).toBe(true)
    // A saved branch may predate a manual detach. Even a forced free must prove the current
    // HEAD is held elsewhere instead of treating that old branch as protection.
    expect(await free().run({ ...body(path, 'main'), forced: true }, context())).toMatchObject({
      state: 'succeeded',
      result: { outcome: 'refused', reason: expect.stringContaining('strand that work') },
    })
    git(path, 'checkout', '-q', '--detach', head)
    expect(await free().run(body(path), context())).toEqual({
      state: 'succeeded',
      result: { outcome: 'freed', head },
    })
  })

  it('stops for a cancel before anything is removed', async () => {
    const path = linked('cancelled')
    expect(await free().run(body(path, 'issue/cancelled'), context({ aborted: true }))).toEqual({
      state: 'cancelled',
    })
    expect(existsSync(path)).toBe(true)
  })
})
