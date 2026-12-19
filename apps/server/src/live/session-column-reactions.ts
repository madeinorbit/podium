/**
 * WHAT THE MACHINE PROCESS DOES WHEN THE FOLLOWER INSTALLS A MOVED COLUMN (POD-8153).
 *
 * `SessionFollower` installs a resident session's `request` and `both` columns from its row.
 * Most of them need nothing more: a reader of the object sees the new value, and client apps
 * read the session record from the row. The ones below need an act of this process:
 *
 *  - `deleted`: the row is a tombstone or gone (POD-8066). The delete was written by rows only,
 *    in any process; this is where the machine process tears its resident copy down: the
 *    terminal detached, every client attachment dropped, auto-continue stopped, the repository's
 *    copy forgotten (`SessionKill.tearDownResident`). The process on the machine is ended by
 *    the delete's `session.remove` command; client apps learn the delete from Sync.
 *  - `gone`: its `machine_id` names another machine, or a run's end parked it. The resident
 *    copy is dropped (memory only); the row is the truth from here, and whoever holds the
 *    session now restores it from that row.
 *  - `name`: no live topic carries a session's name (`session.terminalState` and
 *    `session.condition`, `modules/sessions/live-topics.ts`); client apps read it from the
 *    session record. So the reaction is empty, and the column has no entry.
 *
 *  - `concertmaster`: the mark was cleared (`concertmaster.assign`, a row write in any process,
 *    POD-8161): a session that is no longer a Concertmaster keeps no desktop (POD-7526), so this
 *    process stops it. Best effort; the session's end stops it anyway.
 *
 * Later tasks add theirs: `archived` (POD-8156) and `issue_id`.
 */

import type { Session } from '../modules/sessions/session'
import type { SessionsColumn } from '../modules/sessions/session-columns'

/** What a reaction may do in this process. */
export interface SessionColumnReactionPorts {
  /** Drop the resident copy from this process: memory only (`SessionRepository.evictResident`). */
  readonly drop: (session: Session) => void | Promise<void>
  /** Tear a deleted session's resident copy down: memory only (`SessionKill.tearDownResident`). */
  readonly remove: (session: Session) => void | Promise<void>
  /** Stop a session's desktop: it is no longer a Concertmaster (`DesktopService.markCleared`). */
  readonly desktopCleared: (session: Session) => void | Promise<void>
  /** The session's parking facts (its issue) changed: work them out again. */
  readonly parkingFactsChanged: (session: Session) => void | Promise<void>
}

export type SessionColumnReaction = (
  session: Session,
  ports: SessionColumnReactionPorts,
) => void | Promise<void>

export const SESSION_COLUMN_REACTIONS: {
  readonly deleted: SessionColumnReaction
  readonly gone: SessionColumnReaction
  readonly columns: Partial<Record<SessionsColumn, SessionColumnReaction>>
} = {
  deleted: async (session, ports) => await ports.remove(session),
  gone: async (session, ports) => await ports.drop(session),
  columns: {
    concertmaster: async (session, ports) => {
      if (!session.concertmaster) await ports.desktopCleared(session)
    },
    issueId: async (session, ports) => {
      await ports.parkingFactsChanged(session)
    },
  },
}
