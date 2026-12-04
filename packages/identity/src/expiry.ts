/** Identity rows are not synced records. Their write funnel saves the cleanup deadline. */
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm'
import { insertInvitation } from './membership/statements'
import type { Runtime } from './runtime'
import { pgIdentityTables } from './schema/pg'
import { sqliteIdentityTables } from './schema/sqlite'
import { insertCode, p, prepared, registerHandle } from './statements'
import type { IdentityDatabase } from './types'

export async function saveCode(
  runtime: Runtime,
  input: Parameters<ReturnType<typeof insertCode>['run']>[0],
) {
  await runtime.transaction(async () => {
    await insertCode(runtime.db()).run(input)
    await runtime.config.database.expiryCreated?.({ expiresAt: input.expiresAt })
  })
}

export async function saveInvitation(
  runtime: Runtime,
  input: Parameters<ReturnType<typeof insertInvitation>['run']>[0],
) {
  await runtime.transaction(async () => {
    await insertInvitation(runtime.db()).run(input)
    await runtime.config.database.expiryCreated?.({
      workspaceId: input.workspaceId,
      expiresAt: input.expiresAt,
    })
  })
}

const expiredInvitations = prepared<
  { workspaceId: string; now: Date; limit: number },
  { id: string }
>((db, t) => {
  const where = and(
    eq(t.invitation.workspaceId, p(t.invitation.workspaceId, 'workspaceId')),
    lte(t.invitation.expiresAt, p(t.invitation.expiresAt, 'now')),
  )
  return db
    .delete(t.invitation)
    .where(
      and(
        eq(t.invitation.workspaceId, p(t.invitation.workspaceId, 'workspaceId')),
        inArray(
          t.invitation.id,
          db
            .select({ id: t.invitation.id })
            .from(t.invitation)
            .where(where)
            .orderBy(asc(t.invitation.expiresAt))
            .limit(sql.placeholder('limit')),
        ),
      ),
    )
    .returning({ id: t.invitation.id })
})
const nextInvitation = prepared<{ workspaceId: string }, { expiresAt: Date }>((db, t) =>
  db
    .select({ expiresAt: t.invitation.expiresAt })
    .from(t.invitation)
    .where(eq(t.invitation.workspaceId, p(t.invitation.workspaceId, 'workspaceId')))
    .orderBy(asc(t.invitation.expiresAt))
    .limit(1),
)
const expiredCodes = prepared<{ now: Date; limit: number }, { id: string }>((db, t) =>
  db
    .delete(t.oneTimeCode)
    .where(
      inArray(
        t.oneTimeCode.id,
        db
          .select({ id: t.oneTimeCode.id })
          .from(t.oneTimeCode)
          .where(lte(t.oneTimeCode.expiresAt, p(t.oneTimeCode.expiresAt, 'now')))
          .orderBy(asc(t.oneTimeCode.expiresAt))
          .limit(sql.placeholder('limit')),
      ),
    )
    .returning({ id: t.oneTimeCode.id }),
)
const nextCode = prepared<Record<string, never>, { expiresAt: Date }>((db, t) =>
  db
    .select({ expiresAt: t.oneTimeCode.expiresAt })
    .from(t.oneTimeCode)
    .orderBy(asc(t.oneTimeCode.expiresAt))
    .limit(1),
)

/** No sign-in library, sockets or process memory: two indexed statements per bounded run. */
export async function sweepIdentityExpiry(
  database: IdentityDatabase,
  options: { workspaceId?: string; now: Date; limit: number },
): Promise<{ removed: number; next?: number }> {
  const tables = database.dialect === 'pg' ? pgIdentityTables : sqliteIdentityTables
  registerHandle(database.db, tables, database.dialect)
  const run = async (db: object) => {
    registerHandle(db, tables, database.dialect)
    const removed =
      options.workspaceId === undefined
        ? await expiredCodes(db).run(options)
        : await expiredInvitations(db).run({ ...options, workspaceId: options.workspaceId })
    const [next] =
      options.workspaceId === undefined
        ? await nextCode(db).run({})
        : await nextInvitation(db).run({ workspaceId: options.workspaceId })
    return { removed: removed.length, ...(next ? { next: next.expiresAt.getTime() } : {}) }
  }
  return await database.transaction(run)
}
