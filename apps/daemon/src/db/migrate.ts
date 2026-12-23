/**
 * THE DAEMON DATABASE'S UPGRADE CHAIN (POD-7685, POD-7691; POD-7667 design §6 points 1, 2).
 *
 * drizzle-kit authors the chain from `schema.ts` (`bun run migration:new --daemon <name>`);
 * `scripts/build-drizzle-manifest.ts` inlines it into `drizzle-manifest.generated.ts`, because
 * the compiled daemon carries no `drizzle/` folder. drizzle-orm's own bun:sqlite migrator
 * applies what is pending, all of it in one transaction, and records each migration by name in
 * its default `__drizzle_migrations` ledger, so a migration never runs twice.
 *
 * What this module adds around drizzle is what the server's runner
 * (`apps/server/src/migrations/index.ts`) learned to add, with the same rules and the same
 * shared functions (`@podium/runtime/migration-ledger`):
 *
 * - THE DOWNGRADE REFUSAL. A ledger entry this build does not define means the database was
 *   written by a newer daemon. {@link planDaemonMigrations} refuses before anything is applied;
 *   names are compared through the shared alias map (`canonicalMigrationName`).
 * - THE OUT-OF-ORDER RULE, the server's: a pending migration that sorts before the newest
 *   applied one is named in a warning and then applied, in name order. Refusing would strand
 *   every honest merge of two branches whose timestamps interleave. The hazard that rule
 *   carries on the server (a late table rebuild dropping a column, POD-1621) is kept out of
 *   this chain by `audit:expand-only`, which admits no table rebuild here.
 * - THE PLAN BEFORE THE WORK. The caller learns which migrations are pending before any is
 *   applied, so it can take a snapshot first (`beforeMigrate`, POD-7690).
 */
import {
  canonicalMigrationName,
  folderMillis,
  knownMigrationNames,
  MIGRATION_NAME_ALIASES,
  outOfOrderPending,
  unknownAppliedMigrations,
} from '@podium/runtime/migration-ledger'
import type { SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'

export { MIGRATION_LEDGER } from '@podium/runtime/migration-ledger'

/** One migration, bundled in memory: the folder name and its full `migration.sql`. */
export interface DaemonMigration {
  readonly name: string
  readonly sql: string
}

/** What opening the database will do to its schema, decided before it does any of it. */
export interface DaemonMigrationPlan {
  /** The ledger's entries, in ledger order. */
  readonly applied: readonly string[]
  /** The migrations this open will apply, in name order. Empty on a plain restart. */
  readonly pending: readonly DaemonMigration[]
  /** The pending migrations that sort before the newest applied one. */
  readonly outOfOrder: readonly string[]
}

/** The database was written by a newer daemon: its ledger names a migration this build lacks. */
export class NewerDaemonDatabaseError extends Error {
  constructor(
    /** The first ledger entry this build does not define, in ledger order. */
    readonly migration: string,
    /** The running daemon's version. */
    readonly daemonVersion: string,
  ) {
    super(
      `it has applied migration '${migration}', which daemon ${daemonVersion} does not define: ` +
        `a newer daemon wrote it. Install that newer daemon again (or a later one); a daemon ` +
        `cannot go back to an older version on the same database. The database was not changed.`,
    )
    this.name = 'NewerDaemonDatabaseError'
  }
}

/** Whether a failed start means this: only a newer daemon can open the database (POD-9188). */
export function isNewerDaemonDatabase(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause)
    if (cause instanceof NewerDaemonDatabaseError) return true
  return false
}

/**
 * Decide what to apply. Throws {@link NewerDaemonDatabaseError} when the ledger holds a
 * migration `migrations` does not define; touches nothing either way.
 */
export function planDaemonMigrations(
  applied: readonly string[],
  migrations: readonly DaemonMigration[],
  daemonVersion: string,
): DaemonMigrationPlan {
  const known = knownMigrationNames(
    migrations.map((m) => m.name),
    MIGRATION_NAME_ALIASES,
  )
  const [unknown] = unknownAppliedMigrations(applied, known)
  if (unknown !== undefined) throw new NewerDaemonDatabaseError(unknown, daemonVersion)
  const done = new Set(applied.map(canonicalMigrationName))
  const pending = [...migrations]
    .sort((a, b) => a.name.localeCompare(b.name))
    .filter((m) => !done.has(m.name))
  return {
    applied,
    pending,
    outOfOrder: outOfOrderPending(
      applied,
      pending.map((m) => m.name),
    ),
  }
}

/**
 * Apply `pending` in the order given (the plan's: name order) in one transaction, and record
 * each in the ledger. drizzle filters by name and applies in array order; it is handed only
 * the pending set, as the server's runner does, so an alias in the ledger can never make it
 * replay a migration under its canonical name.
 */
export function applyDaemonMigrations(
  orm: SQLiteBunDatabase,
  pending: readonly DaemonMigration[],
): void {
  if (pending.length === 0) return
  migrate(
    orm,
    pending.map((m) => ({ name: m.name, sql: m.sql, timestamp: folderMillis(m.name) })),
  )
}
