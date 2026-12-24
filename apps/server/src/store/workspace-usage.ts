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
import type { Charged } from './upload-charges'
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

/** Move both sums and count the release: a listing in progress must not charge its objects again. */
const releaseUploadBytes = preparedGlobal((db, t) =>
  db
    .update(t.workspaceUsage)
    .set({
      releasedUploadBytes: sql`${t.workspaceUsage.releasedUploadBytes} + 1`,
      acceptedUploadBytes: nonnegative(
        sql`${t.workspaceUsage.acceptedUploadBytes} - ${P('accepted')}`,
      ),
      storedBlobBytes: nonnegative(sql`${t.workspaceUsage.storedBlobBytes} - ${P('measured')}`),
    })
    .where(eq(t.workspaceUsage.workspaceId, P('workspace')))
    .prepare(),
)

/** A new upload generation; `at` also marks the start of a pass. */
const beginGeneration = preparedGlobal((db, t) =>
  db
    .update(t.workspaceUsage)
    .set({
      uploadGeneration: sql`${t.workspaceUsage.uploadGeneration} + 1`,
      measuredAt: sql`COALESCE(${P('at')}, ${t.workspaceUsage.measuredAt})`,
    })
    .where(eq(t.workspaceUsage.workspaceId, P('workspace')))
    .returning()
    .prepare(),
)

/** `measured_at` while a count is owed that nothing started yet: older than any cadence. */
export const COUNT_OWED = '1970-01-01T00:00:00.000Z'

const oweCount = preparedGlobal((db, t) =>
  db
    .update(t.workspaceUsage)
    .set({ measuredAt: COUNT_OWED })
    .where(eq(t.workspaceUsage.workspaceId, P('workspace')))
    .prepare(),
)

const adjustUsage = preparedGlobal((db, t) =>
  db
    .update(t.workspaceUsage)
    .set({
      acceptedUploadBytes: nonnegative(
        sql`${t.workspaceUsage.acceptedUploadBytes} + ${P('accepted')}`,
      ),
      storedBlobBytes: nonnegative(sql`${t.workspaceUsage.storedBlobBytes} + ${P('measured')}`),
    })
    .where(eq(t.workspaceUsage.workspaceId, P('workspace')))
    .prepare(),
)

const publishUsage = preparedGlobal((db, t) =>
  db
    .update(t.workspaceUsage)
    .set({
      acceptedUploadBytes: P('accepted'),
      storedBlobBytes: P('measured'),
      storedRowBytes: P('rows'),
    })
    .where(eq(t.workspaceUsage.workspaceId, P('workspace')))
    .prepare(),
)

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
  /** How many releases and moves there were; only compared, never read as bytes. */
  readonly releasedUploadBytes: number
  /** 0 until the first pass starts; raised before every listing. */
  readonly uploadGeneration: number
  /** The generation whose measured charges count. A pass corrects it in place. */
  readonly measuredUploadGeneration: number
  /** When the last pass started; the row's creation while there was none; or {@link COUNT_OWED}. */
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
    const row = await currentUsage(db).get()
    if (!row) return { machines: 0, storedBytes: 0, measuredAt: null }
    return row.measuredAt === COUNT_OWED ? { ...row, measuredAt: null } : row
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

  /**
   * Begin a new upload generation and read the row. Charges made from here on carry it, so a
   * listing started after this tells them from the ones it answers for. `passStartedAt` marks
   * the start of a full pass.
   */
  async begin(workspace: WorkspaceId, passStartedAt?: string): Promise<StoredWorkspaceUsage> {
    const row = await beginGeneration(this.db).get({ workspace, at: passStartedAt ?? null })
    if (!row) throw new Error('workspace usage row missing before measurement')
    return row
  }

  /** The files changed outside the accounting: the next run of `usage.measure` may start a pass. */
  async owe(workspace: WorkspaceId): Promise<void> {
    await this.ensure(workspace, COUNT_OWED)
    await oweCount(this.db).run({ workspace })
  }

  async reserve(workspace: WorkspaceId, bytes: number): Promise<void> {
    await reserveUploadBytes(this.db).run({ workspace, bytes })
  }

  async release(workspace: WorkspaceId, credit: Charged): Promise<void> {
    await releaseUploadBytes(this.db).run({ workspace, ...credit })
  }

  /** Move both sums by what one reconciled page changed. */
  async adjust(workspace: WorkspaceId, change: Charged): Promise<void> {
    if (change.accepted === 0 && change.measured === 0) return
    await adjustUsage(this.db).run({ workspace, ...change })
  }

  /** The end of a pass: the exact sums of the charges, and the row estimate. */
  async publish(workspace: WorkspaceId, totals: Charged, rows: number): Promise<void> {
    await publishUsage(this.db).run({ workspace, ...totals, rows })
  }

  async measureRows(db: WorkspaceDb): Promise<number> {
    return (await estimateRowBytes(db).get())?.bytes ?? 0
  }
}
