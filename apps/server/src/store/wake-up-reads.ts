// workspace-scoped (POD-6959)
/**
 * THE WAKE-UP POLL'S ONE READ [POD-7292, POD-6954 design 4.2; POD-8303].
 *
 * The safety net under the workspace wake-up (`workspace-wake-up.ts`): every few seconds a
 * process reads, in ONE statement, the feed heads of the workspaces it has subscribers for and
 * the nudge counters of the machines whose daemon socket it holds (`modules/machine-nudges`).
 * It wakes the subscribers of each workspace whose head moved, and hands each workspace's nudge
 * hub its counters. One statement per process per tick, however many workspaces and machines
 * it serves, so the poll's cost does not grow with them.
 *
 * The ids are bound JSON array parameters, so the statement has one shape: read with
 * `json_each` on SQLite and `json_array_elements(_text)` on Postgres.
 */

import type { MachineId, WorkspaceId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { WAKE_UP_POLL } from './cross-workspace-allowlist'
import { dialectOf } from './executor/dialect-prepared'
import type { FleetDb } from './executor/sync-drizzle'
import { preparedAcross } from './executor/sync-drizzle'

/** One machine's nudge counter of one topic, in its workspace. */
export interface PolledMachineNudge {
  readonly workspaceId: WorkspaceId
  readonly machineId: MachineId
  readonly topic: string
  readonly version: number
}

/** What one poll read. */
export interface WakeUpPoll {
  /** The feed head of each asked workspace that has a feed. */
  readonly heads: ReadonlyMap<WorkspaceId, number>
  /** Every nudge counter of the asked machines, each in its own workspace. */
  readonly nudges: readonly PolledMachineNudge[]
}

/** A machine whose counters a poll reads, with its workspace. */
export type PolledMachine = readonly [WorkspaceId, MachineId]

/**
 * The feed heads of the listed workspaces, and the nudge counters of the listed machines: a row
 * with no machine is a head, a row with one is a counter. Every raw field has its own alias, in
 * both arms: a set operation needs one on Postgres, and unaliased `NULL` columns share one name,
 * which a driver that returns rows as objects folds into one key.
 */
const readWakeUpPoll = preparedAcross(WAKE_UP_POLL, (db, t) => {
  const pg = dialectOf(db) === 'pg'
  const ids = sql.placeholder('ids')
  const machines = sql.placeholder('machines')
  return db
    .select({
      workspaceId: t.syncFeed.workspaceId,
      headSeq: sql<number | string | null>`${t.syncFeed.headSeq}`.as('head_seq'),
      machineId: sql<string | null>`NULL`.as('machine_id'),
      topic: sql<string | null>`NULL`.as('topic'),
      version: sql<number | string | null>`NULL`.as('version'),
    })
    .from(t.syncFeed)
    .where(
      pg
        ? sql`${t.syncFeed.workspaceId} IN (SELECT ids.id COLLATE "C" FROM json_array_elements_text(CAST(${ids} AS json)) AS ids(id))`
        : sql`${t.syncFeed.workspaceId} IN (SELECT value FROM json_each(${ids}))`,
    )
    .unionAll(
      db
        .select({
          workspaceId: t.machineNudges.workspaceId,
          headSeq: sql<number | string | null>`NULL`.as('head_seq'),
          machineId: sql<string | null>`${t.machineNudges.machineId}`.as('machine_id'),
          topic: sql<string | null>`${t.machineNudges.topic}`.as('topic'),
          version: sql<number | string | null>`${t.machineNudges.version}`.as('version'),
        })
        .from(t.machineNudges)
        .where(
          pg
            ? sql`(${t.machineNudges.workspaceId}, ${t.machineNudges.machineId}) IN (SELECT (m.pair->>0) COLLATE "C", (m.pair->>1) COLLATE "C" FROM json_array_elements(CAST(${machines} AS json)) AS m(pair))`
            : sql`(${t.machineNudges.workspaceId}, ${t.machineNudges.machineId}) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(${machines}))`,
        ),
    )
    .prepare()
})

/**
 * One poll's read: the heads of `workspaceIds`' feeds (a workspace without a feed row, not
 * provisioned or removed, is absent) and every nudge counter of `machines`.
 */
export async function wakeUpPollOf(
  fleet: FleetDb,
  workspaceIds: readonly WorkspaceId[],
  machines: readonly PolledMachine[] = [],
): Promise<WakeUpPoll> {
  const heads = new Map<WorkspaceId, number>()
  const nudges: PolledMachineNudge[] = []
  if (workspaceIds.length === 0 && machines.length === 0) return { heads, nudges }
  const rows = await readWakeUpPoll(fleet).all({
    ids: JSON.stringify(workspaceIds),
    machines: JSON.stringify(machines),
  })
  for (const row of rows) {
    const workspaceId = row.workspaceId as WorkspaceId
    if (row.machineId === null) heads.set(workspaceId, Number(row.headSeq))
    else
      nudges.push({
        workspaceId,
        machineId: row.machineId as MachineId,
        topic: row.topic as string,
        version: Number(row.version),
      })
  }
  return { heads, nudges }
}
