// workspace-scoped (POD-6959)
/** Install-owned usage readings. No statement calls file storage or keeps row copies. */
import type { WorkspaceId } from '@podium/model'
import { eq, getTableColumns, getTableName, is, isNull, sql, Table } from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import {
  inWorkspace,
  prepared,
  preparedGlobal,
  type StoreDb,
  WORKSPACE,
  type WorkspaceDb,
} from './executor/sync-drizzle'
import { classifyTable } from './workspace-manifest'

const P = (name: string) => sql.placeholder(name)
const nonnegative = (expression: ReturnType<typeof sql>) =>
  sql`CASE WHEN ${expression} < 0 THEN 0 ELSE ${expression} END`

const readUsage = preparedGlobal((db, t) =>
  db
    .select()
    .from(t.workspaceUsage)
    .where(eq(t.workspaceUsage.workspaceId, P('workspace')))
    .prepare(),
)

/** The plan read uses the same live-machine predicate as the enrollment limit check. */
const currentUsage = prepared((db, t) =>
  db
    .select({
      machines:
        sql<number>`(SELECT count(*) FROM ${t.machines} WHERE ${inWorkspace(t.machines, isNull(t.machines.revokedAt), isNull(t.machines.supersededBy))})`
          .mapWith(Number)
          .as('machines'),
      storedBytes:
        sql<number>`COALESCE(${t.workspaceUsage.storedBlobBytes} + ${t.workspaceUsage.storedRowBytes} + ${t.workspaceUsage.acceptedUploadBytes}, 0)`
          .mapWith(Number)
          .as('stored_bytes'),
      measuredAt: t.workspaceUsage.measuredAt,
    })
    .from(t.syncFeed)
    .leftJoin(t.workspaceUsage, inWorkspace(t.workspaceUsage))
    .where(inWorkspace(t.syncFeed))
    .prepare(),
)

const ensureUsage = preparedGlobal((db, t) =>
  db
    .insert(t.workspaceUsage)
    .values({
      workspaceId: P('workspace'),
      storedBlobBytes: 0,
      storedRowBytes: 0,
      acceptedUploadBytes: 0,
      measuredAt: P('at'),
    })
    .onConflictDoNothing()
    .prepare(),
)

const lockUsage = preparedGlobal((db, t) => {
  const query = db
    .select()
    .from(t.workspaceUsage)
    .where(eq(t.workspaceUsage.workspaceId, P('workspace')))
  // The binding types are SQLite's; this branch is built only by the Postgres builder.
  return dialectOf(db) === 'pg'
    ? (query as typeof query & { for(mode: 'update'): typeof query }).for('update').prepare()
    : query.prepare()
})

/** Called only after ensureUsage + lockUsage in the same short global transaction. */
const reserveUploadBytes = preparedGlobal((db, t) =>
  db
    .update(t.workspaceUsage)
    .set({
      acceptedUploadBytes: sql`${t.workspaceUsage.acceptedUploadBytes} + ${P('bytes')}`,
    })
    .where(eq(t.workspaceUsage.workspaceId, P('workspace')))
    .prepare(),
)

/** Invalidate a listing without spending a reservation whose owner is unknown. */
const releaseUploadBytes = preparedGlobal((db, t) =>
  db
    .update(t.workspaceUsage)
    .set({
      releasedUploadBytes: sql`${t.workspaceUsage.releasedUploadBytes} + ${P('bytes')}`,
      acceptedUploadBytes: nonnegative(
        sql`${t.workspaceUsage.acceptedUploadBytes} - ${P('accepted')}`,
      ),
      storedBlobBytes: nonnegative(sql`${t.workspaceUsage.storedBlobBytes} - ${P('measured')}`),
    })
    .where(eq(t.workspaceUsage.workspaceId, P('workspace')))
    .prepare(),
)

const beginMeasurement = preparedGlobal((db, t) =>
  db
    .update(t.workspaceUsage)
    .set({ uploadGeneration: sql`${t.workspaceUsage.uploadGeneration} + 1` })
    .where(eq(t.workspaceUsage.workspaceId, P('workspace')))
    .returning()
    .prepare(),
)

const writeMeasurement = preparedGlobal((db, t) => {
  return db
    .insert(t.workspaceUsage)
    .values({
      workspaceId: P('workspace'),
      storedBlobBytes: P('blobs'),
      storedRowBytes: P('rows'),
      acceptedUploadBytes: 0,
      measuredAt: P('at'),
    })
    .onConflictDoUpdate({
      target: t.workspaceUsage.workspaceId,
      set: {
        storedBlobBytes: sql`excluded.stored_blob_bytes`,
        storedRowBytes: sql`excluded.stored_row_bytes`,
        acceptedUploadBytes: nonnegative(
          sql`${t.workspaceUsage.acceptedUploadBytes} - ${P('baseline')}`,
        ),
        measuredAt: sql`excluded.measured_at`,
        measuredUploadGeneration: P('generation'),
      },
      // A deletion can race a held page and have its fresh job payload overwritten
      // by the page's checkpoint. Reject the entire stale pass and start again.
      where: sql`${t.workspaceUsage.releasedUploadBytes} = ${P('releasedAtStart')} AND ${t.workspaceUsage.uploadGeneration} = ${P('generation')}`,
    })
    .returning({ workspace: t.workspaceUsage.workspaceId })
    .prepare()
})

/**
 * One count per workspace table, all in one statement, using workspace-leading indexes.
 * Postgres: count * (sum(pg_stats.avg_width) + 24 tuple-header bytes); 256 bytes without
 * ANALYZE statistics. Widths are shared table averages, not per-workspace samples. This is
 * logical row storage: indexes, free space and TOAST overhead are not measured. SQLite
 * reports 0 row bytes: dbstat is optional, and no physical-size claim is made there.
 */
const estimateRowBytes = prepared((db, t) => {
  if (dialectOf(db) !== 'pg')
    return db
      .select({ bytes: sql<number>`0` })
      .from(t.syncFeed)
      .where(inWorkspace(t.syncFeed))
      .prepare()
  const values: unknown[] = Object.values(t)
  const tables = new Map(
    values
      .filter((value): value is Table => is(value, Table))
      .filter((table) => classifyTable(getTableName(table))?.class === 'workspace')
      .map((table) => [getTableName(table), table]),
  )
  const counts = [...tables].map(
    ([name, table]) => sql`
    SELECT ${name}::text AS name, count(*)::bigint AS n
    FROM ${table} WHERE ${getTableColumns(table).workspaceId} = ${WORKSPACE}`,
  )
  return db
    .select({
      bytes: sql<number>`(
    SELECT COALESCE(sum(counts.n * COALESCE(widths.width + 24, 256)), 0)::bigint
    FROM (${sql.join(counts, sql` UNION ALL `)}) AS counts
    LEFT JOIN (
      SELECT tablename, sum(avg_width) AS width FROM pg_stats
      WHERE schemaname = current_schema() GROUP BY tablename
    ) AS widths ON widths.tablename = counts.name
  )`.mapWith(Number),
    })
    .from(t.syncFeed)
    .where(inWorkspace(t.syncFeed))
    .prepare()
})

export interface StoredWorkspaceUsage {
  readonly storedBlobBytes: number
  readonly storedRowBytes: number
  readonly acceptedUploadBytes: number
  readonly releasedUploadBytes: number
  readonly uploadGeneration: number
  readonly measuredUploadGeneration: number
  readonly measuredAt: string
}

export const storedBytesOf = (row: StoredWorkspaceUsage | undefined): number =>
  row === undefined ? 0 : row.storedBlobBytes + row.storedRowBytes + row.acceptedUploadBytes

/** Reads and writes are scoped to one explicitly bound workspace id, including install data. */
export class WorkspaceUsageStatements {
  constructor(private readonly db: StoreDb) {}

  async current(
    db: WorkspaceDb,
  ): Promise<{ machines: number; storedBytes: number; measuredAt: string | null }> {
    return (await currentUsage(db).get()) ?? { machines: 0, storedBytes: 0, measuredAt: null }
  }

  async read(workspace: WorkspaceId): Promise<StoredWorkspaceUsage | undefined> {
    return await readUsage(this.db).get({ workspace })
  }

  async ensure(workspace: WorkspaceId, at: string): Promise<void> {
    await ensureUsage(this.db).run({ workspace, at })
  }

  async lock(workspace: WorkspaceId): Promise<StoredWorkspaceUsage> {
    const row = await lockUsage(this.db).get({ workspace })
    if (!row) throw new Error('workspace usage row missing after insert')
    return row
  }

  async lockIfPresent(workspace: WorkspaceId): Promise<StoredWorkspaceUsage | undefined> {
    return await lockUsage(this.db).get({ workspace })
  }

  async begin(workspace: WorkspaceId): Promise<StoredWorkspaceUsage> {
    const row = await beginMeasurement(this.db).get({ workspace })
    if (!row) throw new Error('workspace usage row missing before measurement')
    return row
  }

  async reserve(workspace: WorkspaceId, bytes: number): Promise<void> {
    await reserveUploadBytes(this.db).run({ workspace, bytes })
  }

  async release(
    workspace: WorkspaceId,
    bytes: number,
    accepted: number,
    measured: number,
  ): Promise<void> {
    await releaseUploadBytes(this.db).run({ workspace, bytes, accepted, measured })
  }

  async measureRows(db: WorkspaceDb): Promise<number> {
    return (await estimateRowBytes(db).get())?.bytes ?? 0
  }

  async measured(
    workspace: WorkspaceId,
    blobs: number,
    rows: number,
    baseline: number,
    at: string,
    releasedAtStart = 0,
    generation = 0,
  ): Promise<boolean> {
    return (
      (await writeMeasurement(this.db).get({
        workspace,
        blobs,
        rows,
        baseline,
        releasedAtStart,
        at,
        generation,
      })) !== undefined
    )
  }
}
