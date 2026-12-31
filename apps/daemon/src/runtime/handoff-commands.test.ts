/**
 * THE LEGS OF A MOVE ON TWO MACHINES (POD-8072 build step 2), against real binding stores, real
 * repositories and real packages: the source's checkout with an issue worktree (a commit, a dirty
 * file, an untracked file, a Claude transcript) and a target that cloned `main`. The command file
 * travels through a map, as the server holds it between the export's write and the import's read.
 *
 * Each leg runs twice and answers the same; each leg runs again after a restart (a new set of
 * kinds over the same home and a reopened store); the export fails after its claim and leaves no
 * claim; the export answers `no-common-base` with the session's process never stopped.
 */
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { claudeProjectSlug } from '@podium/harness'
import { asAgentIdentityId, asMachineId, asRepoId, asSessionId, asUserId } from '@podium/model'
import {
  HANDOFF_PACKAGE_FILE,
  type HandoffAbortCommandResult,
  type HandoffExportCommandBody,
  HandoffExportCommandResult,
  HandoffExportFailure,
  type HandoffFinishCommandBody,
  type HandoffImportCommandBody,
  HandoffImportCommandResult,
  type HandoffPrepareCommandBody,
  HandoffPrepareCommandResult,
  handoffTransitionId,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { BindingStore } from '../binding-store'
import type { CommandRunContext, CommandRunOutcome } from '../machine-commands/kinds'
import { SessionBinding } from '../session-binding'
import { handoffCommandKinds } from './handoff-commands'

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'person@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'person@example.com',
}
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, encoding: 'utf8' }).trim()

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) execFileSync('rm', ['-rf', root])
})
const temp = async (name: string): Promise<string> => {
  const path = await mkdtemp(join(tmpdir(), `podium-move-${name}-`))
  roots.push(path)
  return path
}
const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  )

const MOVE = 'mov_00000000-0000-4000-8000-000000000001'
const SOURCE = asMachineId('m-source')
const TARGET = asMachineId('m-target')
const SESSION = asSessionId('sess-move')
const OWNER = asUserId('user:alice')
const RESUME = { kind: 'claude-session', value: 'claude-native-move' }
const DELEGATION = {
  actor: asAgentIdentityId(SESSION),
  onBehalfOf: OWNER,
  grantedScope: { kind: 'all' as const },
  parentBindingId: null,
  revision: 1,
}

type Files = Map<string, Uint8Array>

function context(files: Files, extra: Partial<CommandRunContext> = {}): CommandRunContext {
  return {
    commandId: 'handoff:test',
    partition: `session:${SESSION}`,
    signal: new AbortController().signal,
    repeated: false,
    progress: () => {},
    readFile: async (name) => {
      const bytes = files.get(name)
      if (!bytes) throw new Error('no-such-file')
      return bytes
    },
    readFileTo: async (name, path) => {
      const bytes = files.get(name)
      if (!bytes) throw new Error('no-such-file')
      // Like the real runner's open(path, 'w'), this does not create parent directories.
      await writeFile(path, bytes)
      return bytes.byteLength
    },
    writeFile: async (name, from) => {
      const bytes = 'path' in from ? new Uint8Array(await readFile(from.path)) : from
      files.set(name, bytes)
      return { generation: 1, digest: 'd', size: bytes.byteLength }
    },
    writtenFile: async (name) =>
      files.has(name)
        ? { generation: 1, digest: 'd', size: files.get(name)!.byteLength }
        : undefined,
    ...extra,
  } as CommandRunContext
}

const ok = <T>(outcome: CommandRunOutcome, schema: { parse(v: unknown): T }): T => {
  expect(outcome, JSON.stringify(outcome)).toMatchObject({ state: 'succeeded' })
  return schema.parse((outcome as { result?: unknown }).result)
}

/** One machine: its home, its binding store, and its kinds (made again for a restart). */
interface Machine {
  readonly id: typeof SOURCE
  readonly home: string
  readonly dir: string
  store: BindingStore
  stops: number
  stopAnswer: boolean
  kinds: ReturnType<typeof handoffCommandKinds>
}

async function machine(id: typeof SOURCE, maxBytes?: number): Promise<Machine> {
  const home = await temp(`home-${id}`)
  const dir = join(home, 'bindings')
  const store = await BindingStore.open({ dir })
  const self = { id, home, dir, store, stops: 0, stopAnswer: true } as Machine
  self.kinds = kindsOf(self, maxBytes)
  return self
}

function kindsOf(
  self: Machine,
  maxBytes?: number,
  extra: Partial<Parameters<typeof handoffCommandKinds>[0]> = {},
) {
  const binding = () => new SessionBinding(self.store)
  return handoffCommandKinds({
    machineId: self.id,
    homeDir: () => self.home,
    stopSession: async () => {
      self.stops++
      return self.stopAnswer
    },
    transition: (input) => binding().transition(input),
    readBinding: (sessionId) => binding().read(sessionId),
    adoptTransfer: (record, input) => binding().adoptTransfer(record, input),
    adoptObservations: (input) => binding().adoptObservations(input),
    targetClaimRefusal: (input) => self.store.targetClaimRefusal(input),
    supportsHarness: () => true,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    lock: { waitMs: 2000 },
    ...extra,
  })
}

/** A daemon restart: the store reopened from its folder, the kinds made anew. */
async function restart(self: Machine): Promise<void> {
  self.store = await BindingStore.open({ dir: self.dir })
  self.kinds = kindsOf(self)
}

/** The two machines with the session on the source, mid-issue. */
async function world(opts: { maxBytes?: number } = {}) {
  const origin = join(await temp('origin'), 'repo')
  await mkdir(origin)
  git(origin, 'init', '-q', '-b', 'main')
  // The snapshot commit reads the repository's identity, as an agent's checkout has one.
  git(origin, 'config', 'user.email', 'person@example.com')
  git(origin, 'config', 'user.name', 'Test')
  await writeFile(join(origin, 'tracked.txt'), 'base\n')
  git(origin, 'add', '.')
  git(origin, 'commit', '-q', '-m', 'base')
  const worktree = join(origin, '.worktrees', 'issue-7-x')
  git(origin, 'worktree', 'add', '-q', '-b', 'issue/7-x', worktree)
  await writeFile(join(worktree, 'branch.txt'), 'branch\n')
  git(worktree, 'add', '.')
  git(worktree, 'commit', '-q', '-m', 'branch')
  await writeFile(join(worktree, 'tracked.txt'), 'dirty survives\n')
  await writeFile(join(worktree, 'untracked.txt'), 'untracked survives\n')
  const target = join(await temp('target'), 'repo')
  execFileSync(
    'git',
    ['clone', '-q', '--no-local', '--single-branch', '-b', 'main', origin, target],
    {
      env: GIT_ENV,
    },
  )
  git(target, 'config', 'user.email', 'person@example.com')
  git(target, 'config', 'user.name', 'Test')
  const source = await machine(SOURCE, opts.maxBytes)
  const targetMachine = await machine(TARGET)
  const transcript = join(
    source.home,
    '.claude',
    'projects',
    claudeProjectSlug(worktree),
    `${RESUME.value}.jsonl`,
  )
  await mkdir(dirname(transcript), { recursive: true })
  await writeFile(transcript, '{"memory":"bluebird"}\n')
  await source.store.ensureBinding({
    sessionId: SESSION,
    agentKind: 'claude-code',
    claimantMachineId: SOURCE,
    delegation: DELEGATION,
  })
  return { origin, worktree, target, source, targetMachine, files: new Map() as Files }
}

type World = Awaited<ReturnType<typeof world>>

const prepareBody = (w: World): HandoffPrepareCommandBody => ({
  moveId: MOVE,
  round: 1,
  repoPath: w.target,
  candidates: ['main', 'refs/heads/issue/7-x'],
})

const exportBody = (w: World, basis: string[]): HandoffExportCommandBody => ({
  moveId: MOVE,
  round: 1,
  sessionId: SESSION,
  cwd: w.worktree,
  agentKind: 'claude-code',
  resume: RESUME,
  branch: 'issue/7-x',
  basis,
  candidates: ['main', 'refs/heads/issue/7-x'],
  repoId: asRepoId('repo'),
  binding: {
    transitionId: handoffTransitionId(MOVE, 'source', 'claim'),
    transferId: MOVE,
    targetMachineId: TARGET,
    machineAccess: 'allowed',
    exportedBy: { actor: { kind: 'user', id: OWNER }, onBehalfOf: OWNER },
    owner: OWNER,
    delegation: DELEGATION,
    visibility: 'personal',
  },
})

const importBody = (w: World, made: HandoffExportCommandResult): HandoffImportCommandBody => ({
  moveId: MOVE,
  sessionId: SESSION,
  repoPath: w.target,
  worktreeName: made.worktreeName,
  occupiedWorktreePaths: [],
  binding: {
    transitionId: handoffTransitionId(MOVE, 'target', 'claim'),
    machineAccess: 'allowed',
    transfer: {
      ...made.binding,
      sessionId: SESSION,
      agentKind: 'claude-code',
      fromMachineId: SOURCE,
      toMachineId: TARGET,
      transferId: MOVE,
      delegation: made.binding.delegation,
      serverDelegation: DELEGATION,
    },
  },
})

const finish = (role: 'source' | 'target'): HandoffFinishCommandBody => ({
  moveId: MOVE,
  sessionId: SESSION,
  role,
  fromMachineId: SOURCE,
  toMachineId: TARGET,
})

const phaseOf = async (m: Machine) => (await m.store.read(SESSION))?.transfer

/** prepare → export → import, each run twice; the answers of the second runs. */
async function throughImport(w: World) {
  const prepare = w.targetMachine.kinds.prepare
  const have = ok(await prepare.run(prepareBody(w), context(w.files)), HandoffPrepareCommandResult)
  expect(
    ok(await prepare.run(prepareBody(w), context(w.files)), HandoffPrepareCommandResult),
  ).toEqual(have)
  expect(have.have.length).toBeGreaterThan(0)
  const body = exportBody(w, have.have)
  const made = ok(
    await w.source.kinds.export.run(body, context(w.files)),
    HandoffExportCommandResult,
  )
  const again = ok(
    await w.source.kinds.export.run(body, context(w.files)),
    HandoffExportCommandResult,
  )
  expect(again.worktreeName).toBe(made.worktreeName)
  // The process was stopped once: the second run found its own claim.
  expect(w.source.stops).toBe(1)
  expect(await phaseOf(w.source)).toMatchObject({
    transferId: MOVE,
    side: 'source',
    phase: 'claimed',
  })
  const ib = importBody(w, made)
  expect(await exists(join(w.targetMachine.home, '.podium', 'handoff'))).toBe(false)
  const landed = ok(
    await w.targetMachine.kinds.import.run(ib, context(w.files)),
    HandoffImportCommandResult,
  )
  expect(
    ok(await w.targetMachine.kinds.import.run(ib, context(w.files)), HandoffImportCommandResult),
  ).toEqual(landed)
  expect(await phaseOf(w.targetMachine)).toMatchObject({
    transferId: MOVE,
    side: 'target',
    phase: 'claimed',
  })
  return { have, made, landed, exportBody: body, importBody: ib }
}

describe('the legs of a move on two machines', () => {
  it('moves into a fresh target: each leg twice answers the same, and both claims end final', async () => {
    const w = await world()
    const { landed } = await throughImport(w)
    expect(await readFile(join(landed.cwd, 'tracked.txt'), 'utf8')).toBe('dirty survives\n')
    expect(await readFile(join(landed.cwd, 'untracked.txt'), 'utf8')).toBe('untracked survives\n')
    for (const [m, role] of [
      [w.source, 'source'],
      [w.targetMachine, 'target'],
    ] as const) {
      for (let run = 0; run < 2; run++) {
        expect(await m.kinds.commit.run(finish(role), context(w.files))).toMatchObject({
          state: 'succeeded',
        })
      }
      expect(await phaseOf(m)).toMatchObject({ transferId: MOVE, side: role, phase: 'committed' })
    }
    // A committed side refuses an abort.
    expect(await w.source.kinds.abort.run(finish('source'), context(w.files))).toMatchObject({
      state: 'failed',
      reason: 'already-committed',
    })
  })

  it('a draft with nothing of its own: no worktree is made, and an abort leaves the folder', async () => {
    const w = await world()
    git(w.origin, 'worktree', 'remove', '--force', w.worktree)
    git(w.origin, 'branch', '-D', 'issue/7-x')
    const chat = join(
      w.source.home,
      '.claude/projects',
      claudeProjectSlug(w.origin),
      `${RESUME.value}.jsonl`,
    )
    await mkdir(dirname(chat), { recursive: true })
    await writeFile(chat, '{"memory":"bluebird"}\n')
    // Its remote is what the target cloned: nothing there is unpushed.
    git(w.origin, 'update-ref', 'refs/remotes/origin/main', 'main')
    const base = { branch: 'issue/7-x', alone: true }
    // With nothing to pack, no commit in common is needed.
    const body = { ...exportBody(w, []), cwd: w.origin, base }
    const made = ok(
      await w.source.kinds.export.run(body, context(w.files)),
      HandoffExportCommandResult,
    )
    expect(made.base).toMatchObject({ work: false, files: 0 })
    const landed = ok(
      await w.targetMachine.kinds.import.run(importBody(w, made), context(w.files)),
      HandoffImportCommandResult,
    )
    expect(landed).toMatchObject({ cwd: w.target, worktreeRoot: w.target })
    const undone = await w.targetMachine.kinds.abort.run(finish('target'), context(w.files))
    expect(undone).toMatchObject({ state: 'succeeded', result: { worktreeRemoved: false } })
    expect(await readFile(join(w.target, 'tracked.txt'), 'utf8')).toBe('base\n')
  })

  it('a full disk is named by the target, before anything stops and after', async () => {
    const w = await world()
    const full = kindsOf(w.targetMachine, undefined, { freeBytes: async () => 1024 })
    expect(await full.prepare.run(prepareBody(w), context(w.files))).toEqual({
      state: 'failed',
      reason: 'disk-full',
    })
    const have = ok(
      await w.targetMachine.kinds.prepare.run(prepareBody(w), context(w.files)),
      HandoffPrepareCommandResult,
    )
    const made = ok(
      await w.source.kinds.export.run(exportBody(w, have.have), context(w.files)),
      HandoffExportCommandResult,
    )
    const noRoom = context(w.files, {
      readFileTo: async () => {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
      },
    })
    expect(await w.targetMachine.kinds.import.run(importBody(w, made), noRoom)).toMatchObject({
      state: 'failed',
      reason: 'disk-full',
    })
  })

  it('every leg after a restart: the checks answer from the claim and the saved answer', async () => {
    const w = await world()
    const { have, exportBody: eb, importBody: ib, landed } = await throughImport(w)
    await restart(w.source)
    await restart(w.targetMachine)
    // prepare repeats: what it had it still has (the import added the issue branch's commit).
    expect(
      ok(
        await w.targetMachine.kinds.prepare.run(prepareBody(w), context(w.files)),
        HandoffPrepareCommandResult,
      ).have,
    ).toEqual(expect.arrayContaining(have.have))
    // The export's check: its claim and the server's mark of the whole package.
    const check = w.source.kinds.export.onRestart
    if (typeof check !== 'object') throw new Error('export restart rule is a check')
    expect(await check.check(eb, context(w.files))).toMatchObject({ state: 'succeeded' })
    // The import's check: its claim, with the saved answer.
    const importCheck = w.targetMachine.kinds.import.onRestart
    if (typeof importCheck !== 'object') throw new Error('import restart rule is a check')
    expect(await importCheck.check(ib, context(w.files))).toEqual({
      state: 'succeeded',
      result: landed,
    })
    // commit and abort repeat.
    await restart(w.source)
    expect(await w.source.kinds.commit.run(finish('source'), context(w.files))).toMatchObject({
      state: 'succeeded',
    })
    await restart(w.source)
    expect(await w.source.kinds.commit.run(finish('source'), context(w.files))).toMatchObject({
      state: 'succeeded',
    })
    await restart(w.targetMachine)
    const aborted = await w.targetMachine.kinds.abort.run(finish('target'), context(w.files))
    expect(aborted).toMatchObject({ state: 'succeeded' })
    expect((aborted as { result: HandoffAbortCommandResult }).result.nothingClaimed).toBe(false)
    await restart(w.targetMachine)
    const twice = await w.targetMachine.kinds.abort.run(finish('target'), context(w.files))
    expect((twice as { result: HandoffAbortCommandResult }).result.nothingClaimed).toBe(true)
    expect(await exists(landed.worktreeRoot)).toBe(false)
  })

  it('an export cut by a restart before the server had the package aborts its claim', async () => {
    const w = await world()
    const have = ok(
      await w.targetMachine.kinds.prepare.run(prepareBody(w), context(w.files)),
      HandoffPrepareCommandResult,
    )
    const eb = exportBody(w, have.have)
    ok(await w.source.kinds.export.run(eb, context(w.files)), HandoffExportCommandResult)
    w.files.clear()
    await restart(w.source)
    const check = w.source.kinds.export.onRestart
    if (typeof check !== 'object') throw new Error('export restart rule is a check')
    expect(await check.check(eb, context(w.files))).toMatchObject({
      state: 'failed',
      reason: 'export-interrupted',
    })
    expect((await phaseOf(w.source))?.phase).not.toBe('claimed')
  })

  it('an import cut by a restart before its claim answers failed', async () => {
    const w = await world()
    const { importBody: ib } = await throughImport(w)
    const fresh = await machine(TARGET)
    const check = fresh.kinds.import.onRestart
    if (typeof check !== 'object') throw new Error('import restart rule is a check')
    expect(await check.check(ib, context(w.files))).toMatchObject({ state: 'failed' })
  })

  it('an export failing after its claim leaves no claim, and the abort finds none', async () => {
    const w = await world()
    const have = ok(
      await w.targetMachine.kinds.prepare.run(prepareBody(w), context(w.files)),
      HandoffPrepareCommandResult,
    )
    const failing = context(w.files, {
      writeFile: async () => {
        throw new Error('the server refused the part')
      },
    })
    expect(await w.source.kinds.export.run(exportBody(w, have.have), failing)).toMatchObject({
      state: 'failed',
      reason: 'export-failed',
    })
    expect(w.source.stops).toBe(1)
    expect((await phaseOf(w.source))?.phase).not.toBe('claimed')
    const aborted = await w.source.kinds.abort.run(finish('source'), context(w.files))
    expect((aborted as { result: HandoffAbortCommandResult }).result.nothingClaimed).toBe(true)
  })

  it('a package over the limit is package-too-large, with its claim undone', async () => {
    const w = await world({ maxBytes: 10 })
    const have = ok(
      await w.targetMachine.kinds.prepare.run(prepareBody(w), context(w.files)),
      HandoffPrepareCommandResult,
    )
    const outcome = await w.source.kinds.export.run(exportBody(w, have.have), context(w.files))
    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      state: 'failed',
      reason: 'package-too-large',
    })
    expect(
      HandoffExportFailure.parse((outcome as { result: unknown }).result).sizeBytes,
    ).toBeGreaterThan(10)
    expect((await phaseOf(w.source))?.phase).not.toBe('claimed')
    expect(w.files.has(HANDOFF_PACKAGE_FILE)).toBe(false)
  })

  it('no common base: answered with the source tips, the process never stopped', async () => {
    const w = await world()
    const outcome = await w.source.kinds.export.run(
      exportBody(w, ['0'.repeat(40)]),
      context(w.files),
    )
    expect(outcome).toMatchObject({ state: 'failed', reason: 'no-common-base' })
    const tips = HandoffExportFailure.parse((outcome as { result: unknown }).result).tips ?? []
    expect(tips).toContain(git(w.origin, 'rev-parse', 'main'))
    expect(w.source.stops).toBe(0)
    expect(await phaseOf(w.source)).toBeFalsy()
    // Round 2: the target says which of those tips it has; the export goes on with them.
    const round2 = ok(
      await w.targetMachine.kinds.prepare.run(
        { moveId: MOVE, round: 2, repoPath: w.target, ask: tips },
        context(w.files),
      ),
      HandoffPrepareCommandResult,
    )
    expect(round2.have).toContain(git(w.origin, 'rev-parse', 'main'))
  })

  it('a stop the source cannot confirm makes no claim', async () => {
    const w = await world()
    w.source.stopAnswer = false
    const have = ok(
      await w.targetMachine.kinds.prepare.run(prepareBody(w), context(w.files)),
      HandoffPrepareCommandResult,
    )
    expect(
      await w.source.kinds.export.run(exportBody(w, have.have), context(w.files)),
    ).toMatchObject({
      state: 'failed',
      reason: 'retirement-unconfirmed',
    })
    expect(await phaseOf(w.source)).toBeFalsy()
  })

  it('aborts on both sides after the import undo the claims and the made worktree', async () => {
    const w = await world()
    const { landed } = await throughImport(w)
    for (const [m, role] of [
      [w.targetMachine, 'target'],
      [w.source, 'source'],
    ] as const) {
      const first = await m.kinds.abort.run(finish(role), context(w.files))
      expect((first as { result: HandoffAbortCommandResult }).result.nothingClaimed).toBe(false)
      const second = await m.kinds.abort.run(finish(role), context(w.files))
      expect((second as { result: HandoffAbortCommandResult }).result.nothingClaimed).toBe(true)
    }
    expect(await exists(landed.worktreeRoot)).toBe(false)
    expect(await exists(w.worktree)).toBe(true)
  })
})
