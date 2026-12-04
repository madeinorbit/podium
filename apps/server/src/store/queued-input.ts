// workspace-scoped (POD-6959)
/**
 * WHERE QUEUED INPUT WAITS ON A RUNNING SESSION (POD-7916; design POD-7834 D10): the two reads
 * of the queued input retry. A running session is one whose `status` is `starting` or `live`;
 * a session that is not running keeps no retry alive, because its bind forwards its rows.
 *
 * - {@link QueuedInputRepository.machinesWaiting}: the machines that have a running session
 *   holding a queued row, in machine order after a cursor. The background job
 *   `sessions.queued-input` nudges each.
 * - {@link QueuedInputRepository.sessionsWaitingOn}: one machine's running sessions holding a
 *   queued row. The process that holds that machine forwards each when the nudge arrives.
 *
 * Both start from the session's queue index (`queued_messages_session`) or the session's
 * machine index (`idx_sessions_machine`); `queued_messages` holds only rows still waiting.
 */

import type { MachineId, SessionId } from '@podium/model'
import { and, asc, eq, gt, sql } from 'drizzle-orm'
import type { WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, sameWorkspace } from './executor/sync-drizzle'

const P = (name: string) => sql.placeholder(name)

const machinesWaiting = prepared((db, t) =>
  db
    .selectDistinct({ machineId: t.sessions.machineId })
    .from(t.queuedMessages)
    .innerJoin(
      t.sessions,
      and(
        sameWorkspace(t.sessions, t.queuedMessages),
        eq(t.sessions.id, t.queuedMessages.sessionId),
      ),
    )
    .where(
      inWorkspace(
        t.queuedMessages,
        sql`${t.sessions.status} IN ('starting', 'live')`,
        gt(t.sessions.machineId, param(t.sessions.machineId, 'after')),
      ),
    )
    .orderBy(asc(t.sessions.machineId))
    .limit(P('limit'))
    .prepare(),
)

const sessionsWaitingOn = prepared((db, t) =>
  db
    .select({ sessionId: t.sessions.id })
    .from(t.sessions)
    .where(
      inWorkspace(
        t.sessions,
        eq(t.sessions.machineId, param(t.sessions.machineId, 'machineId')),
        sql`${t.sessions.status} IN ('starting', 'live')`,
        sql`EXISTS (SELECT 1 FROM ${t.queuedMessages} WHERE ${and(
          sameWorkspace(t.queuedMessages, t.sessions),
          eq(t.queuedMessages.sessionId, t.sessions.id),
        )})`,
      ),
    )
    .prepare(),
)

export class QueuedInputRepository {
  private readonly scope: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
  }

  private get db(): WorkspaceDb {
    return this.scope
  }

  /**
   * The machines, after `after` in machine order, that have a running session holding a
   * queued row: at most `limit`, in one read.
   */
  async machinesWaiting(after: MachineId | '', limit: number): Promise<MachineId[]> {
    const rows = await machinesWaiting(this.db).all({ after, limit })
    return rows.map((row) => row.machineId as MachineId)
  }

  /** The running sessions of `machineId` that hold a queued row, in one read. */
  async sessionsWaitingOn(machineId: MachineId): Promise<SessionId[]> {
    const rows = await sessionsWaitingOn(this.db).all({ machineId })
    return rows.map((row) => row.sessionId as SessionId)
  }
}
