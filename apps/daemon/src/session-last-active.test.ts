/**
 * Each session's last-active time on the daemon (POD-7678), over a real daemon database with the
 * production kind declarations: which frames set it, cut to whole seconds; a time that is not
 * newer stores nothing; the value of a session that ended goes; the declared smallest gap. The
 * last block sends through the real sender to the fake server of `fixtures/report-server.ts`, with
 * the clock faked: the rate, a link that is down, the end of a session and a daemon restart.
 * Numbers in parentheses are the points of the POD-7678 acceptance list.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import {
  type DaemonMessage,
  SESSION_LAST_ACTIVE_MIN_GAP_MS,
  SessionLastActiveReport,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { daemonDatabaseIdentity, machineReportsOf } from './db'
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
  const lastActive = createSessionLastActive({ report: kinds.sessionLastActive })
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
    expect(SESSION_LAST_ACTIVE_MIN_GAP_MS).toBe(60_000)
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
    lastActive: createSessionLastActive({ report: kinds.sessionLastActive }),
    values: () =>
      kinds.sessionLastActive.values().map((body) => SessionLastActiveReport.parse(body)),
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
    // Events for five whole gaps: the last one 100 ms before the fifth gap ends.
    while (Date.now() - start < 5 * SESSION_LAST_ACTIVE_MIN_GAP_MS - 100) {
      await vi.advanceTimersByTimeAsync(100)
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
    await vi.advanceTimersByTimeAsync(SESSION_LAST_ACTIVE_MIN_GAP_MS)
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

  it('with the link down at most one value per session waits; after the reconnect the server has the newest (11)', async () => {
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
    d.sender.linkDown()
    d.up = false
    for (let s = 1; s <= 300; s++) {
      await vi.advanceTimersByTimeAsync(1_000)
      d.lastActive.sent(runtimeEvent(ONE, 'item', iso(Date.now())))
    }
    const newest = iso(Date.now())
    expect(d.store.pending(100).filter((r) => r.type === 'sessionLastActive')).toHaveLength(1)
    d.up = true
    d.sender.linkUp()
    await vi.advanceTimersByTimeAsync(SESSION_LAST_ACTIVE_MIN_GAP_MS)
    await settle(d)
    expect(d.saved().at(-1)).toEqual({ sessionId: ONE, at: newest })
    expect(d.store.waiting().count).toBe(0)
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
