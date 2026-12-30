/**
 * MOVING A SESSION THAT SITS IN A PROJECT FOLDER (POD-9482), with real repositories and packages:
 * what comes along, what stays, and that nobody's project folder is changed on either machine.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { claudeProjectSlug } from '@podium/harness'
import { asMachineId, asRepoId, asSessionId, asUserId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writtenFilesIn } from './base-checkout-move'
import { bundleStagePath, exportHandoffPackage, importHandoffPackage } from './handoff-package'

const SESSION = asSessionId('sess-draft')
const OWNER = asUserId('user:alice')
const RESUME = 'claude-draft'
const BRANCH = 'issue/9-login'

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' },
  }).trim()

let root: string
let source: string
let target: string
let sourceHome: string
let targetHome: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'podium-base-move-')))
  const origin = join(root, 'origin.git')
  const seed = join(root, 'seed')
  await mkdir(seed)
  git(seed, 'init', '-q', '-b', 'main')
  identity(seed)
  await mkdir(join(seed, 'apps/web'), { recursive: true })
  await writeFile(join(seed, 'apps/web/index.ts'), 'web\n')
  await writeFile(join(seed, 'tracked.txt'), 'base\n')
  await writeFile(join(seed, 'gone.txt'), 'gone\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-q', '-m', 'base')
  execFileSync('git', ['clone', '-q', '--bare', seed, origin])
  ;[source, target] = [join(root, 'source'), join(root, 'target')]
  for (const path of [source, target]) {
    execFileSync('git', ['clone', '-q', origin, path])
    identity(path)
  }
  ;[sourceHome, targetHome] = [join(root, 'source-home'), join(root, 'target-home')]
  await mkdir(sourceHome)
  await mkdir(targetHome)
})
afterEach(async () => await rm(root, { recursive: true, force: true }))

function identity(path: string): void {
  git(path, 'config', 'user.email', 'person@example.com')
  git(path, 'config', 'user.name', 'Test')
}

/** All that must not change in a project folder: its branch, commit, files, refs and stash. */
const stateOf = (repo: string): string =>
  ['symbolic-ref HEAD', 'rev-parse HEAD', 'status --porcelain -uall', 'diff', 'for-each-ref']
    .map((args) => git(repo, ...args.split(' ')))
    .join('\n--\n')

/** Without the branches a move may add. */
const folderOf = (repo: string): string =>
  ['symbolic-ref HEAD', 'rev-parse HEAD', 'diff', 'diff --cached']
    .map((args) => git(repo, ...args.split(' ')))
    .join('\n--\n')

const wrote = (...paths: string[]): string =>
  `${JSON.stringify({
    type: 'assistant',
    uuid: 'a1',
    timestamp: '2026-12-30T00:00:00.000Z',
    message: {
      role: 'assistant',
      content: paths.map((file_path, n) => ({
        type: 'tool_use',
        id: `t${n}`,
        name: 'Edit',
        input: { file_path, old_string: 'a', new_string: 'b' },
      })),
    },
  })}\n`

async function packed(
  opts: {
    alone?: boolean
    cwd?: string
    chat?: string
    baseShas?: string[]
    fallbackCwd?: string
  } = {},
) {
  const cwd = opts.cwd ?? source
  const chat = join(
    sourceHome,
    '.claude/projects',
    claudeProjectSlug(cwd),
    `${RESUME}.jsonl`,
  )
  await mkdir(dirname(chat), { recursive: true })
  await writeFile(chat, opts.chat ?? '{"memory":"bluebird"}\n')
  return await exportHandoffPackage({
    sessionId: SESSION,
    cwd,
    ...(opts.fallbackCwd ? { fallbackCwd: opts.fallbackCwd } : {}),
    agentKind: 'claude-code',
    resume: { kind: 'claude-session', value: RESUME },
    branch: BRANCH,
    base: { branch: BRANCH, alone: opts.alone ?? true },
    baseShas: opts.baseShas ?? [git(target, 'rev-parse', 'HEAD')],
    repoId: asRepoId('repo'),
    sourceMachineId: asMachineId('source'),
    homeDir: sourceHome,
    exportedBy: { actor: { kind: 'user', id: OWNER }, onBehalfOf: OWNER },
    owner: OWNER,
    visibility: 'personal',
  })
}

async function landed(made: Awaited<ReturnType<typeof packed>>) {
  const stage = bundleStagePath(targetHome, SESSION)
  await mkdir(dirname(stage), { recursive: true })
  await copyFile(made.stagePath, stage)
  return await importHandoffPackage({
    homeDir: targetHome,
    sessionId: SESSION,
    repoPath: target,
    worktreeName: made.manifest.worktreeName,
  })
}

describe('a draft with nothing of its own', () => {
  it("runs in the target's project folder, which stays as its person left it", async () => {
    git(target, 'checkout', '-q', '-b', 'their-work')
    await writeFile(join(target, 'tracked.txt'), 'their edit\n')
    await writeFile(join(target, 'theirs.txt'), 'theirs\n')
    const before = [stateOf(source), stateOf(target)]
    const made = await packed()
    expect(made.base).toMatchObject({ work: false, files: 0, branches: [] })
    const here = await landed(made)
    expect(here).toMatchObject({ newCwd: target, worktreeRoot: target, createdWorktree: false })
    expect(here.branch).toBeUndefined()
    expect([stateOf(source), stateOf(target)]).toEqual(before)
    expect(git(target, 'worktree', 'list').split('\n')).toHaveLength(1)
    expect(
      await readFile(
        join(targetHome, '.claude/projects', claudeProjectSlug(target), `${RESUME}.jsonl`),
        'utf8',
      ),
    ).toContain('bluebird')
  })

  it('needs no commit in common, and lands in the same folder below it', async () => {
    const cwd = join(source, 'apps/web')
    const made = await packed({ cwd, baseShas: [] })
    expect(await landed(made)).toMatchObject({
      newCwd: join(target, 'apps/web'),
      worktreeRoot: target,
    })
  })

  it('a commit its origin has is not its own, and the branch it was on is named', async () => {
    git(source, 'checkout', '-q', '-b', 'pushed')
    await writeFile(join(source, 'pushed.txt'), 'pushed\n')
    git(source, 'add', '.')
    git(source, 'commit', '-q', '-m', 'pushed')
    git(source, 'push', '-q', 'origin', 'pushed')
    const made = await packed()
    expect(made.base).toMatchObject({ work: false, branch: 'pushed' })
    expect(await landed(made)).toMatchObject({ newCwd: target })
  })
})

describe('a draft with work of its own', () => {
  const work = async () => {
    await writeFile(join(source, 'committed.txt'), 'committed\n')
    git(source, 'add', '.')
    git(source, 'commit', '-q', '-m', 'work')
    await writeFile(join(source, 'tracked.txt'), 'dirty\n')
    await writeFile(join(source, 'new file.txt'), 'new\n')
    await rm(join(source, 'gone.txt'))
  }

  it('arrives in a worktree with a branch of its own, and both project folders stay', async () => {
    await work()
    const tip = git(source, 'rev-parse', 'HEAD')
    const before = [stateOf(source), folderOf(target)]
    const made = await packed()
    expect(made.base).toMatchObject({ work: true, files: 0 })
    const here = await landed(made)
    const tree = join(target, '.worktrees/issue-9-login')
    expect(here).toMatchObject({ newCwd: tree, worktreeRoot: tree, createdWorktree: true })
    expect(here.branch).toBe(BRANCH)
    expect(git(tree, 'branch', '--show-current')).toBe(BRANCH)
    expect(git(tree, 'rev-parse', 'HEAD')).toBe(tip)
    expect(await readFile(join(tree, 'tracked.txt'), 'utf8')).toBe('dirty\n')
    expect(await readFile(join(tree, 'new file.txt'), 'utf8')).toBe('new\n')
    expect(existsSync(join(tree, 'gone.txt'))).toBe(false)
    expect(git(tree, 'status', '--porcelain')).toContain('?? "new file.txt"')
    expect([stateOf(source), folderOf(target)]).toEqual(before)
    expect(git(target, 'for-each-ref', 'refs/podium')).toBe('')
  })

  it("takes the next free name when the branch, or its folder, is somebody else's", async () => {
    await work()
    git(target, 'checkout', '-q', '-b', BRANCH)
    await mkdir(join(target, '.worktrees/issue-9-login-2'), { recursive: true })
    const before = folderOf(target)
    const here = await landed(await packed())
    expect(here.branch).toBe(`${BRANCH}-3`)
    expect(here.worktreeRoot).toBe(join(target, '.worktrees/issue-9-login-3'))
    expect(folderOf(target)).toBe(before)
  })

  it('keeps the branch the agent made, and brings its other branches and its stash', async () => {
    await writeFile(join(source, 'tracked.txt'), 'stashed\n')
    git(source, 'stash')
    for (const name of ['idea', 'fix-login']) {
      git(source, 'checkout', '-q', '-b', name, 'main')
      await writeFile(join(source, `${name}.txt`), name)
      git(source, 'add', '.')
      git(source, 'commit', '-q', '-m', name)
    }
    const made = await packed()
    expect(made.base?.branches).toEqual(['idea', 'fix-login-stash-1'])
    const here = await landed(made)
    expect(here.branch).toBe('fix-login')
    expect(git(target, 'show', 'idea:idea.txt')).toBe('idea')
    expect(git(target, 'show', 'fix-login-stash-1:tracked.txt')).toBe('stashed')
    expect(git(target, 'stash', 'list')).toBe('')
  })

  it('says no-common-base before anything is written when nothing is shared', async () => {
    await work()
    await expect(packed({ baseShas: [] })).rejects.toThrow(/no bundle base/)
  })
})

describe("a person's own project folder", () => {
  const foreign = async () => {
    for (const name of ['foreign.txt', 'secret.env', 'x1', 'x2', 'x3', 'x4'])
      await writeFile(join(source, name), 'not the agent\n')
    await writeFile(join(source, 'apps/web/index.ts'), 'not the agent\n')
    git(source, 'worktree', 'add', '-q', '-b', 'other-task', join(source, '.worktrees/other'))
  }

  it('sends what this agent wrote, and names what stayed', async () => {
    await foreign()
    await writeFile(join(source, 'tracked.txt'), 'by the agent\n')
    const before = stateOf(source)
    const made = await packed({
      alone: false,
      chat: wrote(join(source, 'tracked.txt'), join(source, 'gone.txt'), '/elsewhere/notes'),
    })
    expect(made.base).toMatchObject({ work: true, files: 7 })
    expect(made.base?.names).toHaveLength(5)
    const { worktreeRoot } = await landed(made)
    expect(await readFile(join(worktreeRoot, 'tracked.txt'), 'utf8')).toBe('by the agent\n')
    expect(git(worktreeRoot, 'status', '--porcelain').trim()).toBe('M tracked.txt')
    expect(stateOf(source)).toBe(before)
  })

  it('with nothing of its own, only names what stayed', async () => {
    await foreign()
    const made = await packed({ alone: false })
    expect(made.base).toMatchObject({ work: false, files: 7 })
    expect(await landed(made)).toMatchObject({ newCwd: target, createdWorktree: false })
  })

  it("never follows the agent into another task's worktree", async () => {
    await foreign()
    const made = await packed({ alone: false, cwd: source })
    expect(made.manifest.branch).not.toBe('other-task')
    expect(made.manifest.worktreeName).toBe('source')
  })
})

describe('any move', () => {
  it("never resets the target's project folder, even when it has the task's branch", async () => {
    const tree = join(source, '.worktrees/task')
    git(source, 'worktree', 'add', '-q', '-b', BRANCH, tree)
    await writeFile(join(tree, 'task.txt'), 'task\n')
    git(tree, 'add', '.')
    git(tree, 'commit', '-q', '-m', 'task')
    git(target, 'checkout', '-q', '-b', BRANCH)
    const before = folderOf(target)
    const here = await landed(await packed({ cwd: tree }))
    expect(here.branch).toBe(`${BRANCH}-2`)
    expect(await readFile(join(here.newCwd, 'task.txt'), 'utf8')).toBe('task\n')
    expect(folderOf(target)).toBe(before)
  })
})

describe('the files a conversation wrote', () => {
  it('Claude Code: its edit tools', () => {
    expect(writtenFilesIn('claude-code', wrote('/a/b.ts', '/a/c.ts'))).toEqual([
      '/a/b.ts',
      '/a/c.ts',
    ])
  })

  it('Codex: every file of a patch, also inside a script', () => {
    const patch =
      '*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n@@\n-x\n+y\n*** Add File: c.ts\n+z\n*** End Patch'
    const line = (payload: object) =>
      `${JSON.stringify({ type: 'response_item', timestamp: '2026-12-30T00:00:00.000Z', payload })}\n`
    const direct = line({
      type: 'custom_tool_call',
      call_id: 'c1',
      name: 'apply_patch',
      input: patch,
    })
    const script = line({
      type: 'custom_tool_call',
      call_id: 'c2',
      name: 'exec',
      input: `await tools.exec_command({cmd: "ls"}); await tools.apply_patch(${JSON.stringify(patch.replace('c.ts', 'd.ts'))})`,
    })
    expect(writtenFilesIn('codex', direct).sort()).toEqual(['a.ts', 'b.ts', 'c.ts'])
    expect(writtenFilesIn('codex', script)).toContain('d.ts')
  })
})
