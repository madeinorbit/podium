// workspace-scoped (POD-6959)
/**
 * SAVED READINGS (POD-8050): the last-known value of a live reading, one row per record, in a
 * typed table of its own outside the change log. Pure persistence: what a value is, when it is
 * live and how it is delivered belong to `modules/live-readings/`, the only caller.
 *
 * One table so far, `session_activity` (the reading `session.activity`). Each statement is the
 * table's own: a saved reading's columns are its declared saved schema, so a statement cannot be
 * shared across tables without losing the types. A second table adds its statements here.
 *
 * Nothing here is captured: the table is no record source, so a write is no `captureWrite`.
 */

import type { MachineId, SessionId, SessionStatus } from '@podium/model'
import { and, eq, sql } from 'drizzle-orm'
import type { StoreTables, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  sameWorkspace,
  WORKSPACE,
} from './executor/sync-drizzle'
import { jobDatabaseNow as databaseNow } from './job-clock'

/** The saved value of `session.activity`: the declaration's saved schema, field for field. */
export interface SavedSessionActivity {
  readonly busy: boolean
  readonly active: boolean
  readonly lastInputAt: string | null
  readonly lastHumanInputAt: string | null
  readonly lastOutputAt: string | null
}

/** A saved row with what the reader needs to judge it. */
export interface SavedSessionActivityRow {
  readonly sessionId: SessionId
  readonly value: SavedSessionActivity
  /** The reporting machine's time of the value. */
  readonly observedAt: string
  /** The machine that reported it. */
  readonly machineId: MachineId
  /** The database's clock at the write, epoch milliseconds. */
  readonly savedAt: number
  /**
   * The session row as it stands, read in the same statement: `undefined` for a session that
   * no longer exists.
   */
  readonly session:
    | {
        readonly status: SessionStatus
        readonly machineId: MachineId
        readonly deleted: boolean
      }
    | undefined
  /**
   * The server process that holds the reporting machine's link now, by its `machine_links` row
   * (POD-8030): `undefined` when no process does. A row can outlive a killed holder until an
   * asker finds it stale; the reader trusts its own process's links over its own rows.
   */
  readonly linkHolder: string | undefined
}

const P = (name: string) => sql.placeholder(name)
const activity = (t: StoreTables) => t.sessionActivity

/**
 * THE SAVE: one upsert that answers whether the row changed. A stored row is replaced when
 * another machine reported it (a move, a handoff) or when the new value is later
 * (`observed_at` is the reporting machine's time, which its daemon keeps strictly increasing per
 * value; ISO text in one canonical form compares as time on SQLite, and `timestamptz` on
 * Postgres). A replaced row gets the database's clock as `saved_at`. An older or repeated value
 * of the same machine writes nothing and returns no row.
 */
const save = prepared((db, t) =>
  db
    .insert(activity(t))
    .values({
      workspaceId: WORKSPACE,
      sessionId: P('sessionId'),
      busy: P('busy'),
      active: P('active'),
      lastInputAt: P('lastInputAt'),
      lastHumanInputAt: P('lastHumanInputAt'),
      lastOutputAt: P('lastOutputAt'),
      observedAt: P('observedAt'),
      machineId: P('machineId'),
      savedAt: databaseNow(db),
    })
    .onConflictDoUpdate({
      target: [activity(t).workspaceId, activity(t).sessionId],
      set: {
        busy: sql`excluded.busy`,
        active: sql`excluded.active`,
        lastInputAt: sql`excluded.last_input_at`,
        lastHumanInputAt: sql`excluded.last_human_input_at`,
        lastOutputAt: sql`excluded.last_output_at`,
        observedAt: sql`excluded.observed_at`,
        machineId: sql`excluded.machine_id`,
        savedAt: sql`excluded.saved_at`,
      },
      setWhere: sql`${activity(t).machineId} <> excluded.machine_id OR ${activity(t).observedAt} < excluded.observed_at`,
    })
    .returning({ sessionId: activity(t).sessionId })
    .prepare(),
)

/**
 * THE READ: the saved rows of these sessions with each session's row and the link holder of the
 * machine that reported the value (`machine_links`, POD-8030), in one statement. Left joins, so
 * the value of a hard-deleted session still reads (and the reader judges it), and a machine with
 * no link reads a null holder.
 */
const byIds = preparedFamily((db, t, size: number) =>
  db
    .select({
      sessionId: activity(t).sessionId,
      busy: activity(t).busy,
      active: activity(t).active,
      lastInputAt: activity(t).lastInputAt,
      lastHumanInputAt: activity(t).lastHumanInputAt,
      lastOutputAt: activity(t).lastOutputAt,
      observedAt: activity(t).observedAt,
      machineId: activity(t).machineId,
      savedAt: activity(t).savedAt,
      // Aliased: the rows are keyed by column name, and `machine_id` is a column of both
      // tables. Unaliased, the session's column took the place of the saved row's and every
      // field after it moved by one.
      sessionStatus: sql<string | null>`${t.sessions.status}`.as('session_status'),
      sessionMachineId: sql<MachineId | null>`${t.sessions.machineId}`.as('session_machine_id'),
      sessionDeletedAt: sql<unknown>`${t.sessions.deletedAt}`.as('session_deleted_at'),
      linkHolder: sql<string | null>`${t.machineLinks.holder}`.as('link_holder'),
    })
    .from(activity(t))
    .leftJoin(
      t.sessions,
      and(sameWorkspace(t.sessions, activity(t)), eq(t.sessions.id, activity(t).sessionId)),
    )
    .leftJoin(
      t.machineLinks,
      and(
        sameWorkspace(t.machineLinks, activity(t)),
        eq(t.machineLinks.machineId, activity(t).machineId),
      ),
    )
    .where(inWorkspace(activity(t), inListOf(activity(t).sessionId, size)))
    .prepare(),
)

/** The hard delete of a session takes its saved readings (`purgeSession`). */
const deleteOfSession = prepared((db, t) =>
  db
    .delete(activity(t))
    .where(inWorkspace(activity(t), eq(activity(t).sessionId, param(activity(t).sessionId, 'id'))))
    .prepare(),
)

/** Remove a session's saved readings, in the caller's transaction (`purgeSession`). */
export async function deleteSavedReadingsOfSession(
  db: WorkspaceDb,
  sessionId: SessionId,
): Promise<void> {
  await deleteOfSession(db).run({ id: sessionId })
}

/** One row of {@link byIds}, as either engine returns it. */
interface ByIdsRow {
  readonly sessionId: SessionId
  readonly busy: boolean | number
  readonly active: boolean | number
  readonly lastInputAt: string | null
  readonly lastHumanInputAt: string | null
  readonly lastOutputAt: string | null
  readonly observedAt: string
  readonly machineId: MachineId
  readonly savedAt: number | string
  readonly sessionStatus: string | null
  readonly sessionMachineId: MachineId | null
  readonly sessionDeletedAt: unknown
  readonly linkHolder: string | null
}

const rowOf = (r: ByIdsRow): SavedSessionActivityRow => ({
  sessionId: r.sessionId,
  value: {
    busy: Boolean(r.busy),
    active: Boolean(r.active),
    lastInputAt: r.lastInputAt,
    lastHumanInputAt: r.lastHumanInputAt,
    lastOutputAt: r.lastOutputAt,
  },
  observedAt: r.observedAt,
  machineId: r.machineId,
  savedAt: Number(r.savedAt),
  session:
    r.sessionStatus === null || r.sessionMachineId === null
      ? undefined
      : {
          status: r.sessionStatus as SessionStatus,
          machineId: r.sessionMachineId,
          deleted: r.sessionDeletedAt !== null && r.sessionDeletedAt !== undefined,
        },
  linkHolder: r.linkHolder ?? undefined,
})

/** The saved-readings tables of one workspace. Reached only from `modules/live-readings/`. */
export class SavedReadingsRepository {
  private readonly db: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /**
   * Save a session's activity as `machineId` observed it at `observedAt`. True when the row was
   * written (new, newer, or another machine's); false when it held a value as new or newer.
   */
  async saveSessionActivity(
    sessionId: SessionId,
    value: SavedSessionActivity,
    observedAt: string,
    machineId: MachineId,
  ): Promise<boolean> {
    const rows = await save(this.db).all({
      sessionId,
      busy: value.busy,
      active: value.active,
      lastInputAt: value.lastInputAt,
      lastHumanInputAt: value.lastHumanInputAt,
      lastOutputAt: value.lastOutputAt,
      observedAt,
      machineId,
    })
    return rows.length > 0
  }

  /** The saved activity of these sessions that have one, with their session rows. */
  async sessionActivities(
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, SavedSessionActivityRow>> {
    const out = new Map<SessionId, SavedSessionActivityRow>()
    const unique = [...new Set(sessionIds)]
    for (let at = 0; at < unique.length; at += MAX_IDS) {
      const chunk = unique.slice(at, at + MAX_IDS)
      const size = inListSize(chunk.length)
      for (const row of await byIds(this.db, size).all(inListValues(chunk, size))) {
        out.set(row.sessionId, rowOf(row))
      }
    }
    return out
  }
}

/**
 * The most ids one read binds; a longer list is read in chunks of this. Far above what one
 * connection subscribes to, so a connect's read is one statement; below both engines' limits on
 * bound parameters.
 */
const MAX_IDS = 4096
