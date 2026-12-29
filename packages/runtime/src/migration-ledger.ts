/**
 * WHAT THIS MACHINE'S DATABASE HAS ALREADY BEEN MIGRATED TO — readable by a
 * process that is not the server.
 *
 * The server's migrator (`apps/server/src/migrations`) owns the ledger and the
 * decision to apply; this module owns only the two facts everyone else needs to
 * ask about it, and it lives here rather than there because its other reader is
 * the DAEMON. Before a daemon converges the install its co-located server runs
 * from, it has to know whether the build it is about to swap in could open this
 * database at all (POD-2213): a build that cannot refuses to start, and the
 * thing that would put the newer build back is the server that will not start.
 *
 * Read-only and creating nothing: a machine with no database must come back as
 * "no database", never as "a fresh empty one I just made".
 *
 * THE DAEMON'S OWN DATABASE (POD-7685, POD-7691) is read the same way: `daemon.db` below the
 * instance's runtime directory, with its own chain but the same drizzle ledger. The update
 * check (POD-7690) asks it the same question before a daemon is replaced.
 *
 * THE PURE LEDGER DECISIONS every chain shares live here too (the server's SQLite and
 * Postgres runners and the daemon's): which ledger entries a build knows, which pending
 * migrations arrive out of order, and the timestamp drizzle records. They are functions of
 * migration names only, so one copy serves every engine.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from './config'
import { instanceRuntimeDir } from './instance'
import { openDatabase, type SqlDatabase } from './sqlite'

/** drizzle's own migrations ledger: the table the server's and the daemon's migrators write. */
export const MIGRATION_LEDGER = '__drizzle_migrations'

/**
 * Migration identities deployed locally before the same change was rebased
 * upstream under a different generated timestamp. THE ONE HOME for that map:
 * the server's downgrade guard and the daemon's convergence gate have to agree
 * about which ledger entries are the same migration, and two copies of this is
 * how they stop agreeing.
 */
export const MIGRATION_NAME_ALIASES: ReadonlyMap<string, string> = new Map([
  ['20260722210552_session-spawn-failure', '20260724134702_session-spawn-failure'],
])

/** The name a build would define for this ledger entry. */
export function canonicalMigrationName(name: string): string {
  return MIGRATION_NAME_ALIASES.get(name) ?? name
}

/**
 * The migration names an open database's ledger holds, in ledger order; `[]` when it has no
 * ledger. Reads only.
 */
export function appliedMigrationNames(db: SqlDatabase): string[] {
  const present = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(MIGRATION_LEDGER)
  if (present === undefined) return []
  const rows = db
    .prepare(`SELECT name FROM ${MIGRATION_LEDGER} WHERE name IS NOT NULL ORDER BY id`)
    .all() as { name: string }[]
  return rows.map((row) => row.name)
}

/**
 * The names a build recognises in a ledger: its own migrations, plus every alias
 * whose canonical migration the build carries. An alias without its canonical
 * migration stays unknown, so the downgrade guard remains strict for it.
 */
export function knownMigrationNames(
  migrationNames: Iterable<string>,
  aliases: ReadonlyMap<string, string> = new Map(),
): Set<string> {
  const known = new Set(migrationNames)
  for (const [alias, canonical] of aliases) {
    if (known.has(canonical)) known.add(alias)
  }
  return known
}

/**
 * THE DOWNGRADE GUARD. The applied names this build does not define, in ledger
 * order; empty when the build knows every one.
 */
export function unknownAppliedMigrations(
  appliedNames: Iterable<string>,
  known: ReadonlySet<string>,
): string[] {
  return [...appliedNames].filter((name) => !known.has(name))
}

/**
 * THE OUT-OF-ORDER GUARD [POD-1621]. Names every pending migration that sorts
 * BEFORE the highest already-applied name — the exact signature of a second
 * lineage arriving late.
 *
 * Out-of-order on its own is harmless: two branches generate timestamps
 * independently and merge, and most such migrations are additive. It becomes the
 * POD-1621 hazard when the late migration REBUILDS a table (SQLite's
 * create/copy/drop/rename pattern), because its column list was written without
 * knowledge of anything the other lineage added. The ledger cannot see the loss:
 * every migration ran exactly once.
 *
 * So the signature is worth surfacing on its own, before knowing whether damage
 * followed — it is cheap, it is exact, and a boot log naming it turns "auth has
 * been throwing for hours" into a five-minute diagnosis.
 */
export function outOfOrderPending(
  appliedNames: Iterable<string>,
  pendingNames: readonly string[],
): string[] {
  const highestApplied = [...appliedNames].sort((a, b) => a.localeCompare(b)).at(-1)
  if (highestApplied === undefined) return []
  return pendingNames.filter((name) => name.localeCompare(highestApplied) < 0)
}

/**
 * drizzle's `created_at`: the folder-name's 14-digit `YYYYMMDDHHMMSS` UTC prefix
 * as epoch millis, matching what drizzle's migrators record for the same
 * migration on either engine.
 */
export function folderMillis(name: string): number {
  const s = name.slice(0, 14)
  const millis = Date.UTC(
    Number(s.slice(0, 4)),
    Number(s.slice(4, 6)) - 1,
    Number(s.slice(6, 8)),
    Number(s.slice(8, 10)),
    Number(s.slice(10, 12)),
    Number(s.slice(12, 14)),
  )
  return Number.isNaN(millis) ? 0 : millis
}

/** `podium.db` below an instance state root — the file the server's store opens. */
export function instanceDatabasePath(dir: string = stateDir()): string {
  return join(dir, 'podium.db')
}

/**
 * The migration names this database has applied.
 *
 * `undefined` means THERE IS NO DATABASE HERE, which is a different answer from
 * "none applied" and callers act on the difference: a daemon on a machine that
 * owns no database has nothing a downgrade could strand (§13.3 of the update
 * design — "a daemon owns no database", so its rollback is always safe).
 *
 * A database with no ledger answers `[]`: nothing has been applied, so there is
 * nothing an older build could fail to understand.
 */
export function readAppliedMigrations(path: string = instanceDatabasePath()): string[] | undefined {
  return readLedger(path)
}

/** The daemon database's file name inside the daemon's runtime directory. */
export const DAEMON_DATABASE_FILE = 'daemon.db'

/**
 * THE DAEMON DATABASE'S PATH, worked out here only (POD-7691). The daemon opens this file
 * (`apps/daemon/src/db/open.ts`, handed its runtime directory) and every other program reads it
 * through {@link readDaemonAppliedMigrations}; both name the file through this function, so
 * they cannot disagree. `runtimeDir` defaults to this instance's (`PODIUM_INSTANCE`,
 * `PODIUM_STATE_DIR`): another instance on the same machine resolves its own file.
 */
export function daemonDatabasePath(runtimeDir: string = instanceRuntimeDir()): string {
  return join(runtimeDir, DAEMON_DATABASE_FILE)
}

/**
 * The migration names the daemon's database has applied, read-only, by a program that is not
 * the daemon (the update check, POD-7690). The same answers as {@link readAppliedMigrations}:
 * `undefined` when there is no daemon database (the switch was never on, or the daemon never
 * started), `[]` when it has no ledger. Creates nothing and takes no write lock, so it is safe
 * while the daemon runs.
 */
export function readDaemonAppliedMigrations(
  path: string = daemonDatabasePath(),
): string[] | undefined {
  return readLedger(path)
}

function readLedger(path: string): string[] | undefined {
  if (!existsSync(path)) return undefined
  const db = openDatabase(path, { readOnly: true })
  try {
    // Another process may hold the file for a moment, as after a machine's wake (POD-9323).
    // Without the wait this read answers "database is locked" and the update is refused.
    db.exec('PRAGMA busy_timeout = 5000')
    return appliedMigrationNames(db)
  } finally {
    db.close()
  }
}
