/**
 * THE DAEMON'S OWN DATABASE (POD-7685; POD-7667 design §5–6; ADR 15 D4).
 *
 * One SQLite file per instance, `<runtimeDir>/daemon.db`, written by the daemon process only.
 * It exists so that two writes that belong together are made together and survive a crash,
 * which the hand-written file stores cannot give cheaply.
 *
 * THE API IS SYNCHRONOUS on purpose. Two stores that later tasks move here are synchronous by
 * design (`queue-drain-outbox.ts`, `session/journal.ts`): an acknowledgement must be durable
 * before the next frame is handled, and an `await` between "decide" and "write" is where a
 * second writer slips in. bun:sqlite is synchronous, so nothing is lost.
 *
 * ONE WRITER. The daemon's state-root guard (`acquireStateRootLock`) already admits one daemon
 * per instance; {@link openDaemonDatabase} refuses to run unless this process holds it. SQLite's
 * exclusive locking mode is NOT used: a read-only reader in another process (POD-7691) must be
 * able to read while the daemon runs, which write-ahead logging allows.
 *
 * Everything that touches SQL or drizzle for the daemon's own state lives in this folder, and
 * `scripts/audit-daemon-db.ts` keeps it that way.
 */
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { holdsInstanceGuard, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import { bunSqliteClient, openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import {
  type DaemonConnection,
  type DaemonDatabase,
  forgetConnection,
  registerConnection,
} from './connection'
import { DAEMON_MIGRATIONS } from './drizzle-manifest.generated'
import { ensureDatabaseIdentity } from './meta'
import { applyDaemonMigrations } from './migrate'

/** The database file's name inside the directory handed to {@link openDaemonDatabase}. */
export const DAEMON_DATABASE_FILE = 'daemon.db'

/** The file {@link openDaemonDatabase} opens for `dir`. */
export function daemonDatabasePath(dir: string): string {
  return join(dir, DAEMON_DATABASE_FILE)
}

/**
 * The connection settings, applied on every open. The server's store
 * (`configureStoreConnection` in `apps/server/src/migrations/store-lifecycle.ts`) sets the same
 * three it names; the differences are written next to each line.
 *
 * - `busy_timeout = 5000` first, so the switch to WAL below waits for a reader instead of
 *   failing. The server sets it after WAL.
 * - `journal_mode = WAL`: a reader in another process never blocks the writer, nor the reverse.
 * - `synchronous = FULL`: a commit is on disk before it returns, also against power loss. The
 *   server leaves this at SQLite's compiled default (FULL in the bun:sqlite it ships today);
 *   the daemon names it so a different build cannot weaken it silently. The daemon writes
 *   little, and a lost acknowledgement costs more than an fsync.
 * - `foreign_keys = ON`: for the feature tables that come later. Unlike the server, migrations
 *   run with it on: the chain has no table rebuild yet that would need it off.
 */
const PRAGMAS: readonly string[] = [
  'PRAGMA busy_timeout = 5000',
  'PRAGMA journal_mode = WAL',
  'PRAGMA synchronous = FULL',
  'PRAGMA foreign_keys = ON',
]

/**
 * The `client` slot of drizzle's bun-sqlite config, named off drizzle's own signature: the
 * daemon's typecheck has no @types/bun, so `bun:sqlite`'s `Database` cannot be named here.
 */
type DrizzleBunClient = Extract<Parameters<typeof drizzle>[0], { client: unknown }>['client']

/** Opening failed. The message names the file and the cause. */
export class DaemonDatabaseOpenError extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(`the daemon database ${path} could not be opened: ${reason}`, { cause })
    this.name = 'DaemonDatabaseOpenError'
  }
}

/** A nested transaction threw, its caller caught it, and the outer transaction went on. */
export class DaemonTransactionAbortedError extends Error {
  constructor(cause: unknown) {
    super(
      'a nested transaction on the daemon database threw and its error was caught; the whole ' +
        'transaction was rolled back, because part of its work is gone',
      { cause },
    )
    this.name = 'DaemonTransactionAbortedError'
  }
}

export interface OpenDaemonDatabaseOptions {
  /** The daemon's runtime directory (`instance.runtimeDir`). */
  readonly dir: string
  /**
   * The daemon's state-root guard (`DaemonInstanceBootstrap.stateRootGuard`). The open is
   * refused unless this process holds it.
   */
  readonly guard: Pick<InstanceGuardHandle, 'path'> | undefined
  /** Tests only: the time written into `created_at`. */
  readonly now?: () => number
}

/**
 * Open (creating if needed) `<dir>/daemon.db`, apply the bundled migrations, and on the first
 * open write `created_at` and `database_id`. Throws {@link DaemonDatabaseOpenError} on any
 * failure, after closing whatever it opened.
 */
export function openDaemonDatabase(opts: OpenDaemonDatabaseOptions): DaemonDatabase {
  const path = daemonDatabasePath(opts.dir)
  if (!opts.guard || !holdsInstanceGuard(opts.guard)) {
    throw new DaemonDatabaseOpenError(
      path,
      new Error(
        "this process does not hold the daemon's instance guard; only the daemon may open " +
          'its database for writing',
      ),
    )
  }
  let sql: SqlDatabase | undefined
  try {
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 })
    createPrivateFile(path)
    sql = openDatabase(path)
    for (const pragma of PRAGMAS) sql.exec(pragma)
    const mode = sql.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
    if (mode?.journal_mode?.toLowerCase() !== 'wal') {
      throw new Error(
        `write-ahead logging could not be enabled (journal_mode ${mode?.journal_mode})`,
      )
    }
    const client = bunSqliteClient(sql)
    if (!client) throw new Error('the bun:sqlite handle behind the connection is missing')
    const orm = drizzle({ client: client as unknown as DrizzleBunClient })
    applyDaemonMigrations(orm, DAEMON_MIGRATIONS)
    const handle = createHandle(path, { sql, orm })
    ensureDatabaseIdentity(handle, (opts.now ?? Date.now)())
    return handle
  } catch (error) {
    try {
      sql?.close()
    } catch {
      // The open already failed; that error is the one to report.
    }
    if (error instanceof DaemonDatabaseOpenError) throw error
    throw new DaemonDatabaseOpenError(path, error)
  }
}

/**
 * Create the file with mode 0600 before SQLite opens it: SQLite would create it with the
 * process umask, and gives its `-wal` and `-shm` files the database file's mode. An existing
 * file is narrowed to 0600 as well.
 */
function createPrivateFile(path: string): void {
  try {
    closeSync(openSync(path, 'wx', 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  chmodSync(path, 0o600)
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function createHandle(path: string, connection: DaemonConnection): DaemonDatabase {
  const { sql } = connection
  let depth = 0
  /** The first error a nested call threw inside the current outermost transaction. */
  let nestedFailure: { error: unknown } | undefined
  let closed = false

  const runNested = <T>(fn: () => T): T => {
    depth += 1
    try {
      const result = fn()
      if (isThenable(result)) throw asyncTransactionError()
      return result
    } catch (error) {
      nestedFailure ??= { error }
      throw error
    } finally {
      depth -= 1
    }
  }

  const handle: DaemonDatabase = {
    path,
    transaction<T>(fn: () => T): T {
      if (closed) throw new Error(`the daemon database ${path} is closed`)
      if (depth > 0) return runNested(fn)
      sql.exec('BEGIN IMMEDIATE')
      depth = 1
      nestedFailure = undefined
      let result: T
      try {
        result = fn()
        if (isThenable(result)) throw asyncTransactionError()
        // `fn` may have set it through a nested call; the compiler cannot see that.
        const failure = nestedFailure as { error: unknown } | undefined
        if (failure) throw new DaemonTransactionAbortedError(failure.error)
        sql.exec('COMMIT')
      } catch (error) {
        rollback(sql)
        throw error
      } finally {
        depth = 0
        nestedFailure = undefined
      }
      return result
    },
    close(): void {
      if (closed) return
      if (depth > 0)
        throw new Error(`the daemon database ${path} cannot close inside a transaction`)
      closed = true
      forgetConnection(handle)
      try {
        sql.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } finally {
        sql.close()
      }
    },
  }
  registerConnection(handle, connection)
  return handle
}

function asyncTransactionError(): Error {
  return new Error(
    'a daemon database transaction must be synchronous: its function returned a promise, so ' +
      'the transaction was rolled back',
  )
}

/** Roll back if a transaction is still open. A failed COMMIT may already have ended it. */
function rollback(sql: SqlDatabase): void {
  try {
    sql.exec('ROLLBACK')
  } catch {
    // No transaction was open any more; nothing to undo.
  }
}
