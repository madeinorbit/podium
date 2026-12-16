// workspace-scoped (POD-6959)
/**
 * THE BACKGROUND JOB QUEUE (POD-7291; POD-6954 design 4.7): the `jobs` table's statements.
 *
 * Pure persistence; the kinds, the scheduling call and the runner live in `modules/jobs/`.
 *
 * ONE ROW PER (workspace, kind, key). Its life:
 *
 * - SCHEDULE (`schedule`, or `scheduleMany` for a list in one statement), usually inside the
 *   transaction that creates the reason: insert, or
 *   update the row that exists. The earlier due time wins and the payload is replaced. A parked
 *   row comes back with fresh attempts. While the row is held, the new due time goes to
 *   `pending_due_at` instead: the run in progress may not have seen this reason.
 * - CLAIM (`claim`): one guarded update. It sets `holder`, `hold_until` and moves `due_at` to
 *   the end of the hold, raises `attempt`, and only where the row is due (`due_at` reached)
 *   and no hold is running. The database lets exactly one claimer win; the caller checks the
 *   returned row. A held row is due again when its hold runs out, so a holder that dies leaves
 *   a row the next scan finds.
 * - RENEW (`renew`; `renewMany` for all of a holder's held runs in one statement): a holder
 *   moves its hold (and so `due_at`) forward.
 * - FINISH: `finishDone` deletes the row, or releases it to its pending due time;
 *   `finishAgain` releases it to a next due time; `finishFailed` backs it off; `park` and
 *   `drop` end it at its retry limit; `release` hands an interrupted run back (`releaseMany`: every
 *   run a stopping runner still holds, in one statement). Every finish is
 *   guarded by `holder` AND `attempt`, so the finish of a holder another process has replaced
 *   changes nothing. Run inside the handler's last write transaction, it commits or rolls back
 *   with that transaction's writes.
 *
 * EVERY TIME IS THE DATABASE'S CLOCK in epoch milliseconds (`dbNow`): a process whose clock is
 * ahead or behind can neither take a hold over early nor keep one stuck. A due time a caller
 * gives explicitly (`dueAt`, from a stored value such as a command's `start_by`) is compared
 * with that clock as it is.
 *
 * THE GLOBAL CONTEXT. `jobs` is an install table (`store/workspace-manifest.ts`); every
 * statement here is a `preparedGlobal` run on the store's global handle. Outside a transaction
 * a claim, a renewal or a schedule is one autocommitted statement that takes no workspace's
 * write lock; inside a workspace's write transaction it joins that transaction.
 */

import type { WorkspaceId } from '@podium/model'
import { and, asc, eq, isNotNull, lte, type SQL, sql } from 'drizzle-orm'
import type { jobs } from '../migrations/schema'
import type { JobLagFigures } from '../runtime-health'
import { dialectOf } from './executor/dialect-prepared'
import type { GlobalQueries, GlobalTables, StoreDb, StoreDrizzle } from './executor/sync-drizzle'
import { preparedGlobal } from './executor/sync-drizzle'
import { bareColumns, throughIndex } from './index-hints'
import { jobDatabaseNow as dbNow } from './job-clock'

/** The `workspace_id` of an install-level job: the installation's own work. */
export const INSTALL_JOB_SCOPE = ''

/**
 * A worker process takes both lanes. The ordinary lane is `worker`. The other is
 * `identity`, a kind flagged `needsIdentity`, taken only by the process that holds the
 * workspace's identity seam (a separate identity database, POD-7947).
 */
export type JobLane = 'worker' | 'identity'

/** A payload larger than this is refused at schedule time: name large data instead. */
export const JOB_PAYLOAD_MAX_BYTES = 16 * 1024
/** A stored error is cut to this length. */
export const JOB_ERROR_MAX_CHARS = 2_000

/** One row of the due scan. */
export interface DueJob {
  readonly workspaceId: string
  readonly kind: string
  readonly key: string
  readonly dueAt: number
  /** The database clock when the scan ran. */
  readonly now: number
}

/** What a winning claim returns. */
export interface ClaimedJob {
  readonly workspaceId: string
  readonly kind: string
  readonly key: string
  readonly attempt: number
  readonly payloadJson: string | null
  readonly holdUntil: number
  readonly revision: number
}

/** A held row's guard: the holder and the attempt its claim made. */
export interface JobHold {
  readonly workspaceId: string
  readonly kind: string
  readonly key: string
  readonly holder: string
  readonly attempt: number
}

/** One row as it is stored (tests and diagnostics). */
export interface JobRow {
  readonly workspaceId: string
  readonly kind: string
  readonly key: string
  readonly lane: string
  readonly dueAt: number | null
  readonly holder: string | null
  readonly holdUntil: number | null
  readonly pendingDueAt: number | null
  readonly revision: number
  readonly attempt: number
  readonly payloadJson: string | null
  readonly lastError: string | null
  readonly parkedAt: number | null
  readonly createdAt: number
  readonly updatedAt: number
}

/** The parked rows of one kind. */
export interface ParkedJobs {
  readonly kind: string
  readonly parked: number
  /** One of its parked rows' last errors. */
  readonly lastError: string | null
}

const P = (name: string) => sql.placeholder(name)

/** The smaller of two non-null values. */
function least(db: StoreDrizzle, a: SQL | unknown, b: SQL | unknown): SQL {
  return dialectOf(db) === 'pg' ? sql`LEAST(${a}, ${b})` : sql`MIN(${a}, ${b})`
}

/** A bound integer placeholder Postgres types as bigint. */
function int(db: StoreDrizzle, name: string): SQL {
  return dialectOf(db) === 'pg' ? sql`CAST(${P(name)} AS bigint)` : sql`${P(name)}`
}

const j = (t: GlobalTables) => t.jobs

/** The row's key: `(workspace, kind, key)`. */
const keyIs = (t: GlobalTables) =>
  and(eq(j(t).workspaceId, P('workspace')), eq(j(t).kind, P('kind')), eq(j(t).jobKey, P('key')))

/** The row's key and its hold: the guard of every renewal and finish. */
const heldBy = (t: GlobalTables) =>
  and(keyIs(t), eq(j(t).holder, P('holder')), eq(j(t).attempt, P('attempt')))

/** A due time: `dueAt` as given, else the database's clock plus `delayMs`. */
const dueOf = (db: StoreDrizzle) =>
  sql`COALESCE(${int(db, 'dueAt')}, ${dbNow(db)} + ${int(db, 'delayMs')})`

/** The cleared hold of a finished run. */
const noHold = { holder: sql`NULL`, holdUntil: sql`NULL` }

/**
 * SCHEDULE: insert, or update the row that exists. The earlier due time wins; a held row keeps
 * its hold and takes the new due time as pending; a parked row comes back with fresh attempts.
 */
const scheduleJob = preparedGlobal((db, t) => {
  const now = dbNow(db)
  return db
    .insert(j(t))
    .values({
      workspaceId: P('workspace'),
      kind: P('kind'),
      jobKey: P('key'),
      lane: P('lane'),
      dueAt: dueOf(db),
      revision: 1,
      attempt: 0,
      payloadJson: P('payload'),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [j(t).workspaceId, j(t).kind, j(t).jobKey],
      set: {
        lane: sql`excluded.lane`,
        dueAt: sql`CASE
          WHEN ${j(t).holder} IS NOT NULL THEN ${j(t).dueAt}
          WHEN ${j(t).dueAt} IS NULL THEN excluded.due_at
          ELSE ${least(db, j(t).dueAt, sql`excluded.due_at`)} END`,
        pendingDueAt: sql`CASE
          WHEN ${j(t).holder} IS NULL THEN ${j(t).pendingDueAt}
          WHEN ${j(t).pendingDueAt} IS NULL THEN excluded.due_at
          ELSE ${least(db, j(t).pendingDueAt, sql`excluded.due_at`)} END`,
        attempt: sql`CASE WHEN ${j(t).parkedAt} IS NOT NULL THEN 0 ELSE ${j(t).attempt} END`,
        lastError: sql`CASE WHEN ${j(t).parkedAt} IS NOT NULL THEN NULL ELSE ${j(t).lastError} END`,
        parkedAt: sql`NULL`,
        revision: sql`${j(t).revision} + 1`,
        payloadJson: sql`excluded.payload_json`,
        updatedAt: sql`excluded.updated_at`,
      },
      where: sql`${int(db, 'onlyEarlier')} = 0 OR CASE
        WHEN ${j(t).holder} IS NULL THEN ${j(t).dueAt} IS NULL OR ${j(t).dueAt} > excluded.due_at
        ELSE ${j(t).pendingDueAt} IS NULL OR ${j(t).pendingDueAt} > excluded.due_at END`,
    })
    .returning({ dueAt: j(t).dueAt, pendingDueAt: j(t).pendingDueAt })
    .prepare()
})

/**
 * SCHEDULE MANY (POD-7842): {@link scheduleJob}'s upsert for a list of rows in ONE statement,
 * whatever its length. The rows travel as ONE bound JSON array, so the statement has one shape:
 * read with `json_each` on SQLite and `json_to_recordset` on Postgres. The rows of one call
 * must be distinct by (workspace, kind, key): Postgres refuses an upsert that reaches one row
 * twice. SQLite needs the `WHERE true` to read `ON CONFLICT` as the upsert's, not a join's.
 */
const scheduleJobs = preparedGlobal((db, t) => {
  const now = dbNow(db)
  const pg = dialectOf(db) === 'pg'
  const field = (name: string) =>
    pg ? sql`r.${sql.identifier(name)}` : sql`json_extract(r.value, ${`$.${name}`})`
  const rows = pg
    ? sql`json_to_recordset(CAST(${P('rows')} AS json)) AS r(w text, k text, key text, lane text, due bigint, delay bigint, payload text)`
    : sql`json_each(${P('rows')}) AS r`
  const selected = db
    .select({
      workspaceId: sql`${field('w')}`.as('workspace_id'),
      kind: sql`${field('k')}`.as('kind'),
      jobKey: sql`${field('key')}`.as('job_key'),
      lane: sql`${field('lane')}`.as('lane'),
      dueAt: sql`COALESCE(${field('due')}, ${now} + COALESCE(${field('delay')}, 0))`.as('due_at'),
      revision: sql`1`.as('revision'),
      attempt: sql`0`.as('attempt'),
      // The payload travels as its JSON text; the Postgres column is `json`.
      payloadJson: (pg ? sql`CAST(${field('payload')} AS json)` : sql`${field('payload')}`).as(
        'payload_json',
      ),
      createdAt: sql`${now}`.as('created_at'),
      updatedAt: sql`${now}`.as('updated_at'),
    })
    .from(rows)
    .where(sql`true`)
  return db
    .insert(j(t))
    .select(selected as never)
    .onConflictDoUpdate({
      target: [j(t).workspaceId, j(t).kind, j(t).jobKey],
      set: {
        lane: sql`excluded.lane`,
        dueAt: sql`CASE
          WHEN ${j(t).holder} IS NOT NULL THEN ${j(t).dueAt}
          WHEN ${j(t).dueAt} IS NULL THEN excluded.due_at
          ELSE ${least(db, j(t).dueAt, sql`excluded.due_at`)} END`,
        pendingDueAt: sql`CASE
          WHEN ${j(t).holder} IS NULL THEN ${j(t).pendingDueAt}
          WHEN ${j(t).pendingDueAt} IS NULL THEN excluded.due_at
          ELSE ${least(db, j(t).pendingDueAt, sql`excluded.due_at`)} END`,
        attempt: sql`CASE WHEN ${j(t).parkedAt} IS NOT NULL THEN 0 ELSE ${j(t).attempt} END`,
        lastError: sql`CASE WHEN ${j(t).parkedAt} IS NOT NULL THEN NULL ELSE ${j(t).lastError} END`,
        parkedAt: sql`NULL`,
        revision: sql`${j(t).revision} + 1`,
        payloadJson: sql`excluded.payload_json`,
        updatedAt: sql`excluded.updated_at`,
      },
    })
    .prepare()
})

/**
 * CLAIM: take a due row that no running hold covers. A pending due time that has come is part
 * of this run; one still ahead stays pending.
 */
const claimJob = preparedGlobal((db, t) => {
  const now = dbNow(db)
  return db
    .update(j(t))
    .set({
      holder: P('holder'),
      holdUntil: sql`${now} + ${int(db, 'holdMs')}`,
      dueAt: sql`${now} + ${int(db, 'holdMs')}`,
      pendingDueAt: sql`CASE WHEN ${j(t).pendingDueAt} <= ${now} THEN NULL ELSE ${j(t).pendingDueAt} END`,
      attempt: sql`${j(t).attempt} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        keyIs(t),
        eq(j(t).lane, P('lane')),
        isNotNull(j(t).dueAt),
        lte(j(t).dueAt, now),
        sql`(${j(t).holdUntil} IS NULL OR ${j(t).holdUntil} <= ${now})`,
      ),
    )
    .returning({
      workspaceId: j(t).workspaceId,
      kind: j(t).kind,
      key: j(t).jobKey,
      attempt: j(t).attempt,
      payloadJson: j(t).payloadJson,
      holdUntil: j(t).holdUntil,
      revision: j(t).revision,
    })
    .prepare()
})

/** RENEW: move the hold (and the due time it stands for) forward. */
const renewJob = preparedGlobal((db, t) => {
  const now = dbNow(db)
  return db
    .update(j(t))
    .set({
      holdUntil: sql`${now} + ${int(db, 'holdMs')}`,
      dueAt: sql`${now} + ${int(db, 'holdMs')}`,
      updatedAt: now,
    })
    .where(heldBy(t))
    .returning({ holdUntil: j(t).holdUntil })
    .prepare()
})

/**
 * RENEW MANY (POD-7905): {@link renewJob} for every held run of one holder in ONE statement,
 * whatever their number. The runs travel as ONE bound JSON array of their keys and attempts,
 * and the hold lengths as ONE bound JSON object by kind (a handful of held kinds), so the
 * statement has one shape. The lookup is the primary key's (`workspace_id, kind, job_key`) for
 * each listed run; `holder` and `attempt` guard it as every renewal is guarded. Returns the
 * keys it renewed: a run whose key is missing lost its hold.
 */
const renewJobs = preparedGlobal((db, t) => {
  const now = dbNow(db)
  const holdMs =
    dialectOf(db) === 'pg'
      ? sql`CAST(CAST(${P('holds')} AS json) ->> ${j(t).kind} AS bigint)`
      : sql`(SELECT value FROM json_each(${P('holds')}) WHERE key = ${j(t).kind})`
  const set = {
    holdUntil: sql`${now} + ${holdMs}`,
    dueAt: sql`${now} + ${holdMs}`,
    updatedAt: now,
  }
  const returning = { workspaceId: j(t).workspaceId, kind: j(t).kind, key: j(t).jobKey }
  if (dialectOf(db) === 'pg') {
    // Joined to the listed runs on the primary key: a nested loop of key seeks.
    return db
      .update(j(t))
      .set(set)
      .from(
        sql`json_to_recordset(CAST(${P('rows')} AS json)) AS r(w text, k text, key text, a bigint)`,
      )
      .where(
        and(
          sql`${j(t).workspaceId} = r.w COLLATE "C"`,
          sql`${j(t).kind} = r.k COLLATE "C"`,
          sql`${j(t).jobKey} = r.key COLLATE "C"`,
          sql`${j(t).attempt} = r.a`,
          eq(j(t).holder, P('holder')),
        ),
      )
      .returning(returning)
      .prepare()
  }
  // SQLite seeks the primary key once per listed run (`LIST SUBQUERY`).
  return db
    .update(j(t))
    .set(set)
    .where(
      and(
        eq(j(t).holder, P('holder')),
        sql`(${j(t).workspaceId}, ${j(t).kind}, ${j(t).jobKey}, ${j(t).attempt}) IN
          (SELECT value ->> '$.w', value ->> '$.k', value ->> '$.key', value ->> '$.a'
          FROM json_each(${P('rows')}))`,
      ),
    )
    .returning(returning)
    .prepare()
})

/** DONE, nothing pending: the row leaves. */
const deleteDone = preparedGlobal((db, t) =>
  db
    .delete(j(t))
    .where(and(heldBy(t), sql`${j(t).pendingDueAt} IS NULL`))
    .returning({ key: j(t).jobKey })
    .prepare(),
)

const cancelJob = preparedGlobal((db, t) => db.delete(j(t)).where(keyIs(t)).prepare())

/** Wake parked reasons of one workspace/kind, fencing a run that has not parked yet. */
const wakeKind = preparedGlobal((db, t) => {
  const now = dbNow(db)
  const held = sql`${j(t).holder} IS NOT NULL`
  return db
    .update(j(t))
    .set({
      dueAt: sql`CASE WHEN ${held} THEN ${j(t).dueAt} ELSE ${now} END`,
      pendingDueAt: sql`CASE WHEN ${held}
        THEN COALESCE(${least(db, j(t).pendingDueAt, now)}, ${now}) ELSE NULL END`,
      parkedAt: sql`NULL`,
      attempt: sql`CASE WHEN ${held} THEN ${j(t).attempt} ELSE 0 END`,
      lastError: sql`NULL`,
      revision: sql`${j(t).revision} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(j(t).workspaceId, P('workspace')),
        eq(j(t).kind, P('kind')),
        sql`(${j(t).parkedAt} IS NOT NULL OR ${held})`,
      ),
    )
    .returning({ key: j(t).jobKey })
    .prepare()
})

/** DONE with a pending reason, or AGAIN: release to the earlier of `next` and the pending time. */
const releaseTo = preparedGlobal((db, t) => {
  const now = dbNow(db)
  // `next` absent (done): the pending time alone.
  const next = sql`COALESCE(${int(db, 'dueAt')}, ${now} + ${int(db, 'delayMs')})`
  return db
    .update(j(t))
    .set({
      ...noHold,
      dueAt: sql`CASE
        WHEN ${P('withNext')} = 0 THEN ${j(t).pendingDueAt}
        WHEN ${j(t).pendingDueAt} IS NULL THEN ${next}
        ELSE ${least(db, j(t).pendingDueAt, next)} END`,
      pendingDueAt: sql`NULL`,
      attempt: sql`CASE WHEN ${P('resetAttempt')} = 1 THEN 0 ELSE ${j(t).attempt} END`,
      lastError: P('lastError'),
      updatedAt: now,
    })
    .where(and(heldBy(t), sql`(${P('withNext')} = 1 OR ${j(t).pendingDueAt} IS NOT NULL)`))
    .returning({ dueAt: j(t).dueAt })
    .prepare()
})

/** WAITING OR AT THE LIMIT, nothing pending: keep the row, marked and not due. */
const parkJob = preparedGlobal((db, t) => {
  const now = dbNow(db)
  return db
    .update(j(t))
    .set({
      ...noHold,
      dueAt: sql`NULL`,
      parkedAt: now,
      lastError: P('lastError'),
      updatedAt: now,
    })
    .where(and(heldBy(t), sql`${j(t).pendingDueAt} IS NULL`))
    .returning({ key: j(t).jobKey })
    .prepare()
})

/** INTERRUPTED (this process stops): hand the row back, due now, keeping what is pending. */
const releaseInterrupted = preparedGlobal((db, t) => {
  const now = dbNow(db)
  return db
    .update(j(t))
    .set({ ...noHold, dueAt: now, updatedAt: now })
    .where(heldBy(t))
    .returning({ key: j(t).jobKey })
    .prepare()
})

/**
 * INTERRUPTED, MANY (POD-8483): {@link releaseInterrupted} for every run of one holder a stopping
 * runner hands back, in ONE statement whatever their number. The runs travel as one bound JSON
 * array of their keys and attempts, as {@link renewJobs} takes them; `holder` and `attempt` guard
 * each row. Returns the keys it released: a run left out had already lost its hold.
 */
const releaseInterruptedMany = preparedGlobal((db, t) => {
  const now = dbNow(db)
  const set = { ...noHold, dueAt: now, updatedAt: now }
  const returning = { workspaceId: j(t).workspaceId, kind: j(t).kind, key: j(t).jobKey }
  if (dialectOf(db) === 'pg') {
    return db
      .update(j(t))
      .set(set)
      .from(
        sql`json_to_recordset(CAST(${P('rows')} AS json)) AS r(w text, k text, key text, a bigint)`,
      )
      .where(
        and(
          sql`${j(t).workspaceId} = r.w COLLATE "C"`,
          sql`${j(t).kind} = r.k COLLATE "C"`,
          sql`${j(t).jobKey} = r.key COLLATE "C"`,
          sql`${j(t).attempt} = r.a`,
          eq(j(t).holder, P('holder')),
        ),
      )
      .returning(returning)
      .prepare()
  }
  return db
    .update(j(t))
    .set(set)
    .where(
      and(
        eq(j(t).holder, P('holder')),
        sql`(${j(t).workspaceId}, ${j(t).kind}, ${j(t).jobKey}, ${j(t).attempt}) IN
          (SELECT value ->> '$.w', value ->> '$.k', value ->> '$.key', value ->> '$.a'
          FROM json_each(${P('rows')}))`,
      ),
    )
    .returning(returning)
    .prepare()
})

/**
 * The kinds a due scan skips (POD-7905): ONE bound JSON array, `[]` for none. A runner whose
 * pool of a kind is full names that pool's kinds, so many due rows it cannot take now (due
 * polls of held kinds) do not fill the scan's bound and hide the rows it can. A filter on the
 * `(lane, due_at)` range: the scan keeps its index.
 */
function notOfKinds(db: StoreDrizzle, kind: SQL | GlobalTables['jobs']['kind']): SQL {
  return dialectOf(db) === 'pg'
    ? sql`${kind} NOT IN (SELECT json_array_elements_text(CAST(${P('skip')} AS json)) COLLATE "C")`
    : sql`${kind} NOT IN (SELECT value FROM json_each(${P('skip')}))`
}

/**
 * A SUSPENDED WORKSPACE'S ROWS WAIT (POD-8491; filter name `suspended`): a row of a workspace
 * with a suspension at level `suspended` or `deleting` is not due for a scan, a look-ahead or the
 * lag, unless its kind is in the bound JSON array `whileSuspended` (the kinds flagged
 * `runsWhileSuspended`: the purge, the identity catch-up). One NOT EXISTS seek on the
 * `workspace_suspensions` primary key per candidate row, in the same statement; an
 * install-level row (`workspace_id = ''`) has no suspension. `lift` publishes the workspace's
 * job wake-up, so its rows run at once after it.
 */
function notSuspended(
  db: StoreDrizzle,
  t: GlobalTables,
  workspace: SQL | GlobalTables['jobs']['workspaceId'],
  kind: SQL | GlobalTables['jobs']['kind'],
): SQL {
  const runsWhileSuspended =
    dialectOf(db) === 'pg'
      ? sql`(SELECT json_array_elements_text(CAST(${P('whileSuspended')} AS json)) COLLATE "C")`
      : sql`(SELECT value FROM json_each(${P('whileSuspended')}))`
  return sql`(NOT EXISTS (SELECT 1 FROM ${t.workspaceSuspensions} AS suspended
    WHERE suspended.workspace_id = ${workspace}
      AND suspended.level IN ('suspended', 'deleting'))
    OR ${kind} IN ${runsWhileSuspended})`
}

/**
 * THE DUE SCAN (cross-workspace allowlist: `JOB_DUE_SCAN`): the next due rows of a lane, of every workspace, in due order, bounded by
 * `limit`. A held row is due at the end of its hold, so this range finds the rows whose holder
 * died too; it skips rows a running hold covers, and the kinds the runner has no room for.
 */
const dueScan = preparedGlobal((db, t) => {
  const now = dbNow(db)
  return (
    db
      .select({
        workspaceId: j(t).workspaceId,
        kind: j(t).kind,
        key: j(t).jobKey,
        dueAt: j(t).dueAt,
        now: sql<number>`${now}`.mapWith(Number),
      })
      .from(j(t))
      .where(
        and(
          eq(j(t).lane, P('lane')),
          lte(j(t).dueAt, now),
          sql`(${j(t).holdUntil} IS NULL OR ${j(t).holdUntil} <= ${now})`,
          notOfKinds(db, j(t).kind),
          notSuspended(db, t, j(t).workspaceId, j(t).kind),
        ),
      )
      // NULLS FIRST is SQLite's own order for ASC, written out for Postgres, whose index on
      // `(lane, due_at)` stores NULLs first too (`PG_INDEX_NULLS_FIRST`). A parked row's NULL
      // never passes the due test anyway.
      .orderBy(sql`${j(t).dueAt} ASC NULLS FIRST`)
      .limit(P('limit'))
      .prepare()
  )
})

/**
 * The workspaces a runner that serves a set reads (POD-8092): ONE bound JSON array of ids, so the
 * statement has one shape whatever the set's size (SQLite binds no array). SQLite seeks
 * `idx_jobs_due_workspace` once per listed id (named with INDEXED BY: its cost model would walk
 * `idx_jobs_due` in due order instead, through every other workspace's waiting rows). Postgres
 * reads each listed workspace in a LATERAL subquery whose equality on `workspace_id` only that
 * index serves, for the same reason.
 */
const SERVED_WORKSPACES = (db: StoreDrizzle) =>
  dialectOf(db) === 'pg'
    ? sql`json_array_elements_text(CAST(${P('workspaces')} AS json)) AS served(id)`
    : sql`(SELECT value FROM json_each(${P('workspaces')}))`

/**
 * THE DUE SCAN OF A SET OF WORKSPACES (cross-workspace allowlist: `JOB_DUE_SCAN_OF_SET`;
 * POD-8092): as {@link dueScan}, for a runner restricted to specific workspaces (for example,
 * a runner with one identity seam). Read through `idx_jobs_due_workspace (lane, workspace_id, due_at)`, so the
 * due rows of every workspace outside the set are never read, and never fill its bound. The
 * rows of the set are merged in due order and bounded by `limit`.
 */
const dueScanOfSet = preparedGlobal((db, t) => {
  const now = dbNow(db)
  if (dialectOf(db) === 'pg') {
    return db
      .select({
        workspaceId: sql<string>`due.workspace_id`,
        kind: sql<string>`due.kind`,
        key: sql<string>`due.job_key`,
        dueAt: sql<number | null>`due.due_at`.mapWith((v) => (v === null ? null : Number(v))),
        now: sql<number>`${now}`.mapWith(Number),
      })
      .from(
        sql`${SERVED_WORKSPACES(db)} CROSS JOIN LATERAL (
          SELECT workspace_id, kind, job_key, due_at FROM ${j(t)}
          WHERE lane = ${P('lane')} AND workspace_id = served.id COLLATE "C"
            AND due_at <= ${now} AND (hold_until IS NULL OR hold_until <= ${now})
            AND ${notOfKinds(db, sql`kind`)}
            AND ${notSuspended(db, t, j(t).workspaceId, j(t).kind)}
          ORDER BY due_at ASC NULLS FIRST
          LIMIT ${P('limit')}
        ) AS due`,
      )
      .orderBy(sql`due.due_at ASC NULLS FIRST`)
      .limit(P('limit'))
      .prepare()
  }
  const c = bareColumns(j(t))
  return db
    .select({
      workspaceId: c.workspaceId,
      kind: c.kind,
      key: c.jobKey,
      dueAt: c.dueAt,
      now: sql<number>`${now}`.mapWith(Number),
    })
    .from(throughIndex(db, j(t), 'idx_jobs_due_workspace'))
    .where(
      and(
        sql`${c.lane} = ${P('lane')}`,
        sql`${c.workspaceId} IN ${SERVED_WORKSPACES(db)}`,
        sql`${c.dueAt} <= ${now}`,
        sql`(${c.holdUntil} IS NULL OR ${c.holdUntil} <= ${now})`,
        notOfKinds(db, c.kind),
        notSuspended(db, t, j(t).workspaceId, j(t).kind),
      ),
    )
    .orderBy(sql`${c.dueAt} ASC NULLS FIRST`)
    .limit(P('limit'))
    .prepare()
})

/**
 * Zero means "at once", not the epoch. Its last state change marks when it became runnable;
 * an older seed with no timestamps has an unknown age, so count it with zero lag. Keep real
 * deadlines as given, including overdue ones, rather than hiding their age behind a write.
 */
function dueForLag(
  db: StoreDrizzle,
  columns: { dueAt: unknown; updatedAt: unknown; createdAt: unknown },
): SQL {
  return sql`COALESCE(NULLIF(${columns.dueAt}, 0), NULLIF(${columns.updatedAt}, 0),
    NULLIF(${columns.createdAt}, 0), ${dbNow(db)})`
}

/** Oldest due time per kind, including kinds whose concurrency pool is full. */
const lagOfLane = preparedGlobal((db, t) => {
  const now = dbNow(db)
  return db
    .select({
      kind: j(t).kind,
      depth: sql<number>`count(*)`.mapWith(Number).as('depth'),
      lagMs: sql<number>`${now} - MIN(${dueForLag(db, j(t))})`.mapWith(Number).as('lag_ms'),
    })
    .from(j(t))
    .where(
      and(
        eq(j(t).lane, P('lane')),
        lte(j(t).dueAt, now),
        notSuspended(db, t, j(t).workspaceId, j(t).kind),
      ),
    )
    .groupBy(j(t).kind)
    .orderBy(j(t).kind)
    .limit(256)
    .prepare()
})

const lagOfSet = preparedGlobal((db, t) => {
  const now = dbNow(db)
  if (dialectOf(db) === 'pg') {
    return db
      .select({
        kind: sql<string>`due.kind`.as('kind'),
        depth: sql<number>`SUM(due.depth)`.mapWith(Number).as('depth'),
        lagMs: sql<number>`${now} - MIN(due.oldest_due_at)`.mapWith(Number).as('lag_ms'),
      })
      .from(sql`${SERVED_WORKSPACES(db)} CROSS JOIN LATERAL (
        SELECT kind, COUNT(*) AS depth, MIN(${dueForLag(db, j(t))}) AS oldest_due_at FROM ${j(t)}
        WHERE lane = ${P('lane')} AND workspace_id = served.id COLLATE "C" AND due_at <= ${now}
          AND ${notSuspended(db, t, j(t).workspaceId, j(t).kind)}
        GROUP BY kind
      ) AS due`)
      .groupBy(sql`due.kind`)
      .orderBy(sql`due.kind`)
      .limit(256)
      .prepare()
  }
  const c = bareColumns(j(t))
  return db
    .select({
      kind: c.kind,
      depth: sql<number>`count(*)`.mapWith(Number).as('depth'),
      lagMs: sql<number>`${now} - MIN(${dueForLag(db, c)})`.mapWith(Number).as('lag_ms'),
    })
    .from(throughIndex(db, j(t), 'idx_jobs_due_workspace'))
    .where(
      and(
        sql`${c.lane} = ${P('lane')}`,
        sql`${c.dueAt} <= ${now}`,
        sql`${c.workspaceId} IN ${SERVED_WORKSPACES(db)}`,
        notSuspended(db, t, j(t).workspaceId, j(t).kind),
      ),
    )
    .groupBy(c.kind)
    .orderBy(c.kind)
    .limit(256)
    .prepare()
})

/**
 * WHEN THE NEXT ROW OF A LANE IS DUE (POD-7947, POD-8092): the earliest `due_at` of the lane's
 * rows (a held row's is the end of its hold; a parked row has none), and the database's clock.
 * A runner that sleeps until its next due row reads this once after a scan that left it idle:
 * of every workspace through `idx_jobs_due` (cross-workspace allowlist: `JOB_NEXT_DUE`), or of
 * the set it serves through `idx_jobs_due_workspace` (`JOB_NEXT_DUE_OF_SET`).
 */
const nextDueOfLane = preparedGlobal((db, t) =>
  db
    .select({
      dueAt: sql<number | null>`MIN(${j(t).dueAt})`
        .mapWith((v) => (v === null ? null : Number(v)))
        .as('next_due_at'),
      now: sql<number>`${dbNow(db)}`.mapWith(Number).as('db_now'),
    })
    .from(j(t))
    .where(and(eq(j(t).lane, P('lane')), notSuspended(db, t, j(t).workspaceId, j(t).kind)))
    .prepare(),
)

const nextDueOfSet = preparedGlobal((db, t) => {
  const dueAt = (column: SQL) =>
    sql<number | null>`MIN(${column})`
      .mapWith((v) => (v === null ? null : Number(v)))
      .as('next_due_at')
  const now = sql<number>`${dbNow(db)}`.mapWith(Number).as('db_now')
  if (dialectOf(db) === 'pg') {
    return db
      .select({ dueAt: dueAt(sql`next.due_at`), now })
      .from(
        sql`${SERVED_WORKSPACES(db)} CROSS JOIN LATERAL (
          SELECT MIN(due_at) AS due_at FROM ${j(t)}
          WHERE lane = ${P('lane')} AND workspace_id = served.id COLLATE "C"
            AND ${notSuspended(db, t, j(t).workspaceId, j(t).kind)}
        ) AS next`,
      )
      .prepare()
  }
  const c = bareColumns(j(t))
  return db
    .select({ dueAt: dueAt(c.dueAt), now })
    .from(throughIndex(db, j(t), 'idx_jobs_due_workspace'))
    .where(
      and(
        sql`${c.lane} = ${P('lane')}`,
        sql`${c.workspaceId} IN ${SERVED_WORKSPACES(db)}`,
        notSuspended(db, t, j(t).workspaceId, j(t).kind),
      ),
    )
    .prepare()
})

/** The parked rows per kind, through their partial index (diagnostics, on demand). */
const parkedByKind = preparedGlobal((db, t) => {
  const c = bareColumns(j(t))
  return db
    .select({
      kind: c.kind,
      parked: sql<number>`count(*)`.mapWith(Number).as('parked'),
      lastError: sql<string | null>`MAX(${sql.identifier('last_error')})`.as('last_error_max'),
    })
    .from(throughIndex(db, j(t), 'idx_jobs_parked'))
    .where(sql`${sql.identifier('parked_at')} IS NOT NULL`)
    .groupBy(c.kind)
    .prepare()
})

/** The rows of one kind in one workspace, in key order (tests and diagnostics). */
const rowsOfKind = preparedGlobal((db, t) =>
  db
    .select()
    .from(j(t))
    .where(and(eq(j(t).workspaceId, P('workspace')), eq(j(t).kind, P('kind'))))
    .orderBy(asc(j(t).jobKey))
    .limit(P('limit'))
    .prepare(),
)

/** One row by its key (tests and diagnostics). */
const jobByKey = preparedGlobal((db, t) => db.select().from(j(t)).where(keyIs(t)).prepare())

const toRow = (r: typeof jobs.$inferSelect): JobRow => ({
  workspaceId: r.workspaceId,
  kind: r.kind,
  key: r.jobKey,
  lane: r.lane,
  dueAt: r.dueAt,
  holder: r.holder,
  holdUntil: r.holdUntil,
  pendingDueAt: r.pendingDueAt,
  revision: r.revision,
  attempt: r.attempt,
  payloadJson: r.payloadJson,
  lastError: r.lastError,
  parkedAt: r.parkedAt,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
})

/** What `schedule` takes. Exactly one of `dueAt` and `delayMs` decides the due time. */
export interface ScheduleJobRow {
  readonly workspace: WorkspaceId | typeof INSTALL_JOB_SCOPE
  readonly kind: string
  readonly key: string
  readonly lane: JobLane
  /** Epoch milliseconds; compared with the database's clock as it is. */
  readonly dueAt?: number
  /** From the database's clock; 0 when neither is given. */
  readonly delayMs?: number
  readonly payloadJson: string | null
}

/** How a run ends, for {@link JobsRepository.finish}. */
export type JobFinish =
  /** Nothing left: the row leaves, or waits for its pending reason. */
  | { readonly kind: 'done' }
  /** Run again at `dueAt` or after `delayMs` (or earlier, for a pending reason). */
  | {
      readonly kind: 'again'
      readonly dueAt?: number
      readonly delayMs?: number
      /** Keep the attempt count: a failure backing off. Default: reset. */
      readonly failed?: boolean
      readonly lastError?: string | null
    }
  /** Kept, marked and not due until an explicit wake or new reason. */
  | { readonly kind: 'park'; readonly lastError: string }
  /** At the retry limit: the row leaves. */
  | { readonly kind: 'drop' }

/**
 * Why a finish found no row to change: another process took the row over after this hold ran
 * out. Thrown inside the handler's last transaction, it rolls that transaction back.
 */
export class JobHoldLostError extends Error {
  constructor(readonly hold: JobHold) {
    super(
      `job ${hold.kind} '${hold.key}' of workspace '${hold.workspaceId}' is no longer held by ` +
        `${hold.holder} (attempt ${hold.attempt}): another runner took it over`,
    )
    this.name = 'JobHoldLostError'
  }
}

export class JobsRepository {
  private readonly db: StoreDb

  constructor(queries: GlobalQueries) {
    this.db = queries.db
  }

  /** Remove a job with its reason in the caller's transaction; a held runner then aborts. */
  async cancel(workspace: string, kind: string, key = ''): Promise<void> {
    await cancelJob(this.db).run({ workspace, kind, key })
  }

  /**
   * Wake parked rows without replacing their payloads. A held run gets a pending reason,
   * so a wake that races its park or finish cannot be lost. Joins the caller's transaction.
   */
  async wake(workspace: string, kind: string): Promise<number> {
    return (await wakeKind(this.db).all({ workspace, kind })).length
  }

  /** Insert or update a job row; in the caller's transaction when one is open. */
  async schedule(
    row: ScheduleJobRow,
    options: { onlyEarlier?: boolean } = {},
  ): Promise<{ dueAt: number | null }> {
    const [out] = await scheduleJob(this.db).all({
      workspace: row.workspace,
      kind: row.kind,
      key: row.key,
      lane: row.lane,
      dueAt: row.dueAt ?? null,
      delayMs: row.delayMs ?? 0,
      payload: row.payloadJson,
      onlyEarlier: options.onlyEarlier ? 1 : 0,
    })
    return { dueAt: out?.dueAt ?? null }
  }

  /**
   * {@link schedule} for many rows in ONE statement (POD-7842), with the same upsert rules; in
   * the caller's transaction when one is open. The rows must be distinct by (workspace, kind,
   * key). Nothing to schedule runs nothing.
   */
  async scheduleMany(rows: readonly ScheduleJobRow[]): Promise<void> {
    if (rows.length === 0) return
    const seen = new Set<string>()
    for (const row of rows) {
      const id = `${row.workspace}\u0000${row.kind}\u0000${row.key}`
      if (seen.has(id)) {
        throw new Error(`jobs.scheduleMany: job ${row.kind} '${row.key}' is listed twice`)
      }
      seen.add(id)
    }
    await scheduleJobs(this.db).run({
      rows: JSON.stringify(
        rows.map((row) => ({
          w: row.workspace,
          k: row.kind,
          key: row.key,
          lane: row.lane,
          due: row.dueAt ?? null,
          delay: row.delayMs ?? 0,
          payload: row.payloadJson,
        })),
      ),
    })
  }

  /**
   * The next due rows of `lane`, in due order: one statement. With `workspaces`, only the rows
   * of those workspaces (a runner that serves a set, POD-8092); the caller issues no statement
   * for an empty set. Rows of the kinds in `skip` are passed over (a runner with no room for
   * them, POD-7905, or kinds of another build it does not know, POD-8484). Rows of a suspended
   * workspace are passed over too, except of the kinds in `whileSuspended` (POD-8491).
   */
  async due(
    lane: JobLane,
    limit: number,
    workspaces?: readonly string[],
    skip: readonly string[] = [],
    whileSuspended: readonly string[] = [],
  ): Promise<DueJob[]> {
    const kinds = JSON.stringify(skip)
    const runsWhileSuspended = JSON.stringify(whileSuspended)
    const rows =
      workspaces === undefined
        ? await dueScan(this.db).all({
            lane,
            limit,
            skip: kinds,
            whileSuspended: runsWhileSuspended,
          })
        : await dueScanOfSet(this.db).all({
            lane,
            workspaces: JSON.stringify(workspaces),
            limit,
            skip: kinds,
            whileSuspended: runsWhileSuspended,
          })
    return rows.map((r) => ({
      workspaceId: r.workspaceId,
      kind: r.kind,
      key: r.key,
      dueAt: r.dueAt ?? 0,
      now: r.now,
    }))
  }

  /**
   * One bounded aggregate; no workspace ids leave this repository. A suspended workspace's rows
   * are not late (POD-8491), except of the kinds in `whileSuspended`.
   */
  async lag(
    lane: JobLane,
    workspaces?: readonly string[],
    whileSuspended: readonly string[] = [],
  ): Promise<JobLagFigures[]> {
    if (workspaces?.length === 0) return []
    const runsWhileSuspended = JSON.stringify(whileSuspended)
    const rows =
      workspaces === undefined
        ? await lagOfLane(this.db).all({ lane, whileSuspended: runsWhileSuspended })
        : await lagOfSet(this.db).all({
            lane,
            workspaces: JSON.stringify(workspaces),
            whileSuspended: runsWhileSuspended,
          })
    return rows.map(({ kind, lagMs, depth }) => ({ lane, kind, depth, lagMs: Math.max(0, lagMs) }))
  }

  /**
   * When the next row of `lane` is due, by the database's clock, with that clock (POD-7947); of
   * the `workspaces` named, or of every workspace. `dueAt` is null when no such row will come due.
   * A suspended workspace's rows are left out (POD-8491), except of the kinds in
   * `whileSuspended`: their past due times would wake a sleeping runner at once, over and over.
   */
  async nextDue(
    lane: JobLane,
    workspaces?: readonly string[],
    whileSuspended: readonly string[] = [],
  ): Promise<{ dueAt: number | null; now: number }> {
    const runsWhileSuspended = JSON.stringify(whileSuspended)
    const [row] =
      workspaces === undefined
        ? await nextDueOfLane(this.db).all({ lane, whileSuspended: runsWhileSuspended })
        : await nextDueOfSet(this.db).all({
            lane,
            workspaces: JSON.stringify(workspaces),
            whileSuspended: runsWhileSuspended,
          })
    return { dueAt: row?.dueAt ?? null, now: row?.now ?? 0 }
  }

  /** Take the row for `holder`; `undefined` when another took it or it is not due. */
  async claim(input: {
    workspace: string
    kind: string
    key: string
    lane: JobLane
    holder: string
    holdMs: number
  }): Promise<ClaimedJob | undefined> {
    const [row] = await claimJob(this.db).all(input)
    if (!row || row.holdUntil === null) return undefined
    return { ...row, holdUntil: row.holdUntil }
  }

  /** Move the hold forward; `undefined` when it is no longer this holder's. */
  async renew(hold: JobHold, holdMs: number): Promise<number | undefined> {
    const [row] = await renewJob(this.db).all({ ...guard(hold), holdMs })
    return row?.holdUntil ?? undefined
  }

  /**
   * {@link renew} for many holds of `holder` in ONE statement (POD-7905), each by its kind's
   * `holdMs`. Returns the holds it renewed, by {@link holdId}; a hold left out is no longer
   * this holder's. Nothing to renew runs nothing.
   */
  async renewMany(
    holder: string,
    holds: readonly JobHold[],
    holdMsOfKind: ReadonlyMap<string, number>,
  ): Promise<Set<string>> {
    if (holds.length === 0) return new Set()
    const ms: Record<string, number> = {}
    for (const hold of holds) {
      if (hold.holder !== holder) {
        throw new Error(`jobs.renewMany: a hold of ${hold.holder} renewed as ${holder}`)
      }
      const holdMs = holdMsOfKind.get(hold.kind)
      if (holdMs === undefined) throw new Error(`jobs.renewMany: no holdMs for ${hold.kind}`)
      ms[hold.kind] = holdMs
    }
    const renewed = await renewJobs(this.db).all({
      holder,
      rows: JSON.stringify(
        holds.map((h) => ({ w: h.workspaceId, k: h.kind, key: h.key, a: h.attempt })),
      ),
      holds: JSON.stringify(ms),
    })
    return new Set(renewed.map((r) => holdId(r.workspaceId, r.kind, r.key)))
  }

  /**
   * End a run. Throws {@link JobHoldLostError} when the row is no longer this holder's, so
   * inside the handler's last transaction a late finish rolls the transaction back.
   */
  async finish(hold: JobHold, how: JobFinish): Promise<void> {
    const key = guard(hold)
    switch (how.kind) {
      case 'done': {
        if ((await deleteDone(this.db).all(key)).length > 0) return
        // A reason arrived during the run: release to it.
        const released = await releaseTo(this.db).all({
          ...key,
          withNext: 0,
          dueAt: null,
          delayMs: 0,
          resetAttempt: 1,
          lastError: null,
        })
        if (released.length > 0) return
        break
      }
      case 'again': {
        const released = await releaseTo(this.db).all({
          ...key,
          withNext: 1,
          dueAt: how.dueAt ?? null,
          delayMs: how.delayMs ?? 0,
          resetAttempt: how.failed === true ? 0 : 1,
          lastError: how.lastError == null ? null : clip(how.lastError),
        })
        if (released.length > 0) return
        break
      }
      case 'park':
      case 'drop': {
        const ended =
          how.kind === 'park'
            ? await parkJob(this.db).all({ ...key, lastError: clip(how.lastError) })
            : await deleteDone(this.db).all(key)
        if (ended.length > 0) return
        // A reason arrived during the failing run: it gets fresh attempts.
        const released = await releaseTo(this.db).all({
          ...key,
          withNext: 0,
          dueAt: null,
          delayMs: 0,
          resetAttempt: 1,
          lastError: how.kind === 'park' ? clip(how.lastError) : null,
        })
        if (released.length > 0) return
        break
      }
    }
    throw new JobHoldLostError(hold)
  }

  /** Hand an interrupted run back, due now. False when the hold was already lost. */
  async release(hold: JobHold): Promise<boolean> {
    return (await releaseInterrupted(this.db).all(guard(hold))).length > 0
  }

  /**
   * {@link release} for many runs of `holder` in ONE statement (POD-8483): what a stopping runner
   * hands back, each row due at once. Returns the holds it released, by {@link holdId}. Nothing
   * to release runs nothing.
   */
  async releaseMany(holder: string, holds: readonly JobHold[]): Promise<Set<string>> {
    if (holds.length === 0) return new Set()
    for (const hold of holds) {
      if (hold.holder !== holder) {
        throw new Error(`jobs.releaseMany: a hold of ${hold.holder} released as ${holder}`)
      }
    }
    const released = await releaseInterruptedMany(this.db).all({
      holder,
      rows: JSON.stringify(
        holds.map((h) => ({ w: h.workspaceId, k: h.kind, key: h.key, a: h.attempt })),
      ),
    })
    return new Set(released.map((r) => holdId(r.workspaceId, r.kind, r.key)))
  }

  /** The parked rows, per kind. */
  async parked(): Promise<ParkedJobs[]> {
    return (await parkedByKind(this.db).all()).map((r) => ({
      kind: r.kind,
      parked: Number(r.parked),
      lastError: r.lastError,
    }))
  }

  /** The rows of `kind` in `workspace`, at most `limit`, in key order. */
  async ofKind(workspace: string, kind: string, limit = 1_000): Promise<JobRow[]> {
    return (await rowsOfKind(this.db).all({ workspace, kind, limit })).map(toRow)
  }

  /** One row as stored. */
  async get(workspace: string, kind: string, key: string): Promise<JobRow | undefined> {
    const row = await jobByKey(this.db).get({ workspace, kind, key })
    return row ? toRow(row) : undefined
  }
}

/** A row's identity, as {@link JobsRepository.renewMany} returns it. */
export function holdId(workspaceId: string, kind: string, key: string): string {
  return `${workspaceId}\u0000${kind}\u0000${key}`
}

function guard(hold: JobHold) {
  return {
    workspace: hold.workspaceId,
    kind: hold.kind,
    key: hold.key,
    holder: hold.holder,
    attempt: hold.attempt,
  }
}

function clip(error: string): string {
  return error.length > JOB_ERROR_MAX_CHARS ? `${error.slice(0, JOB_ERROR_MAX_CHARS)}…` : error
}
