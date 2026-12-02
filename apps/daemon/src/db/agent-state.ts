/**
 * THE AGENT STATE ROWS (POD-7682; ADR 15 D2, D6): one `session_agent_state` row per session.
 *
 * A state and its `sessionAgentState` report are one transaction: the row is written and the
 * report is queued as a value under `agent-state:<sessionId>` (the waiting report of the same
 * session is replaced). A kill of the daemon at any moment loses neither or both.
 *
 * Only the agent-state module (`apps/daemon/src/agent-state/`) calls this store.
 */
import type { AgentRuntimeState } from '@podium/model'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import type { ReportStore } from './reports'

/** The `type` of the report, as the report store keys it. */
export const SESSION_AGENT_STATE = 'sessionAgentState'

/** The value key of a session's waiting state report. */
export const agentStateReportKey = (sessionId: string): string => `agent-state:${sessionId}`

export interface AgentStateStore {
  /** The stored state of one session, or `undefined` when there is none. */
  read(sessionId: string): AgentRuntimeState | undefined
  /**
   * Store `state` and queue its report, in one transaction (the caller's, when one is open).
   * Returns the report as stored, delivery id included, for the caller to send.
   */
  write(
    sessionId: string,
    state: AgentRuntimeState,
  ): {
    type: typeof SESSION_AGENT_STATE
    deliveryId: string
    sessionId: string
    state: AgentRuntimeState
  }
}

export function openAgentStateStore(
  db: DaemonDatabase,
  reports: ReportStore,
  opts: { readonly now?: () => number } = {},
): AgentStateStore {
  const { sql } = connectionOf(db)
  const now = opts.now ?? Date.now
  const statement = (text: string): SqlStatement => sql.prepare(text)
  const select = statement('SELECT state FROM session_agent_state WHERE session_id = ?')
  const upsert = statement(
    'INSERT INTO session_agent_state (session_id, state, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT (session_id) DO UPDATE SET state = excluded.state, ' +
      'updated_at = excluded.updated_at',
  )
  return {
    read(sessionId) {
      const row = select.get(sessionId) as { state: string } | undefined
      return row ? (JSON.parse(row.state) as AgentRuntimeState) : undefined
    },
    write(sessionId, state) {
      return reports.transaction(() => {
        upsert.run(sessionId, JSON.stringify(state), now())
        return reports.enqueueValue(agentStateReportKey(sessionId), {
          type: SESSION_AGENT_STATE,
          sessionId,
          state,
        })
      })
    },
  }
}
