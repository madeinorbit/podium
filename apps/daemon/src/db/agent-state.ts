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
   *
   * `replayed` marks a value that came only from history folded again. A waiting report of a
   * live change keeps its mark when a replayed value replaces it, so the server still runs the
   * reactions of the live change the newer value includes.
   */
  write(
    sessionId: string,
    state: AgentRuntimeState,
    replayed?: boolean,
  ): {
    type: typeof SESSION_AGENT_STATE
    deliveryId: string
    sessionId: string
    state: AgentRuntimeState
    replayed?: true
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
  const waiting = statement('SELECT body FROM reports WHERE value_key = ?')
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
    write(sessionId, state, replayed) {
      return reports.transaction(() => {
        upsert.run(sessionId, JSON.stringify(state), now())
        const key = agentStateReportKey(sessionId)
        let mark = replayed === true
        if (mark) {
          const row = waiting.get(key) as { body: string } | undefined
          if (row && (JSON.parse(row.body) as { replayed?: true }).replayed !== true) mark = false
        }
        return reports.enqueueValue(key, {
          type: SESSION_AGENT_STATE,
          sessionId,
          state,
          ...(mark ? { replayed: true as const } : {}),
        })
      })
    },
  }
}
