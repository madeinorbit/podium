/**
 * THE AGENT STATE ROWS AND WHAT THEY REPORT (POD-8033), on a real daemon database.
 *
 * Every changed state is written to its row; only a state worth telling the server sets its
 * `sessionAgentState` report and becomes the row's reported state. What must hold here, beside
 * the owner's tests (`agent-state/owner.test.ts`):
 * - the comparison: only `stateObservedAt`, `stateSource` and `stateConfidence` are ignored, and
 *   only for less than `AGENT_STATE_OBSERVATION_REFRESH_MS`;
 * - a row written before the reported state existed reports its next state;
 * - a new report epoch reports every row's stored state once and takes it as the reported state.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRuntimeState } from '@podium/model'
import { AGENT_STATE_OBSERVATION_REFRESH_MS, type MachineReportBody } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { isWorthReporting, openAgentStateStore, SESSION_AGENT_STATE } from './agent-state'
import { connectionOf } from './connection'
import { machineReportsOf } from './report-kinds'
import type { ReportStore } from './reports'

const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const atMs = (ms: number) => new Date(T0 + ms).toISOString()

const dirs: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function open(): ReportStore {
  const dir = mkdtempSync(join(tmpdir(), 'podium-agent-state-store-'))
  dirs.push(dir)
  return testReportStore(dir)
}

/** A working state observed at `ms`. */
const working = (
  ms: number,
  extra: Partial<AgentRuntimeState> = {},
  source: 'hook' | 'poll' = 'poll',
): AgentRuntimeState => ({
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

const waiting = (reports: ReportStore) =>
  reports
    .listOf([SESSION_AGENT_STATE])
    .map((report) => JSON.parse(report.body) as MachineReportBody<'sessionAgentState'>)

describe('isWorthReporting', () => {
  it('ignores the observation alone, and only inside the refresh gap', () => {
    const reported = working(0)
    expect(isWorthReporting(undefined, reported)).toBe(true)
    expect(isWorthReporting(reported, working(1, {}, 'hook'))).toBe(false)
    expect(isWorthReporting(reported, working(AGENT_STATE_OBSERVATION_REFRESH_MS - 1))).toBe(false)
    expect(isWorthReporting(reported, working(AGENT_STATE_OBSERVATION_REFRESH_MS))).toBe(true)
    // An observation that drops its provenance is no change of its own either.
    const { stateSource: _s, stateConfidence: _c, stateObservedAt: _o, ...bare } = working(5)
    expect(isWorthReporting(reported, bare)).toBe(false)
  })

  it('reports any change of the rest at once', () => {
    const reported = working(0)
    const changes: Array<Partial<AgentRuntimeState>> = [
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

  it('reports when an observation time does not parse', () => {
    expect(isWorthReporting(working(0, { stateObservedAt: 'later' }), working(1))).toBe(true)
  })
})

describe('the agent state store (POD-8033)', () => {
  it('writes every state and reports only the worthwhile ones, each with its row', () => {
    const reports = open()
    const store = openAgentStateStore(reports.db, reports)
    expect(store.write('s', working(0))).toBeDefined()
    const issued = reports.issued()
    expect(store.write('s', working(1_000, {}, 'hook'))).toBeUndefined()
    expect(store.read('s')).toEqual(working(1_000, {}, 'hook'))
    expect(store.reported('s')).toEqual(working(0))
    expect(reports.issued()).toBe(issued)
    expect(waiting(reports).map((body) => body.state)).toEqual([working(0)])

    const changed = working(1_001, { nativeSubagentCount: 1 }, 'hook')
    expect(store.write('s', changed)?.state).toEqual(changed)
    expect(store.read('s')).toEqual(changed)
    expect(store.reported('s')).toEqual(changed)
    expect(waiting(reports).map((body) => body.state)).toEqual([changed])
    closeTestReportStore(reports)
  })

  it('reports the next state of a row written before the reported state existed', () => {
    const reports = open()
    const store = openAgentStateStore(reports.db, reports)
    // A row as this daemon's previous build left it: no reported state.
    connectionOf(reports.db)
      .sql.prepare(
        'INSERT INTO session_agent_state (session_id, state, updated_at) VALUES (?, ?, ?)',
      )
      .run('old', JSON.stringify(working(0)), T0)
    expect(store.reported('old')).toBeUndefined()
    expect(store.write('old', working(1_000))?.state).toEqual(working(1_000))
    expect(store.reported('old')).toEqual(working(1_000))
    // From then on the rule holds.
    expect(store.write('old', working(2_000))).toBeUndefined()
    closeTestReportStore(reports)
  })

  it('reports every stored state once in a new epoch and takes it as the reported state', () => {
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

    // A new epoch: each row's stored state is reported once, as replayed.
    const { newEpoch, reReported } = machine.resume(2, 0, kinds)
    expect(newEpoch).toBe(true)
    expect(reReported).toBe(2)
    const again = waiting(reports)
    expect(again).toHaveLength(2)
    expect(again.find((body) => body.sessionId === 'a')).toEqual({
      sessionId: 'a',
      state: seenAgain,
      replayed: true,
    })
    expect(store.reported('a')).toEqual(seenAgain)
    expect(store.reported('b')).toEqual(store.read('b'))

    // The refresh gap now runs from what the new epoch reported, not from the first report:
    // 400 s after the first report but 200 s after the epoch's is no refresh.
    expect(store.write('a', working(400_000))).toBeUndefined()
    expect(store.write('a', working(200_000 + AGENT_STATE_OBSERVATION_REFRESH_MS))).toBeDefined()
    closeTestReportStore(reports)
  })
})
