/**
 * THE LEDGER GUARDS BOTH MIGRATION CHAINS SHARE.
 *
 * The SQLite runner (`./index.ts`) and the Postgres runner (`./pg/index.ts`) read
 * different ledgers on different engines, but they decide the same two questions the
 * same way, so the decisions live in one place, as pure functions of migration names:
 *
 * - the DOWNGRADE GUARD: a database that has applied a migration this build does not
 *   define is newer than the build, and the runner refuses to touch it;
 * - the OUT-OF-ORDER GUARD: a pending migration that sorts before the newest applied one
 *   is the signature of a second lineage arriving late.
 *
 * The functions themselves live in `@podium/runtime/migration-ledger` since POD-7691, because
 * the daemon's own database (`apps/daemon/src/db`) decides the same questions over its own
 * chain; this module re-exports them for the server's runners and keeps the one piece that is
 * the server's alone, the wording of its refusal.
 *
 * What each runner does with an out-of-order migration differs, and that is the
 * runner's call: SQLite warns and repairs (a late table rebuild can drop columns,
 * POD-1621), Postgres warns, and refuses only a migration marked as a rewrite
 * (`ALTER TABLE` does not rebuild, design 2.7).
 */

export {
  folderMillis,
  knownMigrationNames,
  outOfOrderPending,
  unknownAppliedMigrations,
} from '@podium/runtime/migration-ledger'

/** The refusal for a database that is newer than the build. */
export function newerDatabaseMessage(name: string): string {
  return (
    `database has applied migration '${name}', which this build does not define. ` +
    `The database is newer than this build — upgrade the Podium server ` +
    `(downgrades are not supported).`
  )
}
