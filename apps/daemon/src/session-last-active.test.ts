/**
 * Each session's last-active time on the daemon (POD-7678, POD-8052), over a real daemon database
 * with the production kind declarations: which frames and which stored agent states set it, cut to
 * whole seconds; a time that is not newer stores nothing; the value of a session that ended goes;
 * the declared smallest gap. The later blocks send through the real sender to the fake server of
 * `fixtures/report-server.ts`, with the clock faked: the rate, a link that is down, the end of a
 * session, a daemon restart, and an agent that works silently. Numbers in parentheses are the
 * points of the POD-7678 acceptance list; `8052:` marks the points of POD-8052.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ObservedAgentState } from '@podium/harness'
import {
  type AgentRuntimeState,
  asSessionId,
  CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS,
  isAgentConfirmedComputing,
  type SessionId,
} from '@podium/model'
import {
  type DaemonMessage,
  type RuntimeEvent,
  SESSION_LAST_ACTIVE_MIN_GAP_MS,
  SessionLastActiveReport,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentStateOwner } from './agent-state'
import { daemonDatabaseIdentity, machineReportsOf, openAgentStateStore } from './db'
import {
  type FakeReportServerState,
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from './fixtures/report-server'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from './fixtures/report-store'
import { MachineReportSender } from './machine-reports/sender'
import { createSessionLastActive, lastActiveSecond } from './session-last-active'

const ONE = asSessionId('last-active-one')
const TWO = asSessionId('last-active-two')

afterEach(() => {
  releaseTestReportStores()
  vi.useRealTimers()
})

function daemon() {
  const reports = testReportStore(mkdtempSync(join(tmpdir(), 'podium-session-last-active-')))
  const { store, kinds } = machineReportsOf(reports)
  const lastActive = createSessionLastActive({
    report: kinds.sessionLastActive,
    releaseGap: vi.fn(),
  })
  return {
    lastActive,
    store,
    /** The current value of each session. */
    values: () =>
      kinds.sessionLastActive
        .values()
        .map((body) => SessionLastActiveReport.parse(body))
        .sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1)),
    /** The reports that wait for the server. */
    waiting: () =>
      store
        .pending(100)
        .filter((row) => row.type === 'sessionLastActive')
        .map((row) => JSON.parse(row.body) as SessionLastActiveReport),
  }
}

/** A stored agent state of `phase`, observed at `at`. */
function observedState(phase: AgentRuntimeState['phase'], at: string): ObservedAgentState {
  return {
    phase,
    since: '2026-12-03T10:00:00.000Z',
    nativeSubagentCount: 0,
    stateSource: 'poll',
    stateConfidence: 0.7,
    stateObservedAt: at,
  }
}

/** A runtime event frame of `t`, at `at`, as the daemon sends it. */
function runtimeEvent(sessionId: string, t: string, at: string): DaemonMessage {
  return {
    type: 'runtimeEvent',
    sessionId,
    deliveryId: `${t}-${at}`,
    event: { t, at },
  } as unknown as DaemonMessage
}

describe("a session's last-active time on the daemon", () => {
  it('a runtime event sets its session time, cut to whole seconds', () => {
    const d = daemon()
    d.lastActive.sent(runtimeEvent(ONE, 'item', '2026-12-03T10:00:05.750Z'))
    expect(d.values()).toEqual([{ sessionId: ONE, at: '2026-12-03T10:00:05.000Z' }])
    expect(d.waiting()).toEqual([{ sessionId: ONE, at: '2026-12-03T10:00:05.000Z' }])
  })

  it('metadata and transcript resets, and frames that are no runtime event, set nothing', () => {
    const d = daemon()
    d.lastActive.sent(runtimeEvent(ONE, 'metadata', '2026-12-03T10:00:05.000Z'))
    d.lastActive.sent(runtimeEvent(ONE, 'transcript-reset', '2026-12-03T10:00:06.000Z'))
    d.lastActive.sent({ type: 'agentExit', sessionId: ONE, code: 0 } as DaemonMessage)
    d.lastActive.sent(runtimeEvent(ONE, 'item', 'not a time'))
    expect(d.values()).toEqual([])
    expect(d.waiting()).toEqual([])
  })

  it('a time that is not newer stores nothing; a newer one replaces the waiting value', () => {
    const d = daemon()
    d.lastActive.sent(runtimeEvent(ONE, 'item', '2026-12-03T10:00:05.000Z'))
    const before = d.store.position()
    d.lastActive.sent(runtimeEvent(ONE, 'turn', '2026-12-03T10:00:05.900Z'))
    d.lastActive.sent(runtimeEvent(ONE, 'state', '2026-12-03T10:00:01.000Z'))
    expect(d.store.position()).toEqual(before)
    d.lastActive.sent(runtimeEvent(ONE, 'item', '2026-12-03T10:00:09.000Z'))
    expect(d.values()).toEqual([{ sessionId: ONE, at: '2026-12-03T10:00:09.000Z' }])
    expect(d.waiting()).toEqual([{ sessionId: ONE, at: '2026-12-03T10:00:09.000Z' }])
  })

  it('drop removes the value of a session that ended; retain keeps only the held sessions', () => {
    const d = daemon()
    d.lastActive.sent(runtimeEvent(ONE, 'item', '2026-12-03T10:00:05.000Z'))
    d.lastActive.sent(runtimeEvent(TWO, 'item', '2026-12-03T10:00:06.000Z'))
    d.lastActive.drop(ONE)
    expect(d.values()).toEqual([{ sessionId: TWO, at: '2026-12-03T10:00:06.000Z' }])
    d.lastActive.retain(new Set([ONE]))
    expect(d.values()).toEqual([])
  })

  it('the kind is declared with the shared smallest gap', () => {
    const d = daemon()
    expect(d.store.declared().get('sessionLastActive')).toMatchObject({
      form: 'value',
      minGapMs: SESSION_LAST_ACTIVE_MIN_GAP_MS,
    })
    expect(SESSION_LAST_ACTIVE_MIN_GAP_MS).toBe(300_000)
  })

  it('the smallest gap is at most half the age a working agent stays confirmed for (8052: 7, 14)', () => {
    expect(SESSION_LAST_ACTIVE_MIN_GAP_MS).toBeLessThanOrEqual(
      CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS / 2,
    )
  })

  it('a live observation of a working or compacting agent sets its observation time (8052: 6)', () => {
    const d = daemon()
    d.lastActive.observed(ONE, observedState('working', '2026-12-03T10:00:05.750Z'), false)
    expect(d.values()).toEqual([{ sessionId: ONE, at: '2026-12-03T10:00:05.000Z' }])
    d.lastActive.observed(ONE, observedState('compacting', '2026-12-03T10:00:09.000Z'), false)
    expect(d.values()).toEqual([{ sessionId: ONE, at: '2026-12-03T10:00:09.000Z' }])
  })

  it('an idle, waiting, replayed or unobserved state sets nothing (8052: 6)', () => {
    const d = daemon()
    for (const phase of ['idle', 'needs_user', 'unknown', 'errored', 'ended'] as const)
      d.lastActive.observed(ONE, observedState(phase, '2026-12-03T10:00:05.000Z'), false)
    d.lastActive.observed(ONE, observedState('working', '2026-12-03T10:00:06.000Z'), true)
    const { stateObservedAt: _at, ...unobserved } = observedState(
      'working',
      '2026-12-03T10:00:07.000Z',
    )
    d.lastActive.observed(ONE, unobserved, false)
    expect(d.values()).toEqual([])
    expect(d.waiting()).toEqual([])
  })

  it('lastActiveSecond floors to the second and refuses a time that does not parse', () => {
    expect(lastActiveSecond('2026-12-03T10:00:05.999Z')).toBe('2026-12-03T10:00:05.000Z')
    expect(lastActiveSecond('nope')).toBeUndefined()
  })
})

/** A daemon whose reports go through the real sender to a fake server. */
function linkedDaemon(server: FakeReportServerState, dir?: string) {
  const at = dir ?? mkdtempSync(join(tmpdir(), 'podium-session-last-active-linked-'))
  const reports = testReportStore(at)
  const { store, kinds } = machineReportsOf(reports)
  const sent: ReceivedFrame[] = []
  const d = {
    dir: at,
    reports,
    store,
    up: true,
    lastActive: createSessionLastActive({
      report: kinds.sessionLastActive,
      releaseGap: (valueKey) => d.sender.releaseGap(valueKey),
    }),
    values: () =>
      kinds.sessionLastActive.values().map((body) => SessionLastActiveReport.parse(body)),
    /** Every frame the server received, saved reports flattened. */
    frames: sent,
    /** The sessionLastActive reports the server saved, in order. */
    saved: () =>
      sent
        .filter((f) => f.type === 'sessionLastActive')
        .map((f) => ({
          sessionId: (f as SessionLastActiveReport).sessionId,
          at: (f as SessionLastActiveReport).at,
        })),
    sender: undefined as unknown as MachineReportSender,
  }
  d.sender = new MachineReportSender({
    store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: loopbackReportServer(server, sent, () => d.sender),
    linked: () => d.up,
  })
  return d
}

/** Let the sender and the fake server finish their turns. */
async function settle(d: ReturnType<typeof linkedDaemon>): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await d.sender.idle()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

const iso = (ms: number) => new Date(ms).toISOString()

describe("a session's last-active time through the sender", () => {
  it('20 minutes of runtime events every 5 s then a stop sends six reports, the final one at the stop (8051)', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'Date'],
      now: Date.parse('2026-12-04T10:00:00.000Z'),
    })
    const d = linkedDaemon(fakeReportServerState())
    d.sender.linkUp()
    await settle(d)
    const start = Date.now()
    d.lastActive.sent(runtimeEvent(ONE, 'item', iso(start)))
    await settle(d)
    for (let second = 5; second <= 20 * 60; second += 5) {
      await vi.advanceTimersByTimeAsync(5_000)
      d.lastActive.sent(runtimeEvent(ONE, 'item', iso(Date.now())))
      await settle(d)
    }
    expect(d.saved()).toHaveLength(5)
    d.lastActive.drop(ONE)
    await settle(d)
    expect(Date.now() - start).toBe(20 * 60_000)
    expect(d.saved()).toHaveLength(6)
    expect(d.saved().map((report) => (Date.parse(report.at) - start) / 1000)).toEqual([
      0, 295, 595, 895, 1195, 1200,
    ])
    expect(d.values()).toEqual([])
    expect(d.store.waiting().count).toBe(0)
    await vi.advanceTimersByTimeAsync(SESSION_LAST_ACTIVE_MIN_GAP_MS)
    expect(d.saved()).toHaveLength(6)
  })

  for (const end of ['drop', 'retain'] as const) {
    it(`${end} releases the final value 10 s after a send, while a held session keeps its gap (8051)`, async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'Date'],
        now: Date.parse('2026-12-04T10:00:00.000Z'),
      })
      const d = linkedDaemon(fakeReportServerState())
      d.sender.linkUp()
      await settle(d)
      for (const id of [ONE, TWO]) d.lastActive.sent(runtimeEvent(id, 'item', iso(Date.now())))
      await settle(d)
      await vi.advanceTimersByTimeAsync(10_000)
      const final = iso(Date.now())
      for (const id of [ONE, TWO]) d.lastActive.sent(runtimeEvent(id, 'item', final))
      await settle(d)
      expect(d.saved()).toHaveLength(2)
      if (end === 'drop') d.lastActive.drop(ONE)
      else d.lastActive.retain(new Set([TWO]))
      await settle(d)
      expect(d.saved()).toHaveLength(3)
      expect(d.saved().at(-1)).toEqual({ sessionId: ONE, at: final })
      expect(d.values()).toEqual([{ sessionId: TWO, at: final }])
      expect(d.store.pending(100).filter((row) => row.type === 'sessionLastActive')).toHaveLength(1)
    })
  }

  it('a restart forgets the sender gap: the first new value goes at once (8051)', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'Date'],
      now: Date.parse('2026-12-04T10:00:00.000Z'),
    })
    const server = fakeReportServerState()
    const d = linkedDaemon(server)
    d.sender.linkUp()
    await settle(d)
    d.lastActive.sent(runtimeEvent(ONE, 'item', iso(Date.now())))
    await settle(d)
    const epoch = server.epoch
    await vi.advanceTimersByTimeAsync(10_000)
    d.lastActive.sent(runtimeEvent(ONE, 'item', iso(Date.now())))
    await settle(d)
    expect(d.saved()).toHaveLength(1)
    d.sender.close()
    closeTestReportStore(d.reports)
    const again = linkedDaemon(server, d.dir)
    again.sender.linkUp()
    await settle(again)
    expect(server.epoch).toBe(epoch)
    expect(again.saved()).toEqual([{ sessionId: ONE, at: iso(Date.now()) }])
    expect(again.store.waiting().count).toBe(0)
  })

  it('continuous activity for 5 gaps sends the first value at once, then at most one per gap, the last one last (7)', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'Date'],
      now: Date.parse('2026-12-04T10:00:00.000Z'),
    })
    const d = linkedDaemon(fakeReportServerState())
    d.sender.linkUp()
    await settle(d)
    const start = Date.now()
    d.lastActive.sent(runtimeEvent(ONE, 'item', iso(Date.now())))
    await settle(d)
    // The first value goes at once.
    expect(d.saved()).toEqual([{ sessionId: ONE, at: iso(start) }])
    let last = start
    // Events for five whole gaps: the last one a second before the fifth gap ends.
    while (Date.now() - start < 5 * SESSION_LAST_ACTIVE_MIN_GAP_MS - 1_000) {
      await vi.advanceTimersByTimeAsync(1_000)
      last = Date.now()
      d.lastActive.sent(runtimeEvent(ONE, 'item', iso(last)))
    }
    // After the last event, wait out one more gap so that the last value is due.
    await vi.advanceTimersByTimeAsync(SESSION_LAST_ACTIVE_MIN_GAP_MS)
    await settle(d)
    const saved = d.saved()
    expect(saved.length).toBeLessThanOrEqual(6)
    expect(saved.at(-1)).toEqual({ sessionId: ONE, at: lastActiveSecond(iso(last)) })
    // Each report after the first is at least one gap after the one before.
    const times = saved.map((r) => Date.parse(r.at))
    for (let i = 1; i < times.length; i++)
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(
        SESSION_LAST_ACTIVE_MIN_GAP_MS - 1_000,
      )
    expect(d.store.waiting().count).toBe(0)
  })

  it('an idle session sets and sends nothing (8)', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'Date'],
      now: Date.parse('2026-12-04T10:00:00.000Z'),
    })
    const d = linkedDaemon(fakeReportServerState())
    d.sender.linkUp()
    await settle(d)
    const before = d.store.position()
    await vi.advanceTimersByTimeAsync(5 * SESSION_LAST_ACTIVE_MIN_GAP_MS)
    await settle(d)
    expect(d.saved()).toEqual([])
    expect(d.values()).toEqual([])
    expect(d.store.position().issued).toBe(before.issued)
  })

  it('1,000 runtime events within one second store at most one value change (9)', () => {
    const d = daemon()
    const before = d.store.position().issued
    const second = Date.parse('2026-12-04T10:00:07.000Z')
    for (let i = 0; i < 1_000; i++)
      d.lastActive.sent(runtimeEvent(ONE, 'item', iso(second + (i % 1_000))))
    expect(d.store.position().issued - before).toBeLessThanOrEqual(1)
    expect(d.values()).toEqual([{ sessionId: ONE, at: iso(second) }])
  })

  it('a session that ends: its last value still reaches the server; then none is held, and a new epoch reports none (10)', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'Date'],
      now: Date.parse('2026-12-04T10:00:00.000Z'),
    })
    const server = fakeReportServerState()
    const d = linkedDaemon(server)
    d.sender.linkUp()
    await settle(d)
    d.lastActive.sent(runtimeEvent(ONE, 'item', '2026-12-04T10:00:00.000Z'))
    d.lastActive.sent(runtimeEvent(TWO, 'item', '2026-12-04T10:00:00.000Z'))
    await settle(d)
    // A later time waits for the gap; then the session ends.
    await vi.advanceTimersByTimeAsync(5_000)
    d.lastActive.sent(runtimeEvent(ONE, 'item', '2026-12-04T10:00:05.000Z'))
    d.lastActive.drop(ONE)
    await settle(d)
    expect(d.saved().filter((r) => r.sessionId === ONE)).toEqual([
      { sessionId: ONE, at: '2026-12-04T10:00:00.000Z' },
      { sessionId: ONE, at: '2026-12-04T10:00:05.000Z' },
    ])
    expect(d.values()).toEqual([{ sessionId: TWO, at: '2026-12-04T10:00:00.000Z' }])
    // A new report epoch (the server's history started over) reports the held values again:
    // the ended session's is not among them.
    d.sender.close()
    closeTestReportStore(d.reports)
    const again = linkedDaemon(fakeReportServerState(), d.dir)
    again.sender.linkUp()
    for (let i = 0; i < 10 && again.saved().length === 0; i++) await settle(again)
    expect(again.saved()).toEqual([{ sessionId: TWO, at: '2026-12-04T10:00:00.000Z' }])
  })

  it('20 minutes offline: the same epoch sends one waiting value once, with nothing restated (8051)', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'Date'],
      now: Date.parse('2026-12-04T10:00:00.000Z'),
    })
    const server = fakeReportServerState()
    const d = linkedDaemon(server)
    d.sender.linkUp()
    await settle(d)
    d.lastActive.sent(runtimeEvent(ONE, 'item', '2026-12-04T10:00:00.000Z'))
    await settle(d)
    const epoch = server.epoch
    const from = d.frames.length
    d.sender.linkDown()
    d.up = false
    for (let s = 5; s <= 20 * 60; s += 5) {
      await vi.advanceTimersByTimeAsync(5_000)
      d.lastActive.sent(runtimeEvent(ONE, 'item', iso(Date.now())))
    }
    const newest = iso(Date.now())
    expect(d.store.pending(100).filter((r) => r.type === 'sessionLastActive')).toHaveLength(1)
    d.up = true
    d.sender.linkUp()
    await settle(d)
    expect(server.epoch).toBe(epoch)
    const reconnected = d.frames.slice(from)
    const items = reconnected.flatMap((f) => (f.type === 'machineReports' ? f.items : []))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'sessionLastActive',
      body: { sessionId: ONE, at: newest },
    })
    expect(items[0]).not.toHaveProperty('restated')
    expect(d.saved().at(-1)).toEqual({ sessionId: ONE, at: newest })
    expect(d.saved()).toHaveLength(2)
    expect(d.store.waiting().count).toBe(0)
    d.sender.linkDown()
    d.sender.linkUp()
    await settle(d)
    expect(d.saved()).toHaveLength(2)
  })

  it('a daemon restart knows the value it last set and does not report the same time again (18)', async () => {
    const server = fakeReportServerState()
    const d = linkedDaemon(server)
    d.sender.linkUp()
    await settle(d)
    d.lastActive.sent(runtimeEvent(ONE, 'item', '2026-12-04T10:00:09.000Z'))
    await settle(d)
    expect(d.saved()).toHaveLength(1)
    d.sender.close()
    closeTestReportStore(d.reports)
    // The same database, a new process; the same server.
    const again = linkedDaemon(server, d.dir)
    expect(again.values()).toEqual([{ sessionId: ONE, at: '2026-12-04T10:00:09.000Z' }])
    const before = again.store.position()
    again.lastActive.sent(runtimeEvent(ONE, 'turn', '2026-12-04T10:00:09.400Z'))
    expect(again.store.position()).toEqual(before)
    again.sender.linkUp()
    await settle(again)
    expect(again.saved()).toEqual([])
  })
})

/**
 * AN AGENT THAT WORKS SILENTLY (POD-8052): a long tool call, no runtime event, the observers see
 * it working every 5 s. The agent state is reported once; the observations move the last-active
 * time, which the sender sends at most once per smallest gap, and that keeps the agent confirmed
 * working for a person.
 */
describe('the last-active time of an agent observed working (POD-8052)', () => {
  /** The daemon's agent state owner on the same database, wired as `daemon.ts` wires it. */
  function withOwner(d: ReturnType<typeof linkedDaemon>) {
    const owner = createAgentStateOwner({ store: openAgentStateStore(d.reports.db, d.reports) })
    owner.onChange((sessionId, state, replayed) =>
      d.lastActive.observed(sessionId, state, replayed),
    )
    return owner
  }
  let cursor = 0
  /** The terminal driver's reading of the agent: a snapshot of `phase` since `since`. */
  const reading = (
    phase: 'working' | 'idle',
    since: string,
    when: string,
    i: number,
    provenance: 'live' | 'bootstrap' = 'live',
  ): RuntimeEvent =>
    ({
      t: 'state',
      change: {
        kind: 'state_snapshot',
        state: {
          phase,
          since,
          nativeSubagentCount: 0,
          ...(phase === 'idle' ? { idle: { kind: 'done' } } : {}),
          stateSource: i % 2 === 0 ? 'poll' : 'hook',
          stateConfidence: i % 2 === 0 ? 0.7 : 1,
          stateObservedAt: when,
        },
      },
      at: when,
      provenance,
      observerGeneration: 1,
      turnEpoch: 0,
      cursor: { segmentId: 'segment', components: { seq: ++cursor } },
    }) as unknown as RuntimeEvent
  const fakeClock = () =>
    vi.useFakeTimers({
      toFake: ['setTimeout', 'Date'],
      now: Date.parse('2026-12-04T10:00:00.000Z'),
    })
  const savedAgentStates = (d: ReturnType<typeof linkedDaemon>) =>
    d.frames.filter((f) => f.type === 'sessionAgentState') as unknown as Array<{
      sessionId: SessionId
      state: AgentRuntimeState
    }>

  /** Observe `phase` every 5 s for `minutes`; runtime events only at the start. */
  async function observeFor(
    d: ReturnType<typeof linkedDaemon>,
    phase: 'working' | 'idle',
    minutes: number,
    onStep?: () => void,
  ) {
    const owner = withOwner(d)
    const start = iso(Date.now())
    d.lastActive.sent(runtimeEvent(ONE, 'turn', start))
    owner.observe(ONE, reading(phase, start, start, 0))
    await settle(d)
    for (let i = 1; i * 5_000 <= minutes * 60_000; i += 1) {
      await vi.advanceTimersByTimeAsync(5_000)
      owner.observe(ONE, reading(phase, start, iso(Date.now()), i))
      await settle(d)
      onStep?.()
    }
    return start
  }

  it('30 minutes observed working, no runtime event: one value per gap, confirmed working the whole time (8052: 6)', async () => {
    fakeClock()
    const d = linkedDaemon(fakeReportServerState())
    d.sender.linkUp()
    await settle(d)
    let since = ''
    const check = () => {
      // What the server holds now: the reported agent state and the newest saved last-active time.
      const agentState = savedAgentStates(d).at(-1)!.state
      since = agentState.since
      const lastActiveAt = d.saved().at(-1)?.at
      expect(
        isAgentConfirmedComputing(
          { status: 'live', agentState, ...(lastActiveAt ? { lastActiveAt } : {}) },
          Date.now(),
        ),
        `confirmed at ${iso(Date.now())}`,
      ).toBe(true)
    }
    const start = await observeFor(d, 'working', 30, check)
    expect(since).toBe(start)
    // The agent state was reported once, without the observation.
    expect(savedAgentStates(d)).toHaveLength(1)
    expect(savedAgentStates(d)[0]!.state).not.toHaveProperty('stateObservedAt')
    // The first value at once, then at most one per gap. A value sent at the end of a gap is
    // the newest observation then, up to one 5 s step older than the gap's end.
    const saved = d.saved()
    expect(saved.length).toBeGreaterThan(1)
    expect(saved.length).toBeLessThanOrEqual(30 / 5 + 1)
    const times = saved.map((r) => Date.parse(r.at))
    for (let i = 1; i < times.length; i++)
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(
        SESSION_LAST_ACTIVE_MIN_GAP_MS - 5_000,
      )
    // The newest observation is the value held.
    expect(d.values()).toEqual([{ sessionId: ONE, at: iso(Date.now()) }])
  })

  it('the same stream with the agent idle moves no last-active time (8052: 6)', async () => {
    fakeClock()
    const d = linkedDaemon(fakeReportServerState())
    d.sender.linkUp()
    await settle(d)
    const start = await observeFor(d, 'idle', 30)
    // Only the runtime event at the start.
    expect(d.saved()).toEqual([{ sessionId: ONE, at: start }])
    expect(savedAgentStates(d)).toHaveLength(1)
  })

  it('folded history that ends in working (a resume, a reattach) sets no last-active time (8052: 6)', () => {
    const d = linkedDaemon(fakeReportServerState())
    const owner = withOwner(d)
    owner.observe(
      ONE,
      reading('working', '2026-12-04T09:00:00.000Z', '2026-12-04T10:00:00.000Z', 0, 'bootstrap'),
    )
    owner.restore(TWO, {
      phase: 'working',
      since: '2026-12-04T09:00:00.000Z',
      nativeSubagentCount: 0,
      stateSource: 'poll',
      stateConfidence: 0.7,
      stateObservedAt: '2026-12-04T10:00:00.000Z',
    })
    expect(owner.current(ONE)?.phase).toBe('working')
    expect(owner.current(TWO)?.phase).toBe('working')
    expect(d.values()).toEqual([])
  })

  it('a synthetic 10 minute working session observed every 5 s: 1 agent state, at most 3 last-active reports (8052: 12)', async () => {
    fakeClock()
    const d = linkedDaemon(fakeReportServerState())
    d.sender.linkUp()
    await settle(d)
    await observeFor(d, 'working', 10)
    // Within the 10 minutes: the first at once, then one per gap.
    expect(savedAgentStates(d)).toHaveLength(1)
    expect(d.saved().length).toBeLessThanOrEqual(3)
    expect(d.saved()[0]).toEqual({ sessionId: ONE, at: '2026-12-04T10:00:00.000Z' })
    // If the agent then falls silent, the last observation still goes, one gap later.
    await vi.advanceTimersByTimeAsync(SESSION_LAST_ACTIVE_MIN_GAP_MS)
    await settle(d)
    expect(d.saved().length).toBeLessThanOrEqual(4)
    expect(d.saved().at(-1)).toEqual({ sessionId: ONE, at: '2026-12-04T10:10:00.000Z' })
  })

  it('one runtime event every 5 s for 20 minutes sends at most 6 values (8052: 14)', async () => {
    fakeClock()
    const d = linkedDaemon(fakeReportServerState())
    d.sender.linkUp()
    await settle(d)
    const start = Date.now()
    while (Date.now() - start < 20 * 60_000) {
      d.lastActive.sent(runtimeEvent(ONE, 'item', iso(Date.now())))
      await vi.advanceTimersByTimeAsync(5_000)
      await settle(d)
    }
    await vi.advanceTimersByTimeAsync(SESSION_LAST_ACTIVE_MIN_GAP_MS)
    await settle(d)
    expect(d.saved().length).toBeGreaterThan(1)
    expect(d.saved().length).toBeLessThanOrEqual(6)
  })
})
