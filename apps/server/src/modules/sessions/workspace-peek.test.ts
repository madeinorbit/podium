/**
 * A LOOK AT ANOTHER SESSION'S WORK FOLDER IS MACHINE COMMANDS (POD-8073).
 *
 * The roles are played apart, over one workspace store:
 * - THE API ROLE: the store with its data composition's ledger (`composeWorkspaceLedger`, what
 *   `composeData` composes) and the request functions: rows only, no session object, no link.
 * - THE MACHINE ROLE: a machine command service linked to both machines, which hands commands
 *   over and applies each machine's report in a report batch's transaction. A second service
 *   over the same store is another process (a server restart between the legs).
 * - THE BACKGROUND WORKER: the expiry job, run by a job runner with no machine command service.
 */
import { createHash } from 'node:crypto'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import {
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type CommandPrincipal,
  systemPrincipal,
  userCommandPrincipal,
} from '../../command-principal'
import { composeWorkspaceLedger, type LedgerComposition } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { commandRecordInput } from '../effects/published-input'
import { bindFileJobStorage } from '../files/job-storage'
import { createJobKinds } from '../jobs/kinds'
import {
  answerCommandFileRead,
  answerCommandFileWrite,
  COMMAND_FILES_ROOT,
  commandEndedContext,
  createMachineCommand,
  MACHINE_COMMAND_EXPIRE_JOB,
  MACHINE_COMMAND_PARTITION_BACKLOG_MAX,
  MachineCommandService,
  type MachineCommandView,
  machineCommandKinds,
} from '../machine-commands'
import { viewOf } from '../machine-commands/commands'
import { defineMachineCommandSweepJobs } from '../machine-commands/sweep-job-kinds'
import { MachineNudges } from '../machine-nudges'
import {
  PEEK_START_BY_MS,
  peekBasesEnded,
  peekExportEnded,
  peekImportEnded,
  peekLegId,
  peekRecordId,
  peekRepoPartition,
  requestWorkspaceClean,
  requestWorkspacePeek,
  type WorkspaceNotReady,
} from './workspace-peek'

const SRC = asMachineId('m-8073-source')
const CAL = asMachineId('m-8073-caller')
const SOURCE = asSessionId('ses-8073-source')
const CALLER = asSessionId('ses-8073-caller')
const NEIGHBOUR = asSessionId('ses-8073-neighbour')
const ORIGIN = 'https://example.com/acme/project.git'
const SOURCE_REPO = '/src/project'
const SOURCE_CWD = '/src/project/.worktrees/issue-42'
const CALLER_REPO = '/cal/project'
const SHA = (n: number) => createHash('sha1').update(String(n)).digest('hex')
const RECORD = peekRecordId(CALLER, SOURCE, 1)
const BASES = peekLegId(RECORD, 'bases')
const EXPORT = peekLegId(RECORD, 'export')
const IMPORT = peekLegId(RECORD, 'import')

interface Harness {
  store: SessionStore
  ledger: LedgerComposition
  admin: UserId
  bucket: MemoryBucket
  storage: MemoryBlobStorage
  links: Set<MachineId>
  frames: Map<MachineId, ControlMessage[]>
  mayUse: boolean
  service: MachineCommandService
  nudges: MachineNudges
}

let h: Harness

const newService = (): MachineCommandService => {
  h.nudges = new MachineNudges({
    store: h.store,
    connectedHere: () => [...h.links],
    poll: false,
  })
  h.nudges.start()
  const service = new MachineCommandService({
    store: h.store,
    nudges: h.nudges,
    send: (machineId, message) => {
      if (!h.links.has(machineId)) return false
      const list = h.frames.get(machineId) ?? []
      list.push(message)
      h.frames.set(machineId, list)
      return true
    },
    linkSupports: (machineId) => h.links.has(machineId),
    mayUseMachine: async () => h.mayUse,
    mayManageMachine: async () => true,
    now: () => Date.now(),
  })
  service.start()
  return service
}

async function seedSession(id: SessionId, machineId: MachineId, cwd: string, extra = {}) {
  await h.store.sessions.insertSession(fixtureWriteScope(), {
    id,
    ownerUserId: h.admin,
    agentKind: 'codex',
    model: 'gpt-5-codex',
    cwd,
    title: 'Work',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    durableLabel: `${id}-label`,
    createdAt: '2026-12-10T00:00:00.000Z',
    finalActivityAt: '2026-12-10T00:00:00.000Z',
    lastResumedAt: null,
    machineId,
    archived: false,
    workState: null,
    ...extra,
  } as never)
}

beforeEach(async () => {
  const store = await openTestStore(':memory:')
  const admin = firstAdminMemberId()
  for (const [id, name] of [
    [SRC, 'src-box'],
    [CAL, 'cal-box'],
  ] as const) {
    await store.machines.upsertMachine({
      id,
      name,
      hostname: name,
      tokenHash: `token-${name}`,
      ownerUserId: admin,
      assignment: { server: false, agentExecution: true },
    })
  }
  await store.repos.addRepo(SOURCE_REPO, SRC, ORIGIN)
  await store.repos.addRepo(CALLER_REPO, CAL, ORIGIN)
  const bucket = new MemoryBucket({ now: () => Date.now() })
  const storage = new MemoryBlobStorage(bucket)
  bindFileJobStorage(store.database, storage, { runWriter: async (run) => await run() })
  await store.attachChangeLog()
  const { ledger } = composeWorkspaceLedger(store, { now: Date.now })
  h = {
    store,
    ledger,
    admin,
    bucket,
    storage,
    links: new Set(),
    frames: new Map(),
    mayUse: true,
    service: undefined as unknown as MachineCommandService,
    nudges: undefined as unknown as MachineNudges,
  }
  await seedSession(SOURCE, SRC, SOURCE_CWD)
  await seedSession(CALLER, CAL, CALLER_REPO)
  await seedSession(NEIGHBOUR, SRC, '/src/project/.worktrees/other')
  h.service = newService()
})

afterEach(async () => {
  await h.service.close()
  await h.nudges.close()
  await h.store.close()
})

const flush = async (): Promise<void> => {
  for (let round = 0; round < 4; round++) {
    await h.store.database.wakeUps.settled()
    await new Promise<void>((resolve) => setImmediate(resolve))
    await h.nudges.settled()
    await h.service.settled()
  }
}

/** The caller session's agent, acting for the admin. */
const agent = (): CommandPrincipal => ({
  kind: 'agent',
  workspaceId: h.store.workspaceId,
  agentSessionId: CALLER,
  onBehalfOf: h.admin,
  capability: userCommandPrincipal(h.store.workspaceId, h.admin, 'admin').capability,
  chain: [CALLER],
})

/** The api role's request, waiting `waitMs` on its record. */
const ask = async (waitMs = 0, principal = agent(), source: SessionId = SOURCE) =>
  await requestWorkspacePeek({
    store: h.store,
    principal,
    callerSessionId: CALLER,
    sourceSessionId: source,
    waitMs,
  })

const handed = (machineId: MachineId) => [
  ...new Set(
    (h.frames.get(machineId) ?? [])
      .filter((m): m is MachineCommandMessage => m.type === 'machineCommand')
      .map((m) => m.id),
  ),
]

/** The machine connects and states how many commands it has: what waits is handed over. */
async function connect(machineId: MachineId): Promise<void> {
  h.links.add(machineId)
  await h.service.onCommandsReceived(machineId, {
    type: 'machineCommandsReceived',
    databaseId: `db-${machineId}`,
    epoch: 0,
    mark: handed(machineId).length,
  })
  await flush()
}

/** The machine's start and result of `id`, in one report batch's transaction. */
async function report(
  machineId: MachineId,
  id: string,
  end: { state: 'succeeded' | 'failed' | 'unknown'; reason?: string; result?: unknown },
): Promise<void> {
  await h.store.transact(async () => {
    await h.service.reportStarted(machineId, { epoch: 0, id })
    await h.service.reportResult(machineId, {
      epoch: 0,
      id,
      state: end.state,
      ...(end.reason === undefined ? {} : { reason: end.reason }),
      ...(end.result === undefined ? {} : { result: end.result }),
    })
  })
  await flush()
}

const SNAPSHOT_BYTES = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])

/** The source writes its snapshot as the export's command file, as its daemon does. */
async function writeSnapshot(): Promise<void> {
  await h.store.transact(async () => {
    await h.service.reportStarted(SRC, { epoch: 0, id: EXPORT })
  })
  const written = await answerCommandFileWrite(
    { store: h.store, files: h.storage.forWorkspace(h.store.workspaceId) },
    SRC,
    {
      type: 'machineCommandFileWrite',
      requestId: 'w1',
      commandId: EXPORT,
      name: 'snapshot',
      generation: 1,
      restart: true,
      part: 0,
      dataBase64: Buffer.from(SNAPSHOT_BYTES).toString('base64'),
      partSha256: createHash('sha256').update(SNAPSHOT_BYTES).digest('hex'),
      last: true,
      fileSize: SNAPSHOT_BYTES.length,
    },
  )
  expect(written).toMatchObject({ ok: true })
}

const EXPORTED = {
  bases: [SHA(1)],
  snapshot: SHA(2),
  worktreeName: 'issue-42',
  branch: 'issue/42',
  headSha: SHA(3),
  dirty: true,
  sizeBytes: SNAPSHOT_BYTES.length,
}

const record = async () => await h.store.effects.get(RECORD)
const command = async (id: string) => {
  const row = await h.store.machineCommands.get(id)
  return row === undefined ? undefined : viewOf(row)
}
const fileRows = async () =>
  (
    await Promise.all(
      [EXPORT, IMPORT].map(async (id) => await h.store.machineCommandFiles.get(id, 'snapshot')),
    )
  ).filter(Boolean)
const objectKeys = () =>
  h.bucket
    .names()
    .map((name) => name.slice(name.indexOf('/') + 1))
    .filter((key) => key.startsWith(`${COMMAND_FILES_ROOT}/`))
const objectsGone = async () =>
  await vi.waitFor(() => expect(objectKeys()).toEqual([]), { timeout: 5000, interval: 20 })
const nothingParked = async () => expect(await h.store.machineReports.parkedAll(10)).toEqual([])

/** The background worker's expiry job, in a process with no machine command service. */
async function workerExpiry(at: number): Promise<void> {
  const jobs = createJobKinds()
  defineMachineCommandSweepJobs(jobs, { now: () => at })
  await runJobNow(h.store.database, jobs, {
    kind: MACHINE_COMMAND_EXPIRE_JOB.kind,
    workspace: h.store.workspaceId,
  })
  await flush()
}

/** Run the chain up to the export's success, with the snapshot written. */
async function throughExport(): Promise<void> {
  await ask()
  await connect(CAL)
  await report(CAL, BASES, { state: 'succeeded', result: { have: [SHA(1), SHA(4)] } })
  await connect(SRC)
  await writeSnapshot()
  await report(SRC, EXPORT, { state: 'succeeded', result: EXPORTED })
}

describe('the request (api role, rows only)', () => {
  it('2: same machine answers the source folder from its row and creates no command', async () => {
    await seedSession(asSessionId('ses-8073-near'), CAL, '/cal/project/.worktrees/near')
    const answer = await ask(0, agent(), asSessionId('ses-8073-near'))
    expect(answer).toEqual({
      path: '/cal/project/.worktrees/near',
      sameMachine: true,
      sourceMachine: 'cal-box',
      branch: '',
      headSha: '',
      dirty: false,
    })
    expect(
      await h.store.machineCommands.get(
        peekLegId(peekRecordId(CALLER, 'ses-8073-near', 1), 'bases'),
      ),
    ).toBeUndefined()
    expect(
      await h.store.effects.listCommandRecords({ target: { kind: 'session', id: CALLER } }, 10),
    ).toEqual([])
  })

  it('3: two machines store the record and the first leg in one transaction; an offline source is not refused', async () => {
    const answer = (await ask()) as WorkspaceNotReady
    expect(answer).toMatchObject({
      ready: false,
      recordId: RECORD,
      step: 'finding the commits both machines have',
      waitingFor: 'cal-box',
    })
    expect(await record()).toMatchObject({
      kind: 'workspace.peek',
      status: 'pending',
      target: { kind: 'session', id: CALLER },
      machineId: CAL,
      createdBy: h.admin,
    })
    expect(await command(BASES)).toMatchObject({
      kind: 'peek.bases',
      machineId: CAL,
      partition: peekRepoPartition(CAL, CALLER_REPO),
      onBehalfOf: h.admin,
      state: 'waiting',
      body: { repoPath: CALLER_REPO, candidates: ['origin/main', 'issue-42'] },
    })
    // Published: whose folder is looked at, nothing of its paths or machines.
    expect(commandRecordInput('workspace.peek', (await record())?.input)).toEqual({
      sourceSessionId: SOURCE,
    })
  })

  it('3c: a second ask while the record is open waits on the same record; after its end a new one starts', async () => {
    await ask()
    expect(((await ask()) as WorkspaceNotReady).recordId).toBe(RECORD)
    expect(
      await h.store.machineCommands.get(peekLegId(peekRecordId(CALLER, SOURCE, 2), 'bases')),
    ).toBeUndefined()
    await connect(CAL)
    await report(CAL, BASES, { state: 'failed', reason: 'repo-busy' })
    expect((await record())?.status).toBe('failed')
    expect(((await ask()) as WorkspaceNotReady).recordId).toBe(peekRecordId(CALLER, SOURCE, 2))
  })

  it('8: an agent with no accountable member is refused, and so is a session that is moving; no row', async () => {
    await expect(ask(0, systemPrincipal(h.store.workspaceId, 'test'))).rejects.toThrow(
      'no-accountable-member',
    )
    const moving = asSessionId('ses-8073-moving')
    await seedSession(moving, SRC, '/src/project/.worktrees/moving', {
      handoffTargetMachineId: CAL,
    })
    await expect(ask(0, agent(), moving)).rejects.toThrow(
      'The session is moving to another machine; try again when it is there',
    )
    expect(await record()).toBeUndefined()
    expect(await command(BASES)).toBeUndefined()
    expect(
      await h.store.effects.listCommandRecords({ target: { kind: 'session', id: CALLER } }, 10),
    ).toEqual([])
  })

  it('a caller machine without the repository is refused as today; it is never cloned', async () => {
    await h.store.repos.removeRepo(CALLER_REPO, CAL)
    expect(await h.store.repos.listRepos(CAL)).toEqual([])
    await expect(ask()).rejects.toThrow('this machine does not have the source repository')
    expect(await command(BASES)).toBeUndefined()
  })
})

describe('the chain (machine role), A and 1', () => {
  it('1, 3, 7: bases, export, import; the record ends with the whole answer and the snapshot is gone', async () => {
    await throughExport()
    // The import has the snapshot, shared, and reads it whole.
    expect(await command(IMPORT)).toMatchObject({
      kind: 'peek.import',
      machineId: CAL,
      partition: peekRepoPartition(CAL, CALLER_REPO),
      body: {
        repoPath: CALLER_REPO,
        bases: [SHA(1)],
        snapshot: SHA(2),
        worktreeName: 'issue-42',
        callerSessionId: CALLER,
      },
    })
    expect(await command(EXPORT)).toMatchObject({
      partition: `peek:${SRC}:${SOURCE_CWD}`,
      body: { cwd: SOURCE_CWD, repoPath: SOURCE_REPO, basis: [SHA(1), SHA(4)] },
    })
    await connect(CAL)
    const read = await answerCommandFileRead(
      { store: h.store, files: h.storage.forWorkspace(h.store.workspaceId) },
      CAL,
      {
        type: 'machineCommandFileRead',
        requestId: 'r1',
        commandId: IMPORT,
        name: 'snapshot',
        offset: 0,
        length: 1024,
      },
    )
    expect(Buffer.from(read.dataBase64 ?? '', 'base64')).toEqual(Buffer.from(SNAPSHOT_BYTES))
    await report(CAL, IMPORT, {
      state: 'succeeded',
      result: { path: '/cal/project/.worktrees/.peek/issue-42-ses8073c-abc', existed: false },
    })
    expect(await record()).toMatchObject({
      status: 'succeeded',
      result: {
        path: '/cal/project/.worktrees/.peek/issue-42-ses8073c-abc',
        sameMachine: false,
        sourceMachine: 'src-box',
        branch: 'issue/42',
        headSha: SHA(3),
        dirty: true,
      },
    })
    expect(await fileRows()).toEqual([])
    await objectsGone()
    await nothingParked()
    // Asked again after the end: a new run, so the copy is of the folder as it is then.
    expect(((await ask()) as WorkspaceNotReady).recordId).toBe(peekRecordId(CALLER, SOURCE, 2))
  })

  it('3: a server restart between the legs loses nothing (another process applies the next report)', async () => {
    await ask()
    await connect(CAL)
    await report(CAL, BASES, { state: 'succeeded', result: { have: [SHA(1)] } })
    await h.service.close()
    await h.nudges.close()
    h.links.clear()
    h.service = newService()
    await connect(SRC)
    expect(handed(SRC)).toContain(EXPORT)
    await writeSnapshot()
    await report(SRC, EXPORT, { state: 'succeeded', result: EXPORTED })
    await connect(CAL)
    await report(CAL, IMPORT, { state: 'succeeded', result: { path: '/peek/x' } })
    expect((await record())?.status).toBe('succeeded')
  })

  it('the request waiting on the record answers once the last leg ends', async () => {
    const waiting = ask(5_000)
    await vi.waitFor(async () => expect(await command(BASES)).toBeDefined())
    await connect(CAL)
    await report(CAL, BASES, { state: 'succeeded', result: { have: [SHA(1)] } })
    await connect(SRC)
    await writeSnapshot()
    await report(SRC, EXPORT, { state: 'succeeded', result: EXPORTED })
    await connect(CAL)
    await report(CAL, IMPORT, { state: 'succeeded', result: { path: '/peek/x' } })
    expect(await waiting).toMatchObject({ path: '/peek/x', sameMachine: false, dirty: true })
  })
})

describe('every end of the record (7, 9, B)', () => {
  it('9: bases with nothing in common end the record no-common-base; no export is created', async () => {
    await ask()
    await connect(CAL)
    await report(CAL, BASES, { state: 'succeeded', result: { have: [] } })
    expect(await record()).toMatchObject({
      status: 'failed',
      error: { code: 'no-common-base' },
    })
    expect(await command(EXPORT)).toBeUndefined()
  })

  it('9: an export that finds no common base ends the record with it, naming the source', async () => {
    await ask()
    await connect(CAL)
    await report(CAL, BASES, { state: 'succeeded', result: { have: [SHA(9)] } })
    await connect(SRC)
    await report(SRC, EXPORT, { state: 'failed', reason: 'no-common-base' })
    expect(await record()).toMatchObject({ status: 'failed', error: { code: 'no-common-base' } })
    expect(await command(IMPORT)).toBeUndefined()
  })

  it('7: a too-large export ends the record too-large with its sentence', async () => {
    await ask()
    await connect(CAL)
    await report(CAL, BASES, { state: 'succeeded', result: { have: [SHA(1)] } })
    await connect(SRC)
    await report(SRC, EXPORT, { state: 'failed', reason: 'too-large', result: { sizeBytes: 9e7 } })
    expect((await record())?.error).toEqual({
      code: 'too-large',
      message: 'The work folder is too large to send (over 64 MiB, untracked files included).',
    })
  })

  it('7, B: export succeeded and the import is refused for a full partition: the record fails, the snapshot is gone', async () => {
    await ask()
    await connect(CAL)
    await report(CAL, BASES, { state: 'succeeded', result: { have: [SHA(1)] } })
    h.links.delete(CAL)
    // The caller's repository partition fills up with cleans that wait for the machine.
    for (let i = 0; i < MACHINE_COMMAND_PARTITION_BACKLOG_MAX; i++) {
      await createMachineCommand(h.store, {
        machineId: CAL,
        kind: 'peek.clean',
        partition: peekRepoPartition(CAL, CALLER_REPO),
        body: { repoPath: CALLER_REPO, callerSessionId: CALLER },
      })
    }
    await connect(SRC)
    await writeSnapshot()
    expect(await fileRows()).toHaveLength(1)
    await report(SRC, EXPORT, { state: 'succeeded', result: EXPORTED })
    expect(await record()).toMatchObject({
      status: 'failed',
      error: { code: 'partition-backlog-full' },
    })
    expect(await command(IMPORT)).toBeUndefined()
    expect(await fileRows()).toEqual([])
    await objectsGone()
    await nothingParked()
  })

  it('B: export succeeded and the caller machine was revoked: the record fails machine-unknown, the snapshot is gone', async () => {
    await ask()
    await connect(CAL)
    await report(CAL, BASES, { state: 'succeeded', result: { have: [SHA(1)] } })
    await connect(SRC)
    await writeSnapshot()
    await h.store.machines.revokeMachine(CAL)
    await report(SRC, EXPORT, { state: 'succeeded', result: EXPORTED })
    expect(await record()).toMatchObject({ status: 'failed', error: { code: 'machine-unknown' } })
    expect(await fileRows()).toEqual([])
    await objectsGone()
    await nothingParked()
  })

  it('7: an import that fails ends the record and deletes the snapshot', async () => {
    await throughExport()
    await connect(CAL)
    await report(CAL, IMPORT, {
      state: 'failed',
      reason: 'git-locked',
      result: { lockFile: '/cal/project/.git/index.lock' },
    })
    expect(await record()).toMatchObject({
      status: 'failed',
      error: { code: 'git-locked' },
      result: { lockFile: '/cal/project/.git/index.lock' },
    })
    expect((await record())?.error?.message).toContain('cal-box')
    expect(await fileRows()).toEqual([])
    await objectsGone()
  })

  it('B: every end handler with its record missing, and the same end twice, throws nothing and parks nothing', async () => {
    await throughExport()
    const ctx = commandEndedContext(h.store)
    const exportView = (await command(EXPORT)) as MachineCommandView
    // The same end again: the import exists already and has its file; nothing changes.
    await h.store.transact(async () => await peekExportEnded(exportView, ctx))
    expect(await fileRows()).toHaveLength(2)
    expect(await command(IMPORT)).toMatchObject({ state: 'waiting' })
    // The record is gone (a removed session's records): the handlers delete the flow's files.
    await h.ledger.writes.system('effects.system').commit({
      write: async (scope) => {
        await h.store.effects.settle(scope, RECORD, 'cancelled', {}, Date.now())
        await h.store.effects.tombstone(scope, RECORD, Date.now())
      },
    })
    for (const [handler, id] of [
      [peekBasesEnded, BASES],
      [peekExportEnded, EXPORT],
      [peekImportEnded, IMPORT],
    ] as const) {
      const view = (await command(id)) as MachineCommandView
      await h.store.transact(async () => await handler({ ...view, state: 'succeeded' }, ctx))
      await h.store.transact(async () => await handler({ ...view, state: 'succeeded' }, ctx))
    }
    expect(await fileRows()).toEqual([])
    await objectsGone()
    await nothingParked()
  })
})

describe('time limits on both sides of the hand-over (4, C) and the worker (B)', () => {
  it('4, C: the source offline: the background worker expires the export at its latest start, "Too late"', async () => {
    await ask()
    await connect(CAL)
    await report(CAL, BASES, { state: 'succeeded', result: { have: [SHA(1)] } })
    const startBy = (await h.store.machineCommands.get(EXPORT))?.startBy ?? 0
    expect(startBy - Date.now()).toBeLessThanOrEqual(PEEK_START_BY_MS)
    // Before the latest start nothing ends.
    await workerExpiry(startBy - 1)
    expect((await record())?.status).toBe('pending')
    await workerExpiry(startBy + 1)
    expect(await command(EXPORT)).toMatchObject({ state: 'expired', handedOver: false })
    expect((await record())?.error).toEqual({
      code: 'start-by-passed',
      message: 'Too late: src-box is not connected. Nothing was copied.',
    })
    await nothingParked()
  })

  it('4, C: the source lost after the hand-over: the record stays open, the request answers not ready, the expiry ends nothing', async () => {
    await ask()
    await connect(CAL)
    await report(CAL, BASES, { state: 'succeeded', result: { have: [SHA(1)] } })
    await connect(SRC)
    expect(await command(EXPORT)).toMatchObject({ handedOver: true })
    h.links.delete(SRC)
    await workerExpiry(Date.now() + 10 * PEEK_START_BY_MS)
    expect((await record())?.status).toBe('pending')
    expect(await ask(20)).toEqual({
      ready: false,
      recordId: RECORD,
      step: 'snapshotting the work folder',
      waitingFor: 'src-box',
    })
    // The daemon's own limit ends it after the hand-over.
    await connect(SRC)
    await report(SRC, EXPORT, { state: 'failed', reason: 'timed-out' })
    expect((await record())?.error).toMatchObject({
      code: 'timed-out',
      message: 'src-box did not finish its step in time and stopped it. Try again.',
    })
  })

  it('8: a member who lost the machine before the hand-over ends the leg access-ended', async () => {
    await ask()
    h.mayUse = false
    await connect(CAL)
    expect(await command(BASES)).toMatchObject({ state: 'failed', reason: 'access-ended' })
    expect(await record()).toMatchObject({ status: 'failed', error: { code: 'access-ended' } })
  })
})

describe('workspace clean (6)', () => {
  it("creates one clean in the caller's repository partition, with its record, and answers what it removed", async () => {
    await throughExport()
    const waiting = requestWorkspaceClean({
      store: h.store,
      principal: agent(),
      callerSessionId: CALLER,
      waitMs: 5_000,
    })
    const cleanRecords = async () =>
      (
        await h.store.effects.listCommandRecords({ target: { kind: 'session', id: CALLER } }, 10)
      ).filter((row) => row.kind === 'peek.clean')
    await vi.waitFor(async () => expect(await cleanRecords()).toHaveLength(1))
    const cleans = (
      await h.store.effects.listCommandRecords({ target: { kind: 'session', id: CALLER } }, 10)
    ).filter((row) => row.kind === 'peek.clean')
    expect(cleans).toHaveLength(1)
    const id = `effect:${cleans[0]?.id}`
    // The same partition as the import: a clean never runs beside an import of the repository.
    expect(await command(id)).toMatchObject({
      partition: peekRepoPartition(CAL, CALLER_REPO),
      body: { repoPath: CALLER_REPO, callerSessionId: CALLER },
    })
    expect((await command(id))?.partition).toBe((await command(IMPORT))?.partition)
    await connect(CAL)
    await report(CAL, IMPORT, { state: 'succeeded', result: { path: '/peek/a' } })
    await report(CAL, id, { state: 'succeeded', result: { removed: ['/peek/a'] } })
    expect(await waiting).toEqual({ removed: ['/peek/a'] })
  })
})

describe('every role defines the kinds and their ends (A)', () => {
  it('the data composition defines the four kinds, their ends, the clean status and the snapshot file', async () => {
    await import('../../workspace-composition')
    for (const kind of ['peek.bases', 'peek.export', 'peek.import']) {
      expect(machineCommandKinds.get(kind)?.recheck).toBe('use')
      expect(machineCommandKinds.endedHandlers(kind)).toHaveLength(1)
    }
    expect(machineCommandKinds.get('peek.export')?.files?.out?.snapshot).toMatchObject({
      removeAt: 'flow-end',
    })
    expect(machineCommandKinds.get('peek.import')?.files?.in?.snapshot).toMatchObject({
      removeAt: 'flow-end',
    })
    const clean = machineCommandKinds.get('peek.clean')
    expect(clean?.recheck).toBeUndefined()
    expect(clean?.status).toBeDefined()
  })
})
