/**
 * WHAT THE MACHINE PROCESS DOES WHEN THE FOLLOWER INSTALLS A MOVED COLUMN (POD-8153).
 *
 * `SessionFollower` installs a resident session's `request` and `both` columns from its row.
 * Most of them need nothing more: a reader of the object sees the new value, and client apps
 * read the session record from the row. The ones below need an act of this process:
 *
 *  - `gone`: the row is a tombstone, gone, or its `machine_id` names another machine. The
 *    resident copy is dropped (memory only); the row is the truth from here, and whoever holds
 *    the session now restores it from that row.
 *  - `name`: no live topic carries a session's name (`session.terminalState` and
 *    `session.condition`, `modules/sessions/live-topics.ts`); client apps read it from the
 *    session record. So the reaction is empty, and the column has no entry.
 *
 * Later tasks add theirs: `archived` (POD-8156) and `issue_id`.
 */

import type { Session } from '../modules/sessions/session'
import type { SessionsColumn } from '../modules/sessions/session-columns'

/** What a reaction may do in this process. */
export interface SessionColumnReactionPorts {
  /** Drop the resident copy from this process: memory only (`SessionRepository.evictResident`). */
  readonly drop: (session: Session) => void | Promise<void>
}

export type SessionColumnReaction = (
  session: Session,
  ports: SessionColumnReactionPorts,
) => void | Promise<void>

export const SESSION_COLUMN_REACTIONS: {
  readonly gone: SessionColumnReaction
  readonly columns: Partial<Record<SessionsColumn, SessionColumnReaction>>
} = {
  gone: async (session, ports) => await ports.drop(session),
  columns: {},
}
