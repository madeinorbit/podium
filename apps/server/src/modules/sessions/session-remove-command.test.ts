/**
 * A DELETED SESSION'S END IS THE MACHINE COMMAND `session.remove` (POD-8066).
 *
 * The roles are played apart, over one workspace store (the shape of `model-commands.test.ts`):
 * - THE API ROLE: the store with its data composition's ledger (`composeWorkspaceLedger`, what
 *   `composeData` composes) and `SessionKill` whose live ports all throw: the delete reads and
 *   writes rows only, no session object, no machine link.
 * - THE MACHINE ROLE: a machine command service with a link to the machine, which hands the
 *   command over and applies the machine's result in the report batch's transaction. A second
 *   service over the same store is another process (a server restart).
 * - THE BACKGROUND WORKER: the expiry job, run by a job runner with no machine command service.
 *
 * The last block runs two processes over one database: an api store deletes, and the machine
 * process's session follower tears its resident copy down. The daemon's half is
 * `apps/daemon/src/runtime/session-remove-command.test.ts`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asIssueId,
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { composeWorkspaceLedger, type LedgerComposition, ledgerFor } from '../../ledger-composition'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { captureLogs } from '../../test-support/capture-logs'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { createJobKinds } from '../jobs/kinds'
import {
  endCommandsOfDeletedMachine,
  getMachineCommand,
  MACHINE_COMMAND_EXPIRE_JOB,
  MachineCommandService,
  machineCommandKinds,
} from '../machine-commands'
import { defineMachineCommandSweepJobs } from '../machine-commands/sweep-job-kinds'
import { MachineNudges } from '../machine-nudges'
import { ensureDeliverCommands, SESSION_DELIVER_KIND } from './deliver-command'
import type { SessionWriter } from './lifecycle'
import { spawnServerShell } from './server-spawn'
import { SessionKill } from './session-kill'
import {
  cancelWaitingRemovals,
  cancelWaitingSessionCommands,
  onSessionRemoveEnded,
  removeSessionRows,
  SESSION_REMOVE_KIND,
  sessionRemoveCommandId,
} from './session-remove-command'

const M = asMachineId('m-8066')
const REVOKED = asMachineId('m-8066-revoked')
const S = asSessionId('ses-8066')
const DB = 'daemon-db-8066'
const DAY = 24 * 60 * 60 * 1000

/** Every live module a request could reach: none may be, in an api process. */
const NO_LIVE = new Proxy(
  {},
  {
    get: () => {
      throw new Error('an api request reached a live module')
    },
  },
) as never

interface Harness {
  store: SessionStore
  ledger: LedgerComposition
  admin: UserId
  clock: number
  service: MachineCommandService
  nudges: MachineNudges
  linked: boolean
  frames: ControlMessage[]
}

let h: Harness

const newService = (): MachineCommandService => {
  h.nudges = new MachineNudges({
    store: h.store,
    connectedHere: () => (h.linked ? [M] : []),
    poll: false,
  })
  h.nudges.start()
  const service = new MachineCommandService({
    store: h.store,
    nudges: h.nudges,
    send: (machineId, message) => {
      if (!h.linked || machineId !== M) return false
      h.frames.push(message)
      return true
    },
    linkSupports: (machineId) => h.linked && machineId === M,
    mayUseMachine: async () => true,
    mayManageMachine: async () => true,
    now: () => h.clock,
  })
  service.start()
  return service
}

async function seedSession(
  id: SessionId = S,
  extra: Record<string, unknown> = {},
): Promise<SessionId> {
  await h.store.sessions.insertSession(fixtureWriteScope(), {
    id,
    ownerUserId: h.admin,
    agentKind: 'claude-code',
    cwd: '/work',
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
    machineId: M,
    archived: false,
    workState: null,
    ...extra,
  } as never)
  return id
}

/** The api role's delete: `SessionKill` with every live port throwing. */
const apiKill = (): SessionKill =>
  new SessionKill({
    store: h.store,
    repository: NO_LIVE,
    state: NO_LIVE,
    autoContinue: NO_LIVE,
    clients: NO_LIVE,
    now: () => h.clock,
    failMessagesToRemovedSessions: async () => {},
  })

const writer = (): SessionWriter => h.ledger.writes.system('sessions.lifecycle') as SessionWriter

async function kill(sessionId: SessionId = S): Promise<void> {
  await apiKill().killSession(writer(), { sessionId })
}

beforeEach(async () => {
  const store = await openTestStore(':memory:')
  const admin = firstAdminMemberId()
  for (const [id, name] of [
    [M, 'build-box'],
    [REVOKED, 'old-box'],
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
  await store.attachChangeLog()
  const { ledger } = composeWorkspaceLedger(store, { now: Date.now })
  h = {
    store,
    ledger,
    admin,
    clock: Date.parse('2026-12-10T12:00:00.000Z'),
    linked: false,
    frames: [],
    service: undefined as unknown as MachineCommandService,
    nudges: undefined as unknown as MachineNudges,
  }
  h.service = newService()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await h.service.close()
  await h.nudges.close()
  await h.store.close()
})

const flush = async (): Promise<void> => {
  for (let round = 0; round < 3; round++) {
    await h.store.database.wakeUps.settled()
    await new Promise<void>((resolve) => setImmediate(resolve))
    await h.nudges.settled()
    await h.service.settled()
  }
}

/** The machine connects and states its mark: what waits is handed over. */
async function connect(): Promise<void> {
  h.linked = true
  await h.service.onCommandsReceived(M, {
    type: 'machineCommandsReceived',
    databaseId: DB,
    epoch: 0,
    mark: 0,
  })
  await flush()
}

/** What waits for the wake-up: on Postgres it returns over another connection, after `flush`. */
const untilHanded = async (ids: readonly string[]): Promise<void> =>
  await vi.waitFor(() => expect(handed().map((m) => m.id)).toEqual(ids), { timeout: 10_000 })

const handed = (kind: string = SESSION_REMOVE_KIND) =>
  h.frames.filter((m): m is MachineCommandMessage => m.type === 'machineCommand' && m.kind === kind)

/** The machine's result, in one report batch's transaction (the machine role). */
async function result(
  id: string,
  end: { state: 'succeeded' | 'failed' | 'unknown'; reason?: string; result?: unknown },
): Promise<void> {
  const sent = h.frames.find(
    (m): m is MachineCommandMessage => m.type === 'machineCommand' && m.id === id,
  )
  await h.store.transact(async () => {
    await h.service.reportStarted(M, { epoch: sent?.epoch ?? 0, id })
    await h.service.reportResult(M, {
      epoch: sent?.epoch ?? 0,
      id,
      state: end.state,
      ...(end.reason === undefined ? {} : { reason: end.reason }),
      ...(end.result === undefined ? {} : { result: end.result }),
    })
  })
  await flush()
}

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

const removals = async (sessionId: SessionId = S) =>
  await h.store.machineCommands.ofKindInPartitionWithIdPrefix(
    `session:${sessionId}`,
    SESSION_REMOVE_KIND,
    'remove:',
  )

const exits = async (sessionId: SessionId = S) =>
  await h.store.events.listEventsSince(0, { kinds: ['session.exited'], subject: sessionId })

const nothingParked = async () => expect(await h.store.machineReports.parkedAll(10)).toEqual([])

const removalId = (deletedAt: number, sessionId: SessionId = S, machineId = M) =>
  sessionRemoveCommandId(sessionId, deletedAt, machineId)

describe('the delete, served by the api role (1, A)', () => {
  it('writes the tombstone, the saved exit and ONE session.remove; asks no machine and holds nothing', async () => {
    await seedSession()
    await kill()
    const row = (await h.store.sessions.getSession(S))!
    expect(row.deletedAt).toBe(new Date(h.clock).toISOString())
    expect(row.deletionSource).toBe('standalone')
    expect(row.status).toBe('exited')
    const command = (await getMachineCommand(h.store, removalId(h.clock)))!
    expect(command).toMatchObject({
      kind: SESSION_REMOVE_KIND,
      machineId: M,
      partition: `session:${S}`,
      state: 'waiting',
      handedOver: false,
      onBehalfOf: null,
      body: {
        sessionId: S,
        durableLabel: `${S}-label`,
        retire: { retiredAt: row.deletedAt },
      },
    })
    // It waits for its machine however long: no start limit.
    expect((await h.store.machineCommands.get(command.id))?.startBy ?? null).toBeNull()
    expect(await exits()).toHaveLength(1)
    expect(h.frames).toEqual([])
  })

  it('the kind: never refused for a full backlog, checks no one, has no status record', () => {
    const kind = machineCommandKinds.get(SESSION_REMOVE_KIND)!
    expect(kind.neverRefusedForBacklog).toBe(true)
    expect(kind.recheck).toBeUndefined()
    expect(kind.status).toBeUndefined()
  })

  it('a deleted or unknown session: nothing is written, nothing thrown', async () => {
    await kill(asSessionId('nobody'))
    await seedSession()
    await kill()
    const first = await removals()
    h.clock += 1000
    await kill()
    expect(await removals()).toEqual(first)
  })
})

describe('the machine away (3, 4) and twice (5)', () => {
  it('offline at the delete, a server restart, the machine back a day later: ended then, once', async () => {
    await seedSession()
    const deletedAt = h.clock
    await kill()
    // A server restart: another machine command service over the same rows.
    await h.service.close()
    await h.nudges.close()
    h.service = newService()
    h.clock += DAY
    await connect()
    const [sent] = handed()
    expect(sent).toMatchObject({ id: removalId(deletedAt), kind: SESSION_REMOVE_KIND })
    await result(removalId(deletedAt), {
      state: 'succeeded',
      result: { wasRunning: true, retired: true },
    })
    expect((await getMachineCommand(h.store, removalId(deletedAt)))?.state).toBe('succeeded')
    // The saved exit was written at the delete, not at the machine's return.
    const [exit] = await exits()
    expect(exit?.ts).toBe(new Date(deletedAt).toISOString())
    await nothingParked()
  })

  it('the same result reported twice: one end, nothing thrown, nothing parked', async () => {
    await seedSession()
    await kill()
    await connect()
    const id = removalId(h.clock)
    const done = { state: 'succeeded' as const, result: { wasRunning: false, retired: true } }
    await result(id, done)
    await result(id, done)
    expect((await getMachineCommand(h.store, id))?.state).toBe('succeeded')
    expect(handed()).toHaveLength(1)
    await nothingParked()
  })
})

describe("an issue's delete and its restore (6)", () => {
  const ISSUE = asIssueId('iss-8066')

  /** What `prepareIssueSessionDelete`'s write does, in one commit. */
  async function issueDelete(): Promise<void> {
    await writer().commit({
      write: async (scope) => {
        await cancelWaitingSessionCommands(h.store, S)
        await removeSessionRows(h.store, scope, {
          sessionIds: [S],
          deletedAt: new Date(h.clock).toISOString(),
          source: 'issue',
          deletedByIssueId: ISSUE,
          retire: false,
        })
      },
    })
  }

  /** What `prepareIssueSessionRestore`'s write does, in one commit. */
  async function issueRestore(): Promise<void> {
    await writer().commit({
      write: async (scope) => {
        await cancelWaitingRemovals(h.store, S)
        await h.store.sessions.restoreDeletedForIssue(scope, ISSUE)
      },
    })
  }

  it('keeps the binding; a restore while offline cancels the waiting removal; a second delete is a new command', async () => {
    await seedSession()
    const first = h.clock
    await issueDelete()
    expect((await getMachineCommand(h.store, removalId(first)))?.body).toEqual({
      sessionId: S,
      durableLabel: `${S}-label`,
    })
    h.clock += 60_000
    await issueRestore()
    expect(await getMachineCommand(h.store, removalId(first))).toMatchObject({
      state: 'cancelled',
      handedOver: false,
    })
    // The machine comes back: nothing ends the restored session.
    await connect()
    expect(handed()).toEqual([])
    // Deleted again within the day: a second command under a new id, and it is handed over.
    h.clock += 60_000
    await issueDelete()
    const second = removalId(h.clock)
    expect(second).not.toBe(removalId(first))
    await untilHanded([second])
  })

  it('a removal already handed over is left to run by the restore', async () => {
    await seedSession()
    h.linked = true
    await connect()
    await issueDelete()
    await untilHanded([removalId(h.clock)])
    await issueRestore()
    expect((await getMachineCommand(h.store, removalId(h.clock)))?.state).not.toBe('cancelled')
  })
})

describe('what creates no command (7, 8)', () => {
  it('a session the machine retired itself: tombstoned, no session.remove', async () => {
    await seedSession()
    await apiKill().retiredByMachine(writer(), S)
    expect((await h.store.sessions.getSession(S))?.deletedAt).toBeTruthy()
    expect(await removals()).toEqual([])
  })

  it('a revoked machine: the delete stands, the refused command is logged, nothing thrown', async () => {
    await seedSession(S, { machineId: REVOKED })
    await h.store.machines.revokeMachine(REVOKED)
    const logs = captureLogs()
    try {
      await kill()
      expect((await h.store.sessions.getSession(S))?.deletedAt).toBeTruthy()
      expect(await removals()).toEqual([])
      expect(
        logs
          .at('warn')
          .some((r) => r.msg === 'a deleted session was stored without a removal for its machine'),
      ).toBe(true)
    } finally {
      logs.restore()
    }
  })
})

describe("the session's waiting commands end first (9)", () => {
  it('a waiting run never starts, a waiting delivery keeps nothing reserved; cancelled before the tombstone', async () => {
    const { sessionId } = await h.store.transact(
      async () =>
        await spawnServerShell(h.store, h.ledger, {
          ownerUserId: h.admin,
          machineId: M,
          cwd: '/work',
          title: 'shell',
          origin: { kind: 'spawn' },
        }),
    )
    const id = asSessionId(sessionId)
    await h.store.sync.enqueueMessage({ id: 'row-8066', sessionId: id, text: 'hi', queuedAt: 1 })
    await h.store.transact(async () => await ensureDeliverCommands(h.store, id))
    const waiting = await h.store.machineCommands.unsentInPartition(`session:${id}`)
    expect(waiting.map((c) => c.kind)).toContain('session.run')
    const order: string[] = []
    const endUnsent = h.store.machineCommands.endUnsent.bind(h.store.machineCommands)
    vi.spyOn(h.store.machineCommands, 'endUnsent').mockImplementation(async (...args) => {
      order.push(`cancel:${args[0]}`)
      return await endUnsent(...args)
    })
    const softDelete = h.store.sessions.softDeleteSessions.bind(h.store.sessions)
    vi.spyOn(h.store.sessions, 'softDeleteSessions').mockImplementation(async (...args) => {
      order.push('tombstone')
      return await softDelete(...args)
    })
    await kill(id)
    expect(order).toEqual([...waiting.map((c) => `cancel:${c.id}`), 'tombstone'])
    for (const { id: commandId } of waiting)
      expect(await getMachineCommand(h.store, commandId)).toMatchObject({
        state: 'cancelled',
        handedOver: false,
      })
    // The cancelled first start wrote its own exit; the delete wrote none more.
    expect(await exits(id)).toHaveLength(1)
    await connect()
    expect(handed('session.run')).toEqual([])
    expect(handed(SESSION_DELIVER_KIND)).toEqual([])
    expect(handed().map((m) => m.body)).toEqual([expect.objectContaining({ sessionId: id })])
  })
})

describe('the listeners of the exit are rows (10)', () => {
  it("ends the native login whose terminal this was, in the delete's transaction", async () => {
    await seedSession()
    await h.store.nativeLogins.putAttempt({
      userId: h.admin,
      harness: 'claude-code',
      machineId: M,
      sessionId: S,
      now: h.clock,
    })
    await kill()
    expect((await h.store.nativeLogins.attemptOfSession(S))?.state).toBe('failed')
  })

  it('emits nothing on the in-memory bus in the kill', () => {
    const source = readFileSync(join(import.meta.dirname, 'session-kill.ts'), 'utf8')
    expect(source).not.toMatch(/bus\.emit/)
    expect(source).not.toMatch(/ports\.sessions\.get/)
  })
})

describe('the end (11, B, C)', () => {
  it('failed or unknown: "A deleted session\'s process may still run on <machine>"', async () => {
    await seedSession()
    await kill()
    await connect()
    const logs = captureLogs()
    try {
      await result(removalId(h.clock), {
        state: 'failed',
        reason: 'still-running',
        result: { wasRunning: true, retired: true },
      })
      expect(logs.text()).toContain("A deleted session's process may still run on build-box")
    } finally {
      logs.restore()
    }
    await nothingParked()
  })

  it('the session row gone, the same end twice, a cancel: nothing thrown', async () => {
    const ended = (state: 'failed' | 'unknown' | 'cancelled' | 'succeeded') =>
      ({
        id: removalId(1, asSessionId('gone')),
        machineId: M,
        seq: 1,
        kind: SESSION_REMOVE_KIND,
        partition: 'session:gone',
        body: { sessionId: 'gone' },
        onBehalfOf: null,
        state,
        reason: state === 'failed' ? 'process-not-ended' : null,
        result: null,
        cancelRequested: false,
        handedOver: true,
        createdAt: 1,
        endedAt: 2,
      }) as const
    for (const state of ['failed', 'failed', 'unknown', 'cancelled', 'succeeded'] as const)
      await expect(onSessionRemoveEnded(ended(state), { store: h.store })).resolves.toBeUndefined()
  })

  it('the machine deleted: the removal ends machine-deleted, nothing thrown', async () => {
    await seedSession()
    await kill()
    await h.store.transact(async () => await endCommandsOfDeletedMachine(h.store, M, h.clock))
    expect(await getMachineCommand(h.store, removalId(h.clock))).toMatchObject({
      state: 'failed',
      reason: 'machine-deleted',
    })
    await nothingParked()
  })

  it('C: the worker never expires it, before or after the hand-over; the daemon has its own limit', async () => {
    await seedSession()
    const id = removalId(h.clock)
    await kill()
    await workerExpiry(h.clock + 30 * DAY)
    expect((await getMachineCommand(h.store, id))?.state).toBe('waiting')
    await connect()
    await workerExpiry(h.clock + 60 * DAY)
    const after = (await getMachineCommand(h.store, id))!
    expect(after.handedOver).toBe(true)
    expect(after.endedAt).toBeNull()
  })
})

describe('a session under an open move (point 10, POD-8072)', () => {
  it('is deleted: its move ends session-deleted and the mark is cleared first', async () => {
    await seedSession(S, { handoffTargetMachineId: REVOKED })
    const opened = await h.store.machineMoves.insertOrOpen({
      id: 'mov_00000000-0000-4000-8000-000000000010',
      sessionId: S,
      sourceMachineId: M,
      targetMachineId: REVOKED,
      step: 'preparing',
      requestedBy: 'user:alice',
      accountableMember: asUserId('user:alice'),
      effectId: 'eff_moving',
      sourceRepoPath: '/repo',
      targetRepoPath: '/repo',
      now: h.clock,
    })
    await kill()
    const row = (await h.store.sessions.getSession(S))!
    expect(row.deletedAt).not.toBeNull()
    expect(row.handoffTargetMachineId ?? null).toBeNull()
    expect(await h.store.machineMoves.get(opened!.move.id)).toMatchObject({
      outcome: 'session-deleted',
    })
    expect(await removals()).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Two processes (2, A)
// ---------------------------------------------------------------------------

describe('deleted by an api process; the machine process follows (2, A)', () => {
  const MACHINE = asMachineId('m-8066-two')
  const root = mkdtempSync(join(tmpdir(), 'session-remove-'))
  const registries: SessionRegistry[] = []
  const stores: SessionStore[] = []
  let files = 0
  afterEach(async () => {
    for (const reg of registries.splice(0)) await reg.dispose()
    for (const store of stores.splice(0).reverse()) await store.close()
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  async function until(check: () => boolean | Promise<boolean>, ms: number, what: string) {
    const started = performance.now()
    while (!(await check())) {
      if (performance.now() - started > ms) throw new Error(`not within ${ms} ms: ${what}`)
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
  }

  it('the resident copy and its attachments go, and the removal reaches the machine', async () => {
    const path = join(root, `podium-${++files}.db`)
    const store = await openTestStore(path, MACHINE)
    stores.push(store)
    await store.attachChangeLog()
    const api = await openTestStore(
      path,
      null,
      testStoreEngine() === 'pg' ? {} : { secondWriter: true, migrateAtBoot: false },
    )
    stores.push(api)
    await api.attachChangeLog()
    const apiWriter = ledgerFor(api, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    }).writes.system('sessions.lifecycle') as SessionWriter
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reg)
    const frames: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => frames.push(m))
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/remove',
    })
    await reg.gateway.routeDaemonFrame(MACHINE, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/remove',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    const id = sessionId as SessionId
    const resident = () => reg.live.sessions.sessions.get(id)
    await until(() => resident() !== undefined, 3_000, 'the session is resident')

    await new SessionKill({
      store: api,
      repository: NO_LIVE,
      state: NO_LIVE,
      autoContinue: NO_LIVE,
      clients: NO_LIVE,
      now: Date.now,
      failMessagesToRemovedSessions: async () => {},
    }).killSession(apiWriter, { sessionId: id })

    await until(() => resident() === undefined, 3_000, 'the follower tears the copy down')
    await until(
      () =>
        frames.some(
          (m) =>
            m.type === 'machineCommand' &&
            m.kind === SESSION_REMOVE_KIND &&
            (m.body as { sessionId?: string }).sessionId === id,
        ),
      3_000,
      'the removal is handed to the machine',
    )
  })
})
