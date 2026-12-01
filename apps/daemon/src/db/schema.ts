/**
 * THE DAEMON DATABASE'S SCHEMA, AS CODE (POD-7685).
 *
 * drizzle-kit reads this file (`drizzle.config.daemon.ts`) and writes the migrations under
 * `./drizzle/`; `scripts/build-drizzle-manifest.ts` bundles them into
 * `./drizzle-manifest.generated.ts`, which `open.ts` applies at open. Change a table here, then
 * generate a migration; never edit a generated file by hand.
 *
 * One table for now. Feature tables (settings, machine commands, reports: POD-7667 design §5)
 * arrive with the tasks that move a store onto this database.
 */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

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
