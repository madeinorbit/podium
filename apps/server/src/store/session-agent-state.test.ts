/**
 * WHAT A SESSION'S AGENT DOES, FROM THE MACHINE'S REPORT TO THE SAVED ROW (POD-9448), on the run's
 * engine: SQLite on the store lane, Postgres on `server-store-pg`. The reports go through the
 * server's real report path.
 *
 * - A report overwrites one row and writes no change-log entry for it.
 * - A late report, a repeated one and one of the machine the session left change nothing.
 * - A start sets the row to `unknown` in the write that sets `starting`, and a report of the
 *   process before it, which arrives after the wake, is dropped.
 * - `sessionNow` answers any number of sessions in one statement, live as every saved reading.
 *
 * Numbers in parentheses are the points of the acceptance list.
 */
import {
  type AgentState,
  asMachineId,
  asSessionId,
  asUserId,
  type MachineId,
  type SessionId,
  type SessionStatus,
  savedOfAgentState,
} from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../live/relay'
import { SavedReadings } from '../modules/live-readings'
import { runCommandId, SESSION_RUN_KIND } from '../modules/sessions/run-command'
import type { SessionStore } from '../store'
import { attachHostDaemon } from '../test-support/host-daemon'
import { reportToServer } from '../test-support/machine-reports'
import { openTestStore } from '../test-support/open-test-store'
import { seedSessionRow } from '../test-support/session-row-seed'
import { countStatements } from '../test-support/statement-count'

const closers: Array<() => unknown> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of closers.splice(0).reverse()) await close()
})

const at = (second: number) =>
  new Date(Date.parse('2026-12-29T10:00:00.000Z') + second * 1000).toISOString()
const M1 = asMachineId('state-machine-1')
const M2 = asMachineId('state-machine-2')

const working: AgentState = { state: 'working', since: at(0), turnStartedAt: at(0) }
const idle: AgentState = {
  state: 'idle',
  since: at(10),
  outcome: 'done',
  turnStartedAt: at(0),
  turnFinishedAt: at(10),
  workingMsTotal: 10_000,
}
const blocked: AgentState = {
  state: 'blocked',
  since: at(5),
  turnStartedAt: at(0),
  need: {
    kind: 'permission',
    summary: 'Run the tests?',
    ask: { toolName: 'Bash', detail: 'bun test' },
  },
}

async function open(): Promise<SessionStore> {
  const store = await openTestStore(':memory:')
  closers.push(() => store.close())
  return store
}

async function row(
  store: SessionStore,
  id: string,
  over: { status?: SessionStatus; machineId?: MachineId; agentKind?: 'claude-code' | 'shell' } = {},
): Promise<SessionId> {
  await seedSessionRow(store, fixtureWriteScope(), {
    id: asSessionId(id),
    ownerUserId: asUserId('user-test-owner'),
    agentKind: over.agentKind ?? 'claude-code',
    cwd: '/w',
    title: id,
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: over.status ?? 'live',
    exitCode: null,
    durableLabel: `podium-${id}`,
    createdAt: at(0),
    lastActiveAt: at(0),
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: over.machineId ?? M1,
  })
  return asSessionId(id)
}

const save = (
  store: SessionStore,
  id: SessionId,
  state: AgentState,
  observedAt: string,
  machine = M1,
) =>
  store.savedReadings.saveSessionAgentState(
    id,
    savedOfAgentState(state, observedAt),
    observedAt,
    machine,
  )

const readings = (store: SessionStore, linked = true) =>
  new SavedReadings({
    repository: store.savedReadings,
    links: { linkedHere: () => linked, holder: 'this-process' },
    publish: () => {},
  })

const position = async (store: SessionStore) =>
  (await store.sync.changesSince(0, 10_000)).at(-1)?.seq ?? 0

describe('the saved row', () => {
  it('takes a state whole, one row, with no change-log entry (1)', async () => {
    const store = await open()
    const id = await row(store, 's-row')
    await store.attachChangeLog()
    const from = await position(store)
    for (const [n, state] of [working, blocked, idle].entries())
      expect(await save(store, id, state, at(n + 1))).toBe(true)
    expect((await store.savedReadings.sessionAgentStates([id])).size).toBe(1)
    expect((await readings(store).sessionNow([id])).get(id)?.state).toEqual(idle)
    await save(store, id, blocked, at(9))
    expect((await readings(store).sessionNow([id])).get(id)?.state).toEqual({
      ...blocked,
      turnFinishedAt: at(10),
    })
    expect(await store.sync.changesSince(from, 10_000)).toEqual([])
  })

  it('says of an error whether it can be retried and its text, until the next state or start', async () => {
    const store = await open()
    const id = await row(store, 's-error')
    const facts = async () => {
      const value = (await store.savedReadings.sessionAgentStates([id])).get(id)!.value
      const [running] = await store.savedReadings.runningSessionActivities([id])
      const { errorClass, errorRetryable, errorDetail } = value
      expect(running?.agent?.value).toMatchObject({ errorClass, errorRetryable, errorDetail })
      return [errorClass, errorRetryable, errorDetail]
    }
    const failed = (retryable: boolean, detail?: string): AgentState => ({
      state: 'error',
      since: at(1),
      error: { class: 'rate_limit', retryable, ...(detail ? { detail } : {}) },
    })
    await save(store, id, failed(false, 'Usage limit reached'), at(1))
    expect(await facts()).toEqual(['rate_limit', false, 'Usage limit reached'])
    await save(store, id, failed(true), at(2))
    expect(await facts()).toEqual(['rate_limit', true, null])
    await save(store, id, working, at(3))
    expect(await facts()).toEqual([null, null, null])
    await save(store, id, failed(true, 'Try again later'), at(4))
    await store.sessions.updateColumns(fixtureWriteScope(), id, { status: 'starting' })
    expect(await facts()).toEqual([null, null, null])
  })

  it('refuses a late value and a repeated one of the same machine (2)', async () => {
    const store = await open()
    const id = await row(store, 's-late')
    expect(await save(store, id, idle, at(20))).toBe(true)
    expect(await save(store, id, working, at(19))).toBe(false)
    expect(await save(store, id, working, at(20))).toBe(false)
    expect((await readings(store).sessionNow([id])).get(id)?.state).toEqual(idle)
  })

  it('goes with the hard delete of its session', async () => {
    const store = await open()
    const id = await row(store, 's-purged')
    await save(store, id, idle, at(1))
    await store.sessions.purgeSession(fixtureWriteScope(), id)
    expect((await store.savedReadings.sessionAgentStates([id])).size).toBe(0)
  })
})

describe('a start', () => {
  it('sets the state to unknown in the write that sets starting; the turn times stay (3)', async () => {
    const store = await open()
    const id = await row(store, 's-wake')
    await save(store, id, { ...blocked, turnFinishedAt: at(4), workingMsTotal: 9 }, at(20))
    await store.sessions.updateColumns(fixtureWriteScope(), id, { status: 'hibernated' })
    expect((await readings(store).sessionNow([id])).get(id)?.state.state).toBe('blocked')
    await store.transact(async () => {
      await store.sessions.updateColumns(fixtureWriteScope(), id, { status: 'starting' })
      const now = (await readings(store).sessionNow([id])).get(id)
      expect(now?.state).toEqual({
        state: 'unknown',
        since: expect.any(String),
        turnStartedAt: at(0),
        turnFinishedAt: at(4),
        workingMsTotal: 9,
      })
    })
    // The machine's clock goes on where it was: later is taken, earlier is not.
    expect(await save(store, id, idle, at(19))).toBe(false)
    expect(await save(store, id, working, at(21))).toBe(true)
  })

  it('that is rolled back leaves the state', async () => {
    const store = await open()
    const id = await row(store, 's-rollback', { status: 'hibernated' })
    await save(store, id, blocked, at(20))
    await expect(
      store.transact(async () => {
        await store.sessions.updateColumns(fixtureWriteScope(), id, { status: 'starting' })
        throw new Error('the hand-over failed')
      }),
    ).rejects.toThrow('the hand-over failed')
    expect((await readings(store).sessionNow([id])).get(id)?.state).toEqual(blocked)
  })

  it('of a new session writes the row; a shell has none', async () => {
    const store = await open()
    const agent = await row(store, 's-new', { status: 'starting' })
    const shell = await row(store, 's-shell', { status: 'starting', agentKind: 'shell' })
    const saved = await store.savedReadings.sessionAgentStates([agent, shell])
    expect([...saved.keys()]).toEqual([agent])
    expect(saved.get(agent)?.value.state).toBe('unknown')
    // Any clock of the machine is later than the start's row.
    expect(await save(store, agent, working, at(-1_000_000))).toBe(true)
  })

  it('on another machine takes that machine at any clock, and keeps the last finished turn', async () => {
    const store = await open()
    const id = await row(store, 's-moved')
    await save(store, id, idle, at(20))
    await store.sessions.updateColumns(fixtureWriteScope(), id, { machineId: M2 })
    // Moved and not started yet: the state of the machine it left is not the current one.
    const moved = (await readings(store).sessionNow([id])).get(id)
    expect(moved).toMatchObject({
      state: { state: 'unknown', turnFinishedAt: at(10) },
      live: false,
    })
    expect((await readings(store).readSavedReading('session.agentState', id))?.value).toMatchObject(
      { state: 'unknown' },
    )
    await store.sessions.updateColumns(fixtureWriteScope(), id, { status: 'starting' })
    // The new machine's clock is behind, and it knows no turn before its own.
    expect(await save(store, id, { state: 'working', since: at(1) }, at(1), M2)).toBe(true)
    expect((await readings(store).sessionNow([id])).get(id)?.state).toEqual({
      state: 'working',
      since: at(1),
      turnFinishedAt: at(10),
    })
  })
})

describe('sessionNow', () => {
  it('answers any number of sessions in one statement, live as the other saved readings (4)', async () => {
    const store = await open()
    const ids: SessionId[] = []
    for (let n = 0; n < 20; n++) {
      const id = await row(store, `s-now-${n}`)
      ids.push(id)
      await save(store, id, n % 2 === 0 ? working : idle, at(n + 20))
    }
    const nothing = await row(store, 's-now-nothing')
    const stopped = await row(store, 's-now-stopped', { status: 'exited' })
    await save(store, stopped, working, at(20))
    const gone = asSessionId('s-now-gone')
    await store.savedReadings.saveSessionActivity(
      ids[0]!,
      {
        busy: false,
        active: true,
        lastInputAt: null,
        lastHumanInputAt: null,
        lastOutputAt: null,
        activityAt: at(33),
        submittedAt: null,
        personSubmittedAt: null,
      },
      at(33),
      M1,
    )
    for (const linked of [true, false]) {
      const reader = readings(store, linked)
      const { result, statements } = await countStatements(store, () =>
        reader.sessionNow([...ids, nothing, stopped, gone]),
      )
      expect(statements).toBe(1)
      expect(result.size).toBe(22)
      expect(result.get(ids[0]!)).toEqual({ state: working, live: linked, activityAt: at(33) })
      expect(result.get(ids[1]!)).toEqual({ state: idle, live: linked, activityAt: null })
      expect(result.get(nothing)).toMatchObject({ state: { state: 'unknown' }, live: false })
      expect(result.get(stopped)).toMatchObject({ state: { state: 'idle' }, live: false })
      const saved = await reader.readSavedReadings('session.agentState', ids)
      for (const id of ids) expect(result.get(id)?.live).toBe(saved.get(id)?.state === 'live')
    }
  })
})

describe('a report through the server', () => {
  async function server() {
    const store = await open()
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    closers.push(() => reg.dispose())
    const machineId = store.hostMachine!.id
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await reg.gateway.routeDaemonFrame(machineId, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/w',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    const id = sessionId as SessionId
    const report = (body: Omit<MachineReportBody<'sessionAgentState'>, 'sessionId'>) =>
      reportToServer(reg, machineId, 'sessionAgentState', { sessionId: id, ...body })
    const now = async () => (await readings(store).sessionNow([id])).get(id)!.state
    return { store, reg, machineId, id, report, now }
  }

  it('saves the row and writes no change-log entry (1)', async () => {
    const s = await server()
    const from = await position(s.store)
    await s.report({ state: working, observedAt: at(1) })
    await s.report({ state: idle, observedAt: at(2) })
    expect(await s.now()).toEqual(idle)
    expect(await s.store.sync.changesSince(from, 10_000)).toEqual([])
  })

  it('a late one and a repeated one change nothing, the old field included (2)', async () => {
    const s = await server()
    const runtime = (phase: 'working' | 'idle', since: string) => ({
      phase,
      since,
      nativeSubagentCount: 0,
    })
    await s.report({ state: idle, runtime: runtime('idle', at(10)), observedAt: at(2) })
    const from = await position(s.store)
    const reactions = vi.spyOn(s.reg.bus, 'emit')
    await s.report({ state: working, runtime: runtime('working', at(0)), observedAt: at(1) })
    await s.report({ state: working, runtime: runtime('working', at(0)), observedAt: at(2) })
    expect(await s.now()).toEqual(idle)
    expect((await s.store.sessions.getSession(s.id))?.agentState?.phase).toBe('idle')
    expect(await s.store.sync.changesSince(from, 10_000)).toEqual([])
    expect(reactions).not.toHaveBeenCalledWith('issue.sessionDerived', expect.anything())
  })

  it('one of the machine the session left changes nothing (2)', async () => {
    const s = await server()
    await s.report({ state: idle, observedAt: at(2) })
    await s.store.sessions.updateColumns(fixtureWriteScope(), s.id, { machineId: M2 })
    expect(await s.report({ state: working, observedAt: at(3) })).toBe('not-yours')
    expect(await s.now()).toMatchObject({ state: 'unknown', turnFinishedAt: at(10) })
  })

  it('one of a starting session with no open run is kept (3)', async () => {
    const s = await server()
    vi.spyOn(s.store.machineCommands, 'openOfKindInPartition').mockResolvedValue(undefined)
    s.reg.live.sessions.sessions.get(s.id)!.status = 'starting'
    await s.store.sessions.updateColumns(fixtureWriteScope(), s.id, { status: 'starting' })
    await s.report({ state: working, observedAt: at(2) })
    expect(await s.now()).toEqual(working)
  })

  it('one of the process before a start is dropped until the run has started (3)', async () => {
    const s = await server()
    await s.report({ state: blocked, observedAt: at(2) })
    // The run was handed over and the machine has not said "started" yet.
    const run = vi.spyOn(s.store.machineCommands, 'openOfKindInPartition')
    let state = 'handed-over'
    let runId = 'a-wake'
    run.mockImplementation(async (_partition, kind) =>
      kind === SESSION_RUN_KIND ? ({ id: runId, state } as never) : undefined,
    )
    const session = s.reg.live.sessions.sessions.get(s.id)!
    session.status = 'starting'
    await s.store.sessions.updateColumns(fixtureWriteScope(), s.id, { status: 'starting' })
    expect(await s.now()).toMatchObject({ state: 'unknown' })
    await s.report({ state: { ...blocked, since: at(3) }, observedAt: at(3) })
    expect(await s.now()).toMatchObject({ state: 'unknown' })
    // The first report right after the run's own "started": a trust dialog blocks at once.
    state = 'running'
    await s.report({ state: { ...blocked, since: at(6) }, observedAt: at(4) })
    expect(await s.now()).toMatchObject({ state: 'blocked', since: at(6), need: blocked.need })
    // Before a session's first run there was no process: whatever is reported is its own.
    state = 'handed-over'
    runId = runCommandId.forFirstStart(s.id)
    await s.report({ state: { ...working, since: at(7) }, observedAt: at(5) })
    expect(await s.now()).toMatchObject({ state: 'working', since: at(7) })
  })
})
