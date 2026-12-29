/**
 * `repo.clone` on the machine (POD-8082), against local bare repositories and real git. The
 * GitHub CLI is a small script that clones the same bare repository and names its origin on
 * github.com; a clone that must take time is a `git` script that makes the folder and sleeps.
 *
 * Every test checks that no marker is ever written next to the folder: markers live in the
 * daemon's own state directory, and are gone once the command ended.
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type MachineCommandMessage,
  type RepoCloneCommandBody,
  RepoCloneCommandResult,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openMachineCommandStore } from '../db'
import { releaseTestReportStores, testReportStore } from '../fixtures/report-store'
import { type CloneSpawn, COMMAND_MARKERS_FOLDER, repoCloneCommand, spawnCloneChild } from './clone'
import {
  type CommandRunContext,
  type CommandRunOutcome,
  createCommandKinds,
  NO_COMMAND_LINK,
} from './kinds'
import { MachineCommandRunner } from './runner'

afterEach(() => {
  releaseTestReportStores()
})

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'person@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'person@example.com',
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()

const temp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `repo-clone-${name}-`)))

/** A bare repository with one commit: the origin a clone reads from. */
function bareRepository(): { bare: string; head: string } {
  const root = temp('origin')
  const work = join(root, 'work')
  mkdirSync(work)
  git(work, 'init', '-q', '-b', 'main')
  writeFileSync(join(work, 'README.md'), 'hello\n')
  git(work, 'add', 'README.md')
  git(work, 'commit', '-q', '-m', 'first')
  const bare = join(root, 'project.git')
  git(root, 'clone', '-q', '--bare', work, bare)
  return { bare, head: git(work, 'rev-parse', 'HEAD') }
}

/** A script on disk, made executable. */
function script(dir: string, name: string, text: string): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${text}\n`)
  chmodSync(path, 0o755)
  return path
}

/** A `gh` that clones `bare` for `gh repo clone <owner/name> <folder>` and names it on github.com. */
const fakeGh = (dir: string, bare: string) =>
  script(
    dir,
    'gh',
    `git clone -q "${bare}" "$4" && git -C "$4" remote set-url origin "https://github.com/$3.git"`,
  )

/**
 * A `git` whose clone makes the folder's `.git`, says so, and then never ends by itself. Its
 * process id is in `.git/pid` (inside the folder the clone makes, which goes with it).
 */
const slowGit = (dir: string) =>
  script(
    dir,
    'git',
    'mkdir -p "$4/.git/objects"; echo $$ > "$4/.git/pid"; echo "Cloning into $4..." >&2; exec sleep 600',
  )

interface Setup {
  readonly state: string
  readonly home: string
  readonly parent: string
}

function setup(): Setup {
  const state = temp('state')
  const home = temp('home')
  const parent = join(temp('dest'), 'src')
  return { state, home, parent }
}

/** A run context whose cancel the test controls. */
function context(id = 'effect:eff_clone_1'): CommandRunContext & { cancel(): void } {
  const controller = new AbortController()
  return {
    commandId: id,
    partition: 'path:m:/x',
    signal: controller.signal,
    repeated: false,
    ...NO_COMMAND_LINK,
    cancel: () => controller.abort(),
  }
}

/** A clock the test moves: `limit(ms)` aborts once the clock passed `ms` since it was asked. */
function fakeClock() {
  let now = 0
  const waits: { at: number; controller: AbortController }[] = []
  return {
    limit: (ms: number) => {
      const controller = new AbortController()
      waits.push({ at: now + ms, controller })
      return controller.signal
    },
    advance(ms: number) {
      now += ms
      for (const wait of waits) if (wait.at <= now) wait.controller.abort()
    },
    get asked() {
      return waits.length
    },
  }
}

const named = (s: Setup, repository: RepoCloneCommandBody['repository'], name = 'project') =>
  ({
    machineId: 'machine-1',
    repository,
    destination: { parentPath: s.parent, name },
  }) satisfies RepoCloneCommandBody

const markers = (s: Setup) => {
  const dir = join(s.state, COMMAND_MARKERS_FOLDER)
  return existsSync(dir) ? readdirSync(dir) : []
}

/** Nothing but the clone's own folder next to it: no marker, no leftovers. */
const onlyFolderIn = (parent: string, name = 'project') =>
  expect(existsSync(parent) ? readdirSync(parent) : []).toEqual(
    existsSync(join(parent, name)) ? [name] : [],
  )

const resultOf = (outcome: CommandRunOutcome) =>
  RepoCloneCommandResult.parse('result' in outcome ? outcome.result : undefined)

describe('repo.clone runs', () => {
  it('3: clones an address with git and answers the path, the origin and the head from the clone', async () => {
    const s = setup()
    const { bare, head } = bareRepository()
    const kind = repoCloneCommand({ stateDir: () => s.state, homeDir: () => s.home })
    const outcome = await kind.run(named(s, { originUrl: bare }), context())
    expect(outcome.state).toBe('succeeded')
    expect(resultOf(outcome)).toEqual({
      path: join(s.parent, 'project'),
      originUrl: bare,
      head,
      existed: false,
    })
    expect(existsSync(join(s.parent, 'project', 'README.md'))).toBe(true)
    onlyFolderIn(s.parent)
    expect(markers(s)).toEqual([])
  })

  it('1: clones a GitHub repository through the GitHub CLI', async () => {
    const s = setup()
    const { bare, head } = bareRepository()
    const bin = temp('bin')
    const kind = repoCloneCommand({
      stateDir: () => s.state,
      bins: { gh: fakeGh(bin, bare) },
      githubStatus: async () => ({ state: 'ready', login: 'octocat' }),
    })
    const outcome = await kind.run(named(s, { github: 'acme/project' }), context())
    expect(outcome.state).toBe('succeeded')
    expect(resultOf(outcome)).toEqual({
      path: join(s.parent, 'project'),
      originUrl: 'https://github.com/acme/project.git',
      head,
      existed: false,
    })
    onlyFolderIn(s.parent)
    expect(markers(s)).toEqual([])
  })

  it('a GitHub CLI with no login ends not-signed-in, nothing made', async () => {
    const s = setup()
    const spawnClone = vi.fn<CloneSpawn>(spawnCloneChild)
    const kind = repoCloneCommand({
      stateDir: () => s.state,
      githubStatus: async () => ({ state: 'logged-out' }),
      spawnClone,
    })
    const outcome = await kind.run(named(s, { github: 'acme/project' }), context())
    expect(outcome).toMatchObject({ state: 'failed', reason: 'not-signed-in' })
    expect(spawnClone).not.toHaveBeenCalled()
    expect(existsSync(join(s.parent, 'project'))).toBe(false)
    expect(markers(s)).toEqual([])
  })

  it('3: a managed folder is <home>/podium-repos/<name>-<suffix>, resolved on the machine', async () => {
    const s = setup()
    const { bare } = bareRepository()
    const kind = repoCloneCommand({ stateDir: () => s.state, homeDir: () => s.home })
    const outcome = await kind.run(
      {
        machineId: 'machine-1',
        repository: { originUrl: bare },
        destination: { managed: { name: 'project', suffix: 'a1b2c3d4' } },
      },
      context(),
    )
    expect(outcome.state).toBe('succeeded')
    expect(resultOf(outcome).path).toBe(join(s.home, 'podium-repos', 'project-a1b2c3d4'))
    onlyFolderIn(join(s.home, 'podium-repos'), 'project-a1b2c3d4')
  })

  it('10: a clone of the repository already there answers its path without cloning', async () => {
    const s = setup()
    const { bare, head } = bareRepository()
    mkdirSync(s.parent, { recursive: true })
    git(s.parent, 'clone', '-q', bare, 'project')
    const spawnClone = vi.fn<CloneSpawn>(spawnCloneChild)
    const kind = repoCloneCommand({ stateDir: () => s.state, spawnClone })
    const outcome = await kind.run(named(s, { originUrl: bare }), context())
    expect(outcome.state).toBe('succeeded')
    expect(resultOf(outcome)).toEqual({
      path: join(s.parent, 'project'),
      originUrl: bare,
      head,
      existed: true,
    })
    expect(spawnClone).not.toHaveBeenCalled()
  })

  it('a GitHub clone already there is found by owner/name, in any spelling of the address', async () => {
    const s = setup()
    const { bare } = bareRepository()
    mkdirSync(s.parent, { recursive: true })
    git(s.parent, 'clone', '-q', bare, 'project')
    git(join(s.parent, 'project'), 'remote', 'set-url', 'origin', 'git@github.com:Acme/Project.git')
    const kind = repoCloneCommand({
      stateDir: () => s.state,
      githubStatus: async () => {
        throw new Error('not asked')
      },
    })
    const outcome = await kind.run(named(s, { github: 'acme/project' }), context())
    expect(resultOf(outcome)).toMatchObject({ existed: true })
  })

  it('a folder that holds something else ends exists and is never touched', async () => {
    const s = setup()
    const { bare } = bareRepository()
    mkdirSync(join(s.parent, 'project'), { recursive: true })
    writeFileSync(join(s.parent, 'project', 'notes.txt'), 'mine\n')
    const kind = repoCloneCommand({ stateDir: () => s.state })
    const outcome = await kind.run(named(s, { originUrl: bare }), context())
    expect(outcome).toEqual({
      state: 'failed',
      reason: 'exists',
      result: { path: join(s.parent, 'project') },
    })
    expect(readdirSync(join(s.parent, 'project'))).toEqual(['notes.txt'])
    expect(markers(s)).toEqual([])
  })

  it('a failed clone ends clone with git’s words and leaves no folder', async () => {
    const s = setup()
    const kind = repoCloneCommand({ stateDir: () => s.state })
    const outcome = await kind.run(named(s, { originUrl: join(s.home, 'no-such.git') }), context())
    expect(outcome).toMatchObject({ state: 'failed', reason: 'clone' })
    expect(resultOf(outcome).output).toMatch(/does not exist|not appear to be a git repository/u)
    expect(existsSync(join(s.parent, 'project'))).toBe(false)
    expect(markers(s)).toEqual([])
  })

  it('8: a cancel while cloning stops the child, removes the partial folder and ends cancelled', async () => {
    const s = setup()
    const bin = temp('bin')
    const kind = repoCloneCommand({ stateDir: () => s.state, bins: { git: slowGit(bin) } })
    const ctx = context()
    const running = kind.run(named(s, { originUrl: 'https://example.test/acme/project.git' }), ctx)
    const pidFile = join(s.parent, 'project', '.git', 'pid')
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 })
    // The marker is in the state directory while it runs, never next to the folder.
    expect(markers(s)).toEqual(['effect_eff_clone_1.json'])
    onlyFolderIn(s.parent)
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(() => process.kill(pid, 0)).not.toThrow()
    ctx.cancel()
    expect(await running).toEqual({ state: 'cancelled' })
    expect(existsSync(join(s.parent, 'project'))).toBe(false)
    expect(markers(s)).toEqual([])
    // The child is gone with its group.
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 })
  })

  it('9 (C): past its 30 minutes on the machine the child is killed, the folder removed, timed-out', async () => {
    const s = setup()
    const bin = temp('bin')
    const clock = fakeClock()
    const kind = repoCloneCommand({
      stateDir: () => s.state,
      bins: { git: slowGit(bin) },
      limit: clock.limit,
    })
    const running = kind.run(
      named(s, { originUrl: 'https://example.test/acme/project.git' }),
      context(),
    )
    await vi.waitFor(() => expect(existsSync(join(s.parent, 'project', '.git'))).toBe(true), {
      timeout: 5000,
    })
    expect(clock.asked).toBe(1)
    clock.advance(30 * 60_000 - 1)
    // Not yet: the clone still runs.
    expect(existsSync(join(s.parent, 'project'))).toBe(true)
    clock.advance(1)
    const outcome = await running
    expect(outcome).toMatchObject({ state: 'failed', reason: 'timed-out' })
    expect(resultOf(outcome).output).toContain('Cloning into')
    expect(existsSync(join(s.parent, 'project'))).toBe(false)
    expect(markers(s)).toEqual([])
  })

  it('a folder busy for longer than the lock’s wait ends repo-busy, nothing made', async () => {
    const s = setup()
    const bin = temp('bin')
    const slow = repoCloneCommand({ stateDir: () => s.state, bins: { git: slowGit(bin) } })
    const first = context('effect:eff_first')
    const running = slow.run(named(s, { originUrl: 'https://example.test/a/b.git' }), first)
    await vi.waitFor(() => expect(existsSync(join(s.parent, 'project', '.git'))).toBe(true), {
      timeout: 5000,
    })
    const second = repoCloneCommand({ stateDir: () => s.state, lock: { waitMs: 50 } })
    const outcome = await second.run(
      named(s, { originUrl: 'https://example.test/a/b.git' }),
      context('effect:eff_second'),
    )
    expect(outcome).toMatchObject({ state: 'failed', reason: 'repo-busy' })
    first.cancel()
    await running
  })
})

describe('repo.clone after a daemon restart (check)', () => {
  const checkOf = (kind: ReturnType<typeof repoCloneCommand>) => {
    const rule = kind.onRestart
    if (typeof rule !== 'object') throw new Error('repo.clone restarts by check')
    return rule.check
  }

  it('7: a partial folder this command made is removed and ends interrupted', async () => {
    const s = setup()
    const kind = repoCloneCommand({ stateDir: () => s.state })
    const ctx = context()
    // What a run left when the machine went down mid-clone: its marker, and a partial folder.
    mkdirSync(join(s.state, COMMAND_MARKERS_FOLDER), { recursive: true })
    writeFileSync(
      join(s.state, COMMAND_MARKERS_FOLDER, 'effect_eff_clone_1.json'),
      JSON.stringify({
        commandId: ctx.commandId,
        destination: join(s.parent, 'project'),
        existedBefore: false,
      }),
    )
    mkdirSync(join(s.parent, 'project', '.git', 'objects'), { recursive: true })
    const outcome = await checkOf(kind)(
      named(s, { originUrl: 'https://example.test/a/b.git' }),
      ctx,
    )
    expect(outcome).toEqual({
      state: 'failed',
      reason: 'interrupted',
      result: { path: join(s.parent, 'project') },
    })
    expect(existsSync(join(s.parent, 'project'))).toBe(false)
    expect(markers(s)).toEqual([])
  })

  it('7: before the clone began, nothing there: not-started', async () => {
    const s = setup()
    const kind = repoCloneCommand({ stateDir: () => s.state })
    const outcome = await checkOf(kind)(
      named(s, { originUrl: 'https://example.test/a/b.git' }),
      context(),
    )
    expect(outcome).toMatchObject({ state: 'failed', reason: 'not-started' })
  })

  it.each([
    ['cut off by its restart', true],
    ['before the clone began', false],
  ])('in a sandbox it clones again from the start, %s', async (_name, partial) => {
    const s = setup()
    const { bare, head } = bareRepository()
    const kind = repoCloneCommand({ stateDir: () => s.state, againMs: 0 })
    const ctx = context()
    if (partial) {
      mkdirSync(join(s.state, COMMAND_MARKERS_FOLDER), { recursive: true })
      writeFileSync(
        join(s.state, COMMAND_MARKERS_FOLDER, 'effect_eff_clone_1.json'),
        JSON.stringify({
          commandId: ctx.commandId,
          destination: join(s.parent, 'project'),
          existedBefore: false,
        }),
      )
      mkdirSync(join(s.parent, 'project', '.git', 'objects'), { recursive: true })
    }
    const body = { ...named(s, { originUrl: bare }), sandbox: true as const }
    const outcome = await checkOf(kind)(body, ctx)
    expect(outcome).toMatchObject({ state: 'succeeded', result: { existed: false } })
    expect(git(join(s.parent, 'project'), 'rev-parse', 'HEAD')).toBe(head)
    expect(markers(s)).toEqual([])
  })

  it('in a sandbox it outlives the old daemon, which still removes the folder of its own clone', async () => {
    const s = setup()
    const { bare, head } = bareRepository()
    let tries = 0
    const spawnClone: CloneSpawn = async (...args) => {
      const ended = await spawnCloneChild(...args)
      if (++tries > 1) return ended
      rmSync(join(s.parent, 'project'), { recursive: true, force: true })
      return { ...ended, code: 128 }
    }
    const kind = repoCloneCommand({ stateDir: () => s.state, spawnClone, againMs: 0 })
    const body = { ...named(s, { originUrl: bare }), sandbox: true as const }
    const outcome = await checkOf(kind)(body, context())
    expect(outcome).toMatchObject({ state: 'succeeded' })
    expect(tries).toBe(2)
    expect(git(join(s.parent, 'project'), 'rev-parse', 'HEAD')).toBe(head)
  })

  it('in a sandbox a clone that never finished makes way, a repository in use does not', async () => {
    const s = setup()
    const { bare } = bareRepository()
    const kind = repoCloneCommand({ stateDir: () => s.state, homeDir: () => s.parent })
    const body = {
      machineId: 'machine-1',
      repository: { originUrl: bare },
      destination: { managed: { name: 'project', suffix: 'aaaa' } },
      sandbox: true as const,
    }
    const path = join(s.parent, 'podium-repos', 'project-aaaa')
    mkdirSync(join(path, '.git', 'objects'), { recursive: true })
    expect(await kind.run(body, context())).toMatchObject({ state: 'succeeded' })
    expect(readdirSync(join(s.parent, 'podium-repos'))).toEqual(['project-aaaa'])
    // Used since: changed files keep it, whoever asks for a clone there.
    const [file = ''] = readdirSync(path).filter((name) => name !== '.git')
    writeFileSync(join(path, file), 'mine\n')
    expect(await kind.run(body, context('effect:eff_other'))).toMatchObject({ reason: 'exists' })
    expect(readFileSync(join(path, file), 'utf8')).toBe('mine\n')
  })

  // A fresh cloud disk, measured 2026-12-29: for some seconds git cannot make a file in a folder
  // that was made again under the name of one just removed, and the folder's removal is ignored.
  it('in a sandbox no clone grows under a name used before, and what it leaves blocks nothing', async () => {
    const s = setup()
    const { bare, head } = bareRepository()
    const path = join(s.parent, 'podium-repos', 'project-aaaa')
    const body = {
      machineId: 'machine-1',
      repository: { originUrl: bare },
      destination: { managed: { name: 'project', suffix: 'aaaa' } },
      sandbox: true as const,
    }
    const ctx = context()
    // The daemon before cloned into the folder itself and left it, with its marker.
    mkdirSync(join(s.state, COMMAND_MARKERS_FOLDER), { recursive: true })
    writeFileSync(
      join(s.state, COMMAND_MARKERS_FOLDER, 'effect_eff_clone_1.json'),
      JSON.stringify({ commandId: ctx.commandId, destination: path, existedBefore: false }),
    )
    mkdirSync(join(path, '.git', 'objects'), { recursive: true })
    const used = new Set([path])
    const spawnClone: CloneSpawn = async (file, args, options) => {
      const into = args.at(-1) ?? ''
      if (used.has(into)) return { code: 1, output: `${into}/.git: No such file or directory` }
      used.add(into)
      // The first try fails for its own reason and leaves an empty folder at the final name.
      if (used.size > 2) return await spawnCloneChild(file, args, options)
      mkdirSync(path, { recursive: true })
      return { code: 128, output: 'fatal: the remote end hung up unexpectedly' }
    }
    const kind = repoCloneCommand({
      stateDir: () => s.state,
      homeDir: () => s.parent,
      spawnClone,
      againMs: 0,
    })
    expect(await checkOf(kind)(body, ctx)).toMatchObject({
      state: 'succeeded',
      result: { path, head, existed: false },
    })
    expect(readdirSync(join(s.parent, 'podium-repos'))).toEqual(['project-aaaa'])
    expect(markers(s)).toEqual([])
  })

  it('in a sandbox a restart removes what grew beside the folder, and a clone that keeps failing says why', async () => {
    const s = setup()
    const { bare } = bareRepository()
    const repos = join(s.parent, 'podium-repos')
    const path = join(repos, 'project-aaaa')
    const ctx = context()
    mkdirSync(join(s.state, COMMAND_MARKERS_FOLDER), { recursive: true })
    writeFileSync(
      join(s.state, COMMAND_MARKERS_FOLDER, 'effect_eff_clone_1.json'),
      JSON.stringify({
        commandId: ctx.commandId,
        destination: path,
        growsAt: `${path}.unfinished-1`,
        existedBefore: false,
      }),
    )
    mkdirSync(join(`${path}.unfinished-1`, '.git', 'objects'), { recursive: true })
    const spawnClone = vi.fn<CloneSpawn>(async () => ({ code: 128, output: 'fatal: no route' }))
    const kind = repoCloneCommand({
      stateDir: () => s.state,
      homeDir: () => s.parent,
      spawnClone,
      againMs: 0,
    })
    const outcome = await checkOf(kind)(
      {
        machineId: 'machine-1',
        repository: { originUrl: bare },
        destination: { managed: { name: 'project', suffix: 'aaaa' } },
        sandbox: true,
      },
      ctx,
    )
    expect(outcome).toMatchObject({ reason: 'clone', result: { output: 'fatal: no route' } })
    expect(spawnClone).toHaveBeenCalledTimes(3)
    expect(readdirSync(repos)).toEqual([])
    expect(markers(s)).toEqual([])
  })

  it('a complete clone of the repository there: succeeded with its result', async () => {
    const s = setup()
    const { bare, head } = bareRepository()
    mkdirSync(s.parent, { recursive: true })
    git(s.parent, 'clone', '-q', bare, 'project')
    const kind = repoCloneCommand({ stateDir: () => s.state })
    const outcome = await checkOf(kind)(named(s, { originUrl: bare }), context())
    expect(outcome).toEqual({
      state: 'succeeded',
      result: { path: join(s.parent, 'project'), originUrl: bare, head, existed: true },
    })
  })

  it('7: a folder that was there before the command, with no marker, is never removed', async () => {
    const s = setup()
    mkdirSync(join(s.parent, 'project', '.git'), { recursive: true })
    writeFileSync(join(s.parent, 'project', 'work.txt'), 'mine\n')
    const kind = repoCloneCommand({ stateDir: () => s.state })
    const outcome = await checkOf(kind)(
      named(s, { originUrl: 'https://example.test/a/b.git' }),
      context(),
    )
    expect(outcome).toMatchObject({ state: 'failed', reason: 'exists' })
    expect(readdirSync(join(s.parent, 'project')).sort()).toEqual(['.git', 'work.txt'])
  })
})

describe('repo.clone through the runner', () => {
  function runnerWith(kind: ReturnType<typeof repoCloneCommand>) {
    const dir = temp('daemon-db')
    const reports = testReportStore(dir)
    const store = openMachineCommandStore(reports.db, reports)
    const kinds = createCommandKinds()
    kinds.register('repo.clone', kind)
    const runner = new MachineCommandRunner({
      store,
      kinds,
      databaseId: 'test-daemon',
      send: () => undefined,
      linked: () => true,
    })
    return { store, runner }
  }

  it('7: the same command delivered twice clones once', async () => {
    const s = setup()
    const { bare } = bareRepository()
    const spawnClone = vi.fn<CloneSpawn>(spawnCloneChild)
    const { store, runner } = runnerWith(repoCloneCommand({ stateDir: () => s.state, spawnClone }))
    const message: MachineCommandMessage = {
      type: 'machineCommand',
      epoch: store.position().epoch,
      seq: 1,
      after: 0,
      id: 'effect:eff_twice',
      kind: 'repo.clone',
      partition: `path:machine-1:${s.parent}/project`,
      body: named(s, { originUrl: bare }),
    }
    runner.onCommand(message)
    runner.onCommand(message)
    await runner.idle()
    runner.onCommand(message)
    await runner.idle()
    expect(spawnClone).toHaveBeenCalledTimes(1)
    expect(store.get('effect:eff_twice')).toMatchObject({ state: 'succeeded' })
  })

  it('4: two managed clones of one repository queued together: one clone, the second existed', async () => {
    const s = setup()
    const { bare } = bareRepository()
    const spawnClone = vi.fn<CloneSpawn>(spawnCloneChild)
    const { store, runner } = runnerWith(
      repoCloneCommand({ stateDir: () => s.state, homeDir: () => s.home, spawnClone }),
    )
    const body: RepoCloneCommandBody = {
      machineId: 'machine-1',
      repository: { originUrl: bare },
      destination: { managed: { name: 'project', suffix: 'a1b2c3d4' } },
    }
    const epoch = store.position().epoch
    for (const [seq, id] of [
      [1, 'effect:eff_first'],
      [2, 'effect:eff_second'],
    ] as const) {
      runner.onCommand({
        type: 'machineCommand',
        epoch,
        seq,
        after: seq - 1,
        id,
        kind: 'repo.clone',
        partition: 'clone:machine-1:repo_1',
        body,
      })
    }
    await vi.waitFor(async () => {
      await runner.idle()
      expect(store.get('effect:eff_second')?.state).toBe('succeeded')
    })
    expect(spawnClone).toHaveBeenCalledTimes(1)
    expect(store.get('effect:eff_first')?.result).toMatchObject({ existed: false })
    expect(store.get('effect:eff_second')?.result).toMatchObject({ existed: true })
  })
})
