// workspace-scoped (POD-6959)
/**
 * THE WORKSPACE PURGE'S STATEMENTS AND ITS LIST (POD-8495).
 *
 * What the purge job (`modules/workspace-purge/purge-job.ts`) deletes, and in which order, is
 * generated here from the table manifest (`workspace-manifest.ts`) and the schema's foreign keys:
 *
 *   - every table of class `workspace` but the two this module handles itself
 *     ({@link PURGED_APART}: the transcript search keys and the feed row, which goes last);
 *   - the rows of the `identity` tables that carry `workspace_id` ({@link PURGED_IDENTITY});
 *   - the workspace's rows of the install tables `jobs` (but the purge's own row),
 *     `member_window_presence` and `workspace_usage` ({@link PURGED_INSTALL});
 *   - nothing of the tombstone ({@link PURGE_KEEP}), each table with its reason.
 *
 * Children go before their parents ({@link PARENTS_LAST}), so no cascade and no restricting key
 * is ever met. A table that references itself ({@link SELF_REFERENCES}) has those columns
 * cleared first, batch by batch, so a batch never deletes a row another row still names.
 *
 * Every statement binds the workspace: each delete is `WHERE workspace_id = :workspaceId AND
 * <row id> IN (SELECT <row id> … WHERE workspace_id = :workspaceId LIMIT 5000)` (`ctid` on
 * Postgres, `rowid` on SQLite: each row is fetched by its physical id, never by a scan), run
 * through a workspace's SYSTEM WRITE (the purge's transactions pass its `deleting` suspension),
 * and the install deletes bind the workspace id by name. One batch per transaction: a run killed
 * between two batches loses nothing, and the next run carries on from what is left.
 *
 * CHANGE CAPTURE. These deletes are plain writes, not capture forms: the workspace's change log
 * (`changes`), its kinds and its feed row go in the same purge, and no device of the workspace
 * is served any more (the `deleting` suspension drained them all), so there is no reader for a
 * captured change. On Postgres a plain write captures nothing; on SQLite the capture triggers
 * still fire, and each batch discards their rows before it commits ({@link discardCapture}),
 * so no `sync_capture` or `changes` row of the purge is left behind.
 *
 * SEARCH. SQLite's search indexes are FTS5 tables without a workspace column (class `derived`,
 * {@link PURGE_DERIVED}): `conversations_fts` and `memory_facts_search` follow their content
 * tables through delete triggers; `transcript_fts` is keyed by `transcript_fts_keys`, deleted
 * together with its keys by the transcript index ({@link TranscriptIndexRepository.purgeBatch}).
 * On Postgres search lives in the content tables (GIN indexes) and in `transcript_text`.
 */

import type { WorkspaceId } from '@podium/model'
import { getTableName, is, type SQL, sql, Table } from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import {
  executeRaw,
  prepared,
  preparedFamily,
  preparedGlobal,
  type StoreDb,
  type StoreDrizzle,
  WORKSPACE,
  type WorkspaceDb,
} from './executor/sync-drizzle'
import { UploadChargeStatements } from './upload-charges'
import {
  type ManifestEntry,
  TABLE_MANIFEST,
  type TableName,
  type TableOrigin,
} from './workspace-manifest'

/** The most rows one statement deletes, and so one transaction. */
export const PURGE_BATCH = 5_000

/**
 * THE TOMBSTONE: tables that carry `workspace_id` and are kept after the purge, each with why.
 * Together they say the id was a workspace and is deleted, so it is never provisioned again.
 */
export const PURGE_KEEP: ReadonlyMap<string, string> = new Map([
  [
    'workspace_state',
    'the tombstone itself: deleted_at says the workspace is gone, and provision() refuses its id; blobs_removed_at says when its files went',
  ],
  [
    'workspace_suspensions',
    "the 'deletion' suspension at level 'deleting' stays, so every route and job keeps refusing the id",
  ],
  [
    'workspace_lifecycle_events',
    'the history of the workspace (provisioned, deletion scheduled, purge started and finished, blobs removed) is the record of its deletion',
  ],
])

/**
 * SQLite's FTS5 tables (class `derived`): they carry no `workspace_id`, so each says how its rows
 * go with the workspace. On Postgres none exists.
 */
export const PURGE_DERIVED: ReadonlyMap<string, string> = new Map([
  [
    'conversations_fts',
    "the delete trigger conversations_ad removes a conversation's index row when its conversations row is deleted",
  ],
  [
    'memory_facts_search',
    "the delete trigger memory_facts_search_ad removes a fact's index row when its memory_facts row is deleted",
  ],
  [
    'transcript_fts',
    "FTS5 takes no trigger: the purge deletes the workspace's rows by their keys in transcript_fts_keys, keys and rows together",
  ],
])

/** Workspace tables the purge deletes by their own step, not through {@link purgeBatch}. */
export const PURGED_APART: ReadonlyMap<string, string> = new Map([
  ['transcript_fts_keys', 'deleted with the transcript_fts rows they key, by the transcript step'],
  [
    'sync_feed',
    "the workspace's lock row and feed head: deleted last, after the file job is scheduled",
  ],
])

/** The identity tables that hold a workspace's rows: deleted with the workspace. */
export const PURGED_IDENTITY = [
  'identity_invitation',
  'identity_membership_event',
  'identity_membership',
  'identity_workspace_revision',
] as const satisfies readonly TableName[]

/** The install tables that hold a workspace's rows: deleted with the workspace. */
export const PURGED_INSTALL = [
  'jobs',
  'member_window_presence',
  'workspace_upload_charges',
  'workspace_usage',
] as const satisfies readonly TableName[]

/**
 * The tables other rows reference, in the order they go: after every table that references
 * them, and each after the parents listed before it reference it no more. The guard test holds
 * every foreign key of the schema to the order this gives.
 */
export const PARENTS_LAST = [
  'workflow_run_steps',
  'workflow_bindings',
  'workflow_runs',
  'workflow_revisions',
  'workflows',
  'session_observation_rebinds',
  'session_observation_checkpoints',
  'issues',
  'labels',
  'credential_machines',
  'credential_placements',
  'credential_secrets',
  'credentials',
  'account_machine_sends',
  'accounts',
  'automation_runs',
  'automations',
] as const satisfies readonly TableName[]

/** A table's columns that name another row of the same table: cleared before its rows go. */
export const SELF_REFERENCES: ReadonlyMap<string, readonly string[]> = new Map([
  ['issues', ['parent_id', 'superseded_by', 'duplicate_of']],
  ['workflow_runs', ['supersedes_run_id']],
])

/**
 * THE VAULT STEP (POD-8495 step 2): the workspace's vault data key and every row sealed under it,
 * deleted first, in one transaction, so no stored credential or secret can be opened even if a
 * later step stalls. What `deleteVaultKeyAndSecrets` and `secrets.clearSealed()` delete, for the
 * whole workspace.
 */
export const VAULT_FIRST = [
  'credential_secrets',
  'workspace_secrets',
  'chatgpt_sign_in_attempts',
  'vault_key',
] as const satisfies readonly TableName[]

/**
 * THE PURGE LIST, in order: every workspace table (but {@link PURGED_APART}) and the identity
 * tables that carry `workspace_id`, children before parents. A table a later task adds to the
 * manifest as `workspace` joins it with no change here; the guard test makes sure.
 */
export function purgeList(
  manifest: Readonly<Record<string, ManifestEntry>> = TABLE_MANIFEST,
): readonly string[] {
  const last = new Set<string>(PARENTS_LAST)
  const workspaceTables = Object.keys(manifest)
    .filter((name) => manifest[name]?.class === 'workspace')
    .filter((name) => (manifest[name]?.origin as TableOrigin) !== 'planned')
    .filter((name) => !PURGED_APART.has(name) && !last.has(name))
    .sort()
  return [...workspaceTables, ...PURGED_IDENTITY, ...PARENTS_LAST]
}

/** Postgres-only tables that carry `workspace_id`, each with how the purge empties it. */
export const PURGE_PG_TWINS: ReadonlyMap<string, string> = new Map([
  [
    'transcript_text',
    "Postgres's transcript_fts and transcript_fts_keys in one table: the transcript step deletes the workspace's rows in batches",
  ],
])

/**
 * THE GUARD (POD-8495): every table of `manifest` and every table that carries `workspace_id`
 * (`withWorkspaceColumn`, both engines' bindings) has a purge decision: purged ({@link purgeList},
 * {@link PURGED_APART}, {@link PURGED_INSTALL}, {@link PURGE_PG_TWINS}), kept with a reason
 * ({@link PURGE_KEEP}), or, for a derived table, named with how its rows go
 * ({@link PURGE_DERIVED}). What it returns is a table each, with what it lacks; and a named
 * table the manifest no longer has.
 */
export function purgeDecisionGaps(
  manifest: Readonly<Record<string, ManifestEntry>>,
  withWorkspaceColumn: Iterable<string>,
): string[] {
  const purged = new Set<string>([
    ...purgeList(manifest),
    ...PURGED_APART.keys(),
    ...PURGED_INSTALL,
    ...PURGE_PG_TWINS.keys(),
  ])
  const gaps: string[] = []
  for (const [name, entry] of Object.entries(manifest)) {
    if (entry.class === 'derived' && !PURGE_DERIVED.has(name)) {
      gaps.push(`${name}: a derived table, and nothing says how its rows go with a workspace`)
    }
  }
  for (const name of new Set(withWorkspaceColumn)) {
    if (!purged.has(name) && !PURGE_KEEP.has(name)) {
      gaps.push(`${name}: carries workspace_id, and is neither purged nor kept with a reason`)
    }
  }
  const named = [
    ...PURGE_KEEP.keys(),
    ...PURGE_DERIVED.keys(),
    ...PURGED_APART.keys(),
    ...PURGED_IDENTITY,
    ...PURGED_INSTALL,
    ...PARENTS_LAST,
    ...VAULT_FIRST,
  ]
  for (const name of named) {
    if (!(name in manifest))
      gaps.push(`${name}: named by the purge, and the manifest has no such table`)
  }
  return gaps
}

const ident = (name: string) => sql.identifier(name)
/**
 * The physical rows of one batch: at most {@link PURGE_BATCH} of the workspace's rows of `table`,
 * named by row id (`ctid` on Postgres, `rowid` on SQLite), so the outer statement fetches each
 * row directly (a TID scan, a rowid seek) whatever the planner makes of the workspace's size.
 * The subquery walks the workspace's key prefix and stops at the batch.
 */
function batchRows(
  db: StoreDrizzle,
  table: string,
  where: SQL,
  workspace: SQL = sql`${WORKSPACE}`,
): SQL {
  // PURGE_BATCH (5000) is inlined as a literal: SQLite and Postgres bind LIMIT
  // differently and the literal keeps the single prepared shape.
  const of = sql`SELECT ${ROW_ID(db)} FROM ${ident(table)} WHERE workspace_id = ${workspace}${where} LIMIT 5000`
  return dialectOf(db) === 'pg' ? sql`ctid = ANY(ARRAY(${of}))` : sql`rowid IN (${of})`
}
const ROW_ID = (db: StoreDrizzle): SQL =>
  sql`${sql.identifier(dialectOf(db) === 'pg' ? 'ctid' : 'rowid')}`

/** One batch of a table's rows of the workspace, deleted; one row returned per row deleted. */
const purgeBatch = preparedFamily((db, _t, table: string) => {
  if (table === 'settings_audit_events' && dialectOf(db) === 'pg') {
    return db.all<{ one: number }>(
      // CONSTANT-IDENTIFIER STATEMENT POD-8495
      sql`WITH removed AS MATERIALIZED (
      SELECT public.podium_purge_settings_audit_events(${WORKSPACE})
    ) SELECT 1 AS one FROM removed`,
    )
  }
  return db.all<{ one: number }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-8495
    sql`DELETE FROM ${ident(table)}
    WHERE workspace_id = ${WORKSPACE} AND ${batchRows(db, table, sql``)}
    RETURNING 1 AS one`,
  )
})

/**
 * One batch of a self-referencing table's rows, one such column set to NULL; the shape is
 * `<table>.<column>`. One column a statement, so each walks that column's own index from the
 * workspace's first non-null value.
 */
const clearSelfReferences = preparedFamily((db, _t, reference: string) => {
  const [table = '', column = ''] = reference.split('.')
  if (!(SELF_REFERENCES.get(table) ?? []).includes(column)) {
    throw new Error(`workspace purge: ${reference} is no reference of a table to itself`)
  }
  const named = sql` AND ${ident(column)} IS NOT NULL`
  return db.all<{ one: number }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-8495
    sql`UPDATE ${ident(table)} SET ${ident(column)} = NULL
    WHERE workspace_id = ${WORKSPACE} AND ${batchRows(db, table, named)}
    RETURNING 1 AS one`,
  )
})

/** Every `<table>.<column>` that names a row of its own table. */
export const SELF_REFERENCE_COLUMNS: readonly string[] = [...SELF_REFERENCES].flatMap(
  ([table, columns]) => columns.map((column) => `${table}.${column}`),
)

/**
 * The capture rows this transaction's deletes made on SQLite (its triggers fire on every delete
 * of a synced table). SQLite runs one write transaction at a time, so every row is this
 * transaction's own. On Postgres the purge's plain writes capture nothing and this deletes none.
 */
const discardCaptureRows = prepared((db, t) => db.delete(t.syncCapture).prepare())

/** The workspace's lock row and feed head: the purge's last delete. */
const deleteFeedRow = prepared((db, t) =>
  db.delete(t.syncFeed).where(sql`${t.syncFeed.workspaceId} = ${WORKSPACE}`).prepare(),
)

const P = (name: string) => sql.placeholder(name)

/** One batch of the workspace's job rows, all but the purge's own. */
const purgeJobsBatch = preparedGlobal((db, t) =>
  db.all<{ one: number }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-8495
    sql`DELETE FROM ${t.jobs}
    WHERE ${t.jobs.workspaceId} = ${P('workspace')} AND ${batchRows(
      db,
      'jobs',
      sql` AND NOT (kind = ${P('ownKind')} AND job_key = ${P('ownKey')})`,
      sql`${P('workspace')}`,
    )}
    RETURNING 1 AS one`,
  ),
)

/** One batch of the workspace's window leases. */
const purgeWindowsBatch = preparedGlobal((db, t) =>
  db.all<{ one: number }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-8495
    sql`DELETE FROM ${t.memberWindowPresence}
    WHERE ${t.memberWindowPresence.workspaceId} = ${P('workspace')} AND ${batchRows(
      db,
      'member_window_presence',
      sql``,
      sql`${P('workspace')}`,
    )}
    RETURNING 1 AS one`,
  ),
)

/** The workspace's usage row (one per workspace). */
const purgeUsageRow = preparedGlobal((db, t) =>
  db.all<{ one: number }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-8495
    sql`DELETE FROM ${t.workspaceUsage}
    WHERE ${t.workspaceUsage.workspaceId} = ${P('workspace')}
    RETURNING 1 AS one`,
  ),
)

/** The purge's deletes of one workspace's tables, through a system write's handle. */
export class WorkspacePurgeStatements {
  constructor(private readonly db: WorkspaceDb) {}

  /** Delete one batch of `table`'s rows of the workspace; how many went. */
  async deleteBatch(table: string): Promise<number> {
    return (await executeRaw(purgeBatch(this.db, table))).length
  }

  /** Clear one batch of `table.column`'s references to its own rows; how many rows changed. */
  async clearSelfReferences(reference: string): Promise<number> {
    return (await executeRaw(clearSelfReferences(this.db, reference))).length
  }

  /** Discard the capture rows the transaction's deletes made (SQLite's triggers). */
  async discardCapture(): Promise<void> {
    await discardCaptureRows(this.db).run()
  }

  /** Delete the workspace's feed row: from here no write of the workspace takes its lock. */
  async deleteFeed(): Promise<void> {
    await deleteFeedRow(this.db).run()
  }
}

/** The purge's deletes of a workspace's rows of install tables, bound by its id. */
export class WorkspacePurgeInstallStatements {
  constructor(private readonly db: StoreDb) {}

  /** One batch of `workspace`'s job rows, all but the row of `own`; how many went. */
  async deleteJobs(
    workspace: WorkspaceId,
    own: { readonly kind: string; readonly key: string },
  ): Promise<number> {
    return (
      await executeRaw(purgeJobsBatch(this.db), { workspace, ownKind: own.kind, ownKey: own.key })
    ).length
  }

  /** One batch of `workspace`'s window leases; how many went. */
  async deleteWindows(workspace: WorkspaceId): Promise<number> {
    return (await executeRaw(purgeWindowsBatch(this.db), { workspace })).length
  }

  async deleteUploadCharges(workspace: WorkspaceId): Promise<number> {
    return await new UploadChargeStatements(this.db).purge(workspace)
  }

  /** `workspace`'s usage row; how many went (0 or 1). */
  async deleteUsage(workspace: WorkspaceId): Promise<number> {
    return (await executeRaw(purgeUsageRow(this.db), { workspace })).length
  }
}

/** Whether `value` is a table of the binding named `name` (for tests and the guard). */
export function tableNamed(tables: object, name: string): Table | undefined {
  for (const value of Object.values(tables)) {
    if (is(value, Table) && getTableName(value) === name) return value
  }
  return undefined
}
