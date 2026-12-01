/**
 * THE DAEMON DATABASE'S SCHEMA, AS CODE (POD-7685).
 *
 * drizzle-kit reads this file (`drizzle.config.daemon.ts`) and writes the migrations under
 * `./drizzle/`; `scripts/build-drizzle-manifest.ts` bundles them into
 * `./drizzle-manifest.generated.ts`, which `open.ts` applies at open. Change a table here, then
 * generate a migration; never edit a generated file by hand.
 *
 * Feature tables (settings, machine commands, reports: POD-7667 design §5) arrive with the tasks
 * that move a store onto this database.
 */
import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/**
 * Facts about the database itself, one row per key.
 *
 * `created_at` and `database_id` are written on the first open and never again: the id tells a
 * restored or replaced disk apart from the one the daemon wrote (POD-7688).
 */
export const daemonMeta = sqliteTable('daemon_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  /** Milliseconds since the epoch of the last write of this row. */
  updatedAt: integer('updated_at').notNull(),
})

/**
 * SETTINGS HELD BY THE DAEMON (POD-7689; POD-7667 design §3), one row per scope, scope id and
 * key: the newest whole value the server sent, and what the daemon has made of it.
 *
 * A row is stored before it is acted on, and `revision` only ever grows. The daemon acts while
 * `revision > acted_on_revision`, at start as well, with or without a link to the server.
 */
export const settings = sqliteTable(
  'settings',
  {
    /** `machine` or `session`. */
    scope: text('scope').notNull(),
    /** The machine id or the session id. */
    scopeId: text('scope_id').notNull(),
    /** The feature, for example `hibernation`. */
    key: text('key').notNull(),
    /** The newest revision the server sent. */
    revision: integer('revision').notNull(),
    /** The whole value of `revision`, as JSON text. */
    value: text('value').notNull(),
    /** The newest revision the daemon finished acting on; 0 when none. */
    actedOnRevision: integer('acted_on_revision').notNull().default(0),
    /** `done` or `refused`, for `acted_on_revision`; NULL while it is 0. */
    outcome: text('outcome'),
    /** Why `acted_on_revision` was refused. */
    reason: text('reason'),
    /** The newest acted-on revision the server confirmed it stored; 0 when none. */
    confirmedRevision: integer('confirmed_revision').notNull().default(0),
    /** Milliseconds since the epoch of the last write of this row. */
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.scopeId, table.key] })],
)
