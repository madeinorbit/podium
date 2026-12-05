// workspace-scoped (POD-6959)
import { type SQL, sql } from 'drizzle-orm'
import { type StoreTables, WORKSPACE } from './executor/sync-drizzle'

/**
 * Fold the point lookup into a producer's INSERT RETURNING (POD-7955). A saved
 * earlier deadline covers the new work; a held job needs a pending run, since
 * its handler may already have read its input. Missing and parked rows never
 * cover work. The workspace's write transaction keeps the reason and schedule
 * atomic with a worker's final read/finish, without a process-local job cache.
 */
export function jobDeadlineNeeded(
  t: StoreTables,
  kind: string,
  key: string | SQL,
  at: SQL,
): SQL<number> {
  const j = t.jobs
  return sql<number>`CASE WHEN ${at} IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ${j}
    WHERE ${j.workspaceId} = ${WORKSPACE} AND ${j.kind} = ${kind} AND ${j.jobKey} = ${key}
      AND ((${j.holder} IS NULL AND ${j.dueAt} <= ${at})
        OR (${j.holder} IS NOT NULL AND ${j.pendingDueAt} <= ${at}))
  ) THEN 1 ELSE 0 END`.mapWith(Number)
}
