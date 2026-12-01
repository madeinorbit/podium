/**
 * Start-up's one call to open the daemon database (POD-7685).
 *
 * The database is always on: since POD-7687 the reports that wait for the server's confirmation
 * live in it, so a daemon without it cannot keep its promise to deliver them. The switch it had
 * before (`PODIUM_DAEMON_DB`) is gone. A failure to open stops the daemon.
 */
import type { InstanceGuardHandle } from '@podium/runtime/instance-guard'
import type { DaemonDatabase } from './connection'
import { type OpenDaemonDatabaseOptions, openDaemonDatabase } from './open'
import { snapshotDaemonDatabase } from './snapshot'

/**
 * Open the database for a starting daemon. Throws when the open fails.
 *
 * `beforeMigrate` defaults to the snapshot (POD-7690): a start with pending migrations copies the
 * database first, and applies nothing when it cannot. Tests pass their own.
 */
export function openDaemonDatabaseAtStart(opts: {
  readonly dir: string
  readonly guard: Pick<InstanceGuardHandle, 'path'> | undefined
  /** The running daemon's version, for the refusal of a newer database. */
  readonly daemonVersion?: string
  readonly beforeMigrate?: OpenDaemonDatabaseOptions['beforeMigrate']
  /** Tests only: the chain to apply instead of the bundled one. */
  readonly migrations?: OpenDaemonDatabaseOptions['migrations']
}): DaemonDatabase {
  return openDaemonDatabase({
    dir: opts.dir,
    guard: opts.guard,
    ...(opts.daemonVersion !== undefined ? { daemonVersion: opts.daemonVersion } : {}),
    ...(opts.migrations ? { migrations: opts.migrations } : {}),
    beforeMigrate: opts.beforeMigrate ?? ((migration) => void snapshotDaemonDatabase(migration)),
  })
}
