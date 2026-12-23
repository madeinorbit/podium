/**
 * Start-up's one call to open the daemon database (POD-7685).
 *
 * The database is always on: since POD-7687 the reports that wait for the server's confirmation
 * live in it, so a daemon without it cannot keep its promise to deliver them. The switch it had
 * before (`PODIUM_DAEMON_DB`) is gone. A failure to open stops the daemon.
 */
import { join } from 'node:path'
import { createLogger } from '@podium/logger'
import { stateDir } from '@podium/runtime/config'
import type { InstanceGuardHandle } from '@podium/runtime/instance-guard'
import { beginMachineUpdateMigrations, migratingUpdate } from '@podium/runtime/machine-update'
import type { DaemonDatabase } from './connection'
import {
  type BeforeDaemonMigration,
  type OpenDaemonDatabaseOptions,
  openDaemonDatabase,
} from './open'
import { snapshotDaemonDatabase } from './snapshot'

const log = createLogger('daemon:db')

/**
 * Open the database for a starting daemon. Throws when the open fails.
 *
 * `beforeMigrate` defaults to the snapshot (POD-7690): a start with pending migrations copies the
 * database first, and applies nothing when it cannot. Tests pass their own.
 *
 * THE UPDATE'S RECEIPT (POD-9188). Once a migration is applied, the daemon the update replaced
 * cannot open this database, so putting that daemon back would leave the machine without one. The
 * supervisor asks the receipt before a rollback; the intent is written before the first
 * statement, and nothing is applied when it cannot be.
 */
export function openDaemonDatabaseAtStart(opts: {
  readonly dir: string
  readonly guard: Pick<InstanceGuardHandle, 'path'> | undefined
  /** The running daemon's version, for the refusal of a newer database. */
  readonly daemonVersion?: string
  readonly beforeMigrate?: OpenDaemonDatabaseOptions['beforeMigrate']
  /** Tests only: runs between the migrations' commit and the receipt. */
  readonly onMigrated?: OpenDaemonDatabaseOptions['onMigrated']
  /** Tests only: the chain to apply instead of the bundled one. */
  readonly migrations?: OpenDaemonDatabaseOptions['migrations']
}): DaemonDatabase {
  const beforeMigrate =
    opts.beforeMigrate ?? ((migration: BeforeDaemonMigration) => snapshotDaemonDatabase(migration))
  let recordApplied: ((applied: string[]) => void) | undefined
  return openDaemonDatabase({
    dir: opts.dir,
    guard: opts.guard,
    ...(opts.daemonVersion !== undefined ? { daemonVersion: opts.daemonVersion } : {}),
    ...(opts.migrations ? { migrations: opts.migrations } : {}),
    beforeMigrate: (migration) => {
      // Returned, not dropped: the open refuses a hook that turns out to be asynchronous.
      const result: unknown = beforeMigrate(migration)
      if (typeof (result as { then?: unknown } | undefined)?.then === 'function')
        return result as undefined
      const update = migratingUpdate(join(stateDir(), 'runtime'))
      if (update)
        recordApplied = beginMachineUpdateMigrations(
          update.runtimeDir,
          update.grantId,
          migration.path,
          [...migration.pending],
        )
    },
    onMigrated: (applied) => {
      opts.onMigrated?.(applied)
      try {
        recordApplied?.([...applied])
      } catch (error) {
        // The intent on disk still names this database, and its ledger answers for it.
        log.warn('could not complete the update receipt for the daemon database', { err: error })
      }
    },
  })
}
