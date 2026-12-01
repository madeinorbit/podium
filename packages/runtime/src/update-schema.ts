import { isProvablyNewer } from '@podium/protocol'
import { canonicalMigrationName } from './migration-ledger'

/**
 * Which database a schema refusal is about. Every machine with a daemon holds the DAEMON'S
 * database (`runtime/daemon.db`, POD-7685); a machine that runs a server also holds the
 * SERVER'S (`podium.db`). The two have separate migration chains, and a target declares each
 * one separately: `schema.migrations` for the server's, `schema.daemonMigrations` for the
 * daemon's (POD-7690).
 */
export type SchemaDatabase = 'server' | 'daemon'

/** What a target declares it can open, for both databases. */
export interface DeclaredSchema {
  readonly migrations?: readonly string[]
  readonly daemonMigrations?: readonly string[]
}

/**
 * Did this target carry migrations this machine has not applied?
 *
 * Undefined is intentionally a real answer: an undeclared target has not
 * proved the fact needed for rollback, so the parent must keep refusing. No
 * local ledger means this is a daemon-only machine with no database to migrate,
 * which is the one case where `false` is proven without comparing names.
 *
 * THE DAEMON'S DATABASE (POD-7690), when `daemon` is given: a new daemon migration makes
 * rollback just as unsafe, because the older daemon refuses a database a newer one migrated.
 * `daemon.applied` undefined means this machine has no daemon database, which proves `false`
 * for that half; a target that does not declare `daemonMigrations` leaves it unknown. The two
 * halves combine as "true if either is, else unknown if either is, else false".
 */
export function releaseCarriesNewMigrations(
  target: { schema?: DeclaredSchema },
  applied: readonly string[] | undefined,
  daemon?: { readonly applied: readonly string[] | undefined },
): boolean | undefined {
  const server = carriesNew(target.schema?.migrations, applied, true)
  if (daemon === undefined) return server
  const own = carriesNew(target.schema?.daemonMigrations, daemon.applied, false)
  if (server === true || own === true) return true
  if (server === undefined || own === undefined) return undefined
  return false
}

/**
 * One chain's answer. `undeclaredFirst` keeps the server half's original order: its target
 * declaration is consulted before its ledger, so an undeclared target is unknown even on a
 * machine without a server database. The daemon half asks the ledger first: a machine with no
 * daemon database has nothing an older daemon could refuse, whatever the target says.
 */
function carriesNew(
  defines: readonly string[] | undefined,
  applied: readonly string[] | undefined,
  undeclaredFirst: boolean,
): boolean | undefined {
  if (undeclaredFirst && defines === undefined) return undefined
  if (applied === undefined) return false
  if (defines === undefined) return undefined
  const have = new Set(applied.map(canonicalMigrationName))
  return defines.some((name) => !have.has(canonicalMigrationName(name)))
}

const SCHEMA_ADVANCED = 'schema-advanced'
const SCHEMA_UNKNOWN = 'schema-unknown'
const SCHEMA_UNREADABLE = 'schema-unreadable'

/**
 * Refuse a target that cannot be proven able to open this machine's database.
 * Forward semver moves are safe without a declaration because releases are
 * expand-only; backwards or unordered moves must declare every applied migration.
 *
 * `database` names which one (default the server's, whose sentences are unchanged). The
 * daemon's database follows the same three rules with sentences that name it, so an operator
 * reading a refusal knows which file and which restore it is about (POD-7690).
 */
export function refuseSchemaRegression(input: {
  applied: readonly string[] | undefined
  targetDefines: readonly string[] | undefined
  currentVersion: string
  targetVersion: string
  database?: SchemaDatabase
}): string | undefined {
  const { applied, targetDefines, currentVersion, targetVersion } = input
  if (applied === undefined || applied.length === 0) return undefined
  const daemon = input.database === 'daemon'

  const staysPut =
    `Nothing was fetched and nothing was swapped; this machine stays on ${currentVersion}, ` +
    `which is the version that works here.`

  if (targetDefines === undefined) {
    if (isProvablyNewer(targetVersion, currentVersion)) return undefined
    if (daemon) {
      return (
        `cannot converge: ${SCHEMA_UNKNOWN} — ${targetVersion} does not declare which daemon ` +
        `database migrations it can open, it is not a version this machine can prove is newer ` +
        `than the ${currentVersion} it runs, and this machine's daemon database has ` +
        `${applied.length} applied, so nothing here can tell whether that build's daemon would ` +
        `start against it. ${staysPut} An update that moves FORWARD needs no declaration and is ` +
        `not affected by this; going back to a build published before releases declared the ` +
        `daemon database's migrations is what cannot be proven safe.`
      )
    }
    return (
      `cannot converge: ${SCHEMA_UNKNOWN} — ${targetVersion} does not declare which schema ` +
      `migrations it can open, it is not a version this machine can prove is newer than the ` +
      `${currentVersion} it runs, and this machine's database has ${applied.length} applied, so ` +
      `nothing here can tell whether that build would start against it. ${staysPut} An update ` +
      `that moves FORWARD needs no declaration and is not affected by this; going back to a ` +
      `build published before this check existed is what cannot be proven safe.`
    )
  }

  const defined = new Set(targetDefines.map(canonicalMigrationName))
  const missing = applied.filter((name) => !defined.has(canonicalMigrationName(name))).sort()
  if (missing.length === 0) return undefined

  const [first] = missing
  const alsoOthers = missing.length > 1 ? ` (and ${missing.length - 1} more)` : ''
  if (daemon) {
    return (
      `cannot converge: ${SCHEMA_ADVANCED} — this machine's daemon database has applied ` +
      `migration '${first}'${alsoOthers}, which ${targetVersion} does not define, so that ` +
      `build's daemon would refuse to open its database and the daemon would not come back. ` +
      `${staysPut} Going back across a daemon database migration needs the daemon database ` +
      `restored by hand from the snapshot taken before that migration ` +
      `(docs/data-and-upgrades.md, "Restoring a daemon database snapshot").`
    )
  }
  return (
    `cannot converge: ${SCHEMA_ADVANCED} — this machine's database has applied migration ` +
    `'${first}'${alsoOthers}, which ${targetVersion} does not define, so that build would ` +
    `refuse to open the database and the server would not come back. ${staysPut} Going back ` +
    `across a migration is not something Podium can do for you — it needs a database restore ` +
    `by hand (docs/data-and-upgrades.md), because restoring silently would discard every ` +
    `write made since the schema advanced.`
  )
}

/**
 * Bind the pure refusal to a fresh read of this instance's migration ledgers.
 *
 * The server's database is asked first, exactly as before. With `readDaemonApplied`, the
 * daemon's database is asked next under the same three rules (POD-7690); a machine with no
 * daemon database (`undefined`) is not checked for one. Every call site passes it; it is
 * optional only so a caller that has no daemon (a test of the server half) can leave it out.
 */
export function createSchemaGate(deps: {
  readApplied: () => readonly string[] | undefined
  readDaemonApplied?: () => readonly string[] | undefined
  currentVersion: string
}): (target: { version: string; schema?: DeclaredSchema }) => string | undefined {
  return (target) => {
    const server = gateOne(deps.readApplied, 'server', target, deps.currentVersion)
    if (server !== undefined || deps.readDaemonApplied === undefined) return server
    return gateOne(deps.readDaemonApplied, 'daemon', target, deps.currentVersion)
  }
}

function gateOne(
  read: () => readonly string[] | undefined,
  database: SchemaDatabase,
  target: { version: string; schema?: DeclaredSchema },
  currentVersion: string,
): string | undefined {
  let applied: readonly string[] | undefined
  try {
    applied = read()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const which =
      database === 'daemon' ? "this machine's daemon database" : "this machine's database"
    return (
      `cannot converge: ${SCHEMA_UNREADABLE} — ${which} could not be read ` +
      `(${detail}), so there is no way to tell whether ${target.version} could open it. ` +
      `Nothing was fetched and nothing was swapped; this machine stays on ` +
      `${currentVersion}.`
    )
  }
  return refuseSchemaRegression({
    applied,
    targetDefines:
      database === 'daemon' ? target.schema?.daemonMigrations : target.schema?.migrations,
    currentVersion,
    targetVersion: target.version,
    database,
  })
}
