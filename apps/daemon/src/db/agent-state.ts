/**
 * THE AGENT STATE ROWS (POD-7682; ADR 15 D2, D6): one `session_agent_state` row per session.
 *
 * Every changed state is written to the row: it is the last observation, and the reducer folds
 * the next event from it (its confidence rule needs the exact time and confidence of that
 * observation). Only a state WORTH TELLING the server also sets its `sessionAgentState` machine
 * report (POD-7725) as the value of the session's key (the waiting report of the same session is
 * replaced) and becomes the row's `reported_state` (POD-8033). A state is worth telling when,
 * compared with the state last reported, anything differs other than `stateObservedAt`,
 * `stateSource` and `stateConfidence`, or when only those differ and the new observation is at
 * least `AGENT_STATE_OBSERVATION_REFRESH_MS` after the reported one ({@link isWorthReporting}).
 * A poll that sees the same phase again is therefore stored and not reported, except for one
 * refresh per gap, which keeps a silently working agent confirmed for the people who see it.
 *
 * The row, its reported state and the report are one transaction: a kill of the daemon at any
 * moment loses all of one write or none of it. These rows are also what a new report epoch
 * reports again (`report-kinds.ts`), which sets each row's reported state to the state reported.
 *
 * Only the agent-state module (`apps/daemon/src/agent-state/`) calls this store.
 */
import { isDeepStrictEqual } from 'node:util'
import { type AgentRuntimeState, asSessionId } from '@podium/model'
import { AGENT_STATE_OBSERVATION_REFRESH_MS, type MachineReportBody } from '@podium/protocol/daemon'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import { machineReportsOf } from './report-kinds'
import type { ReportStore } from './reports'

/** The kind of the report, as the report store keys it. */
export const SESSION_AGENT_STATE = 'sessionAgentState'

/** The time of a state's observation: when it was last observed, else when its phase began. */
const observedAt = (state: AgentRuntimeState): number =>
  Date.parse(state.stateObservedAt ?? state.since)

/** The state without the three fields that say only how and when it was last observed. */
function withoutObservation(state: AgentRuntimeState): Record<string, unknown> {
  const {
    stateObservedAt: _at,
    stateSource: _source,
    stateConfidence: _confidence,
    ...rest
  } = state
  return rest
}

/**
 * Whether `next` is worth telling the server, given the state last reported (POD-8033): anything
 * but the observation differs, or the observation is at least
 * `AGENT_STATE_OBSERVATION_REFRESH_MS` newer than the reported one. With nothing reported yet,
 * or a time that does not parse, it is.
 */
export function isWorthReporting(
  reported: AgentRuntimeState | undefined,
  next: AgentRuntimeState,
): boolean {
  if (reported === undefined) return true
  if (!isDeepStrictEqual(withoutObservation(reported), withoutObservation(next))) return true
  const gap = observedAt(next) - observedAt(reported)
  return !Number.isFinite(gap) || gap >= AGENT_STATE_OBSERVATION_REFRESH_MS
}

export interface AgentStateStore {
  /** The stored state of one session, or `undefined` when there is none. */
  read(sessionId: string): AgentRuntimeState | undefined
  /**
   * Store `state`, and when it is worth telling the server ({@link isWorthReporting}) queue its
   * report and keep it as the state last reported, in one transaction (the caller's, when one
   * is open). Returns the report's body as stored, or `undefined` when nothing was reported; the
   * machine report sender sends it.
   *
   * `replayed` marks a value that came only from history folded again. A waiting report of a
   * live change keeps its mark when a replayed value replaces it, so the server still runs the
   * reactions of the live change the newer value includes.
   */
  write(
    sessionId: string,
    state: AgentRuntimeState,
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
      return row ? (JSON.parse(row.state) as AgentRuntimeState) : undefined
    },
    reported: lastReported,
    write(sessionId, state, replayed) {
      return reports.transaction(() => {
        const text = JSON.stringify(state)
        if (!isWorthReporting(lastReported(sessionId), state)) {
          updateState.run(text, now(), sessionId)
          return undefined
        }
        upsertReported.run(sessionId, text, text, now())
        let mark = replayed === true
        if (mark) {
          const row = waiting.get(kind.valueKey({ sessionId: asSessionId(sessionId), state })) as
            | { body: string }
            | undefined
          if (row && (JSON.parse(row.body) as { replayed?: true }).replayed !== true) mark = false
        }
        const body = {
          sessionId: asSessionId(sessionId),
          state,
          ...(mark ? { replayed: true as const } : {}),
        }
        kind.set(body as MachineReportBody<'sessionAgentState'>)
        return body
      })
    },
  }
}
