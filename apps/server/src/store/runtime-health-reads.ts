// workspace-scoped (POD-6959)
/** Aggregate queue health of the workspaces already held by this process; never loads one. */
import type { WorkspaceId } from '@podium/model'
import { and, eq, sql } from 'drizzle-orm'
import type { CommandAgeFigures } from '../runtime-health'
import { RUNTIME_COMMAND_AGE } from './cross-workspace-allowlist'
import { dialectOf } from './executor/dialect-prepared'
import { type FleetDb, preparedAcross, sameWorkspace } from './executor/sync-drizzle'
import { jobDatabaseNow } from './job-clock'

const commandAge = preparedAcross(RUNTIME_COMMAND_AGE, (db, t) => {
  const ids = sql.placeholder('workspaces')
  if (dialectOf(db) === 'pg') {
    // Aggregate each held workspace before combining kinds. A JSON IN membership test can
    // instead read waiting commands across the fleet and discard unserved workspaces later.
    return db
      .select({
        kind: sql<string>`queued.kind`.as('kind'),
        oldestUndeliveredAgeMs: sql<number>`${jobDatabaseNow(db)} - MIN(queued.oldest_created_at)`
          .mapWith(Number)
          .as('oldest_undelivered_age_ms'),
        undelivered: sql<number>`SUM(queued.undelivered)`.mapWith(Number).as('undelivered'),
        waitingForOfflineMachine: sql<number>`SUM(queued.waiting_for_offline_machine)`
          .mapWith(Number)
          .as('waiting_for_offline_machine'),
      })
      .from(sql`(
        SELECT DISTINCT id COLLATE "C" AS id
        FROM json_array_elements_text(CAST(${ids} AS json)) AS ids(id)
      ) AS served CROSS JOIN LATERAL (
        SELECT ${t.machineCommands.kind} AS kind,
          MIN(${t.machineCommands.createdAt}) AS oldest_created_at,
          COUNT(*) AS undelivered,
          SUM(CASE WHEN ${t.machineLinks.machineId} IS NULL THEN 1 ELSE 0 END)
            AS waiting_for_offline_machine
        FROM ${t.machineCommands}
        LEFT JOIN ${t.machineLinks}
          ON ${sameWorkspace(t.machineLinks, t.machineCommands)}
          AND ${t.machineLinks.machineId} = ${t.machineCommands.machineId}
        WHERE ${t.machineCommands.workspaceId} = served.id
          AND ${t.machineCommands.state} = 'waiting'
        GROUP BY ${t.machineCommands.kind}
      ) AS queued`)
      .groupBy(sql`queued.kind`)
      .orderBy(sql`queued.kind`)
      .limit(256)
      .prepare()
  }
  return db
    .select({
      kind: t.machineCommands.kind,
      oldestUndeliveredAgeMs:
        sql<number>`${jobDatabaseNow(db)} - MIN(${t.machineCommands.createdAt})`
          .mapWith(Number)
          .as('oldest_undelivered_age_ms'),
      undelivered: sql<number>`COUNT(*)`.mapWith(Number).as('undelivered'),
      waitingForOfflineMachine:
        sql<number>`SUM(CASE WHEN ${t.machineLinks.machineId} IS NULL THEN 1 ELSE 0 END)`
          .mapWith(Number)
          .as('waiting_for_offline_machine'),
    })
    .from(t.machineCommands)
    .leftJoin(
      t.machineLinks,
      and(
        sameWorkspace(t.machineLinks, t.machineCommands),
        eq(t.machineLinks.machineId, t.machineCommands.machineId),
      ),
    )
    .where(
      and(
        eq(t.machineCommands.state, 'waiting'),
        sql`${t.machineCommands.workspaceId} IN (SELECT value FROM json_each(${ids}))`,
      ),
    )
    .groupBy(t.machineCommands.kind)
    .orderBy(t.machineCommands.kind)
    .limit(256)
    .prepare()
})

export async function runtimeCommandAge(
  fleet: FleetDb,
  workspaces: readonly WorkspaceId[],
): Promise<CommandAgeFigures[]> {
  if (workspaces.length === 0) return []
  return (await commandAge(fleet).all({ workspaces: JSON.stringify(workspaces) })).map((row) => ({
    ...row,
    oldestUndeliveredAgeMs: Math.max(0, row.oldestUndeliveredAgeMs),
  }))
}
