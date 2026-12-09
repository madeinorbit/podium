/**
 * THE AGENT STATE ROWS (POD-7682; ADR 15 D2, D6): one `session_agent_state` row per session.
 *
 * Every changed state is written to the row as observed (`ObservedAgentState`): it is the last
 * observation, and the reducer folds the next event from it (its confidence rule needs the exact
 * time and confidence of that observation). Only a state WORTH TELLING the server also sets its
 * `sessionAgentState` machine report (POD-7725) as the value of the session's key (the waiting
 * report of the same session is replaced) and becomes the row's `reported_state` (POD-8033). A
 * state is worth telling when, compared with the state last reported, anything differs other
 * than `stateObservedAt`, `stateConfidence` and `stateSource` ({@link isWorthReporting}). There
 * is no time rule (POD-8052): a poll or a hook that sees the same state again is stored and never
 * reported. That `stateSource` is not compared is deliberate: a hook and a poll that see the same
 * phase in turn would otherwise report on every alternation. The reported state therefore
 * carries the source of its last real change, which is what the server reads it for (the source
 * of an ask).
 *
 * What leaves the machine is the state without `stateObservedAt` and `stateConfidence`
 * ({@link reportedAgentState}): the report's body and `reported_state` hold that form.
 *
 * The row, its reported state and the report are one transaction: a kill of the daemon at any
 * moment loses all of one write or none of it. These rows are also what a new report epoch
 * reports again (`report-kinds.ts`), in the same form, which sets each row's reported state to
 * the state reported.
 *
 * Only the agent-state module (`apps/daemon/src/agent-state/`) calls this store.
 */
import { isDeepStrictEqual } from 'node:util'
import type { ObservedAgentState } from '@podium/harness'
import { type AgentRuntimeState, asSessionId } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import { machineReportsOf, reportedAgentState } from './report-kinds'
import type { ReportStore } from './reports'

/** The kind of the report, as the report store keys it. */
export const SESSION_AGENT_STATE = 'sessionAgentState'

/** The state without the three fields that say only how and when it was last observed. */
function withoutObservation(state: ObservedAgentState): Record<string, unknown> {
  const {
    stateObservedAt: _at,
    stateSource: _source,
    stateConfidence: _confidence,
    ...rest
  } = state
  return rest
}

/**
 * Whether `next` is worth telling the server, given the state last reported: anything but the
 * observation (`stateObservedAt`, `stateConfidence`, `stateSource`) differs. With nothing
 * reported yet, it is. A reported state written before POD-8052 still holds the two observation
 * fields; they are not compared, so it causes no report either.
 */
export function isWorthReporting(
  reported: ObservedAgentState | undefined,
  next: ObservedAgentState,
): boolean {
  if (reported === undefined) return true
  return !isDeepStrictEqual(withoutObservation(reported), withoutObservation(next))
}

export interface AgentStateStore {
  /** The stored state of one session, as last observed, or `undefined` when there is none. */
  read(sessionId: string): ObservedAgentState | undefined
  /**
   * Store `state`, and when it is worth telling the server ({@link isWorthReporting}) queue its
   * report and keep it as the state last reported, both without the observation
   * ({@link reportedAgentState}), in one transaction (the caller's, when one is open). Returns
   * the report's body as stored, or `undefined` when nothing was reported; the machine report
   * sender sends it.
   *
   * `replayed` marks a value that came only from history folded again. A waiting report of a
   * live change keeps its mark when a replayed value replaces it, so the server still runs the
   * reactions of the live change the newer value includes.
   */
  write(
    sessionId: string,
    state: ObservedAgentState,
    replayed?: boolean,
  ): MachineReportBody<'sessionAgentState'> | undefined
}

/** The store on a daemon database, which also tells the state last reported. */
export interface DaemonAgentStateStore extends AgentStateStore {
  /** The state last reported for one session, or `undefined` when none is known. */
  reported(sessionId: string): AgentRuntimeState | undefined
}

export function openAgentStateStore(
  db: DaemonDatabase,
  reports: ReportStore,
  opts: { readonly now?: () => number } = {},
): DaemonAgentStateStore {
  const kind = machineReportsOf(reports).kinds.sessionAgentState
  const { sql } = connectionOf(db)
  const now = opts.now ?? Date.now
  const statement = (text: string): SqlStatement => sql.prepare(text)
  const select = statement('SELECT state FROM session_agent_state WHERE session_id = ?')
  const selectReported = statement(
    'SELECT reported_state FROM session_agent_state WHERE session_id = ?',
  )
  const waiting = statement('SELECT body FROM reports WHERE value_key = ?')
  const upsertReported = statement(
    'INSERT INTO session_agent_state (session_id, state, reported_state, updated_at) ' +
      'VALUES (?, ?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET state = excluded.state, ' +
      'reported_state = excluded.reported_state, updated_at = excluded.updated_at',
  )
  // Only reached for a row that has a reported state, so the row exists.
  const updateState = statement(
    'UPDATE session_agent_state SET state = ?, updated_at = ? WHERE session_id = ?',
  )
  const lastReported = (sessionId: string): AgentRuntimeState | undefined => {
    const row = selectReported.get(sessionId) as { reported_state: string | null } | undefined
    if (!row?.reported_state) return undefined
    try {
      return JSON.parse(row.reported_state) as AgentRuntimeState
    } catch {
      return undefined
    }
  }
  return {
    read(sessionId) {
      const row = select.get(sessionId) as { state: string } | undefined
      return row ? (JSON.parse(row.state) as ObservedAgentState) : undefined
    },
    reported: lastReported,
    write(sessionId, state, replayed) {
      return reports.transaction(() => {
        const text = JSON.stringify(state)
        if (!isWorthReporting(lastReported(sessionId), state)) {
          updateState.run(text, now(), sessionId)
          return undefined
        }
        const reported = reportedAgentState(state)
        upsertReported.run(sessionId, text, JSON.stringify(reported), now())
        let mark = replayed === true
        if (mark) {
          const row = waiting.get(kind.valueKey({ sessionId: asSessionId(sessionId), state })) as
            | { body: string }
            | undefined
          if (row && (JSON.parse(row.body) as { replayed?: true }).replayed !== true) mark = false
        }
        const body = {
          sessionId: asSessionId(sessionId),
          state: reported,
          ...(mark ? { replayed: true as const } : {}),
        }
        kind.set(body as MachineReportBody<'sessionAgentState'>)
        return body
      })
    },
  }
}
