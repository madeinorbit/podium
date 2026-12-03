/**
 * Each session's last-active time on the daemon (POD-7678), over a real daemon database with the
 * production kind declarations: which frames set it, cut to whole seconds; a time that is not
 * newer stores nothing; the value of a session that ended goes; the declared smallest gap.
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
import { afterEach, describe, expect, it } from 'vitest'
import { machineReportsOf } from './db'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import { createSessionLastActive, lastActiveSecond } from './session-last-active'

const ONE = asSessionId('last-active-one')
const TWO = asSessionId('last-active-two')

afterEach(() => {
  releaseTestReportStores()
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
