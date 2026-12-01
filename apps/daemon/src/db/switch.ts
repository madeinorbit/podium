/**
 * The switch for the daemon database (POD-7685): environment variable `PODIUM_DAEMON_DB`.
 *
 * Unset or `0`: the daemon opens nothing and creates no file. `1`: the daemon opens its database
 * during start-up, and a failure to open stops the daemon. Off by default until POD-7690 turns it
 * on; no feature uses the database yet.
 */
import type { InstanceGuardHandle } from '@podium/runtime/instance-guard'
import type { DaemonDatabase } from './connection'
import { type OpenDaemonDatabaseOptions, openDaemonDatabase } from './open'

export const DAEMON_DATABASE_SWITCH = 'PODIUM_DAEMON_DB'

/**
 * Whether the switch is on. Any value other than unset, `0` or `1` is refused rather than
 * guessed at: a typo must not decide whether the daemon keeps its state in a database.
 */
export function daemonDatabaseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[DAEMON_DATABASE_SWITCH]
  if (value === undefined || value === '' || value === '0') return false
  if (value === '1') return true
  throw new Error(`${DAEMON_DATABASE_SWITCH} must be 0 or 1; it is '${value}'`)
}

/**
 * Start-up's one call: open the database when the switch is on, return `undefined` (and touch
 * nothing on disk) when it is off. Throws when the switch is on and the open fails.
 */
export function openDaemonDatabaseAtStart(opts: {
  readonly dir: string
  readonly guard: Pick<InstanceGuardHandle, 'path'> | undefined
  readonly env?: NodeJS.ProcessEnv
  /** The running daemon's version, for the refusal of a newer database. */
  readonly daemonVersion?: string
  readonly beforeMigrate?: OpenDaemonDatabaseOptions['beforeMigrate']
}): DaemonDatabase | undefined {
  if (!daemonDatabaseEnabled(opts.env)) return undefined
  return openDaemonDatabase({
    dir: opts.dir,
    guard: opts.guard,
    ...(opts.daemonVersion !== undefined ? { daemonVersion: opts.daemonVersion } : {}),
    ...(opts.beforeMigrate ? { beforeMigrate: opts.beforeMigrate } : {}),
  })
}
