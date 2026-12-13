// workspace-scoped (POD-6959)
/** Install-wide lifecycle figures, read only on demand. No workspace content or cached rows. */
import { and, sql } from 'drizzle-orm'
import { type GlobalQueries, preparedGlobal } from './executor/sync-drizzle'
import { bareColumns, throughIndex } from './index-hints'
import { jobDatabaseNow } from './job-clock'

const PURGE_KINDS = sql`kind IN ('workspace.purge', 'workspace.purge-blobs')`
const PARKED = sql`parked_at IS NOT NULL`
const DUE = sql`parked_at IS NULL AND due_at IS NOT NULL`
export const LIFECYCLE_DIAGNOSTIC_LIMIT = 100

const suspensions = preparedGlobal((db, t) => {
  const c = bareColumns(t.workspaceSuspensions)
  return db
    .select({ kind: c.kind, level: c.level, count: sql<number>`count(*)`.mapWith(Number) })
    .from(throughIndex(db, t.workspaceSuspensions, 'idx_workspace_suspensions_figures'))
    .where(sql`kind IN ('billing', 'abuse', 'deletion')`)
    .groupBy(c.kind, c.level)
    .prepare()
})

const purgeJobs = preparedGlobal((db, t) => {
  const c = bareColumns(t.jobs)
  const count = sql<number>`count(*)`.mapWith(Number).as('count')
  return db
    .select({
      status: sql<'parked' | 'overdue'>`'parked'`.as('status'),
      kind: c.kind.as('kind'),
      count,
    })
    .from(throughIndex(db, t.jobs, 'idx_jobs_parked'))
    .where(and(PURGE_KINDS, PARKED))
    .groupBy(c.kind)
    .unionAll(
      db
        .select({
          status: sql<'parked' | 'overdue'>`'overdue'`.as('status'),
          kind: c.kind.as('kind'),
          count,
        })
        .from(throughIndex(db, t.jobs, 'idx_jobs_lifecycle_due'))
        .where(and(PURGE_KINDS, DUE, sql`due_at < ${jobDatabaseNow(db)}`))
        .groupBy(c.kind),
    )
    .prepare()
})

const overdueFiles = preparedGlobal((db, t) =>
  db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(throughIndex(db, t.workspaceState, 'idx_workspace_state_blobs_due'))
    .where(
      sql`deleted_at IS NOT NULL AND blobs_removed_at IS NULL
        AND deleted_at < ${jobDatabaseNow(db)} - ${sql.placeholder('delayMs')}`,
    )
    .prepare(),
)

const purgeJobDetails = preparedGlobal((db, t) => {
  const c = bareColumns(t.jobs)
  const fields = {
    workspaceId: c.workspaceId.as('workspace_id'),
    kind: c.kind.as('kind'),
    key: c.jobKey.as('job_key'),
    lastError: c.lastError.as('last_error'),
    parkedAt: c.parkedAt.as('parked_at'),
    dueAt: c.dueAt.as('due_at'),
  }
  return db
    .select({ status: sql<'parked' | 'overdue'>`'parked'`.as('status'), ...fields })
    .from(throughIndex(db, t.jobs, 'idx_jobs_parked'))
    .where(and(PURGE_KINDS, PARKED))
    .unionAll(
      db
        .select({ status: sql<'parked' | 'overdue'>`'overdue'`.as('status'), ...fields })
        .from(throughIndex(db, t.jobs, 'idx_jobs_lifecycle_due'))
        .where(and(PURGE_KINDS, DUE, sql`due_at < ${jobDatabaseNow(db)}`)),
    )
    .limit(LIFECYCLE_DIAGNOSTIC_LIMIT)
    .prepare()
})

/** Exported together so the focused plan test checks the actual production statements. */
export const lifecycleHealthQueries = { suspensions, purgeJobs, overdueFiles, purgeJobDetails }

/** Three fixed statements, whatever the number of workspaces; no diagnostic rows on scrapes. */
export async function lifecycleHealthFigures(queries: GlobalQueries, delayMs: number) {
  const [suspended, jobs, files] = await Promise.all([
    suspensions(queries.db).all(),
    purgeJobs(queries.db).all(),
    overdueFiles(queries.db).all({ delayMs }),
  ])
  return {
    suspensions: suspended,
    purgeJobs: jobs,
    overdueBlobRemovals: files[0]?.count ?? 0,
  }
}

/** A bounded sample of failing/delayed jobs; counts above remain exact beyond the sample. */
export async function lifecycleHealthDiagnostics(queries: GlobalQueries) {
  return await purgeJobDetails(queries.db).all()
}

export type LifecycleHealthFigures = Awaited<ReturnType<typeof lifecycleHealthFigures>>
