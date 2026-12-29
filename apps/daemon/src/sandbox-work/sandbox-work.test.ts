/**
 * A SANDBOX'S WORK, SAVED AND BROUGHT BACK (POD-9333), against real repositories: an origin, the
 * sandbox's clone with a task's worktree in every state an agent leaves one in, and the fresh
 * clone of the sandbox that takes over. The command's files travel through a map.
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type SandboxRestoreCommandResult,
  SandboxSaveResult,
  type SavedWork,
} from '@podium/protocol/daemon'
import { afterEach, expect, it } from 'vitest'
import { type CommandRunContext, NO_COMMAND_LINK } from '../machine-commands/kinds'
import { WIP_MESSAGE, withoutLogin } from './capture'
import type { ConversationHomes } from './conversations'
import { sandboxRestoreKind } from './restore'
import { createSandboxSave } from './save'

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'person@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'person@example.com',
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    env: GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd()

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const temp = (name: string) => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), `sandbox-${name}-`)))
  roots.push(path)
  return path
}
const put = (repo: string, name: string, text = `${name}\n`) => {
  mkdirSync(join(repo, name, '..'), { recursive: true })
  writeFileSync(join(repo, name), text)
}
const commit = (repo: string, name: string) => {
  put(repo, name)
  git(repo, 'add', '--', name)
  git(repo, 'commit', '-q', '-m', name)
  return git(repo, 'rev-parse', 'HEAD')
}

function setUp(maxBytes?: number, partial = false) {
  const root = temp('work')
  const origin = join(root, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  git(origin, 'config', 'uploadpack.allowFilter', 'true')
  const seed = join(root, 'seed')
  execFileSync('git', ['clone', '-q', origin, seed], { stdio: 'ignore' })
  git(seed, 'checkout', '-q', '-B', 'main')
  put(seed, '.gitignore', 'ignored/\n')
  git(seed, 'add', '.')
  commit(seed, 'kept')
  commit(seed, 'removed')
  git(seed, 'push', '-q', 'origin', 'main')
  const clone = (home: string) => {
    const repo = join(root, home, 'app')
    mkdirSync(join(root, home))
    const from = partial ? ['--filter=blob:none', `file://${origin}`] : [origin]
    execFileSync('git', ['clone', '-q', ...from, repo], { stdio: 'ignore' })
    return repo
  }
  const repo = clone('one')
  const tree = join(repo, '.worktrees', 'task')
  git(repo, 'worktree', 'add', '-q', '-b', 'task', tree)

  const files = new Map<string, Buffer>()
  const sent: string[] = []
  let broken = false
  const context: CommandRunContext = {
    ...NO_COMMAND_LINK,
    commandId: 'c',
    partition: 'p',
    signal: new AbortController().signal,
    repeated: false,
    writeFile: async (name, source) => {
      if (broken) throw new Error('the link broke')
      sent.push(name)
      files.set(
        name,
        source instanceof Uint8Array ? Buffer.from(source) : await readFile(source.path),
      )
      return { generation: 1, parts: 1 } as never
    },
    readFileTo: async (name, path) => {
      const bytes = files.get(name)
      if (!bytes) throw new Error('no-such-file')
      await writeFile(path, bytes)
      return bytes.length
    },
  }
  const state = (home: string) => join(root, home, 'state')
  const homes = (home: string): ConversationHomes => ({
    locate: async ({ resumeValue }) => {
      const path = join(state(home), 'projects', `${resumeValue}.jsonl`)
      return existsSync(path) ? { stateDir: state(home), paths: [path] } : undefined
    },
    stateDir: async () => state(home),
  })
  const saver = createSandboxSave({
    stageDir: () => join(root, 'stage'),
    conversations: homes('one'),
    ...(maxBytes ? { maxBytes } : {}),
  })
  const save = async (known: string[] = [], before?: SandboxSaveResult) =>
    SandboxSaveResult.parse(
      await saver.save(
        {
          repos: [repo, tree, join(root, 'gone')],
          conversations: [
            { sessionId: 'ses_a', agentKind: 'claude-code', cwd: tree, resumeValue: 'talk' },
          ],
          known,
        },
        context,
        before,
      ),
    )
  const restore = async (
    saved: SandboxSaveResult,
    into = clone('two'),
    make?: { origin?: string | undefined },
  ) => {
    const outcome = await sandboxRestoreKind({ conversations: homes('two') }).run(
      {
        repo: {
          path: into,
          was: repo,
          ...(make ? { make } : {}),
          work: saved.work.map((work: SavedWork, n) => ({ ...work, id: `w${n}` })),
        },
        conversations: saved.conversations.flatMap(({ file, sessionId }) =>
          file ? [{ id: sessionId, file, agentKind: 'claude-code' }] : [],
        ),
      },
      context,
    )
    return {
      outcome,
      result: ('result' in outcome ? outcome.result : undefined) as SandboxRestoreCommandResult,
      repo: into,
      tree: join(into, '.worktrees', 'task'),
    }
  }
  return {
    root,
    origin,
    seed,
    repo,
    tree,
    files,
    sent,
    save,
    restore,
    clone,
    state,
    breakLink: (value: boolean) => {
      broken = value
    },
  }
}

const status = (path: string) => git(path, 'status', '--porcelain', '-uall').split('\n').sort()

it('brings back commits ahead, a dirty tree, untracked and deleted files, the stash and the chat', async () => {
  const { root, repo, tree, save, restore, state } = setUp()
  const tip = commit(tree, 'ahead')
  put(tree, 'stashed')
  git(tree, 'stash', 'push', '-q', '-u', '-m', 'for later')
  put(tree, 'kept', 'changed\n')
  put(tree, 'new dir/unträcked')
  put(tree, 'ignored/build')
  put(tree, 'ignored/forced')
  git(tree, 'add', '-f', 'ignored/forced')
  unlinkSync(join(tree, 'removed'))
  git(repo, 'branch', 'side', tip)
  mkdirSync(join(state('one'), 'projects'), { recursive: true })
  writeFileSync(join(state('one'), 'projects', 'talk.jsonl'), '{"said":"hello"}\n')
  const before = { status: status(tree), index: git(tree, 'diff', '--cached', '--name-only') }

  const saved = await save()

  // The agent's own files, index and branches are as they were.
  expect({ status: status(tree), index: git(tree, 'diff', '--cached', '--name-only') }).toEqual(
    before,
  )
  const task = saved.work.find((work) => work.branch === 'task')
  expect(task).toMatchObject({ tip, commits: 1, files: 4, worktreePath: tree })
  expect(git(repo, 'log', '-1', '--format=%B', task?.wip as string)).toContain(
    WIP_MESSAGE.split('\n')[0],
  )
  expect(saved.work.map(({ branch, stash }) => branch ?? stash?.length).sort()).toEqual(
    [1, 'side', 'task'].sort(),
  )

  rmSync(join(root, 'one'), { recursive: true })
  const back = await restore(saved)
  expect(back.outcome.state).toBe('succeeded')
  expect(git(back.tree, 'rev-parse', 'HEAD')).toBe(tip)
  expect(git(back.tree, 'branch', '--show-current')).toBe('task')
  expect(git(back.repo, 'rev-parse', 'side')).toBe(tip)
  expect(status(back.tree)).toEqual(
    ['?? "new dir/untr\\303\\244cked"', ' D removed', ' M kept'].sort(),
  )
  expect(readFileSync(join(back.tree, 'kept'), 'utf8')).toBe('changed\n')
  expect(existsSync(join(back.tree, 'ignored/forced'))).toBe(true)
  expect(existsSync(join(back.tree, 'ignored/build'))).toBe(false)
  expect(git(back.repo, 'stash', 'list')).toContain('for later')
  git(back.tree, 'stash', 'show', '-p', '--include-untracked')
  expect(readFileSync(join(state('two'), 'projects', 'talk.jsonl'), 'utf8')).toContain('hello')

  // A second delivery changes nothing.
  put(back.tree, 'written since')
  const again = await restore(saved, back.repo)
  expect(again.outcome.state).toBe('succeeded')
  expect(git(back.repo, 'stash', 'list').split('\n')).toHaveLength(1)
  expect(existsSync(join(back.tree, 'written since'))).toBe(true)
})

it('has nothing to save for a clean and pushed branch, and sends nothing twice', async () => {
  const { tree, sent, save, restore } = setUp()
  const tip = commit(tree, 'done')
  git(tree, 'push', '-q', 'origin', 'task')
  const clean = await save()
  expect(clean.work).toMatchObject([{ branch: 'task', tip, commits: 0, files: 0 }])
  expect(clean.work[0]?.file).toBeUndefined()
  expect(sent).toEqual([])

  put(tree, 'more')
  const dirty = await save()
  expect(dirty.work).toMatchObject([{ file: 'work-1', files: 1 }])
  // What the first look sent is not sent by the second, nor by the next sleep.
  expect(await save([], dirty)).toEqual(dirty)
  expect((await save([dirty.work[0]?.mark as string])).work).toMatchObject([{ unchanged: true }])
  expect(sent).toEqual(['work-1'])
  put(tree, 'more', 'written while it stopped\n')
  const after = await save([], dirty)
  expect(after.work[0]?.file).toBe('work-1')
  const back = await restore(after)
  expect(readFileSync(join(back.tree, 'more'), 'utf8')).toBe('written while it stopped\n')
})

it('saves a detached head, a branch with no upstream and a repository with no origin', async () => {
  const { root, repo, tree, save, restore } = setUp()
  git(repo, 'branch', 'left', commit(tree, 'left behind'))
  git(tree, 'checkout', '-q', '--detach')
  const tip = commit(tree, 'on no branch')
  put(tree, 'loose')
  const saved = await save()
  const back = await restore(saved)
  expect(back.outcome.state).toBe('succeeded')
  expect(git(back.tree, 'rev-parse', 'HEAD')).toBe(tip)
  expect(git(back.tree, 'branch', '--show-current')).toBe('')
  expect(status(back.tree)).toEqual(['?? loose'])
  expect(git(back.repo, 'branch', '--list', 'left')).toContain('left')

  git(repo, 'remote', 'remove', 'origin')
  const alone = await save()
  expect(alone.work.find((work) => work.branch === 'main')?.basis).toEqual([])
  // Podium never cloned this one: it is made where it was.
  const whole = await restore(alone, join(root, 'made'), {})
  expect(whole.outcome.state).toBe('succeeded')
  expect(git(whole.tree, 'rev-parse', 'HEAD')).toBe(tip)
  expect(status(whole.repo)).toEqual(['?? .worktrees/task/'])
  expect(existsSync(join(whole.repo, 'kept'))).toBe(true)

  git(repo, 'remote', 'add', 'origin', `file://${join(root, 'origin.git')}`)
  git(repo, 'fetch', '-q')
  const cloned = await save()
  const origin = cloned.work[0]?.origin
  expect(origin).toBe(`file://${join(root, 'origin.git')}`)
  const made = await restore(cloned, join(root, 'cloned'), { origin })
  expect(made.outcome.state).toBe('succeeded')
  expect(git(made.tree, 'rev-parse', 'HEAD')).toBe(tip)
  expect(withoutLogin('https://me:secret@git.example.com/a.git')).toBe(
    'https://git.example.com/a.git',
  )
  expect(withoutLogin('git@git.example.com:a/b.git')).toBe('git@git.example.com:a/b.git')
})

it('works between clones that fetch files only when they need them', async () => {
  const { seed, tree, save, restore } = setUp(undefined, true)
  put(tree, 'kept', 'a changed line\nkept\n')
  git(tree, 'commit', '-q', '-am', 'leans on a file of the origin')
  const tip = git(tree, 'rev-parse', 'HEAD')
  put(tree, 'kept', 'a changed line\nanother\nkept\n')
  const saved = await save()
  // The new clone has the commit it stands on, and not the files of it.
  commit(seed, 'kept later')
  put(seed, 'kept', 'theirs\n')
  git(seed, 'commit', '-q', '-am', 'the file changed there')
  git(seed, 'push', '-q', 'origin', 'main')
  const back = await restore(saved)
  expect(back.outcome).toMatchObject({ state: 'succeeded' })
  expect(git(back.tree, 'rev-parse', 'HEAD')).toBe(tip)
  expect(readFileSync(join(back.tree, 'kept'), 'utf8')).toBe('a changed line\nanother\nkept\n')
  expect(git(back.tree, 'diff', '--stat')).toContain('kept')
})

it('an interrupted save is no save, and the one before still opens', async () => {
  const { tree, files, save, restore, breakLink } = setUp()
  commit(tree, 'first')
  const first = await save()
  const kept = new Map(files)
  commit(tree, 'second')
  breakLink(true)
  await expect(save()).rejects.toThrow('the link broke')
  expect(files).toEqual(kept)
  breakLink(false)
  const back = await restore(first)
  expect(git(back.tree, 'log', '-1', '--format=%s')).toBe('first')
})

it('comes back on a branch the origin moved, rewrote or deleted', async () => {
  const { seed, tree, clone, save, restore } = setUp()
  const pushed = commit(tree, 'pushed')
  git(tree, 'push', '-q', 'origin', 'task')
  const tip = commit(tree, 'ahead')
  const saved = await save()

  // Somebody rewrote it there: the pushed commit is on no branch of the origin any more.
  git(seed, 'checkout', '-q', '-b', 'task')
  const theirs = commit(seed, 'theirs')
  git(seed, 'push', '-q', '-f', 'origin', 'task')
  git(seed, 'checkout', '-q', 'main')
  commit(seed, 'main went on')
  git(seed, 'push', '-q', 'origin', 'main')
  const moved = await restore(saved)
  expect(moved.outcome.state).toBe('succeeded')
  expect(git(moved.tree, 'rev-parse', 'HEAD')).toBe(tip)
  expect(git(moved.tree, 'rev-parse', 'HEAD~1')).toBe(pushed)
  expect(git(moved.repo, 'rev-parse', 'origin/task')).toBe(theirs)

  // Merged and deleted there, with nothing of its own left here: it starts from the default branch.
  const { seed: other, tree: done, save: saveDone, restore: restoreDone, origin } = setUp()
  commit(done, 'merged')
  git(done, 'push', '-q', 'origin', 'task')
  const clean = await saveDone()
  git(origin, 'branch', '-D', 'task')
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'false')
  git(origin, 'reflog', 'expire', '--expire=now', '--all')
  git(origin, 'gc', '-q', '--prune=now')
  const back = await restoreDone(clean)
  expect(back.outcome.state).toBe('succeeded')
  expect(git(back.tree, 'branch', '--show-current')).toBe('task')
  expect(git(back.tree, 'rev-parse', 'HEAD')).toBe(git(other, 'rev-parse', 'main'))
  expect(clone).toBeDefined()
})

it('leaves out the largest files by name when a save is too large, and says when it cannot', async () => {
  const { tree, save, restore } = setUp(20_000)
  const noise = (bytes: number) =>
    Array.from({ length: bytes }, () => Math.random().toString(36).slice(2, 3)).join('')
  put(tree, 'big', noise(60_000))
  put(tree, 'small')
  git(tree, 'init', '-q', 'inner')
  put(tree, 'inner/file')
  const secret = join(tree, 'unreadable')
  put(tree, 'unreadable')
  chmodSync(secret, 0)
  const saved = await save()
  const [work] = saved.work
  const left = process.getuid?.() === 0 ? ['big', 'inner/'] : ['big', 'inner/', 'unreadable']
  expect([...(work?.leftOut ?? [])].sort()).toEqual(left)
  expect(work?.leftOutCount).toBe(left.length)
  const back = await restore(saved)
  expect(existsSync(join(back.tree, 'small'))).toBe(true)
  expect(existsSync(join(back.tree, 'big'))).toBe(false)

  git(tree, 'add', 'big')
  git(tree, 'commit', '-q', '-m', 'too much')
  expect((await save()).work).toMatchObject([{ branch: 'task', problem: 'too-large' }])
})
