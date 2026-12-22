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
import { createLogger } from '@podium/logger'
import { holdsInstanceGuard, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import { appliedMigrationNames, daemonDatabasePath } from '@podium/runtime/migration-ledger'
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
import { applyDaemonMigrations, type DaemonMigration, planDaemonMigrations } from './migrate'

/**
 * The file's name and its path are worked out in `@podium/runtime/migration-ledger`, the one
 * place a program outside the daemon (the update check, POD-7690) reads them from as well.
 */
export { DAEMON_DATABASE_FILE, daemonDatabasePath } from '@podium/runtime/migration-ledger'

const log = createLogger('daemon:db')

/**
 * Above this, applying the pending migrations logs a warning. Sessions keep running while the
 * daemon is down, but nothing reaches them or reports for them, so a slow migration is a
 * product problem and not only a log line (POD-7667 design §6).
 */
export const SLOW_MIGRATION_MS = 2_000

/**
 * The connection settings, applied on every open. The server's store
 * (`configureStoreConnection` in `apps/server/src/migrations/store-lifecycle.ts`) sets the same
 * three it names; the differences are written next to each line.
 *
 * - `busy_timeout = 5000` first ({@link BUSY_TIMEOUT}, before the ledger is read), so the
 *   switch to WAL below waits for a reader instead of failing. The server sets it after WAL.
 * - `journal_mode = WAL`: a reader in another process never blocks the writer, nor the reverse.
 * - `synchronous = FULL`: a commit is on disk before it returns, also against power loss. The
 *   server leaves this at SQLite's compiled default (FULL in the bun:sqlite it ships today);
 *   the daemon names it so a different build cannot weaken it silently. The daemon writes
 *   little, and a lost acknowledgement costs more than an fsync.
 * - `foreign_keys = ON`: for the feature tables that come later. Unlike the server, migrations
 *   run with it on: the chain has no table rebuild yet that would need it off.
 */
const PRAGMAS: readonly string[] = [
  'PRAGMA journal_mode = WAL',
  'PRAGMA synchronous = FULL',
  'PRAGMA foreign_keys = ON',
]

const BUSY_TIMEOUT = 'PRAGMA busy_timeout = 5000'

/** One commit that does not wait for the disk, then back to {@link PRAGMAS}' FULL. */
const RELAXED_COMMIT = 'PRAGMA synchronous = NORMAL'
const DURABLE_COMMIT = 'PRAGMA synchronous = FULL'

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

/** What {@link OpenDaemonDatabaseOptions.beforeMigrate} is told. */
export interface BeforeDaemonMigration {
  /** The database file. */
  readonly path: string
  /** The migrations about to be applied, in the order they will be. Never empty. */
  readonly pending: readonly string[]
  /** The ledger's entries before them; empty for a database being created. */
  readonly applied: readonly string[]
  /**
   * Fold the write-ahead log into the file on the open connection
   * (`PRAGMA wal_checkpoint(TRUNCATE)`), so a copy of the file alone is the whole database.
   * True when a reader kept part of the log from being folded in (the copy then needs the log
   * as well).
   */
  readonly checkpoint: () => boolean
}

export interface OpenDaemonDatabaseOptions {
  /** The daemon's runtime directory (`instance.runtimeDir`). */
  readonly dir: string
  /**
   * The daemon's state-root guard (`DaemonInstanceBootstrap.stateRootGuard`). The open is
   * refused unless this process holds it.
   */
  readonly guard: Pick<InstanceGuardHandle, 'path'> | undefined
  /**
   * The running daemon's version, named when the database turns out to be newer than this
   * build. Defaults to `PODIUM_APP_VERSION`, else `dev`.
   */
  readonly daemonVersion?: string
  /**
   * Called once migrations are known to be pending and before any is applied (POD-7690 takes
   * its snapshot here). Not called when nothing is pending. Synchronous, like the open; if it
   * throws (or returns a promise), nothing is applied and the open fails with its error.
   */
  readonly beforeMigrate?: (migration: BeforeDaemonMigration) => void
  /**
   * Called directly after the pending migrations are committed, with their names. Not called
   * when nothing was pending. It may fail the open; the migrations stay applied either way.
   */
  readonly onMigrated?: (applied: readonly string[]) => void
  /** Tests only: the time written into `created_at`. */
  readonly now?: () => number
  /** Tests only: the chain to apply instead of the bundled one. */
  readonly migrations?: readonly DaemonMigration[]
  /** Tests only: the clock the migration time is measured with, in milliseconds. */
  readonly clock?: () => number
}

/**
 * Open (creating if needed) `<dir>/daemon.db`, apply the pending migrations, and on the first
 * open write `created_at` and `database_id`. Throws {@link DaemonDatabaseOpenError} on any
 * failure, after closing whatever it opened.
 *
 * In order: the ledger is read and the plan made before anything is written, so a database
 * written by a newer daemon is refused unchanged (the error's cause is a
 * `NewerDaemonDatabaseError`); then the connection settings; then, only when something is
 * pending, `beforeMigrate` and the migrations, in one transaction, timed. One log line says
 * what was applied and how long it took; a second warns when that was over
 * {@link SLOW_MIGRATION_MS}.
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
    sql.exec(BUSY_TIMEOUT)
    // Read-only up to here: a newer database must be refused exactly as it was found.
    const plan = planDaemonMigrations(
      appliedMigrationNames(sql),
      opts.migrations ?? DAEMON_MIGRATIONS,
      opts.daemonVersion ?? process.env.PODIUM_APP_VERSION ?? 'dev',
    )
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
    const pending = plan.pending.map((m) => m.name)
    if (plan.outOfOrder.length > 0) {
      log.warn(
        'daemon database: these pending migrations sort before one already applied; they are ' +
          'applied now, in name order. A migration written on a branch that landed late can ' +
          'miss what the other branch added: check the tables they change.',
        { path, migrations: plan.outOfOrder },
      )
    }
    if (pending.length > 0 && opts.beforeMigrate) {
      const result: unknown = opts.beforeMigrate({
        path,
        pending,
        applied: plan.applied,
        checkpoint: () => {
          const row = sql?.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
            | { busy?: number }
            | undefined
          return (row?.busy ?? 0) !== 0
        },
      })
      if (isThenable(result)) {
        throw new Error(
          'beforeMigrate must be synchronous: it returned a promise, so no migration was applied',
        )
      }
    }
    const clock = opts.clock ?? (() => performance.now())
    const started = clock()
    applyDaemonMigrations(orm, plan.pending)
    const ms = Math.round(clock() - started)
    if (pending.length > 0) opts.onMigrated?.(pending)
    log.info('daemon database migrations', { path, applied: pending, ms })
    if (ms > SLOW_MIGRATION_MS) {
      log.warn(
        'daemon database migrations were slow: the daemon was not serving its sessions meanwhile',
        { path, applied: pending, ms, limitMs: SLOW_MIGRATION_MS },
      )
    }
    const handle = createHandle(path, sql, orm)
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
 * file is narrowed to 0600 as well (its mode only; a refused database keeps its content).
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

function createHandle(
  path: string,
  sql: SqlDatabase,
  orm: DaemonConnection['orm'],
): DaemonDatabase {
  let depth = 0
  /** The first error a nested call threw inside the current outermost transaction. */
  let nestedFailure: { error: unknown } | undefined
  /** What runs once the current outermost transaction commits. */
  let onCommit: (() => void)[] = []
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
      onCommit = []
      let result: T
      let committed: (() => void)[]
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
        committed = onCommit
        onCommit = []
      }
      for (const fn of committed) fn()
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
  registerConnection(handle, {
    sql,
    orm,
    afterCommit(fn) {
      if (depth > 0) onCommit.push(fn)
      else fn()
    },
    relaxedTransaction<T>(fn: () => T): T {
      // SQLite refuses to change `synchronous` inside a transaction; the outer one decides.
      if (depth > 0) return handle.transaction(fn)
      sql.exec(RELAXED_COMMIT)
      try {
        return handle.transaction(fn)
      } finally {
        sql.exec(DURABLE_COMMIT)
      }
    },
  })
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
