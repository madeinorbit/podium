/**
 * Applies the daemon database's bundled migration chain at open (POD-7685).
 *
 * drizzle-kit authors the chain from `schema.ts`; `scripts/build-drizzle-manifest.ts` inlines it
 * into `drizzle-manifest.generated.ts`, because the compiled daemon carries no `drizzle/`
 * folder. drizzle-orm's own bun:sqlite migrator applies whatever the ledger lacks, all pending
 * migrations in one transaction, and records them in its default `__drizzle_migrations` table.
 *
 * Deliberately minimal. The refusal to open a database written by a newer daemon, the snapshot
 * before a migration and the update check belong to POD-7691 and POD-7690.
 */
import type { SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'

/** One migration, bundled in memory: the folder name and its full `migration.sql`. */
export interface DaemonMigration {
  readonly name: string
  readonly sql: string
}

/** drizzle's default ledger table. */
export const MIGRATION_LEDGER = '__drizzle_migrations'

/** `20261201181034_baseline` → the folder's UTC timestamp in milliseconds. */
export function folderMillis(name: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(name)
  if (!m) throw new Error(`migration folder '${name}' does not start with a timestamp`)
  const [, y, mo, d, h, mi, s] = m
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))
}

/**
 * Apply every migration the ledger does not name yet, in name order. drizzle filters by name
 * and applies in array order, so the input is sorted here rather than trusted.
 */
export function applyDaemonMigrations(
  orm: SQLiteBunDatabase,
  migrations: readonly DaemonMigration[],
): void {
  const ordered = [...migrations].sort((a, b) => a.name.localeCompare(b.name))
  migrate(
    orm,
    ordered.map((m) => ({ name: m.name, sql: m.sql, timestamp: folderMillis(m.name) })),
  )
}
