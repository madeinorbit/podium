/**
 * THE AGENT STATE ROWS AND WHAT THEY REPORT (POD-8033, POD-8052), on a real daemon database.
 *
 * Every changed state is written to its row as observed; only a state worth telling the server
 * sets its `sessionAgentState` report, which is also the state last reported, both without the
 * observation. What must hold here, beside the owner's tests (`agent-state/owner.test.ts`):
 * - the comparison: only `stateObservedAt`, `stateSource` and `stateConfidence` are ignored, at
 *   any distance in time;
 * - no report body and no reported state ever holds `stateObservedAt` or `stateConfidence`, for
 *   a live change and for a new epoch; `stateSource` is the one of the last real change;
 * - a new report epoch reports every state last reported once, as replayed; the same epoch again
 *   reports nothing;
 * - after the migration of POD-9448 each held session's state is reported once, as replayed, and
 *   a waiting report in the old form is gone.
 * Numbers in parentheses are the points of the POD-8052 acceptance list.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ObservedAgentState } from '@podium/harness'
import { agentStateFromRuntime } from '@podium/model'
import { MACHINE_REPORT_KINDS, type MachineReportBody } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentStateOwner } from '../agent-state/owner'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testInstanceGuard,
  testReportStore,
} from '../fixtures/report-store'
import { type AgentStateStore, openAgentStateStore, SESSION_AGENT_STATE } from './agent-state'
import { connectionOf } from './connection'
import { DAEMON_MIGRATIONS } from './drizzle-manifest.generated'
import { openDaemonDatabase } from './open'
import { isWorthReporting, machineReportsOf, reportedAgentState } from './report-kinds'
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

/** Store a state and report it, as the owner does once its gate let the state through. */
const write = (
  store: AgentStateStore,
  id: string,
  state: ObservedAgentState,
  replayed?: boolean,
) => {
  const agent = agentStateFromRuntime(state, store.readAgent(id))
  store.write(id, state, agent)
  return store.report(id, agent, state, { replayed: replayed === true })
}

/** A state as it leaves the machine. */
const sent = (state: ObservedAgentState) => reportedAgentState(state)

const waiting = (reports: ReportStore) =>
  reports
    .listOf([SESSION_AGENT_STATE])
    .map((report) => JSON.parse(report.body) as MachineReportBody<'sessionAgentState'>)

/** The raw text of every `sessionAgentState` report row and every value kept, for a key search. */
function storedTexts(reports: ReportStore): string[] {
  const { sql } = connectionOf(reports.db)
  const values = sql
    .prepare('SELECT body FROM report_values WHERE kind = ?')
    .all(SESSION_AGENT_STATE) as { body: string }[]
  return [...reports.listOf([SESSION_AGENT_STATE]), ...values].map((row) => row.body)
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
    expect(write(store, 's', working(0))?.runtime).toEqual(sent(working(0)))
    const issued = reports.issued()
    expect(write(store, 's', working(1_000, {}, 'hook'))).toBeUndefined()
    expect(store.read('s')).toEqual(working(1_000, {}, 'hook'))
    expect(store.reported('s')?.runtime).toEqual(sent(working(0)))
    expect(reports.issued()).toBe(issued)
    expect(waiting(reports).map((body) => body.runtime)).toEqual([sent(working(0))])

    // A real change one millisecond later, with the source of that moment.
    const changed = working(1_001, { nativeSubagentCount: 1 }, 'hook')
    expect(write(store, 's', changed)?.runtime).toEqual(sent(changed))
    expect(store.read('s')).toEqual(changed)
    expect(store.reported('s')?.runtime).toEqual(sent(changed))
    expect(store.reported('s')?.runtime?.stateSource).toBe('hook')
    expect(waiting(reports).map((body) => body.runtime)).toEqual([sent(changed)])
    holdsNoObservation(reports)
    closeTestReportStore(reports)
  })

  it('300 re-observations over 30 minutes, the source alternating, set no report after the first (3)', () => {
    const reports = open()
    const store = openAgentStateStore(reports.db, reports)
    write(store, 's', working(0, {}, 'hook'))
    const issued = reports.issued()
    for (let i = 1; i <= 300; i += 1)
      expect(
        write(store, 's', working(i * 6_000, {}, i % 2 === 0 ? 'hook' : 'poll')),
      ).toBeUndefined()
    expect(reports.issued()).toBe(issued)
    expect(waiting(reports)).toHaveLength(1)
    expect(store.read('s')?.stateObservedAt).toBe(atMs(1_800_000))
    expect(store.reported('s')?.runtime?.stateSource).toBe('hook')
    closeTestReportStore(reports)
  })

  it('reports every stored state once in a new epoch, without the observation, and nothing for the same epoch (2, 8)', () => {
    const reports = open()
    const store = openAgentStateStore(reports.db, reports)
    const machine = machineReportsOf(reports).store
    const kinds = [SESSION_AGENT_STATE]
    write(store, 'a', working(0))
    write(store, 'b', working(0, { phase: 'idle', idle: { kind: 'done' } }))
    machine.resume(1, 0, kinds)
    expect(machine.saved(1, reports.issued(), [])).toHaveLength(2)
    expect(waiting(reports)).toEqual([])

    // `a` is observed again, stored and not reported.
    const seenAgain = working(200_000, {}, 'hook')
    expect(write(store, 'a', seenAgain)).toBeUndefined()

    // The link drops and comes back to the same epoch: nothing the server confirmed goes again.
    const same = machine.resume(1, reports.issued(), kinds)
    expect(same.newEpoch).toBe(false)
    expect(same.reReported).toBe(0)
    expect(waiting(reports)).toEqual([])

    // A new epoch: what was last reported of each session is reported once, as replayed, with
    // the time it was stored: a server that has it changes nothing.
    const { newEpoch, reReported } = machine.resume(2, 0, kinds)
    expect(newEpoch).toBe(true)
    expect(reReported).toBe(2)
    const again = waiting(reports)
    expect(again).toHaveLength(2)
    expect(again.find((body) => body.sessionId === 'a')).toEqual({
      sessionId: 'a',
      state: store.readAgent('a'),
      runtime: sent(working(0)),
      observedAt: expect.any(String),
      replayed: true,
    })
    expect(store.reported('a')?.runtime).toEqual(sent(working(0)))
    expect(store.reported('b')?.runtime).toEqual(sent(store.read('b')!))
    holdsNoObservation(reports)

    // Observed again after the epoch: still nothing.
    expect(write(store, 'a', working(900_000))).toBeUndefined()
    closeTestReportStore(reports)
  })

  it('after a restart decides from the saved reported state: an unchanged phase sets no report (7)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-agent-state-store-'))
    dirs.push(dir)
    const first = open(dir)
    write(openAgentStateStore(first.db, first), 's', working(0, {}, 'hook'))
    write(openAgentStateStore(first.db, first), 's', working(5_000))
    closeTestReportStore(first)
    const second = open(dir)
    const store = openAgentStateStore(second.db, second)
    expect(store.read('s')).toEqual(working(5_000))
    const issued = second.issued()
    expect(write(store, 's', working(10_000, {}, 'hook'))).toBeUndefined()
    expect(second.issued()).toBe(issued)
    closeTestReportStore(second)
  })
})

describe('the migration to the new form (POD-9448)', () => {
  const NEW_FORM = DAEMON_MIGRATIONS.findIndex((m) => m.name.endsWith('_agent-state-form'))

  it('reports each held session once, as replayed, and drops a report in the old form (5)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-agent-state-store-'))
    dirs.push(dir)
    expect(NEW_FORM).toBeGreaterThan(0)
    // The database as the daemon before this release left it.
    const before = openDaemonDatabase({
      dir,
      guard: testInstanceGuard(),
      migrations: DAEMON_MIGRATIONS.slice(0, NEW_FORM),
    })
    const old = connectionOf(before).sql
    const states: Record<string, ObservedAgentState> = {
      'held-working': working(0),
      'held-asking': working(0, {
        phase: 'needs_user',
        need: { kind: 'permission', summary: 'Run it?' },
      }),
      gone: working(0, { phase: 'idle', idle: { kind: 'done' } }),
    }
    for (const [id, state] of Object.entries(states)) {
      old
        .prepare(
          'INSERT INTO session_agent_state (session_id, state, reported_state, updated_at) ' +
            'VALUES (?, ?, ?, ?)',
        )
        .run(id, JSON.stringify(state), JSON.stringify(sent(state)), T0)
      if (id === 'gone') continue
      old
        .prepare(
          'INSERT INTO held_sessions (session_id, durable_label, agent_kind, cwd, state, ' +
            "last_active_at, updated_at) VALUES (?, ?, 'claude-code', '/w', 'running', ?, ?)",
        )
        .run(id, `label-${id}`, T0, T0)
    }
    old
      .prepare(
        'INSERT INTO reports (delivery_id, type, value_key, body, enqueued_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        'waiting-old-form',
        SESSION_AGENT_STATE,
        `${SESSION_AGENT_STATE}:held-working`,
        JSON.stringify({ sessionId: 'held-working', state: sent(states['held-working']!) }),
        T0,
      )
    before.close()

    const start = () => {
      const reports = open(dir)
      createAgentStateOwner({ store: openAgentStateStore(reports.db, reports) })
      return reports
    }
    const first = start()
    const bodies = waiting(first)
    expect(bodies.map((body) => body.sessionId).sort()).toEqual(['held-asking', 'held-working'])
    for (const body of bodies) {
      expect(body).toMatchObject({
        state: agentStateFromRuntime(states[body.sessionId]!),
        runtime: sent(states[body.sessionId]!),
        replayed: true,
      })
      expect(MACHINE_REPORT_KINDS.sessionAgentState.body.safeParse(body).success).toBe(true)
    }
    const issued = first.issued()
    closeTestReportStore(first)

    // Once: the next start reports nothing.
    const second = start()
    expect(second.issued()).toBe(issued)
    closeTestReportStore(second)
  })
})
