// workspace-scoped (POD-6959)
import { QUEUED_MESSAGE_MAX_AGE_MS } from '@podium/protocol'
import { type SQL, sql } from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import {
  type StoreDrizzle,
  type StoreTables,
  storeTables,
  WORKSPACE,
} from './executor/sync-drizzle'
import { jobDatabaseNow } from './job-clock'

/**
 * Fold the point lookup into a producer's INSERT RETURNING (POD-7955). A saved
 * earlier deadline covers the new work; a held job needs a pending run, since
 * its handler may already have read its input. Missing and parked rows never
 * cover work. The workspace's write transaction keeps the reason and schedule
 * atomic with a worker's final read/finish, without a process-local job cache.
 */
export function jobDeadlineNeeded(
  db: StoreDrizzle,
  t: StoreTables,
  kind: string,
  key: string | SQL,
  at: SQL = jobDatabaseNow(db),
): SQL<number> {
  const j = t.jobs
  const deadline = sql`CAST(${at} AS bigint)`
  // A concurrent Postgres claim/park must wait for this reason to commit. SQLite's
  // writer lock already does that. The row lock adds no statement or round trip.
  const lock = dialectOf(db) === 'pg' ? sql`FOR SHARE` : sql``
  return sql<number>`CASE WHEN ${deadline} IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ${j}
    WHERE ${j.workspaceId} = ${WORKSPACE} AND ${j.kind} = ${kind} AND ${j.jobKey} = ${key}
      AND ((${j.holder} IS NULL AND ${j.dueAt} <= ${deadline})
        OR (${j.holder} IS NOT NULL AND ${j.pendingDueAt} <= ${deadline}))
    ${lock}
  ) THEN 1 ELSE 0 END`.mapWith(Number)
}

/** The queue adapter receives this repository's fragment through its composition port. */
export function queuedMessageExpiryNeeded(db: StoreDrizzle): SQL<number> {
  return jobDeadlineNeeded(
    db,
    storeTables(db),
    'housekeeping.queued-messages-expiry',
    sql`${sql.placeholder('sessionId')}`,
    sql`CAST(${sql.placeholder('queuedAt')} AS bigint) + ${QUEUED_MESSAGE_MAX_AGE_MS}`,
  )
}
