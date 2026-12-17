// workspace-scoped (POD-6959)
/**
 * THE WORKSPACE LIFECYCLE'S STATEMENTS (POD-8490).
 *
 * `workspace_state`, `workspace_suspensions` and `workspace_lifecycle_events` are install tables
 * (`store/workspace-manifest.ts`): the service writes them about a workspace, in the global
 * context, and nothing of them reaches a client app. `sync_feed.suspended_level` is the one
 * workspace column here: the strongest suspension level that refuses writes, derived from
 * `workspace_suspensions` and written ONLY by {@link writeSuspendedLevel}, inside the
 * workspace's system write that changes the suspensions (`../workspace-lifecycle.ts`). The
 * Postgres write lock and the SQLite write path read it (`executor/pg-driver.ts`,
 * `executor/bun-driver.ts`).
 *
 * No copy of any of it is kept in memory: every reader reads the rows (docs/agents/server-data.md).
 */

import type { WorkspaceId } from '@podium/model'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import {
  inWorkspace,
  prepared,
  preparedGlobal,
  type StoreDb,
  type StoreDrizzle,
  type WorkspaceDb,
} from './executor/sync-drizzle'

const P = (name: string) => sql.placeholder(name)

/**
 * Who suspends a workspace, each setting and lifting only its own kind. `importing` is the
 * workspace package importer's (POD-9039): a workspace being read in from a package.
 */
export type SuspensionKind = 'billing' | 'abuse' | 'deletion' | 'importing'
export const SUSPENSION_KINDS: readonly SuspensionKind[] = Object.freeze([
  // Tell members the deletion deadline even when another suspension also applies.
  'deletion',
  'importing',
  'billing',
  'abuse',
])

/** How strongly, weakest first. Only `suspended` and `deleting` refuse writes. */
export type SuspensionLevel = 'read_only' | 'suspended' | 'deleting'
export const SUSPENSION_LEVELS: readonly SuspensionLevel[] = Object.freeze([
  'read_only',
  'suspended',
  'deleting',
])

/** The lifecycle events the history records. */
export type LifecycleEvent =
  | 'provisioned'
  | 'drain requested'
  | 'suspended'
  | 'suspension lifted'
  | 'deletion scheduled'
  | 'deletion cancelled'
  | 'purge started'
  | 'purge finished'
  | 'blobs removed'
  | 'import started'
  | 'import finished'
  | 'import aborted'

/** One suspension row, as a reader sees it. */
export interface SuspensionRow {
  readonly kind: SuspensionKind
  readonly level: SuspensionLevel
  readonly reason: string
  readonly setBy: string
  readonly setAt: number
}

/** One row of {@link readStates}: a workspace's state and at most one of its suspensions. */
interface StateJoinRow {
  readonly workspaceId: string
  readonly deletedAt: number | null
  readonly kind: string | null
  readonly level: string | null
  readonly reason: string | null
  readonly setBy: string | null
  readonly setAt: number | null
}

const asNumber = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)

/**
 * The listed workspaces, bound as ONE JSON array of ids so the statement has one shape whatever
 * the count (SQLite binds no array), as `jobs.ts` reads a set.
 */
const LISTED = (db: StoreDrizzle) =>
  dialectOf(db) === 'pg'
    ? sql`(SELECT listed.id COLLATE "C" FROM json_array_elements_text(CAST(${P('ids')} AS json)) AS listed(id))`
    : sql`(SELECT value FROM json_each(${P('ids')}))`

/**
 * The state rows of the listed workspaces, each joined with its suspensions (none, one row with
 * null suspension columns). Primary-key seeks on both tables.
 */
const readStates = preparedGlobal((db, t) =>
  db
    .select({
      workspaceId: t.workspaceState.workspaceId,
      deletedAt: sql<number | null>`${t.workspaceState.deletedAt}`.mapWith(asNumber),
      kind: t.workspaceSuspensions.kind,
      level: t.workspaceSuspensions.level,
      reason: t.workspaceSuspensions.reason,
      setBy: t.workspaceSuspensions.setBy,
      setAt: sql<number | null>`${t.workspaceSuspensions.setAt}`.mapWith(asNumber),
    })
    .from(t.workspaceState)
    .leftJoin(
      t.workspaceSuspensions,
      eq(t.workspaceSuspensions.workspaceId, t.workspaceState.workspaceId),
    )
    .where(sql`${t.workspaceState.workspaceId} IN ${LISTED(db)}`)
    .prepare(),
)

/** A provisioned workspace's state row; returns the id only when this call inserted it. */
const insertState = preparedGlobal((db, t) =>
  db
    .insert(t.workspaceState)
    .values({ workspaceId: P('workspace'), createdAt: P('at') })
    .onConflictDoNothing()
    .returning({ workspaceId: t.workspaceState.workspaceId })
    .prepare(),
)

const markPurgeStarted = preparedGlobal((db, t) =>
  db
    .update(t.workspaceState)
    .set({ purgeStartedAt: P('at') })
    .where(eq(t.workspaceState.workspaceId, P('workspace')))
    .prepare(),
)

/** The tombstone (POD-8495): the purge finished, its rows are gone. Set once. */
const markDeleted = preparedGlobal((db, t) =>
  db
    .update(t.workspaceState)
    .set({ deletedAt: P('at') })
    .where(
      and(eq(t.workspaceState.workspaceId, P('workspace')), isNull(t.workspaceState.deletedAt)),
    )
    .returning({ workspaceId: t.workspaceState.workspaceId })
    .prepare(),
)

/** The workspace's files are deleted too (POD-8495). Set once. */
const markBlobsRemoved = preparedGlobal((db, t) =>
  db
    .update(t.workspaceState)
    .set({ blobsRemovedAt: P('at') })
    .where(
      and(
        eq(t.workspaceState.workspaceId, P('workspace')),
        isNull(t.workspaceState.blobsRemovedAt),
      ),
    )
    .returning({ workspaceId: t.workspaceState.workspaceId })
    .prepare(),
)

/** One event of a workspace's history. */
const insertEvent = preparedGlobal((db, t) =>
  db
    .insert(t.workspaceLifecycleEvents)
    .values({
      workspaceId: P('workspace'),
      id: P('id'),
      at: P('at'),
      event: P('event'),
      kind: P('kind'),
      level: P('level'),
      by: P('by'),
      detail: P('detail'),
    })
    .prepare(),
)

/** A workspace's suspension of one kind. */
const readSuspension = preparedGlobal((db, t) =>
  db
    .select({ level: t.workspaceSuspensions.level, reason: t.workspaceSuspensions.reason })
    .from(t.workspaceSuspensions)
    .where(
      and(
        eq(t.workspaceSuspensions.workspaceId, P('workspace')),
        eq(t.workspaceSuspensions.kind, P('kind')),
      ),
    )
    .prepare(),
)

/** Every level a workspace is suspended at, one per kind. */
const readLevels = preparedGlobal((db, t) =>
  db
    .select({ level: t.workspaceSuspensions.level })
    .from(t.workspaceSuspensions)
    .where(eq(t.workspaceSuspensions.workspaceId, P('workspace')))
    .prepare(),
)

/** Set a workspace's suspension of one kind, replacing that kind's earlier row. */
const upsertSuspension = preparedGlobal((db, t) =>
  db
    .insert(t.workspaceSuspensions)
    .values({
      workspaceId: P('workspace'),
      kind: P('kind'),
      level: P('level'),
      reason: P('reason'),
      setBy: P('by'),
      setAt: P('at'),
    })
    .onConflictDoUpdate({
      target: [t.workspaceSuspensions.workspaceId, t.workspaceSuspensions.kind],
      set: {
        level: sql`excluded.level`,
        reason: sql`excluded.reason`,
        setBy: sql`excluded.set_by`,
        setAt: sql`excluded.set_at`,
      },
    })
    .prepare(),
)

/** Remove a workspace's suspension of one kind. */
const deleteSuspension = preparedGlobal((db, t) =>
  db
    .delete(t.workspaceSuspensions)
    .where(
      and(
        eq(t.workspaceSuspensions.workspaceId, P('workspace')),
        eq(t.workspaceSuspensions.kind, P('kind')),
      ),
    )
    .prepare(),
)

/**
 * An aborted import's state row (POD-9039): the import never made a workspace, so its id is left
 * free for another import; only its history (`workspace_lifecycle_events`) stays.
 */
const deleteState = preparedGlobal((db, t) =>
  db
    .delete(t.workspaceState)
    .where(eq(t.workspaceState.workspaceId, P('workspace')))
    .prepare(),
)

/** Every suspension of a workspace (an aborted import's). */
const deleteSuspensions = preparedGlobal((db, t) =>
  db
    .delete(t.workspaceSuspensions)
    .where(eq(t.workspaceSuspensions.workspaceId, P('workspace')))
    .prepare(),
)

/**
 * THE ONE WRITER OF `sync_feed.suspended_level` (POD-8490, acceptance 2): the derived level,
 * written in the system write that changed the workspace's suspensions. A workspace definition,
 * run on the workspace's handle inside that transaction.
 */
const writeSuspendedLevel = prepared((db, t) =>
  db
    .update(t.syncFeed)
    .set({ suspendedLevel: P('level') })
    .where(inWorkspace(t.syncFeed))
    .prepare(),
)

/** The strongest of `levels`, or undefined when there are none. */
export function strongestLevel(levels: readonly SuspensionLevel[]): SuspensionLevel | undefined {
  let strongest: SuspensionLevel | undefined
  for (const level of levels) {
    if (
      strongest === undefined ||
      SUSPENSION_LEVELS.indexOf(level) > SUSPENSION_LEVELS.indexOf(strongest)
    )
      strongest = level
  }
  return strongest
}

/** The level `sync_feed.suspended_level` carries for `levels`: only one that refuses writes. */
export function writeRefusingLevel(
  levels: readonly SuspensionLevel[],
): 'suspended' | 'deleting' | null {
  const strongest = strongestLevel(levels)
  return strongest === 'suspended' || strongest === 'deleting' ? strongest : null
}

const isKind = (value: unknown): value is SuspensionKind =>
  SUSPENSION_KINDS.includes(value as SuspensionKind)
const isLevel = (value: unknown): value is SuspensionLevel =>
  SUSPENSION_LEVELS.includes(value as SuspensionLevel)

/** What {@link WorkspaceLifecycleStatements.states} answers for one workspace. */
export interface StoredWorkspaceState {
  readonly deletedAt: number | null
  readonly suspensions: readonly SuspensionRow[]
}

/**
 * The statements, over the database's global handle (install tables) and, for the derived
 * level, the workspace's own handle. Every write runs inside the caller's transaction.
 */
export class WorkspaceLifecycleStatements {
  constructor(private readonly db: StoreDb) {}

  /** The state of each listed workspace that has a state row, in one statement. */
  async states(ids: readonly WorkspaceId[]): Promise<Map<WorkspaceId, StoredWorkspaceState>> {
    const found = new Map<WorkspaceId, { deletedAt: number | null; suspensions: SuspensionRow[] }>()
    if (ids.length === 0) return found
    const rows = (await readStates(this.db).all({
      ids: JSON.stringify([...new Set(ids)]),
    })) as StateJoinRow[]
    for (const row of rows) {
      const id = row.workspaceId as WorkspaceId
      let entry = found.get(id)
      if (entry === undefined) {
        entry = { deletedAt: asNumber(row.deletedAt), suspensions: [] }
        found.set(id, entry)
      }
      if (isKind(row.kind) && isLevel(row.level)) {
        entry.suspensions.push({
          kind: row.kind,
          level: row.level,
          reason: row.reason ?? '',
          setBy: row.setBy ?? '',
          setAt: asNumber(row.setAt) ?? 0,
        })
      }
    }
    for (const entry of found.values())
      entry.suspensions.sort((a, b) => a.kind.localeCompare(b.kind))
    return found
  }

  /** Insert `workspace`'s state row; true when this call made it (the first provisioning). */
  async insertState(workspace: WorkspaceId, at: number): Promise<boolean> {
    const rows = await insertState(this.db).all({ workspace, at })
    return rows.length > 0
  }

  async markPurgeStarted(workspace: WorkspaceId, at: number): Promise<void> {
    await markPurgeStarted(this.db).run({ workspace, at })
  }

  /** Set `workspace`'s `deleted_at`; true when this call set it. */
  async markDeleted(workspace: WorkspaceId, at: number): Promise<boolean> {
    return (await markDeleted(this.db).all({ workspace, at })).length > 0
  }

  /** Set `workspace`'s `blobs_removed_at`; true when this call set it. */
  async markBlobsRemoved(workspace: WorkspaceId, at: number): Promise<boolean> {
    return (await markBlobsRemoved(this.db).all({ workspace, at })).length > 0
  }

  async insertEvent(
    workspace: WorkspaceId,
    event: {
      readonly id: string
      readonly at: number
      readonly event: LifecycleEvent
      readonly kind?: SuspensionKind
      readonly level?: SuspensionLevel
      readonly by: string
      readonly detail?: string
    },
  ): Promise<void> {
    await insertEvent(this.db).run({
      workspace,
      id: event.id,
      at: event.at,
      event: event.event,
      kind: event.kind ?? null,
      level: event.level ?? null,
      by: event.by,
      detail: event.detail ?? null,
    })
  }

  async suspension(
    workspace: WorkspaceId,
    kind: SuspensionKind,
  ): Promise<{ level: SuspensionLevel; reason: string } | undefined> {
    const row = await readSuspension(this.db).get({ workspace, kind })
    if (row === undefined || !isLevel(row.level)) return undefined
    return { level: row.level, reason: row.reason }
  }

  async levels(workspace: WorkspaceId): Promise<SuspensionLevel[]> {
    const rows = await readLevels(this.db).all({ workspace })
    return rows.map((row) => row.level).filter(isLevel)
  }

  async upsertSuspension(
    workspace: WorkspaceId,
    row: {
      readonly kind: SuspensionKind
      readonly level: SuspensionLevel
      readonly reason: string
      readonly by: string
      readonly at: number
    },
  ): Promise<void> {
    await upsertSuspension(this.db).run({ workspace, ...row })
  }

  async deleteSuspension(workspace: WorkspaceId, kind: SuspensionKind): Promise<void> {
    await deleteSuspension(this.db).run({ workspace, kind })
  }

  /** An aborted import's state and suspension rows (POD-9039); its events stay. */
  async forgetAbortedImport(workspace: WorkspaceId): Promise<void> {
    await deleteSuspensions(this.db).run({ workspace })
    await deleteState(this.db).run({ workspace })
  }

  /** Write the derived level on `workspaceDb`'s feed row; see {@link writeSuspendedLevel}. */
  async writeSuspendedLevel(
    workspaceDb: WorkspaceDb,
    level: 'suspended' | 'deleting' | null,
  ): Promise<number> {
    const result = await writeSuspendedLevel(workspaceDb).run({ level })
    return Number(result.changes)
  }
}
