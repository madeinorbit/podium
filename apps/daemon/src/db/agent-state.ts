/**
 * THE AGENT STATE ROWS (POD-7682; ADR 15 D2, D6): one `session_agent_state` row per session.
 *
 * A state and its `sessionAgentState` machine report (POD-7725) are one transaction: the row is
 * written and the report is set as the value of the session's key (the waiting report of the same
 * session is replaced). A kill of the daemon at any moment loses neither or both. These rows are
 * also what a new report epoch reports again (`report-kinds.ts`).
 *
 * Only the agent-state module (`apps/daemon/src/agent-state/`) calls this store.
 */
import { type AgentRuntimeState, asSessionId } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import { machineReportsOf } from './report-kinds'
import type { ReportStore } from './reports'

/** The kind of the report, as the report store keys it. */
export const SESSION_AGENT_STATE = 'sessionAgentState'

export interface AgentStateStore {
  /** The stored state of one session, or `undefined` when there is none. */
  read(sessionId: string): AgentRuntimeState | undefined
  /**
   * Store `state` and queue its report, in one transaction (the caller's, when one is open).
   * Returns the report's body as stored; the machine report sender sends it.
   *
   * `replayed` marks a value that came only from history folded again. A waiting report of a
   * live change keeps its mark when a replayed value replaces it, so the server still runs the
   * reactions of the live change the newer value includes.
   */
  write(
    sessionId: string,
    state: AgentRuntimeState,
    replayed?: boolean,
  ): MachineReportBody<'sessionAgentState'>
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
