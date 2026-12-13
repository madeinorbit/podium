/**
 * THE AGENT STATE ROWS AND WHAT THEY REPORT (POD-8033, POD-8052), on a real daemon database.
 *
 * Every changed state is written to its row as observed; only a state worth telling the server
 * sets its `sessionAgentState` report and becomes the row's reported state, both without the
 * observation. What must hold here, beside the owner's tests (`agent-state/owner.test.ts`):
 * - the comparison: only `stateObservedAt`, `stateSource` and `stateConfidence` are ignored, at
 *   any distance in time;
 * - no report body and no reported state ever holds `stateObservedAt` or `stateConfidence`, for
 *   a live change and for a new epoch; `stateSource` is the one of the last real change;
 * - a row written before the reported state existed reports its next state, and a reported state
 *   written before POD-8052 (with the two fields) causes no report of its own;
 * - a new report epoch reports every row's stored state once and takes it as the reported state;
 *   the same epoch again reports nothing.
 * Numbers in parentheses are the points of the POD-8052 acceptance list.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ObservedAgentState } from '@podium/harness'
import type { MachineReportBody } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { isWorthReporting, openAgentStateStore, SESSION_AGENT_STATE } from './agent-state'
import { connectionOf } from './connection'
import { machineReportsOf, reportedAgentState } from './report-kinds'
import type { ReportStore } from './reports'

const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const atMs = (ms: number) => new Date(T0 + ms).toISOString()

const dirs: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function open(dir?: string): ReportStore {
  const at = dir ?? mkdtempSync(join(tmpdir(), 'podium-agent-state-store-'))
  if (!dir) dirs.push(at)
  return testReportStore(at)
}

/** A working state observed at `ms`. */
const working = (
  ms: number,
  extra: Partial<ObservedAgentState> = {},
  source: 'hook' | 'poll' = 'poll',
): ObservedAgentState => ({
  phase: 'working',
  since: atMs(0),
  turnStartedAt: atMs(0),
  workingMsTotal: 0,
  nativeSubagentCount: 0,
  stateSource: source,
  stateConfidence: source === 'hook' ? 1 : 0.7,
  stateObservedAt: atMs(ms),
  ...extra,
})

/** A state as it leaves the machine. */
const sent = (state: ObservedAgentState) => reportedAgentState(state)

const waiting = (reports: ReportStore) =>
  reports
    .listOf([SESSION_AGENT_STATE])
    .map((report) => JSON.parse(report.body) as MachineReportBody<'sessionAgentState'>)

/** The raw text of every `sessionAgentState` report row and `reported_state`, for a key search. */
function storedTexts(reports: ReportStore): string[] {
  const { sql } = connectionOf(reports.db)
  const bodies = reports.listOf([SESSION_AGENT_STATE]).map((report) => report.body)
  const reported = (
    sql.prepare('SELECT reported_state FROM session_agent_state').all() as {
      reported_state: string | null
    }[]
  ).flatMap((row) => (row.reported_state === null ? [] : [row.reported_state]))
  return [...bodies, ...reported]
}

const holdsNoObservation = (reports: ReportStore) => {
  const texts = storedTexts(reports)
  expect(texts.length).toBeGreaterThan(0)
  for (const text of texts) {
    expect(text).not.toContain('stateObservedAt')
    expect(text).not.toContain('stateConfidence')
  }
}

describe('isWorthReporting (POD-8052)', () => {
  it('ignores the observation alone, at any distance in time and whichever channel saw it', () => {
    const reported = working(0)
    expect(isWorthReporting(undefined, reported)).toBe(true)
    expect(isWorthReporting(reported, working(1, {}, 'hook'))).toBe(false)
    expect(isWorthReporting(reported, working(5 * 60 * 1_000))).toBe(false)
    expect(isWorthReporting(reported, working(24 * 60 * 60 * 1_000, {}, 'hook'))).toBe(false)
    // An observation that drops its provenance is no change of its own either.
    const { stateSource: _s, stateConfidence: _c, stateObservedAt: _o, ...bare } = working(5)
    expect(isWorthReporting(reported, bare)).toBe(false)
    // Nor is one whose time does not parse.
    expect(isWorthReporting(working(0, { stateObservedAt: 'later' }), working(1))).toBe(false)
  })

  it('compares against the reported form too: a reported state without the two fields', () => {
    expect(isWorthReporting(sent(working(0)), working(60_000, {}, 'hook'))).toBe(false)
  })

  it('reports any change of the rest at once', () => {
    const reported = working(0)
    const changes: Array<Partial<ObservedAgentState>> = [
      { phase: 'idle', idle: { kind: 'done' } },
      { phase: 'needs_user', need: { kind: 'question' } },
      { since: atMs(1) },
      { turnStartedAt: atMs(1) },
      { workingMsTotal: 1 },
      { nativeSubagentCount: 1 },
      { awaitingSubagents: true },
    ]
    for (const change of changes) {
      expect(isWorthReporting(reported, working(1, change)), JSON.stringify(change)).toBe(true)
    }
  })
})

describe('the agent state store (POD-8033, POD-8052)', () => {
  it('writes every state as observed and reports only real changes, without the observation (2, 4)', () => {
    const reports = open()
    const store = openAgentStateStore(reports.db, reports)
    expect(store.write('s', working(0))?.state).toEqual(sent(working(0)))
    const issued = reports.issued()
    expect(store.write('s', working(1_000, {}, 'hook'))).toBeUndefined()
    expect(store.read('s')).toEqual(working(1_000, {}, 'hook'))
    expect(store.reported('s')).toEqual(sent(working(0)))
    expect(reports.issued()).toBe(issued)
    expect(waiting(reports).map((body) => body.state)).toEqual([sent(working(0))])

    // A real change one millisecond later, with the source of that moment.
    const changed = working(1_001, { nativeSubagentCount: 1 }, 'hook')
    expect(store.write('s', changed)?.state).toEqual(sent(changed))
    expect(store.read('s')).toEqual(changed)
    expect(store.reported('s')).toEqual(sent(changed))
    expect(store.reported('s')?.stateSource).toBe('hook')
    expect(waiting(reports).map((body) => body.state)).toEqual([sent(changed)])
    holdsNoObservation(reports)
    closeTestReportStore(reports)
  })

  it('300 re-observations over 30 minutes, the source alternating, set no report after the first (3)', () => {
    const reports = open()
    const store = openAgentStateStore(reports.db, reports)
    store.write('s', working(0, {}, 'hook'))
    const issued = reports.issued()
    for (let i = 1; i <= 300; i += 1)
      expect(
        store.write('s', working(i * 6_000, {}, i % 2 === 0 ? 'hook' : 'poll')),
      ).toBeUndefined()
    expect(reports.issued()).toBe(issued)
    expect(waiting(reports)).toHaveLength(1)
    expect(store.read('s')?.stateObservedAt).toBe(atMs(1_800_000))
    expect(store.reported('s')?.stateSource).toBe('hook')
    closeTestReportStore(reports)
  })

  it('reports the next state of a row written before the reported state existed', () => {
    const reports = open()
    const store = openAgentStateStore(reports.db, reports)
    // A row as an older build of this daemon left it: no reported state.
    connectionOf(reports.db)
      .sql.prepare(
        'INSERT INTO session_agent_state (session_id, state, updated_at) VALUES (?, ?, ?)',
      )
      .run('old', JSON.stringify(working(0)), T0)
    expect(store.reported('old')).toBeUndefined()
    expect(store.write('old', working(1_000))?.state).toEqual(sent(working(1_000)))
    expect(store.reported('old')).toEqual(sent(working(1_000)))
    // From then on the rule holds.
    expect(store.write('old', working(2_000))).toBeUndefined()
    closeTestReportStore(reports)
  })

  it('a reported state written before POD-8052, with the two fields, causes no report (7)', () => {
    const reports = open()
    const store = openAgentStateStore(reports.db, reports)
    // A row as the POD-8033 build left it: the reported state holds the whole observation.
    connectionOf(reports.db)
      .sql.prepare(
        'INSERT INTO session_agent_state (session_id, state, reported_state, updated_at) ' +
          'VALUES (?, ?, ?, ?)',
      )
      .run('old', JSON.stringify(working(0)), JSON.stringify(working(0)), T0)
    const issued = reports.issued()
    expect(store.write('old', working(10_000, {}, 'hook'))).toBeUndefined()
    expect(store.write('old', working(600_000))).toBeUndefined()
    expect(reports.issued()).toBe(issued)
    closeTestReportStore(reports)
  })

  it('reports every stored state once in a new epoch, without the observation, and nothing for the same epoch (2, 8)', () => {
    const reports = open()
    const store = openAgentStateStore(reports.db, reports)
    const machine = machineReportsOf(reports).store
    const kinds = [SESSION_AGENT_STATE]
    store.write('a', working(0))
    store.write('b', working(0, { phase: 'idle', idle: { kind: 'done' } }))
    machine.resume(1, 0, kinds)
    expect(machine.saved(1, reports.issued(), [])).toHaveLength(2)
    expect(waiting(reports)).toEqual([])

    // `a` is observed again, stored and not reported.
    const seenAgain = working(200_000, {}, 'hook')
    expect(store.write('a', seenAgain)).toBeUndefined()

    // The link drops and comes back to the same epoch: nothing the server confirmed goes again.
    const same = machine.resume(1, reports.issued(), kinds)
    expect(same.newEpoch).toBe(false)
    expect(same.reReported).toBe(0)
    expect(waiting(reports)).toEqual([])

    // A new epoch: each row's stored state is reported once, as replayed, without the
    // observation.
    const { newEpoch, reReported } = machine.resume(2, 0, kinds)
    expect(newEpoch).toBe(true)
    expect(reReported).toBe(2)
    const again = waiting(reports)
    expect(again).toHaveLength(2)
    expect(again.find((body) => body.sessionId === 'a')).toEqual({
      sessionId: 'a',
      state: sent(seenAgain),
      replayed: true,
    })
    expect(store.reported('a')).toEqual(sent(seenAgain))
    expect(store.reported('b')).toEqual(sent(store.read('b')!))
    holdsNoObservation(reports)

    // Observed again after the epoch: still nothing.
    expect(store.write('a', working(900_000))).toBeUndefined()
    closeTestReportStore(reports)
  })

  it('after a restart decides from the saved reported state: an unchanged phase sets no report (7)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-agent-state-store-'))
    dirs.push(dir)
    const first = open(dir)
    openAgentStateStore(first.db, first).write('s', working(0, {}, 'hook'))
    openAgentStateStore(first.db, first).write('s', working(5_000))
    closeTestReportStore(first)
    const second = open(dir)
    const store = openAgentStateStore(second.db, second)
    expect(store.read('s')).toEqual(working(5_000))
    const issued = second.issued()
    expect(store.write('s', working(10_000, {}, 'hook'))).toBeUndefined()
    expect(second.issued()).toBe(issued)
    closeTestReportStore(second)
  })
})
