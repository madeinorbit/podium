import { type SQL, sql } from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import type { StoreDrizzle } from './executor/sync-drizzle'

/** Epoch milliseconds, fixed at the statement's start on both engines. */
export function jobDatabaseNow(db: StoreDrizzle): SQL<number> {
  return dialectOf(db) === 'pg'
    ? sql<number>`(floor(extract(epoch from statement_timestamp()) * 1000))::bigint`
    : sql<number>`CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`
}
