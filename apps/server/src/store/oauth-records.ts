/**
 * THE OAUTH AUTHORIZATION SERVER'S PROTOCOL STATE (POD-6318).
 *
 * Rows of `oauth_records`, one per oidc-provider model instance (interaction,
 * provider session, authorization code, refresh token, grant, registered
 * client, …). The oidc-provider adapter in `modules/oauth/adapter.ts` is the
 * only caller; nothing else in Podium reads this table.
 *
 * Every lookup is by an exact key: the primary key `(model, key)`, a grant id
 * (`idx_oauth_records_grant`), a session uid (`idx_oauth_records_uid`) or the
 * expiry index for the janitor's sweep. Each method is one statement.
 */

import { and, asc, eq, inArray, isNotNull, lt, sql } from 'drizzle-orm'
import { oauthRecords } from '../migrations/schema'
import type { StoreDrizzle, StoreQueries, TransactionRunner } from './executor/sync-drizzle'
import { param, prepared } from './executor/sync-drizzle'

/** One stored record as the adapter reads it back. */
export interface OAuthRecordRow {
  payload: string
  expiresAt: number | null
  consumedAt: number | null
}

const recordColumns = {
  payload: oauthRecords.payload,
  expiresAt: oauthRecords.expiresAt,
  consumedAt: oauthRecords.consumedAt,
}

const modelIs = () => eq(oauthRecords.model, param(oauthRecords.model, 'model'))
const keyIs = () => eq(oauthRecords.key, param(oauthRecords.key, 'key'))

// Every query this repository runs, prepared once per store [POD-6147].

const recordByKey = prepared((db: StoreDrizzle) =>
  db.select(recordColumns).from(oauthRecords).where(and(modelIs(), keyIs())).prepare(),
)

const recordByUid = prepared((db: StoreDrizzle) =>
  db
    .select(recordColumns)
    .from(oauthRecords)
    .where(and(modelIs(), eq(oauthRecords.uid, param(oauthRecords.uid, 'uid'))))
    .limit(1)
    .prepare(),
)

const upsertRecord = prepared((db: StoreDrizzle) =>
  db
    .insert(oauthRecords)
    .values({
      model: sql.placeholder('model'),
      key: sql.placeholder('key'),
      payload: sql.placeholder('payload'),
      expiresAt: sql.placeholder('expiresAt'),
      grantId: sql.placeholder('grantId'),
      uid: sql.placeholder('uid'),
      consumedAt: null,
    })
    .onConflictDoUpdate({
      target: [oauthRecords.model, oauthRecords.key],
      set: {
        payload: sql.placeholder('payload'),
        expiresAt: sql.placeholder('expiresAt'),
        grantId: sql.placeholder('grantId'),
        uid: sql.placeholder('uid'),
        consumedAt: null,
      },
    })
    .prepare(),
)

const consumeRecord = prepared((db: StoreDrizzle) =>
  db
    .update(oauthRecords)
    .set({ consumedAt: sql.placeholder('consumedAt') })
    .where(and(modelIs(), keyIs()))
    .prepare(),
)

const retainRecord = prepared((db: StoreDrizzle) =>
  db
    .update(oauthRecords)
    .set({ expiresAt: null })
    .where(and(modelIs(), keyIs(), isNotNull(oauthRecords.expiresAt)))
    .prepare(),
)

const deleteRecord = prepared((db: StoreDrizzle) =>
  db.delete(oauthRecords).where(and(modelIs(), keyIs())).prepare(),
)

const deleteByGrant = prepared((db: StoreDrizzle) =>
  db
    .delete(oauthRecords)
    .where(eq(oauthRecords.grantId, param(oauthRecords.grantId, 'grantId')))
    .prepare(),
)

const deleteExpiredBatch = prepared((db: StoreDrizzle) => {
  const expired = db
    .select({ rowid: sql<number>`rowid` })
    .from(oauthRecords)
    .where(lt(oauthRecords.expiresAt, param(oauthRecords.expiresAt, 'now')))
    .orderBy(asc(oauthRecords.expiresAt))
    .limit(sql.placeholder('batchSize'))
  return db.delete(oauthRecords).where(inArray(sql`rowid`, expired)).prepare()
})

const countExpired = prepared((db: StoreDrizzle) =>
  db
    .select({ n: sql<number>`count(*)` })
    .from(oauthRecords)
    .where(lt(oauthRecords.expiresAt, param(oauthRecords.expiresAt, 'now')))
    .prepare(),
)

export class OAuthRecordsRepository {
  private readonly rootDb: StoreDrizzle
  protected readonly createOrJoinTransaction: TransactionRunner

  constructor(queries: StoreQueries) {
    this.rootDb = queries.rootDb
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  /** The query builder, resolved on every access [POD-3221 spec rule 34a]. */
  protected get db() {
    return this.rootDb
  }

  async find(model: string, key: string): Promise<OAuthRecordRow | undefined> {
    return await recordByKey(this.db).get({ model, key })
  }

  async findByUid(model: string, uid: string): Promise<OAuthRecordRow | undefined> {
    return await recordByUid(this.db).get({ model, uid })
  }

  async upsert(record: {
    model: string
    key: string
    payload: string
    expiresAt: number | null
    grantId: string | null
    uid: string | null
  }): Promise<void> {
    await upsertRecord(this.db).run(record)
  }

  async consume(model: string, key: string, consumedAt: number): Promise<void> {
    await consumeRecord(this.db).run({ model, key, consumedAt })
  }

  /** Clear a record's expiry: it is kept until destroyed (a client that obtained a token). */
  async retain(model: string, key: string): Promise<void> {
    await retainRecord(this.db).run({ model, key })
  }

  async destroy(model: string, key: string): Promise<void> {
    await deleteRecord(this.db).run({ model, key })
  }

  /** Every record of one grant, whatever its model: how a grant is revoked. */
  async revokeByGrantId(grantId: string): Promise<void> {
    await deleteByGrant(this.db).run({ grantId })
  }

  /** How many records have expired by `now` (epoch seconds): the janitor's plan. */
  async countExpired(now: number): Promise<number> {
    return Number((await countExpired(this.db).get({ now }))?.n ?? 0)
  }

  /** Delete up to `batchSize` records that expired before `now`, oldest first. */
  async deleteExpiredBatch(now: number, batchSize: number): Promise<number> {
    if (!Number.isInteger(batchSize) || batchSize <= 0) {
      throw new RangeError('batchSize must be a positive integer')
    }
    const result = await deleteExpiredBatch(this.db).run({ now, batchSize })
    return Number(result.changes)
  }
}
