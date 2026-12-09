/**
 * A session's model, mode and colour on the daemon (POD-8002): set as the `sessionModel`,
 * `sessionMode` and `sessionColor` values over a real daemon database with the production kind
 * declarations and the one report sender, the server played by `fixtures/report-server.ts`.
 * Numbers in the test names are the issue's acceptance criteria.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import {
  MACHINE_REPORT_KINDS,
  SESSION_FACT_NAME_MAX_CHARS,
  SESSION_MODEL_MAX_CHARS,
  SessionColorReport,
  SessionModelReport,
  SessionModeReport,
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
import { createSessionFacts } from './session-facts'

afterEach(() => {
  vi.useRealTimers()
  releaseTestReportStores()
})

const ONE = asSessionId('facts-one')
const TWO = asSessionId('facts-two')
const FACT_KINDS = ['sessionModel', 'sessionMode', 'sessionColor'] as const

/** A daemon with its database and its sender linked to a fake server; `dir` reopens one. */
function daemon(server: FakeReportServerState = fakeReportServerState(), dir?: string) {
  const at = dir ?? mkdtempSync(join(tmpdir(), 'podium-session-facts-'))
  const reports = testReportStore(at)
  const { store, kinds } = machineReportsOf(reports)
  const sent: ReceivedFrame[] = []
  const d = {
    dir: at,
    reports,
    store,
    kinds,
    up: true,
    facts: createSessionFacts({
      model: kinds.sessionModel,
      mode: kinds.sessionMode,
      color: kinds.sessionColor,
    }),
    sender: undefined as unknown as MachineReportSender,
    /** The reports of the three kinds the server saved, in order, as `[kind, body]`. */
    saved: () =>
      sent
        .filter((frame) => (FACT_KINDS as readonly string[]).includes(frame.type))
        .map((frame) => {
          const { type, seq: _seq, ...body } = frame as { type: string; seq: number }
          return [type, body] as const
        }),
    /** Every frame the daemon sent. */
    sent,
    /** The reports of the three kinds waiting on the machine, as `[kind, body]`. */
    waiting: () =>
      d.store
        .pending(1000)
        .filter((row) => (FACT_KINDS as readonly string[]).includes(row.type))
        .map((row) => [row.type, JSON.parse(row.body)] as const),
    issued: () => d.store.position().issued,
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
async function settle(d: ReturnType<typeof daemon>): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await d.sender.idle()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function linkDown(d: ReturnType<typeof daemon>): void {
  d.up = false
  d.sender.linkDown()
}

function linkUp(d: ReturnType<typeof daemon>): void {
  d.up = true
  d.sender.linkUp()
}

describe('the three kinds', () => {
  it('are value kinds with no smallest gap, in the generic table', () => {
    const declared = machineReportsOf(
      testReportStore(mkdtempSync(join(tmpdir(), 'podium-sf-'))),
    ).store.declared()
    for (const kind of FACT_KINDS) {
      expect(MACHINE_REPORT_KINDS[kind].form).toBe('value')
      expect(declared.get(kind)?.minGapMs).toBe(0)
    }
  })
})

describe('setting a value (1, 8)', () => {
  it('the same model, mode or colour set twice stores one report', () => {
    const d = daemon()
    linkDown(d)
    const before = d.issued()
    d.facts.model(ONE, 'claude-opus-5', 'high')
    d.facts.model(ONE, 'claude-opus-5', 'high')
    d.facts.mode(ONE, 'plan')
    d.facts.mode(ONE, 'plan')
    d.facts.color(ONE, 'blue')
    d.facts.color(ONE, 'blue')
    expect(d.issued() - before).toBe(3)
    expect(d.waiting()).toEqual([
      ['sessionModel', { sessionId: ONE, model: 'claude-opus-5', effort: 'high' }],
      ['sessionMode', { sessionId: ONE, mode: 'plan' }],
      ['sessionColor', { sessionId: ONE, color: 'blue' }],
    ])
  })

  it('a model sighting without an effort keeps the stored effort', () => {
    const d = daemon()
    linkDown(d)
    d.facts.model(ONE, 'claude-opus-5', 'high')
    const before = d.issued()
    // The same model without an effort is no change.
    d.facts.model(ONE, 'claude-opus-5')
    expect(d.issued()).toBe(before)
    // Another model without an effort keeps the effort too.
    d.facts.model(ONE, 'claude-fable-5')
    expect(d.kinds.sessionModel.values()).toEqual([
      { sessionId: ONE, model: 'claude-fable-5', effort: 'high' },
    ])
    // A named effort replaces it.
    d.facts.model(ONE, 'claude-fable-5', 'low')
    expect(d.kinds.sessionModel.values()).toEqual([
      { sessionId: ONE, model: 'claude-fable-5', effort: 'low' },
    ])
    // A session never given an effort has none.
    d.facts.model(TWO, 'gpt-6')
    expect(d.kinds.sessionModel.values()).toContainEqual({ sessionId: TWO, model: 'gpt-6' })
  })

  it("three changes of one session's model while nothing is sent leave one waiting report", () => {
    const d = daemon()
    linkDown(d)
    d.facts.model(ONE, 'model-a', 'high')
    d.facts.model(ONE, 'model-b')
    d.facts.model(ONE, 'model-c', 'max')
    expect(d.waiting()).toEqual([
      ['sessionModel', { sessionId: ONE, model: 'model-c', effort: 'max' }],
    ])
  })

  it('100 sightings of an unchanged model write nothing on the daemon and send nothing (8)', async () => {
    const d = daemon()
    linkUp(d)
    await settle(d)
    d.facts.model(ONE, 'claude-opus-5', 'high')
    await settle(d)
    expect(d.saved()).toHaveLength(1)
    const before = d.store.position()
    const frames = d.sent.length
    for (let i = 0; i < 100; i++) d.facts.model(ONE, i % 2 ? 'claude-opus-5' : ' claude-opus-5 ')
    await settle(d)
    expect(d.store.position()).toEqual(before)
    expect(d.sent.length).toBe(frames)
  })

  it('cuts over-long strings to the kind limit and ignores an empty one', async () => {
    const d = daemon()
    linkDown(d)
    const before = d.issued()
    d.facts.model(ONE, '   ')
    d.facts.mode(ONE, '')
    d.facts.color(ONE, ' ')
    expect(d.issued()).toBe(before)
    d.facts.model(ONE, 'm'.repeat(SESSION_MODEL_MAX_CHARS + 50), 'e'.repeat(100))
    d.facts.mode(ONE, 'p'.repeat(100))
    d.facts.color(ONE, 'c'.repeat(100))
    const [model, mode, color] = d.waiting().map(([, body]) => body)
    expect(SessionModelReport.parse(model).model).toHaveLength(SESSION_MODEL_MAX_CHARS)
    expect(SessionModelReport.parse(model).effort).toHaveLength(SESSION_FACT_NAME_MAX_CHARS)
    expect(SessionModeReport.parse(mode).mode).toHaveLength(SESSION_FACT_NAME_MAX_CHARS)
    expect(SessionColorReport.parse(color).color).toHaveLength(SESSION_FACT_NAME_MAX_CHARS)
    // Each body fits the size the server checks, even with every character escaped.
    const escaped = JSON.stringify({
      sessionId: ONE,
      model: '\u0001'.repeat(SESSION_MODEL_MAX_CHARS),
      effort: '\u0001'.repeat(SESSION_FACT_NAME_MAX_CHARS),
    })
    expect(new TextEncoder().encode(escaped).length).toBeLessThanOrEqual(
      MACHINE_REPORT_KINDS.sessionModel.maxBytes,
    )
    const escapedName = JSON.stringify({
      sessionId: ONE,
      mode: '\u0001'.repeat(SESSION_FACT_NAME_MAX_CHARS),
    })
    expect(new TextEncoder().encode(escapedName).length).toBeLessThanOrEqual(
      MACHINE_REPORT_KINDS.sessionMode.maxBytes,
    )
  })

  it('a failed write is logged and does not throw', () => {
    const facts = createSessionFacts({
      model: {
        set: () => {
          throw new Error('disk full')
        },
        remove: () => false,
        retain: () => 0,
      },
    })
    expect(() => facts.model(ONE, 'm')).not.toThrow()
    expect(() => facts.mode(ONE, 'plan')).not.toThrow()
  })
})

describe('the link (2)', () => {
  it('a model, mode and colour changed while the link was down are sent once after the reconnect', async () => {
    const d = daemon()
    linkUp(d)
    await settle(d)
    d.facts.model(ONE, 'model-a', 'high')
    d.facts.mode(ONE, 'default')
    d.facts.color(ONE, 'blue')
    await settle(d)
    expect(d.saved()).toHaveLength(3)
    linkDown(d)
    d.facts.model(ONE, 'model-b')
    d.facts.model(ONE, 'model-c')
    d.facts.mode(ONE, 'plan')
    d.facts.color(ONE, 'red')
    d.facts.color(ONE, 'green')
    await settle(d)
    expect(d.saved()).toHaveLength(3)
    linkUp(d)
    await settle(d)
    expect(d.saved().slice(3)).toEqual([
      ['sessionModel', { sessionId: ONE, model: 'model-c', effort: 'high' }],
      ['sessionMode', { sessionId: ONE, mode: 'plan' }],
      ['sessionColor', { sessionId: ONE, color: 'green' }],
    ])
    expect(d.waiting()).toEqual([])
    // A second reconnect sends nothing again.
    linkDown(d)
    linkUp(d)
    await settle(d)
    expect(d.saved()).toHaveLength(6)
  })
})

describe('a daemon restart (3)', () => {
  it('keeps the values, sends nothing again for an unchanged session, and forgets a session no longer held', async () => {
    const server = fakeReportServerState()
    const d = daemon(server)
    linkUp(d)
    await settle(d)
    d.facts.model(ONE, 'model-a', 'high')
    d.facts.mode(ONE, 'plan')
    d.facts.color(ONE, 'blue')
    d.facts.model(TWO, 'model-b')
    await settle(d)
    expect(d.saved()).toHaveLength(4)
    d.sender.close()
    closeTestReportStore(d.reports)

    // The same database, a new process; the same server.
    const again = daemon(server, d.dir)
    expect(again.kinds.sessionModel.values()).toEqual([
      { sessionId: ONE, model: 'model-a', effort: 'high' },
      { sessionId: TWO, model: 'model-b' },
    ])
    expect(again.kinds.sessionMode.values()).toEqual([{ sessionId: ONE, mode: 'plan' }])
    expect(again.kinds.sessionColor.values()).toEqual([{ sessionId: ONE, color: 'blue' }])
    // Only ONE is still held.
    again.facts.retain(new Set([ONE]))
    expect(again.kinds.sessionModel.values()).toEqual([
      { sessionId: ONE, model: 'model-a', effort: 'high' },
    ])
    const before = again.store.position()
    // The observers read the same values again after the restart: nothing is stored.
    again.facts.model(ONE, 'model-a')
    again.facts.mode(ONE, 'plan')
    again.facts.color(ONE, 'blue')
    expect(again.store.position()).toEqual(before)
    linkUp(again)
    await settle(again)
    expect(again.saved()).toEqual([])
  })

  it('drop removes the three values of one session; a report that already waits is still sent', async () => {
    const d = daemon()
    linkDown(d)
    d.facts.model(ONE, 'model-a')
    d.facts.mode(ONE, 'plan')
    d.facts.color(ONE, 'blue')
    d.facts.color(TWO, 'red')
    d.facts.drop(ONE)
    expect(d.kinds.sessionModel.values()).toEqual([])
    expect(d.kinds.sessionMode.values()).toEqual([])
    expect(d.kinds.sessionColor.values()).toEqual([{ sessionId: TWO, color: 'red' }])
    linkUp(d)
    await settle(d)
    expect(d.saved().map(([kind]) => kind)).toEqual([
      'sessionModel',
      'sessionMode',
      'sessionColor',
      'sessionColor',
    ])
  })
})

describe('an idle machine (9)', () => {
  it('stores and sends nothing of these kinds in an hour with no change', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] })
    const d = daemon()
    linkUp(d)
    await settle(d)
    d.facts.model(ONE, 'model-a', 'high')
    d.facts.mode(ONE, 'plan')
    d.facts.color(ONE, 'blue')
    await settle(d)
    const before = d.store.position()
    const frames = d.sent.length
    for (let minute = 0; minute < 60; minute++) {
      await vi.advanceTimersByTimeAsync(60_000)
      // The observers see the same values again on every record they read.
      d.facts.model(ONE, 'model-a')
      d.facts.mode(ONE, 'plan')
      d.facts.color(ONE, 'blue')
    }
    await settle(d)
    expect(d.store.position()).toEqual(before)
    expect(d.sent.length).toBe(frames)
  })
})
