/**
 * BRINGING AN ISSUE'S BRANCH TO ANOTHER MACHINE IS SAVED WORK (POD-8071): `branch.tips`,
 * `branch.export` and `branch.import`, each created by the end of the one before it.
 *
 * The start is rows only, so no daemon is attached: the test ends each leg as its machine would
 * (hand-over, then the reported end, in a transaction that runs the kind's end handlers), writes
 * the export's pack as the source's daemon does (`answerCommandFileWrite`), cancels, expires, or
 * reports a leg to a machine process on another store handle. What the daemons do with git is
 * `apps/daemon/src/machine-commands/branch-transfer.test.ts`.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import {
  asAgentIdentityId,
  asMachineId,
  asSessionId,
  BUILTIN_HARNESS_KINDS,
  firstAdminMemberId,
  type IssueId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { MachineCommandReportedEnd, SessionRunCommandBody } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { reportInventoryToServer } from '../../test-support/daemon-inventory'
import { settledEffects } from '../../test-support/effects'
import { reportBatchToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { firstStartRunId } from '../../test-support/session-run'
import { bindFileJobStorage } from '../files/job-storage'
import {
  announceEnded,
  answerCommandFileWrite,
  COMMAND_FILES_ROOT,
  commandEndedContext,
  commandIdOfEffect,
  createMachineCommand,
  expireDueCommands,
  getMachineCommand,
  MACHINE_COMMAND_PARTITION_BACKLOG_MAX,
  MachineCommandRefusedError,
  machineCommandKinds,
} from '../machine-commands'
import { cloneEffectId, cloneFollowUpOf } from '../repos/clone-follow-ups'
import { managedCloneFolder } from '../repos/managed-folder'
import { endStartWait, type PlannedStart } from '../sessions/clone-start'
import { SESSION_RUN_KIND } from '../sessions/run-command'
import {
  BRANCH_EXPORT_KIND,
  BRANCH_IMPORT_KIND,
  BRANCH_START_BY_MS,
  BRANCH_TIPS_KIND,
  branchExportEnded,
  branchImportEnded,
  branchPartition,
  branchTipsEnded,
  openBranchTransfer,
} from './branch-transfer'
import { branchLegId, branchLegOf, resumeTransferId, startTransferId } from './branch-transfer-ids'

const SOURCE = asMachineId('m-8071-source')
const TARGET = asMachineId('m-8071-target')
const ORIGIN = 'git@github.com:example/branch-me.git'
const SOURCE_REPO = '/src/branch-me'
const TARGET_REPO = '/tgt/branch-me'
const HOME = '/home/t'
const PARENT = 'integrate/cloud'
const SHA = (n: number) => createHash('sha1').update(String(n)).digest('hex')
const PACK = new Uint8Array([80, 65, 67, 75, 0, 0, 0, 2])

const registries: SessionRegistry[] = []
const stores: SessionStore[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
  for (const store of stores.splice(0)) await store.close()
})

interface FleetOptions {
  /** The target's checkout: none, one with the source's origin, or one at the source's path. */
  readonly target?: 'none' | 'origin' | 'same-path'
  /** The source's checkout has no origin (only its path names it). */
  readonly noOrigin?: boolean
}

async function makeRegistry(file = ':memory:', opts: FleetOptions = {}) {
  const store = await openTestStore(file)
  stores.push(store)
  const owner = await firstAdminMemberId(store)
  for (const [id, name] of [
    [SOURCE, 'src-box'],
    [TARGET, 'target'],
  ] as const) {
    await store.machines.upsertMachine({
      id,
      name,
      hostname: name,
      tokenHash: name,
      ownerUserId: owner,
      assignment: { server: false, agentExecution: true },
    })
  }
  await store.repos.addRepo(SOURCE_REPO, SOURCE, opts.noOrigin ? undefined : ORIGIN, 'BRT')
  const target = opts.target ?? 'origin'
  if (target === 'origin') await store.repos.addRepo(TARGET_REPO, TARGET, ORIGIN, 'BRT')
  if (target === 'same-path') await store.repos.addRepo(SOURCE_REPO, TARGET, undefined)
  const bucket = new MemoryBucket({ now: () => Date.now() })
  const storage = new MemoryBlobStorage(bucket)
  bindFileJobStorage(store.database, storage, { runWriter: async (run) => await run() })
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  // An issue start asks for a terminal driver: the machine's saved inventory names one.
  for (const machineId of [SOURCE, TARGET]) {
    await reportInventoryToServer(reg, machineId, {
      os: 'linux',
      arch: 'x64',
      homePath: HOME,
      agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
        kind,
        installed: true,
        login: { state: 'in' as const },
      })),
      tools: [],
      runtimeDrivers: [{ harness: 'claude-code', id: 'claude-pty', family: 'terminal' }],
    })
  }
  const sourceRepo = (await store.repos.listRepos(SOURCE))[0]!
  return { reg, store, owner, bucket, storage, sourceRepo }
}

type Reg = Awaited<ReturnType<typeof makeRegistry>>

/** An issue filed against the source's checkout, pinned to `machineId`, never started. */
async function newIssue(r: Reg, machineId: MachineId = TARGET): Promise<IssueId> {
  const issue = await r.reg.services.issues.crud.create(
    r.reg.services.issues.reports.store.serverWriter,
    {
      repoPath: SOURCE_REPO,
      title: 'Planned',
      startNow: false,
      stage: 'proposed',
      parentBranch: PARENT,
      machineId,
    },
  )
  return issue.id
}

/** Start the issue: rows only, the session's launch record run (POD-8400). */
async function start(r: Reg, id: IssueId): Promise<SessionId> {
  const started = await r.reg.services.issues.gitWorkflow.start(id)
  await settledEffects(r.store, r.reg.live.effects?.runner)
  return asSessionId(String((started as { agentId?: string }).agentId))
}

const row = async (r: Reg, sessionId: SessionId) => await r.store.sessions.getSession(sessionId)
const waitsOn = async (r: Reg, sessionId: SessionId) =>
  (await row(r, sessionId))?.startWaitsOn ?? null
const planOf = async (r: Reg, sessionId: SessionId) =>
  JSON.parse((await row(r, sessionId))?.startRunJson ?? '{}') as PlannedStart
const legs = async (store: SessionStore) =>
  (
    await Promise.all(
      [SOURCE, TARGET].flatMap((machine) =>
        [BRANCH_TIPS_KIND, BRANCH_EXPORT_KIND, BRANCH_IMPORT_KIND].map(
          async (kind) => await store.machineCommands.openOfKind(machine, kind),
        ),
      ),
    )
  ).flat()
const runOf = async (store: SessionStore, sessionId: SessionId) =>
  await store.machineCommands.newestOfKindInPartition(`session:${sessionId}`, SESSION_RUN_KIND)
const runBody = async (store: SessionStore, sessionId: SessionId) =>
  (await getMachineCommand(store, (await runOf(store, sessionId))!.id))?.body as
    | SessionRunCommandBody
    | undefined

const rootDb = (store: SessionStore) =>
  store.database.queries.rootDb as unknown as { all(q: unknown): Promise<unknown[]> }
/** Every `machine_command_files` row (acceptance 9). */
async function fileRowCount(store: SessionStore): Promise<number> {
  const [first] = (await rootDb(store).all(
    sql.raw('SELECT count(*) AS n FROM machine_command_files'),
  )) as { n: number | string }[]
  return Number(first?.n ?? 0)
}
const objectKeys = (r: Reg) =>
  r.bucket
    .names()
    .map((name) => name.slice(name.indexOf('/') + 1))
    .filter((key) => key.startsWith(`${COMMAND_FILES_ROOT}/`))
const objectsGone = async (r: Reg) =>
  await vi.waitFor(() => expect(objectKeys(r)).toEqual([]), { timeout: 5000, interval: 20 })

/** Hand a leg over as the machine process would, without a daemon to take it. */
async function handOver(store: SessionStore, id: string, now = Date.now()): Promise<void> {
  await store.transact(async () => {
    const command = await store.machineCommands.get(id)
    if (!command) throw new Error(`no machine command ${id}`)
    if (command.sentAt !== null) return
    await store.machineCommands.handOver({
      id,
      afterSeq: command.seq - 1,
      epoch: 1,
      bodyJson: command.bodyJson ?? 'null',
      now,
    })
  })
}

interface Ending {
  readonly state: MachineCommandReportedEnd
  readonly reason?: string
  readonly result?: unknown
}

/** End a leg as its machine reports it, in one transaction with its end handlers. */
async function endLeg(store: SessionStore, id: string, ending: Ending): Promise<void> {
  await handOver(store, id)
  await store.transact(async () => {
    const command = await store.machineCommands.get(id)
    if (!command) throw new Error(`no machine command ${id}`)
    const ended = await store.machineCommands.endReported(id, command.machineId, {
      state: ending.state,
      reason: ending.reason ?? null,
      resultJson: ending.result === undefined ? null : JSON.stringify(ending.result),
      now: Date.now(),
    })
    if (!ended) throw new Error(`machine command ${id} could not be ended`)
    await announceEnded(commandEndedContext(store), [ended])
  })
}

/** The source's daemon writes the pack as the export's command file. */
async function writePack(r: Reg, exportId: string): Promise<void> {
  await handOver(r.store, exportId)
  const written = await answerCommandFileWrite(
    { store: r.store, files: r.storage.forWorkspace(r.store.workspaceId) },
    SOURCE,
    {
      type: 'machineCommandFileWrite',
      requestId: `w-${exportId}`,
      commandId: exportId,
      name: 'bundle',
      generation: 1,
      restart: true,
      part: 0,
      dataBase64: Buffer.from(PACK).toString('base64'),
      partSha256: createHash('sha256').update(PACK).digest('hex'),
      last: true,
      fileSize: PACK.length,
    },
  )
  expect(written).toMatchObject({ ok: true })
}

const TIP = SHA(2)
const BASE = SHA(1)

/** The transfer's id, from the tips leg the row waits on. */
async function transferOf(r: Reg, sessionId: SessionId): Promise<string> {
  const leg = branchLegOf((await waitsOn(r, sessionId)) ?? '')
  if (!leg) throw new Error('the session waits on no branch leg')
  return leg.transferId
}

/** Through the export's success with the pack written: the row waits on the import. */
async function throughExport(r: Reg, sessionId: SessionId): Promise<string> {
  const tid = await transferOf(r, sessionId)
  await endLeg(r.store, branchLegId.tips(tid, 1), { state: 'succeeded', result: { have: [BASE] } })
  await writePack(r, branchLegId.export(tid, 1))
  await endLeg(r.store, branchLegId.export(tid, 1), {
    state: 'succeeded',
    result: { tip: TIP, empty: false, sizeBytes: PACK.length },
  })
  return tid
}

describe('1: an issue started on a machine without its branch', () => {
  it('runs tips, export and import, then the planned run from the commit id; no file is left', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const sessionId = await start(r, id)
    // Rows only: the session waits on the first leg, and no run exists yet.
    const [tips, ...others] = await legs(r.store)
    expect(others).toEqual([])
    const tid = startTransferId(sessionId, Number(tips!.id.match(/:s(\d+):/)?.[1]))
    expect(tips).toMatchObject({
      id: branchLegId.tips(tid, 1),
      partition: branchPartition(TARGET, TARGET_REPO),
    })
    expect((await getMachineCommand(r.store, tips!.id))?.machineId).toBe(TARGET)
    expect(JSON.parse(tips!.bodyJson ?? '{}')).toMatchObject({
      round: 1,
      repoPath: TARGET_REPO,
      candidates: [
        `refs/heads/${PARENT}`,
        'refs/heads/issue/1-planned',
        `refs/remotes/origin/${PARENT}`,
        'refs/remotes/origin/issue/1-planned',
        'refs/remotes/origin/HEAD',
      ],
      transfer: {
        for: 'start',
        sessionId,
        issueId: id,
        sourceMachineId: SOURCE,
        sourceRepoPath: SOURCE_REPO,
        targetMachineId: TARGET,
        targetRepoPath: TARGET_REPO,
        commit: `refs/heads/${PARENT}`,
      },
    })
    const stored = await r.store.machineCommands.get(tips!.id)
    expect(stored?.onBehalfOf).toBe(r.owner)
    expect(stored?.startBy).toBeGreaterThan(Date.now() + BRANCH_START_BY_MS - 10_000)
    expect(await row(r, sessionId)).toMatchObject({ status: 'starting', startWaitsOn: tips!.id })
    expect(await runOf(r.store, sessionId)).toBeUndefined()

    // The target answers what it has: the export of round 1 on the source, from that basis.
    await endLeg(r.store, tips!.id, { state: 'succeeded', result: { have: [BASE] } })
    const exportId = branchLegId.export(tid, 1)
    expect(await waitsOn(r, sessionId)).toBe(exportId)
    expect(await getMachineCommand(r.store, exportId)).toMatchObject({
      machineId: SOURCE,
      partition: branchPartition(SOURCE, SOURCE_REPO),
      body: {
        round: 1,
        repoPath: SOURCE_REPO,
        commit: `refs/heads/${PARENT}`,
        basis: [BASE],
      },
    })

    // The pack: the import follows on the target and reads the same object.
    await writePack(r, exportId)
    await endLeg(r.store, exportId, {
      state: 'succeeded',
      result: { tip: TIP, empty: false, sizeBytes: PACK.length },
    })
    const importId = branchLegId.import(tid)
    expect(await waitsOn(r, sessionId)).toBe(importId)
    expect(await getMachineCommand(r.store, importId)).toMatchObject({
      machineId: TARGET,
      body: { repoPath: TARGET_REPO, tip: TIP },
    })
    const [fromExport, toImport] = await Promise.all([
      r.store.machineCommandFiles.get(exportId, 'bundle'),
      r.store.machineCommandFiles.get(importId, 'bundle'),
    ])
    expect(toImport?.storageKey).toBe(fromExport?.storageKey)

    // The import's end: the planned run, its work folder made from the commit id.
    await endLeg(r.store, importId, { state: 'succeeded', result: { tip: TIP } })
    expect(await waitsOn(r, sessionId)).toBeNull()
    expect((await row(r, sessionId))?.startRunJson ?? null).toBeNull()
    expect((await runOf(r.store, sessionId))?.id).toBe(firstStartRunId(sessionId))
    const body = await runBody(r.store, sessionId)
    expect(body?.wish.afterTransfer).toBe(true)
    expect(body?.wish.firstStart?.workFolder).toMatchObject({
      repoPath: TARGET_REPO,
      create: { startPoint: TIP },
    })
    // 9: no file row remains, and the objects go after the commit.
    expect(await fileRowCount(r.store)).toBe(0)
    await objectsGone(r)
  })
})

describe('2: the target has no repository', () => {
  it('clones it first; the clone’s end creates the tips at the cloned path', async () => {
    const r = await makeRegistry(':memory:', { target: 'none' })
    const id = await newIssue(r)
    const sessionId = await start(r, id)
    const [clone, ...otherClones] = await r.store.machineCommands.openOfKind(TARGET, 'repo.clone')
    expect(otherClones).toEqual([])
    // The clone's id names this transfer: its run is the start's revision.
    const followUp = cloneFollowUpOf(clone!.id)
    expect(followUp).toMatchObject({ kind: 'branch', sessionId })
    const revision = followUp?.kind === 'branch' ? followUp.run : -1
    expect(clone?.id).toBe(
      commandIdOfEffect(cloneEffectId({ kind: 'branch', sessionId, run: revision })),
    )
    expect(await waitsOn(r, sessionId)).toBe(clone?.id)
    expect(await legs(r.store)).toEqual([])
    const folder = `${HOME}/podium-repos/${(() => {
      const f = managedCloneFolder({ originUrl: ORIGIN, repoId: r.sourceRepo.repoId as string })
      return `${f.name}-${f.suffix}`
    })()}`
    await endLeg(r.store, clone!.id, {
      state: 'succeeded',
      result: { path: folder, originUrl: ORIGIN, head: SHA(9), existed: false },
    })
    const tid = startTransferId(sessionId, revision)
    expect(await waitsOn(r, sessionId)).toBe(branchLegId.tips(tid, 1))
    expect(await getMachineCommand(r.store, branchLegId.tips(tid, 1))).toMatchObject({
      machineId: TARGET,
      partition: branchPartition(TARGET, folder),
      body: { round: 1, repoPath: folder, transfer: { targetRepoPath: folder } },
    })
    // The planned run and the issue moved to the cloned path.
    const plan = await planOf(r, sessionId)
    expect(plan.run.wish.firstStart?.workFolder?.repoPath).toBe(folder)
    expect((await r.store.issues.getIssue(id))?.repoPath).toBe(folder)
  })

  it('a clone that fails ends the start with the clone’s reason; no leg is created', async () => {
    const r = await makeRegistry(':memory:', { target: 'none' })
    const sessionId = await start(r, await newIssue(r))
    const [clone] = await r.store.machineCommands.openOfKind(TARGET, 'repo.clone')
    await endLeg(r.store, clone!.id, { state: 'failed', reason: 'clone' })
    const ended = await row(r, sessionId)
    expect(ended?.status).toBe('exited')
    expect(ended?.spawnFailure).toMatch(
      /^Couldn't start: the branch could not be sent to target \(/u,
    )
    expect(await legs(r.store)).toEqual([])
  })
})

describe('3: a start on the machine that has the checkout', () => {
  it('creates no branch command: the run at once', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r, SOURCE))
    expect(await legs(r.store)).toEqual([])
    expect(await waitsOn(r, sessionId)).toBeNull()
    expect((await runOf(r.store, sessionId))?.id).toBe(firstStartRunId(sessionId))
    expect((await runBody(r.store, sessionId))?.wish.afterTransfer).toBeUndefined()
  })
})

describe('4: the target already has the commit', () => {
  it('the export answers empty with no file: no import, the run at once', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r))
    const tid = await transferOf(r, sessionId)
    await endLeg(r.store, branchLegId.tips(tid, 1), { state: 'succeeded', result: { have: [TIP] } })
    await endLeg(r.store, branchLegId.export(tid, 1), {
      state: 'succeeded',
      result: { tip: TIP, empty: true },
    })
    expect(await r.store.machineCommands.get(branchLegId.import(tid))).toBeUndefined()
    expect((await runBody(r.store, sessionId))?.wish.firstStart?.workFolder?.create).toEqual({
      startPoint: TIP,
    })
    expect(await fileRowCount(r.store)).toBe(0)
  })
})

describe('5a: no common base in round 1', () => {
  it('round 2 asks the target about the source’s tips and exports from what it has', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r))
    const tid = await transferOf(r, sessionId)
    await endLeg(r.store, branchLegId.tips(tid, 1), { state: 'succeeded', result: { have: [] } })
    await endLeg(r.store, branchLegId.export(tid, 1), {
      state: 'failed',
      reason: 'no-common-base',
      result: { tips: [SHA(5), SHA(6)] },
    })
    const tips2 = branchLegId.tips(tid, 2)
    expect(await waitsOn(r, sessionId)).toBe(tips2)
    expect((await getMachineCommand(r.store, tips2))?.body).toMatchObject({
      round: 2,
      ask: [SHA(5), SHA(6)],
    })
    await endLeg(r.store, tips2, { state: 'succeeded', result: { have: [SHA(6)] } })
    const export2 = branchLegId.export(tid, 2)
    expect((await getMachineCommand(r.store, export2))?.body).toMatchObject({
      round: 2,
      basis: [SHA(6)],
    })
    // Round 2 without a common base is the end: the failure names it.
    await endLeg(r.store, export2, { state: 'failed', reason: 'no-common-base' })
    expect((await row(r, sessionId))?.spawnFailure).toBe(
      "Couldn't start: the branch could not be sent to target (no-common-base)",
    )
  })
})

describe('5: a resume that fails missing-branch on a machine that is not the issue’s home', () => {
  async function resumeSetup() {
    const r = await makeRegistry()
    // The issue lives on the source, with its branch there.
    const id = await newIssue(r, SOURCE)
    const sessionId = asSessionId('s-8071-resume')
    await seedStartingRow(r.store, r.owner, sessionId, null)
    const runId = firstStartRunId(sessionId)
    const body = firstStartBody(sessionId, r.owner, {
      issueId: id,
      repoPath: TARGET_REPO,
      path: `${TARGET_REPO}/.worktrees/issue-1-planned`,
      branch: 'issue/1-planned',
    })
    await createMachineCommand(r.store, {
      id: runId,
      machineId: TARGET,
      kind: SESSION_RUN_KIND,
      partition: `session:${sessionId}`,
      body,
      onBehalfOf: r.owner,
    })
    return { r, id, sessionId, runId }
  }
  const missingBranch = {
    state: 'failed' as const,
    reason: 'work-folder',
    result: {
      step: 'work-folder',
      reason: 'missing-branch',
      detail: { branch: 'issue/1-planned', commit: TIP },
    },
  }

  it('one transfer, then one second run; its own missing-branch is final', async () => {
    const { r, id, sessionId, runId } = await resumeSetup()
    const seq = (await r.store.machineCommands.get(runId))!.seq
    await endLeg(r.store, runId, missingBranch)
    const tid = resumeTransferId(sessionId, seq)
    expect(await row(r, sessionId)).toMatchObject({
      status: 'starting',
      startWaitsOn: branchLegId.tips(tid, 1),
    })
    expect((await getMachineCommand(r.store, branchLegId.tips(tid, 1)))?.body).toMatchObject({
      repoPath: TARGET_REPO,
      candidates: [
        TIP,
        `refs/heads/${PARENT}`,
        'refs/heads/issue/1-planned',
        `refs/remotes/origin/${PARENT}`,
        'refs/remotes/origin/issue/1-planned',
        'refs/remotes/origin/HEAD',
      ],
      transfer: {
        for: 'resume',
        issueId: id,
        sourceMachineId: SOURCE,
        sourceRepoPath: SOURCE_REPO,
        commit: TIP,
        retryOf: runId,
      },
    })
    await endLeg(r.store, branchLegId.tips(tid, 1), { state: 'succeeded', result: { have: [TIP] } })
    await endLeg(r.store, branchLegId.export(tid, 1), {
      state: 'succeeded',
      result: { tip: TIP, empty: true },
    })
    const second = `session-run:${sessionId}:transfer:${tid}`
    const run = await getMachineCommand(r.store, second)
    expect(run?.state).toBe('waiting')
    expect((run?.body as SessionRunCommandBody).wish).toMatchObject({
      afterTransfer: true,
      firstStart: { workFolder: { create: { startPoint: TIP } } },
    })
    expect((run?.body as SessionRunCommandBody).wish.issueWorktree).toBeUndefined()
    // The second run fails the same way: final.
    await endLeg(r.store, second, missingBranch)
    const ended = await row(r, sessionId)
    expect(ended?.status).toBe('exited')
    expect(ended?.startWaitsOn ?? null).toBeNull()
    expect(await legs(r.store)).toEqual([])
  })

  it('a later resume (another run) gets new ids', () => {
    const sessionId = asSessionId('s-8071-again')
    expect(resumeTransferId(sessionId, 7)).not.toBe(resumeTransferId(sessionId, 9))
    expect(branchLegId.tips(resumeTransferId(sessionId, 7), 1)).not.toBe(
      branchLegId.tips(resumeTransferId(sessionId, 9), 1),
    )
    expect(branchLegOf(branchLegId.import(startTransferId(sessionId, 3)))).toEqual({
      transferId: startTransferId(sessionId, 3),
      leg: 'import',
      round: 1,
    })
    expect(branchLegOf('session-run:s:first-start')).toBeUndefined()
  })
})

describe('6: a server restart between the legs', () => {
  it('a new process applies the next end and goes on', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'branch-transfer-restart-')), 'podium.db')
    const r = await makeRegistry(file)
    const sessionId = await start(r, await newIssue(r))
    const tid = await transferOf(r, sessionId)
    await r.reg.dispose()
    registries.splice(registries.indexOf(r.reg), 1)
    const restarted = await SessionRegistry.create(r.store, undefined, { instanceId: 'default' })
    registries.push(restarted)
    await endLeg(r.store, branchLegId.tips(tid, 1), { state: 'succeeded', result: { have: [TIP] } })
    await endLeg(r.store, branchLegId.export(tid, 1), {
      state: 'succeeded',
      result: { tip: TIP, empty: true },
    })
    expect((await runOf(r.store, sessionId))?.state).toBe('waiting')
  })
})

describe('7, C: the time limits, before and after the hand-over', () => {
  it('waits for a machine that is off (POD-9621), and expires only after the limit: the start fails, the issue is put back', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const sessionId = await start(r, id)
    const tid = await transferOf(r, sessionId)
    const pending = (await r.store.issues.getIssue(id))?.worktreePendingSince
    expect(pending).toEqual(expect.any(String))
    // A day later nothing has expired.
    await r.store.transact(
      async () =>
        await expireDueCommands(r.store, 100, { now: () => Date.now() + 24 * 60 * 60_000 }),
    )
    expect(await waitsOn(r, sessionId)).toBe(branchLegId.tips(tid, 1))
    await r.store.transact(
      async () =>
        await expireDueCommands(r.store, 100, {
          now: () => Date.now() + BRANCH_START_BY_MS + 1_000,
        }),
    )
    expect(await row(r, sessionId)).toMatchObject({
      status: 'exited',
      spawnFailure:
        "Couldn't start: the branch could not be sent to target (target did not connect in time)",
    })
    expect((await row(r, sessionId))?.startWaitsOn ?? null).toBeNull()
    const issue = await r.store.issues.getIssue(id)
    expect(issue?.worktreePendingSince ?? null).toBeNull()
    expect(await fileRowCount(r.store)).toBe(0)
  })

  it('a handed-over leg does not expire; its daemon’s own limit ends it timed-out', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r))
    const tid = await transferOf(r, sessionId)
    await endLeg(r.store, branchLegId.tips(tid, 1), {
      state: 'succeeded',
      result: { have: [BASE] },
    })
    const exportId = branchLegId.export(tid, 1)
    await handOver(r.store, exportId)
    await r.store.transact(
      async () =>
        await expireDueCommands(r.store, 100, {
          now: () => Date.now() + BRANCH_START_BY_MS + 60_000,
        }),
    )
    expect(await waitsOn(r, sessionId)).toBe(exportId)
    await writePack(r, exportId)
    await endLeg(r.store, exportId, { state: 'failed', reason: 'timed-out' })
    expect((await row(r, sessionId))?.spawnFailure).toBe(
      "Couldn't start: the branch could not be sent to target (timed-out)",
    )
    expect(await fileRowCount(r.store)).toBe(0)
    await objectsGone(r)
  })

  it('a stop while a leg is handed over cancels it; its end deletes the pack', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r))
    const tid = await throughExport(r, sessionId)
    const importId = branchLegId.import(tid)
    await handOver(r.store, importId)
    expect(
      await r.store.transact(
        async () => await endStartWait(r.store, fixtureWriteScope(), sessionId),
      ),
    ).toBe(true)
    expect((await getMachineCommand(r.store, importId))?.cancelRequested).toBe(true)
    expect(await row(r, sessionId)).toMatchObject({ status: 'exited', stopReason: 'self' })
    await endLeg(r.store, importId, { state: 'cancelled', reason: 'cancel-requested' })
    expect(await fileRowCount(r.store)).toBe(0)
    await objectsGone(r)
    expect(await runOf(r.store, sessionId)).toBeUndefined()
  })
})

describe('8: a delete during the transfer', () => {
  it('a waiting leg is cancelled at once: nothing is written, nothing throws', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r))
    const tid = await transferOf(r, sessionId)
    await r.reg.live.sessions.killSession(r.reg.live.sessions.serverWriter, { sessionId })
    expect((await getMachineCommand(r.store, branchLegId.tips(tid, 1)))?.state).toBe('cancelled')
    expect(await r.store.machineCommands.get(branchLegId.export(tid, 1))).toBeUndefined()
    expect(await runOf(r.store, sessionId)).toBeUndefined()
  })

  it('a late export after the delete: no import, the pack is deleted', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r))
    const tid = await transferOf(r, sessionId)
    await endLeg(r.store, branchLegId.tips(tid, 1), {
      state: 'succeeded',
      result: { have: [BASE] },
    })
    const exportId = branchLegId.export(tid, 1)
    await writePack(r, exportId)
    await r.reg.live.sessions.killSession(r.reg.live.sessions.serverWriter, { sessionId })
    expect((await getMachineCommand(r.store, exportId))?.cancelRequested).toBe(true)
    await endLeg(r.store, exportId, {
      state: 'succeeded',
      result: { tip: TIP, empty: false, sizeBytes: PACK.length },
    })
    expect(await r.store.machineCommands.get(branchLegId.import(tid))).toBeUndefined()
    expect(await fileRowCount(r.store)).toBe(0)
    await objectsGone(r)
  })
})

describe('10: a source with no origin', () => {
  it('transfers to a target that has the repository registered by path', async () => {
    const r = await makeRegistry(':memory:', { target: 'same-path', noOrigin: true })
    const sessionId = await start(r, await newIssue(r))
    const tid = await transferOf(r, sessionId)
    expect(await getMachineCommand(r.store, branchLegId.tips(tid, 1))).toMatchObject({
      machineId: TARGET,
      body: { repoPath: SOURCE_REPO },
    })
    await throughExport(r, sessionId)
    await endLeg(r.store, branchLegId.import(tid), { state: 'succeeded', result: { tip: TIP } })
    expect((await runOf(r.store, sessionId))?.id).toBe(firstStartRunId(sessionId))
  })
})

describe('B: every end of every leg is a value', () => {
  it('the row missing: each end handler writes nothing and throws nothing; the pack goes', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r))
    const tid = await throughExport(r, sessionId)
    // The row gone: the deleted session's tombstone.
    await r.reg.live.sessions.killSession(r.reg.live.sessions.serverWriter, { sessionId })
    const ctx = commandEndedContext(r.store)
    for (const [id, handler] of [
      [branchLegId.tips(tid, 1), branchTipsEnded],
      [branchLegId.export(tid, 1), branchExportEnded],
      [branchLegId.import(tid), branchImportEnded],
    ] as const) {
      const view = (await getMachineCommand(r.store, id))!
      await r.store.transact(async () => await handler({ ...view, state: 'succeeded' }, ctx))
    }
    expect(await fileRowCount(r.store)).toBe(0)
    expect(await runOf(r.store, sessionId)).toBeUndefined()
  })

  it('the same end twice in one transaction: one next leg, and its pack stays', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r))
    const tid = await transferOf(r, sessionId)
    const ctx = commandEndedContext(r.store)
    const tips = (await getMachineCommand(r.store, branchLegId.tips(tid, 1)))!
    const endedTips = { ...tips, state: 'succeeded' as const, result: { have: [BASE] } }
    await r.store.transact(async () => {
      await branchTipsEnded(endedTips, ctx)
      await branchTipsEnded(endedTips, ctx)
    })
    const exportId = branchLegId.export(tid, 1)
    expect(await waitsOn(r, sessionId)).toBe(exportId)
    expect((await getMachineCommand(r.store, exportId))?.state).toBe('waiting')
    await writePack(r, exportId)
    const exported = (await getMachineCommand(r.store, exportId))!
    const endedExport = {
      ...exported,
      state: 'succeeded' as const,
      result: { tip: TIP, empty: false, sizeBytes: PACK.length },
    }
    await r.store.transact(async () => {
      await branchExportEnded(endedExport, ctx)
      await branchExportEnded(endedExport, ctx)
    })
    const importId = branchLegId.import(tid)
    expect(await waitsOn(r, sessionId)).toBe(importId)
    expect(await r.store.machineCommandFiles.get(importId, 'bundle')).toBeDefined()
  })

  it('the next leg refused for a full partition: the start failure names it', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r))
    const tid = await transferOf(r, sessionId)
    for (let i = 0; i < MACHINE_COMMAND_PARTITION_BACKLOG_MAX; i++) {
      const filled = await createMachineCommand(r.store, {
        id: `filler-${i}`,
        machineId: SOURCE,
        kind: BRANCH_TIPS_KIND,
        partition: branchPartition(SOURCE, SOURCE_REPO),
        body: {
          round: 1,
          repoPath: SOURCE_REPO,
          candidates: ['main'],
          transfer: {
            id: `filler-${i}`,
            for: 'start',
            sessionId: 's-filler',
            issueId: 'i-filler',
            sourceMachineId: TARGET,
            sourceRepoPath: TARGET_REPO,
            targetMachineId: SOURCE,
            commit: 'main',
            candidates: ['main'],
          },
        },
      }).catch((error: unknown) => {
        if (error instanceof MachineCommandRefusedError) return undefined
        throw error
      })
      if (filled === undefined) break
    }
    await endLeg(r.store, branchLegId.tips(tid, 1), {
      state: 'succeeded',
      result: { have: [BASE] },
    })
    const ended = await row(r, sessionId)
    expect(ended?.status).toBe('exited')
    expect(ended?.spawnFailure).toMatch(
      /^Couldn't start: the branch could not be sent to target \(16 commands already wait/u,
    )
    expect(await r.store.machineCommands.get(branchLegId.export(tid, 1))).toBeUndefined()
  })

  it('the next leg refused for a revoked machine: the start fails, nothing throws', async () => {
    const r = await makeRegistry()
    const sessionId = await start(r, await newIssue(r))
    const tid = await transferOf(r, sessionId)
    await r.store.machines.revokeMachine(SOURCE)
    await endLeg(r.store, branchLegId.tips(tid, 1), {
      state: 'succeeded',
      result: { have: [BASE] },
    })
    const ended = await row(r, sessionId)
    expect(ended?.status).toBe('exited')
    expect(ended?.spawnFailure).toMatch(
      /^Couldn't start: the branch could not be sent to target \(.+\)$/u,
    )
  })

  it("the background worker's expiry job ends a leg in a worker composition", async () => {
    const worker = await openTestStore(':memory:')
    stores.push(worker)
    const owner = await seedMachines(worker)
    await testRecordWritingStores(worker.database, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    }).store(worker.workspaceId)
    const sessionId = asSessionId('s-8071-expiring')
    const T = Date.now()
    const opened = await worker.transact(
      async () =>
        await openBranchTransfer(worker, {
          facts: factsFor(sessionId, { startByMs: 1_000 }),
          onBehalfOf: owner,
          run: 1,
        }),
    )
    if (!('waitsOn' in opened)) throw new Error('refused')
    await seedStartingRow(worker, owner, sessionId, opened.waitsOn, factsFor(sessionId))
    await worker.transact(async () => await expireDueCommands(worker, 10, { now: () => T + 5_000 }))
    const ended = await worker.sessions.getSession(sessionId)
    expect(ended?.status).toBe('exited')
    expect(ended?.spawnFailure).toMatch(/could not be sent to target \(target did not connect/u)
  })
})

describe('A: asked in an api process, applied in the machine process', () => {
  it('the api composition creates the first leg; the machine process applies its report', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'branch-transfer-two-processes-')), 'podium.db')
    // THE API PROCESS: a ledger only (no registry, no session object, no machine link).
    const api = await openTestStore(file)
    stores.push(api)
    const owner = await seedMachines(api)
    await testRecordWritingStores(api.database, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    }).store(api.workspaceId)
    const sessionId = asSessionId('s-8071-two-processes')
    const asked = await api.transact(async () => {
      const opened = await openBranchTransfer(api, {
        facts: factsFor(sessionId),
        onBehalfOf: owner,
        run: 1,
      })
      if (!('waitsOn' in opened)) throw new Error('refused')
      await seedStartingRow(api, owner, sessionId, opened.waitsOn, factsFor(sessionId))
      return opened.waitsOn
    })
    expect(asked).toBe(branchLegId.tips(factsFor(sessionId).id, 1))

    // THE MACHINE PROCESS: its own store handle and its live composition.
    const machineStore = await openTestStore(file)
    stores.push(machineStore)
    const machine = await SessionRegistry.create(machineStore, undefined, { instanceId: 'default' })
    registries.push(machine)
    const { epoch } = await machineStore.machineCommands.heads(TARGET, Date.now())
    await machineStore.transact(async () => {
      const command = await machineStore.machineCommands.get(asked)
      await machineStore.machineCommands.handOver({
        id: asked,
        afterSeq: (command?.seq ?? 1) - 1,
        epoch,
        bodyJson: command?.bodyJson ?? 'null',
        now: Date.now(),
      })
    })
    await reportBatchToServer(machine, TARGET, [
      { kind: 'machineCommandStarted', body: { epoch, id: asked } },
    ])
    await reportBatchToServer(machine, TARGET, [
      {
        kind: 'machineCommandResult',
        body: { epoch, id: asked, state: 'succeeded', result: { have: [BASE] } },
      },
    ])
    expect(await machine.machineReports.parked()).toEqual([])
    const exportId = branchLegId.export(factsFor(sessionId).id, 1)
    expect((await getMachineCommand(api, exportId))?.state).toBe('waiting')
    expect(
      await api.transact(async () => (await api.sessions.getSession(sessionId))?.startWaitsOn),
    ).toBe(exportId)
  })

  it('every role defines the three kinds with their end handlers', () => {
    // An agent's own branch hears the export and the import, too (`cloud/agent-branches.ts`).
    for (const [kind, handlers] of [
      [BRANCH_TIPS_KIND, 1],
      [BRANCH_EXPORT_KIND, 2],
      [BRANCH_IMPORT_KIND, 2],
    ] as const) {
      expect(machineCommandKinds.endedHandlers(kind)).toHaveLength(handlers)
    }
  })
})

// ---- seeding for the role tests ----------------------------------------------------------------

async function seedMachines(store: SessionStore): Promise<UserId> {
  const owner = await firstAdminMemberId(store)
  for (const [id, name] of [
    [SOURCE, 'src-box'],
    [TARGET, 'target'],
  ] as const) {
    await store.machines.upsertMachine({
      id,
      name,
      hostname: name,
      tokenHash: name,
      ownerUserId: owner,
      assignment: { server: false, agentExecution: true },
    })
  }
  return owner
}

function factsFor(sessionId: SessionId, extra: { startByMs?: number } = {}) {
  return {
    id: startTransferId(sessionId, 1),
    for: 'start' as const,
    sessionId,
    issueId: 'i-8071',
    sourceMachineId: SOURCE,
    sourceRepoPath: SOURCE_REPO,
    targetMachineId: TARGET,
    targetRepoPath: TARGET_REPO,
    commit: `refs/heads/${PARENT}`,
    candidates: [`refs/heads/${PARENT}`],
    ...extra,
  }
}

function firstStartBody(
  sessionId: SessionId,
  owner: UserId,
  workFolder?: { issueId: string; repoPath: string; path: string; branch: string },
): SessionRunCommandBody {
  return {
    sessionId,
    wish: {
      origin: 'first-start',
      firstStart: {
        binding: {
          principal: { kind: 'user', userId: owner },
          delegation: {
            actor: asAgentIdentityId(sessionId),
            onBehalfOf: owner,
            grantedScope: { kind: 'none' },
            parentBindingId: null,
            revision: 1,
          },
          transitionId: `spawn:${sessionId}`,
          machineAccess: 'allowed',
        },
        ...(workFolder ? { workFolder } : {}),
      },
    },
  } as SessionRunCommandBody
}

/** A session row `starting` on the target, waiting on `waitsOn` with a planned start. */
async function seedStartingRow(
  store: SessionStore,
  owner: UserId,
  sessionId: SessionId,
  waitsOn: string | null,
  transfer?: ReturnType<typeof factsFor>,
): Promise<void> {
  const plan: PlannedStart = {
    runId: firstStartRunId(sessionId),
    run: firstStartBody(sessionId, owner),
    onBehalfOf: owner,
    cwdSuffix: [],
    ...(transfer ? { transfer } : {}),
  }
  const now = new Date().toISOString()
  await store.transact(
    async () =>
      await seedSessionRow(store, fixtureWriteScope(), {
        id: sessionId,
        ownerUserId: owner,
        agentKind: 'claude-code',
        cwd: TARGET_REPO,
        title: 'branch-me',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'starting',
        exitCode: null,
        durableLabel: `label-${sessionId}`,
        createdAt: now,
        finalActivityAt: now,
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId: TARGET,
        startWaitsOn: waitsOn,
        startRunJson: waitsOn ? JSON.stringify(plan) : null,
      }),
  )
}
