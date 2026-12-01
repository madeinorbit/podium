/**
 * The switch for the daemon database (POD-7685): environment variable `PODIUM_DAEMON_DB`.
 *
 * ON BY DEFAULT since POD-7690, which made a machine holding a daemon database as safe to update
 * as one holding the server's: the update check reads its ledger, and a start that migrates takes
 * a snapshot first ({@link snapshotDaemonDatabase}). Unset or `1`: the daemon opens its database
 * during start-up, and a failure to open stops the daemon. `0`: the daemon opens nothing and
 * creates no file. POD-7687 removes the switch when the first store moves in.
 */
import type { InstanceGuardHandle } from '@podium/runtime/instance-guard'
import type { DaemonDatabase } from './connection'
import { type OpenDaemonDatabaseOptions, openDaemonDatabase } from './open'
import { snapshotDaemonDatabase } from './snapshot'

export const DAEMON_DATABASE_SWITCH = 'PODIUM_DAEMON_DB'

/**
 * Whether the switch is on. Any value other than unset, `0` or `1` is refused rather than
 * guessed at: a typo must not decide whether the daemon keeps its state in a database.
 */
export function daemonDatabaseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[DAEMON_DATABASE_SWITCH]
  if (value === '0') return false
  if (value === undefined || value === '' || value === '1') return true
  throw new Error(`${DAEMON_DATABASE_SWITCH} must be 0 or 1; it is '${value}'`)
}

/**
 * Start-up's one call: open the database when the switch is on, return `undefined` (and touch
 * nothing on disk) when it is off. Throws when the switch is on and the open fails.
 *
 * `beforeMigrate` defaults to the snapshot (POD-7690): a start with pending migrations copies the
 * database first, and applies nothing when it cannot. Tests pass their own.
 */
export function openDaemonDatabaseAtStart(opts: {
  readonly dir: string
  readonly guard: Pick<InstanceGuardHandle, 'path'> | undefined
  readonly env?: NodeJS.ProcessEnv
  /** The running daemon's version, for the refusal of a newer database. */
  readonly daemonVersion?: string
  readonly beforeMigrate?: OpenDaemonDatabaseOptions['beforeMigrate']
  /** Tests only: the chain to apply instead of the bundled one. */
  readonly migrations?: OpenDaemonDatabaseOptions['migrations']
}): DaemonDatabase | undefined {
  if (!daemonDatabaseEnabled(opts.env)) return undefined
  return openDaemonDatabase({
    dir: opts.dir,
    guard: opts.guard,
    ...(opts.daemonVersion !== undefined ? { daemonVersion: opts.daemonVersion } : {}),
    ...(opts.migrations ? { migrations: opts.migrations } : {}),
    beforeMigrate: opts.beforeMigrate ?? ((migration) => void snapshotDaemonDatabase(migration)),
  })
}
