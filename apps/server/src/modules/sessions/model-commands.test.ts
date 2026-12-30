/**
 * A MODEL CHANGE AND A COMPACTION ARE MACHINE COMMANDS (POD-8065), on both engines.
 *
 * The roles are played apart, over one workspace store:
 * - THE API ROLE: the store with its data composition's ledger (`composeWorkspaceLedger`, what
 *   `composeData` composes) and the kinds' requests: no registry, no session object, no
 *   machine link. Every live module it could reach throws.
 * - THE MACHINE ROLE: a machine command service with a link to the machine, which hands the
 *   command over and applies the machine's result in the report batch's transaction. A second
 *   service over the same store is another process (a server restart).
 * - THE BACKGROUND WORKER: the expiry job, run by a job runner with no machine command service.
 */
import {
  asMachineId,
  asSessionId,
  type EffectTarget,
  firstAdminMemberId,
  type UserId,
} from '@podium/model'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type CommandPrincipal, userCommandPrincipal } from '../../command-principal'
import { composeWorkspaceLedger, type LedgerComposition } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { commandRecordInput } from '../effects/published-input'
import { createJobKinds } from '../jobs/kinds'
import {
  cancelMachineCommand,
  commandEndedContext,
  commandIdOfEffect,
  createMachineCommand,
  endCommandsOfDeletedMachine,
  getMachineCommand,
  insertAnsweredRecord,
  isAnswered,
  isRefusal,
  MACHINE_COMMAND_EXPIRE_JOB,
  MachineCommandService,
  machineCommandKinds,
  type ServerCommandStatus,
} from '../machine-commands'
import { defineMachineCommandSweepJobs } from '../machine-commands/sweep-job-kinds'
import { MachineNudges } from '../machine-nudges'
import {
  SESSION_COMPACT_KIND,
  SESSION_CONFIGURE_KIND,
  SESSION_MODEL_COMMAND_START_WITHIN_MS,
  writeGrantedModel,
} from './model-commands'

const M = asMachineId('m-8065')
const OTHER = asMachineId('m-8065-other')
const S = asSessionId('ses-8065')
const DB = 'daemon-db-8065'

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
let asked = 0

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
  store: SessionStore,
  admin: UserId,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await store.sessions.insertSession(fixtureWriteScope(), {
    id: S,
    ownerUserId: admin,
    agentKind: 'codex',
    model: 'gpt-5-codex',
    requestedModel: 'gpt-5-codex',
    requestedEffort: 'medium',
    cwd: '/work',
    title: 'Work',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    durableLabel: 'ses-8065-label',
    createdAt: '2026-12-10T00:00:00.000Z',
    finalActivityAt: '2026-12-10T00:00:00.000Z',
    lastResumedAt: null,
    machineId: M,
    archived: false,
    workState: null,
    ...extra,
  } as never)
}

beforeEach(async () => {
  const store = await openTestStore(':memory:')
  const admin = firstAdminMemberId()
  for (const [id, name] of [
    [M, 'build-box'],
    [OTHER, 'other-box'],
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
  await seedSession(store, admin)
  // What `composeData` composes for an api process, and the job runner for the worker.
  await store.attachChangeLog()
  const { ledger } = composeWorkspaceLedger(store, { now: Date.now })
  h = {
    store,
    ledger,
    admin,
    clock: Date.now(),
    linked: false,
    frames: [],
    service: undefined as unknown as MachineCommandService,
    nudges: undefined as unknown as MachineNudges,
  }
  h.service = newService()
})

afterEach(async () => {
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

const person = (): CommandPrincipal => userCommandPrincipal(h.store.workspaceId, h.admin, 'admin')

/** The services a request could reach: none of these kinds' permission checks reads one. */
const NO_SERVICES = new Proxy(
  {},
  {
    get: () => {
      throw new Error('an api request reached a live module')
    },
  },
) as never

type Kind = typeof SESSION_CONFIGURE_KIND | typeof SESSION_COMPACT_KIND

/**
 * A person's `effects.create` of the kind, as the api role serves it: the request's permission
 * check and build on rows, then the record and the command in one unit of work.
 */
async function ask(
  kind: Kind,
  input: Record<string, unknown>,
  principal: CommandPrincipal = person(),
): Promise<{ id: string; refused?: unknown; answered?: boolean }> {
  const id = `eff_8065_${++asked}`
  const status = machineCommandKinds.get(kind)!.status as ServerCommandStatus<unknown>
  const request = status.request!
  const target: EffectTarget = { kind: 'session', id: S }
  const context = { store: h.store, services: NO_SERVICES }
  if ((await request.allowed(target, principal, context)) === undefined) {
    return { id, refused: 'unauthorized' }
  }
  const parsed = request.input.parse(input)
  return await h.store.transact(async () => {
    const writer = h.ledger.writes.system('effects.system')
    const built = await request.build(parsed, target, principal, {
      ...context,
      staged: {},
      writer,
      now: Date.now(),
    })
    if (isRefusal(built)) return { id, refused: built }
    if (isAnswered(built)) {
      await insertAnsweredRecord(
        h.store,
        status,
        {
          effectId: id,
          kind,
          machineId: built.machineId,
          target,
          input: parsed,
          onBehalfOf: h.admin,
        },
        built.answered,
        h.clock,
        writer,
      )
      return { id, answered: true }
    }
    await createMachineCommand(
      h.store,
      {
        effectId: id,
        kind,
        machineId: built.machineId,
        partition: built.partition,
        body: built.body,
        onBehalfOf: h.admin,
        ...(built.startBy === undefined ? {} : { startBy: built.startBy }),
      },
      { now: h.clock, record: { writer } },
    )
    return { id }
  })
}

/** Another process changes the session row (a park, a move, a removal), through its writer. */
async function writeRow(
  write: (scope: Parameters<SessionStore['sessions']['updateColumns']>[0]) => Promise<unknown>,
) {
  await h.ledger.writes.system('sessions.daemon').commit({ write })
}

/** The stored command's start limit (the request takes it from the clock). */
const startByOf = async (id: string): Promise<number> =>
  (await h.store.machineCommands.get(commandIdOfEffect(id)))!.startBy!

const record = async (id: string) => (await h.store.effects.get(id)) as EffectRow
const command = async (id: string) => await getMachineCommand(h.store, commandIdOfEffect(id))
const row = async () => (await h.store.sessions.getSession(S))!
const pair = async () => {
  const r = await row()
  return { model: r.requestedModel ?? null, effort: r.requestedEffort ?? null }
}
const EARLIER = { model: 'gpt-5-codex', effort: 'medium' }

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

const handed = (id: string) =>
  h.frames.filter(
    (m): m is MachineCommandMessage =>
      m.type === 'machineCommand' && m.id === commandIdOfEffect(id),
  )

/** The machine's result, in one report batch's transaction (the machine role). */
async function result(
  id: string,
  end: { state: 'succeeded' | 'failed' | 'unknown'; reason?: string; result?: unknown },
): Promise<void> {
  const [sent] = handed(id)
  await h.store.transact(async () => {
    await h.service.reportStarted(M, { epoch: sent?.epoch ?? 0, id: commandIdOfEffect(id) })
    await h.service.reportResult(M, {
      epoch: sent?.epoch ?? 0,
      id: commandIdOfEffect(id),
      state: end.state,
      ...(end.reason === undefined ? {} : { reason: end.reason }),
      ...(end.result === undefined ? {} : { result: end.result }),
    })
  })
  await flush()
}

const granted = (patch: { model?: string; effort?: string }) => ({
  state: 'succeeded' as const,
  result: { ok: true, effective: 'next-turn', granted: patch },
})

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

const nothingParked = async () => expect(await h.store.machineReports.parkedAll(10)).toEqual([])

describe('the request (api role, rows only)', () => {
  it('1: stores the command and a pending record, writes no session column, and limits the start to a minute', async () => {
    const before = Date.now()
    const { id, refused } = await ask(SESSION_CONFIGURE_KIND, { model: 'gpt-5.1-codex-max' })
    const after = Date.now()
    expect(refused).toBeUndefined()
    const stored = await command(id)
    expect(stored).toMatchObject({
      kind: SESSION_CONFIGURE_KIND,
      machineId: M,
      partition: `session:${S}`,
      state: 'waiting',
      onBehalfOf: h.admin,
      body: { sessionId: S, model: 'gpt-5.1-codex-max' },
    })
    // The start limit and the daemon's limit are one instant, a minute after the request.
    const startBy = await startByOf(id)
    expect((stored!.body as { notAfter: number }).notAfter).toBe(startBy)
    expect(startBy).toBeGreaterThanOrEqual(before + 60_000)
    expect(startBy).toBeLessThanOrEqual(after + 60_000)
    expect(SESSION_MODEL_COMMAND_START_WITHIN_MS).toBe(60_000)
    expect(await record(id)).toMatchObject({
      kind: SESSION_CONFIGURE_KIND,
      status: 'pending',
      target: { kind: 'session', id: S },
      machineId: M,
    })
    // Between the creation and the end the row still holds the earlier pair.
    expect(await pair()).toEqual(EARLIER)
    // Published: the model and effort chosen, never the start limit.
    expect(commandRecordInput(SESSION_CONFIGURE_KIND, stored!.body)).toEqual({
      model: 'gpt-5.1-codex-max',
    })
  })

  it('3c: a session that is not running is refused not_running; no command, no record', async () => {
    await writeRow(
      async (scope) => await h.store.sessions.updateColumns(scope, S, { status: 'hibernated' }),
    )
    for (const kind of [SESSION_CONFIGURE_KIND, SESSION_COMPACT_KIND] as const) {
      const { id, refused } = await ask(kind, kind === SESSION_CONFIGURE_KIND ? { model: 'x' } : {})
      expect(refused).toMatchObject({
        kind: 'conflict',
        message: expect.stringMatching(/not running/),
      })
      expect(await command(id)).toBeUndefined()
      expect(await h.store.effects.get(id)).toBeUndefined()
    }
  })

  it('22: a session under an open move is refused handoff-open', async () => {
    await writeRow(
      async (scope) =>
        await h.store.sessions.updateColumns(scope, S, { handoffTargetMachineId: OTHER }),
    )
    const { id, refused } = await ask(SESSION_COMPACT_KIND, {})
    expect(refused).toMatchObject({
      kind: 'conflict',
      message: 'The session is moving to another machine; try again when it is there',
    })
    expect(await command(id)).toBeUndefined()
  })

  it('3c: a change to the pair the row holds creates no command; with a change on its way it does', async () => {
    const same = await ask(SESSION_CONFIGURE_KIND, { model: 'gpt-5-codex', effort: 'medium' })
    expect(same.answered).toBe(true)
    expect(await command(same.id)).toBeUndefined()
    expect(await record(same.id)).toMatchObject({
      status: 'succeeded',
      result: { ok: true, effective: 'next-turn' },
    })
    const other = await ask(SESSION_CONFIGURE_KIND, { model: 'gpt-5.1-codex-max' })
    const back = await ask(SESSION_CONFIGURE_KIND, { model: 'gpt-5-codex' })
    expect(back.answered).toBeUndefined()
    expect((await command(back.id))?.state).toBe('waiting')
    expect((await command(other.id))?.state).toBe('waiting')
  })

  it("someone who may not command the session is refused at the target; another member's session is none of theirs", async () => {
    const stranger = userCommandPrincipal(h.store.workspaceId, 'usr_stranger' as UserId, 'member')
    expect((await ask(SESSION_CONFIGURE_KIND, { model: 'x' }, stranger)).refused).toBe(
      'unauthorized',
    )
  })
})

describe('the end writes the requested pair (3, 3a)', () => {
  it('succeeded, applied by the machine role: the granted pair, written by the end handler', async () => {
    const { id } = await ask(SESSION_CONFIGURE_KIND, { model: 'gpt-5.1-codex-max', effort: 'high' })
    await connect()
    expect(handed(id)).toHaveLength(1)
    expect(await pair()).toEqual(EARLIER)
    await result(id, granted({ model: 'gpt-5.1-codex-max', effort: 'high' }))
    expect(await pair()).toEqual({ model: 'gpt-5.1-codex-max', effort: 'high' })
    expect(await record(id)).toMatchObject({
      status: 'succeeded',
      result: { ok: true, effective: 'next-turn' },
    })
    await nothingParked()
  })

  it('failed not_running: the earlier pair; the record keeps the reason and the driver words', async () => {
    const { id } = await ask(SESSION_CONFIGURE_KIND, { model: 'x' })
    await connect()
    await result(id, {
      state: 'failed',
      reason: 'not_running',
      result: { reason: 'not_running', detail: 'session is not behind the runtime contract' },
    })
    expect(await pair()).toEqual(EARLIER)
    expect(await record(id)).toMatchObject({
      status: 'failed',
      error: { code: 'not_running' },
      result: { reason: 'not_running' },
    })
  })

  it('unknown (the machine was removed after the hand-over): the earlier pair, "not confirmed"', async () => {
    const { id } = await ask(SESSION_CONFIGURE_KIND, { model: 'x' })
    await connect()
    await h.store.transact(async () => await endCommandsOfDeletedMachine(h.store, M, h.clock))
    expect((await command(id))?.state).toBe('unknown')
    expect(await pair()).toEqual(EARLIER)
    expect((await record(id)).status).toBe('unknown')
    await nothingParked()
  })

  it('6: cancelled before the hand-over: nothing changes, and the machine never gets it', async () => {
    const { id } = await ask(SESSION_CONFIGURE_KIND, { model: 'x' })
    await cancelMachineCommand(h.store, commandIdOfEffect(id))
    expect((await command(id))?.state).toBe('cancelled')
    await connect()
    expect(handed(id)).toEqual([])
    expect(await pair()).toEqual(EARLIER)
    expect((await record(id)).status).toBe('cancelled')
  })

  it('two changes queue in the session partition: after both succeeded, the second pair is on the row', async () => {
    const first = await ask(SESSION_CONFIGURE_KIND, { model: 'first' })
    const second = await ask(SESSION_CONFIGURE_KIND, { model: 'second', effort: 'low' })
    await connect()
    await result(first.id, granted({ model: 'first' }))
    await flush()
    await result(second.id, granted({ model: 'second', effort: 'low' }))
    expect(await pair()).toEqual({ model: 'second', effort: 'low' })
  })

  it('2: a server restart between the hand-over and the result: another process applies it, once', async () => {
    const { id } = await ask(SESSION_CONFIGURE_KIND, { model: 'after-restart' })
    await connect()
    expect(handed(id)).toHaveLength(1)
    // The machine process stops; another one takes the machine's link.
    await h.service.close()
    await h.nudges.close()
    h.frames = []
    h.service = newService()
    await connect()
    // A handed-over command is not handed over again, and is never stored as "not running".
    expect((await command(id))?.state).not.toBe('failed')
    await h.store.transact(async () => {
      await h.service.reportStarted(M, { epoch: 0, id: commandIdOfEffect(id) })
      await h.service.reportResult(M, {
        epoch: 0,
        id: commandIdOfEffect(id),
        ...granted({ model: 'after-restart' }),
      })
    })
    await flush()
    expect(await pair()).toEqual({ model: 'after-restart', effort: 'medium' })
    expect((await record(id)).status).toBe('succeeded')
  })
})

describe('time limits on both sides of the hand-over (3, C)', () => {
  it('3: not handed over: the worker expires both kinds after the minute; "Too late"; the row is unchanged', async () => {
    const configure = await ask(SESSION_CONFIGURE_KIND, { model: 'x' })
    const compact = await ask(SESSION_COMPACT_KIND, {})
    const startBy = Math.max(await startByOf(configure.id), await startByOf(compact.id))
    await workerExpiry(startBy - 1_000)
    expect((await command(configure.id))?.state).toBe('waiting')
    await workerExpiry(startBy + 1)
    for (const id of [configure.id, compact.id]) {
      expect((await command(id))?.state).toBe('expired')
      const ended = await record(id)
      expect(ended.status).toBe('expired')
      expect(ended.error).toMatchObject({ code: 'start-by-passed' })
      expect(ended.error?.message).toMatch(/^Too late/)
    }
    // It never runs later.
    await connect()
    expect(handed(configure.id)).toEqual([])
    expect(await pair()).toEqual(EARLIER)
    await nothingParked()
  })

  it('C: handed over, the worker never expires it; the daemon ends it too-late or timed-out itself', async () => {
    const { id } = await ask(SESSION_CONFIGURE_KIND, { model: 'x' })
    await connect()
    await workerExpiry(h.clock + 10 * 60_000)
    expect((await command(id))?.state).not.toBe('expired')
    expect((await command(id))?.handedOver).toBe(true)
    await result(id, { state: 'failed', reason: 'too-late' })
    expect(await pair()).toEqual(EARLIER)
    expect(await record(id)).toMatchObject({ status: 'failed', error: { code: 'too-late' } })
  })
})

describe('the end handler never throws for what it can expect (B)', () => {
  const ended = (body: unknown, end: { state: 'succeeded' | 'failed'; result?: unknown }) => ({
    id: 'effect:eff_direct',
    machineId: M,
    seq: 1,
    kind: SESSION_CONFIGURE_KIND,
    partition: `session:${S}`,
    body,
    onBehalfOf: h.admin,
    state: end.state,
    reason: null,
    result: end.result,
    cancelRequested: false,
    handedOver: true,
    createdAt: h.clock,
    endedAt: h.clock,
  })

  it('the session it serves is missing, or was deleted meanwhile: absent, nothing thrown', async () => {
    const view = ended(
      { sessionId: 'ses-gone', model: 'x', notAfter: h.clock + 60_000 },
      granted({ model: 'x' }),
    )
    expect(
      await h.store.transact(
        async () => await writeGrantedModel(view, commandEndedContext(h.store)),
      ),
    ).toBe('absent')
    const { id } = await ask(SESSION_CONFIGURE_KIND, { model: 'late' })
    await connect()
    await writeRow(
      async (scope) =>
        await h.store.sessions.softDeleteSessions(
          scope,
          [S],
          new Date(h.clock).toISOString(),
          'standalone',
        ),
    )
    await result(id, granted({ model: 'late' }))
    expect((await record(id)).status).toBe('succeeded')
    await nothingParked()
  })

  it('the same end twice: the same pair, nothing thrown', async () => {
    const view = ended(
      { sessionId: S, model: 'twice', notAfter: h.clock + 60_000 },
      granted({ model: 'twice' }),
    )
    for (let n = 0; n < 2; n++) {
      expect(
        await h.store.transact(
          async () => await writeGrantedModel(view, commandEndedContext(h.store)),
        ),
      ).toBe('updated')
    }
    expect(await pair()).toEqual({ model: 'twice', effort: 'medium' })
  })

  it('a result of another shape, or any other end, writes nothing', async () => {
    for (const view of [
      ended(
        { sessionId: S, model: 'x', notAfter: 1 },
        { state: 'succeeded', result: { ok: true } },
      ),
      ended({ sessionId: S, model: 'x', notAfter: 1 }, { state: 'failed' }),
    ]) {
      expect(
        await h.store.transact(
          async () => await writeGrantedModel(view, commandEndedContext(h.store)),
        ),
      ).toBe('not-granted')
    }
    expect(await pair()).toEqual(EARLIER)
  })
})

describe('every role knows the kinds (A)', () => {
  it('both kinds have a status a person may ask for, and the configure has its end handler', () => {
    for (const kind of [SESSION_CONFIGURE_KIND, SESSION_COMPACT_KIND]) {
      expect(machineCommandKinds.get(kind)?.status?.request).toBeDefined()
      expect(machineCommandKinds.get(kind)?.recheck).toBe('use')
    }
    expect(machineCommandKinds.endedHandlers(SESSION_CONFIGURE_KIND)).toHaveLength(1)
  })
})
