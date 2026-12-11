// workspace-scoped (POD-6959)
/**
 * WHERE QUEUED INPUT WAITS FOR ITS DELIVERY COMMAND (POD-7916, POD-8062): the read of the queued
 * input retry job (`sessions.queued-input`).
 *
 * {@link QueuedInputRepository.sessionsAwaitingDelivery}: the running sessions (`starting` or
 * `live`) that hold a queued row whose failure was not reported (`failure_reported_at` unset)
 * and have no open `session.deliver` command, in session order after
 * a cursor. The job calls `ensureDeliverCommands` for each. A session that is archived, deleted,
 * under an open handoff or holding an open access stop is left out: it creates no command, so it
 * keeps no job alive (its own change calls `ensureDeliverCommands`).
 *
 * It starts from the session's queue index (`queued_messages_session`); the open command is one
 * look-up through `idx_machine_commands_partition_kind`. `queued_messages` holds only rows still
 * waiting.
 */

import type { SessionId } from '@podium/model'
import { type AnyColumn, and, asc, eq, gt, inArray, isNull, or, type SQL, sql } from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import type { StoreDrizzle, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, sameWorkspace } from './executor/sync-drizzle'
import { OPEN_MACHINE_COMMAND_STATES } from './machine-commands'

const P = (name: string) => sql.placeholder(name)

/**
 * A session's partition key, `session:<id>`. Computed text compares in byte order on Postgres
 * only with `COLLATE "C"`, as the column does and SQLite's text does (POD-6958 design 2.3 rule 13).
 */
const partitionOf = (db: StoreDrizzle, id: AnyColumn): SQL =>
  dialectOf(db) === 'pg' ? sql`('session:' || ${id}) COLLATE "C"` : sql`'session:' || ${id}`

const sessionsAwaitingDelivery = prepared((db, t) =>
  db
    .selectDistinct({ sessionId: t.sessions.id })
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
        isNull(t.queuedMessages.failureReportedAt),
        inArray(t.sessions.status, ['starting', 'live']),
        eq(t.sessions.archived, false),
        isNull(t.sessions.deletedAt),
        isNull(t.sessions.handoffTargetMachineId),
        isNull(t.sessions.stoppingJson),
        or(
          sql`${t.sessions.agentKind} <> 'shell'`,
          eq(t.queuedMessages.inputOrigin, 'auto_continue'),
        ),
        gt(t.sessions.id, param(t.sessions.id, 'after')),
        sql`NOT EXISTS (SELECT 1 FROM ${t.machineCommands} WHERE ${and(
          sameWorkspace(t.machineCommands, t.sessions),
          eq(t.machineCommands.partitionKey, partitionOf(db, t.sessions.id)),
          eq(t.machineCommands.kind, 'session.deliver'),
          inArray(t.machineCommands.state, [...OPEN_MACHINE_COMMAND_STATES]),
        )})`,
      ),
    )
    .orderBy(asc(t.sessions.id))
    .limit(P('limit'))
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
   * The running sessions, after `after` in session order, that hold a queued row whose failure
   * was not reported and have no open `session.deliver`: at most `limit`, in one read.
   */
  async sessionsAwaitingDelivery(after: SessionId | '', limit: number): Promise<SessionId[]> {
    const rows = await sessionsAwaitingDelivery(this.db).all({ after, limit })
    return rows.map((row) => row.sessionId as SessionId)
  }
}
