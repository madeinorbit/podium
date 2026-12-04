// workspace-scoped (POD-6959)
import { asSessionId } from '@podium/model'
import { MESSAGE_WAIT_TTL_MS } from '@podium/protocol'
import { asc, eq, gt, isNotNull, isNull, lte, sql } from 'drizzle-orm'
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

const explicitExpiry = prepared((db, t) =>
  db
    .select({ id: t.messages.id, at: t.messages.expiresAt })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        sql`${t.messages.deliveryStatus} = 'stored'`,
        isNotNull(t.messages.expiresAt),
        lte(t.messages.expiresAt, param(t.messages.expiresAt, 'now')),
      ),
    )
    .orderBy(asc(t.messages.expiresAt), asc(t.messages.id))
    .limit(sql.placeholder('limit'))
    .prepare(),
)
const implicitExpiry = prepared((db, t) =>
  db
    .select({ id: t.messages.id, at: t.messages.createdAt })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        sql`${t.messages.deliveryStatus} = 'stored'`,
        sql`${t.messages.lifecycle} = 'wait'`,
        isNull(t.messages.expiresAt),
        lte(t.messages.createdAt, param(t.messages.createdAt, 'cutoff')),
      ),
    )
    .orderBy(asc(t.messages.createdAt), asc(t.messages.id))
    .limit(sql.placeholder('limit'))
    .prepare(),
)
const nextExplicitExpiry = prepared((db, t) =>
  db
    .select({ at: t.messages.expiresAt })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        sql`${t.messages.deliveryStatus} = 'stored'`,
        isNotNull(t.messages.expiresAt),
      ),
    )
    .orderBy(asc(t.messages.expiresAt))
    .limit(1)
    .prepare(),
)
const nextImplicitExpiry = prepared((db, t) =>
  db
    .select({ at: t.messages.createdAt })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        sql`${t.messages.deliveryStatus} = 'stored'`,
        sql`${t.messages.lifecycle} = 'wait'`,
        isNull(t.messages.expiresAt),
      ),
    )
    .orderBy(asc(t.messages.createdAt))
    .limit(1)
    .prepare(),
)

/** Bounded queue retention, written through the job's ledger commit. */
export class HousekeepingRepository {
  constructor(private readonly queries: WorkspaceQueries) {}
  async dueMessages(now: number, limit: number): Promise<string[]> {
    const explicit = await explicitExpiry(this.queries.db).all({
      now: new Date(now).toISOString(),
      limit,
    })
    const implicit = await implicitExpiry(this.queries.db).all({
      cutoff: new Date(now - MESSAGE_WAIT_TTL_MS).toISOString(),
      limit,
    })
    return [
      ...explicit.map((row) => ({ id: row.id, at: Date.parse(row.at!) })),
      ...implicit.map((row) => ({ id: row.id, at: Date.parse(row.at) + MESSAGE_WAIT_TTL_MS })),
    ]
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((row) => row.id)
  }
  async nextMessageExpiry(): Promise<number | undefined> {
    const explicit = (await nextExplicitExpiry(this.queries.db).get())?.at
    const implicit = (await nextImplicitExpiry(this.queries.db).get())?.at
    const due = Math.min(
      explicit ? Date.parse(explicit) : Infinity,
      implicit ? Date.parse(implicit) + MESSAGE_WAIT_TTL_MS : Infinity,
    )
    return Number.isFinite(due) ? due : undefined
  }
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
