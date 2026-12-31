import { join } from 'node:path'
import { openDatabase } from '@podium/runtime/sqlite'

/** These fixtures run the server in a separate process, sometimes with the
 * machine link down. Read what survived in its isolated, single-workspace
 * store. The session listing no longer contains a running agent's state. */
export function savedAgentState(stateDir: string, sessionId: string): string | undefined {
  const db = openDatabase(join(stateDir, 'podium.db'), { readOnly: true })
  try {
    const row = db
      .prepare('SELECT state FROM session_agent_state WHERE session_id = ?')
      .get(sessionId) as { state: string } | undefined
    return row?.state
  } finally {
    db.close()
  }
}
