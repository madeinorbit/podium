// workspace-scoped (POD-6959)
import { asSessionId } from '@podium/model'
import { asc, eq, gt, isNotNull, lte, sql } from 'drizzle-orm'
import { captureWrite } from '../sync/capture-pg'
import { inWorkspace, param, prepared, type WorkspaceQueries } from './executor/sync-drizzle'

const oldestQueued = prepared((db, t) =>
  db
    .select({ at: sql<number | null>`min(${t.queuedMessages.queuedAt})`.mapWith(Number) })
    .from(t.queuedMessages)
    .where(
      inWorkspace(
        t.queuedMessages,
        eq(t.queuedMessages.sessionId, param(t.queuedMessages.sessionId, 'sessionId')),
      ),
    )
    .prepare(),
)
const expireQueued = prepared((db, t) => {
  const victims = db
    .select({ id: t.queuedMessages.id })
    .from(t.queuedMessages)
    .where(
      inWorkspace(
        t.queuedMessages,
        eq(t.queuedMessages.sessionId, param(t.queuedMessages.sessionId, 'sessionId')),
        lte(t.queuedMessages.queuedAt, sql.placeholder('through')),
      ),
    )
    .orderBy(asc(t.queuedMessages.queueOrder))
    .limit(sql.placeholder('limit'))
  return captureWrite(db.delete(t.queuedMessages))
    .where(inWorkspace(t.queuedMessages, sql`${t.queuedMessages.id} in ${victims}`))
    .prepare()
})
const worktreePolicyPage = prepared((db, t) =>
  db
    .select({ id: t.issues.id })
    .from(t.issues)
    .where(
      inWorkspace(
        t.issues,
        isNotNull(t.issues.worktreePath),
        gt(t.issues.id, sql.placeholder('after')),
      ),
    )
    .orderBy(asc(t.issues.id))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

/** Bounded queue retention, written through the job's ledger commit. */
export class HousekeepingRepository {
  constructor(private readonly queries: WorkspaceQueries) {}
  async oldestQueued(sessionId: string): Promise<number | undefined> {
    return (
      (await oldestQueued(this.queries.db).get({ sessionId: asSessionId(sessionId) }))?.at ??
      undefined
    )
  }
  async expireQueued(sessionId: string, through: number, limit: number): Promise<number> {
    return Number(
      (
        await expireQueued(this.queries.db).run({
          sessionId: asSessionId(sessionId),
          through,
          limit,
        })
      ).changes,
    )
  }
  async worktreePolicyPage(after: string, limit: number): Promise<string[]> {
    return (await worktreePolicyPage(this.queries.db).all({ after, limit })).map((row) => row.id)
  }
}
