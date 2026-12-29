/**
 * THE AGENT STATE ROWS (POD-7682, POD-9448; ADR 15 D2, D6): one `session_agent_state` row per
 * session.
 *
 * {@link AgentStateStore.write} keeps every changed state in both forms: as observed
 * (`ObservedAgentState`), from which the reducer folds the next event (its confidence rule needs
 * the exact time and confidence of that observation), and as the `AgentState` it means, from
 * which the next one gets its turn times. For a session whose agent reports its own state
 * (POD-9458) the second form is what the agent said, and the row says so.
 *
 * {@link AgentStateStore.report} sets the session's `sessionAgentState` machine report (POD-7725)
 * once the owner's send gate let the state through. The report's value is kept in `report_values`,
 * which is also "the state last reported": a state equal to it stores nothing. Only the
 * `AgentState` is compared. How, when and through which channel the old state was observed
 * (POD-8052), or how many subagents run during a turn, is not in it and is never reported for
 * itself. There is no time rule. The old form in a report therefore carries the `stateSource` of
 * the last real change, which is what the server reads it for (the source of an ask).
 *
 * What leaves the machine is the old state without `stateObservedAt` and `stateConfidence`
 * (`reportedAgentState`).
 *
 * The row and the report are two transactions, with the gate between them. A daemon killed in
 * between finds the difference at its next start ({@link AgentStateStore.unreported}).
 *
 * Only the agent-state module (`apps/daemon/src/agent-state/`) calls this store.
 */
import { isDeepStrictEqual } from 'node:util'
import type { ObservedAgentState } from '@podium/harness'
import { type AgentState, agentStateFromRuntime, asSessionId, type SessionId } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import { machineReportsOf, reportedAgentState } from './report-kinds'
import type { ReportStore } from './reports'

/** The kind of the report, as the report store keys it. */
export const SESSION_AGENT_STATE = 'sessionAgentState'

/** A report as the store takes it: `observedAt` is stamped when it is stored. */
export type AgentStateReportBody = Omit<MachineReportBody<'sessionAgentState'>, 'observedAt'>

/** A stored state that differs from the state last reported. */
export interface UnreportedAgentState {
  readonly sessionId: SessionId
  readonly agent: AgentState
  readonly runtime: ObservedAgentState
  /** The agent itself said `agent`; `runtime` is only what the old detection saw beside it. */
  readonly selfReported: boolean
  /** False when no state of the session was reported in this form yet. */
  readonly reported: boolean
}

export interface AgentStateStore {
  /** The stored state of one session, as last observed, or `undefined` when there is none. */
  read(sessionId: string): ObservedAgentState | undefined
  /** The same state as an `AgentState`, with its turn times. */
  readAgent(sessionId: string): AgentState | undefined
  /** Whether the session's agent process reports its own state (POD-9458). */
  selfReported(sessionId: string): boolean
  /**
   * Store one state in both forms (in the caller's transaction, when one is open), and whether
   * the agent itself reported `agent`.
   */
  write(
    sessionId: string,
    state: ObservedAgentState,
    agent: AgentState,
    selfReported?: boolean,
  ): void
  /** What was last reported for one session, or `undefined` when nothing was. */
  reported(sessionId: string): AgentStateReportBody | undefined
  /**
   * Queue the session's report and keep it as the state last reported, when it differs from that
   * (`again`: also when it does not). Returns the report's body, or `undefined` when nothing was
   * reported; the machine report sender sends it.
   *
   * `replayed` marks a value that came only from history folded again. A waiting report of a
   * live change keeps its mark when a replayed value replaces it, so the server still runs the
   * reactions of the live change the newer value includes.
   */
  report(
    sessionId: string,
    agent: AgentState,
    runtime: ObservedAgentState,
    options?: { readonly replayed?: boolean; readonly again?: boolean },
  ): AgentStateReportBody | undefined
  /** The stored states of the sessions this daemon holds that were not reported as they are. */
  unreported(): UnreportedAgentState[]
}

export function openAgentStateStore(
  db: DaemonDatabase,
  reports: ReportStore,
  opts: { readonly now?: () => number } = {},
): AgentStateStore {
  const kind = machineReportsOf(reports).kinds.sessionAgentState
  const { sql } = connectionOf(db)
  const now = opts.now ?? Date.now
  const statement = (text: string): SqlStatement => sql.prepare(text)
  const select = statement(
    'SELECT state, agent_state, self_reported FROM session_agent_state WHERE session_id = ?',
  )
  const selectHeld = statement(
    'SELECT s.session_id, s.state, s.agent_state, s.self_reported FROM session_agent_state s ' +
      'JOIN held_sessions h ON h.session_id = s.session_id ORDER BY s.session_id',
  )
  const selectReported = statement('SELECT body FROM report_values WHERE kind = ? AND key = ?')
  const waiting = statement('SELECT body FROM reports WHERE value_key = ?')
  const upsert = statement(
    'INSERT INTO session_agent_state (session_id, state, agent_state, self_reported, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET state = excluded.state, ' +
      'agent_state = excluded.agent_state, self_reported = excluded.self_reported, ' +
      'updated_at = excluded.updated_at',
  )
  interface Row {
    readonly state: string
    readonly agent_state: string | null
    readonly self_reported: number | null
  }
  const observedOf = (row: Row) => JSON.parse(row.state) as ObservedAgentState
  // A row written before the new form existed (POD-9448) is converted when it is read.
  const agentOf = (row: Row): AgentState =>
    row.agent_state === null
      ? agentStateFromRuntime(observedOf(row))
      : (JSON.parse(row.agent_state) as AgentState)
  const reported = (sessionId: string): AgentStateReportBody | undefined => {
    const row = selectReported.get(SESSION_AGENT_STATE, sessionId) as { body: string } | undefined
    return row ? (JSON.parse(row.body) as AgentStateReportBody) : undefined
  }
  return {
    read(sessionId) {
      const row = select.get(sessionId) as Row | undefined
      return row ? observedOf(row) : undefined
    },
    readAgent(sessionId) {
      const row = select.get(sessionId) as Row | undefined
      return row ? agentOf(row) : undefined
    },
    selfReported(sessionId) {
      return (select.get(sessionId) as Row | undefined)?.self_reported === 1
    },
    write(sessionId, state, agent, selfReported = false) {
      reports.transaction(() =>
        upsert.run(
          sessionId,
          JSON.stringify(state),
          JSON.stringify(agent),
          selfReported ? 1 : null,
          now(),
        ),
      )
    },
    reported,
    report(sessionId, agent, runtime, options = {}) {
      return reports.transaction(() => {
        const body: AgentStateReportBody = {
          sessionId: asSessionId(sessionId),
          state: agent,
          runtime: reportedAgentState(runtime),
        }
        const row = waiting.get(kind.valueKey(body as never)) as { body: string } | undefined
        const liveWaits =
          row !== undefined && (JSON.parse(row.body) as AgentStateReportBody).replayed !== true
        if (options.replayed === true && !liveWaits) body.replayed = true
        const stored = kind.set(body, { again: options.again === true })
        return stored === undefined ? undefined : body
      })
    },
    unreported() {
      return (selectHeld.all() as (Row & { session_id: string })[]).flatMap((row) => {
        const agent = agentOf(row)
        const runtime = observedOf(row)
        const last = reported(row.session_id)
        if (last && isDeepStrictEqual(last.state, agent)) return []
        return [
          {
            sessionId: asSessionId(row.session_id),
            agent,
            runtime,
            selfReported: row.self_reported === 1,
            reported: last !== undefined,
          },
        ]
      })
    },
  }
}
