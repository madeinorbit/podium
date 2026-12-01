/**
 * The connection behind a {@link DaemonDatabase} handle (POD-7685). Code outside `db/` holds
 * only the handle; code inside `db/` reaches the SQL connection and the drizzle instance here.
 * `index.ts` does not export this module.
 */
import type { SqlDatabase } from '@podium/runtime/sqlite'
import type { SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite'

/** A handle on the open database. Code outside `db/` sees only this. */
export interface DaemonDatabase {
  /** The database file. */
  readonly path: string
  /**
   * Run `fn` in one transaction and return its result. Synchronous: `fn` must not return a
   * promise. A throw rolls back every write made since the outermost call began. A nested
   * call joins the outer transaction; if a nested call throws and the caller catches it, the
   * outer transaction still rolls back when it ends, because some of its writes are gone.
   */
  transaction<T>(fn: () => T): T
  /** Checkpoint the write-ahead log into the file, then close. Idempotent. */
  close(): void
}

/** What code inside `db/` reaches through a handle. Never exported from `index.ts`. */
export interface DaemonConnection {
  readonly sql: SqlDatabase
  readonly orm: SQLiteBunDatabase
  /**
   * Run `fn` once the outermost transaction now open has committed; never when it rolls back.
   * Outside a transaction, run it at once. For memory that mirrors a committed row count.
   */
  readonly afterCommit: (fn: () => void) => void
  /**
   * {@link DaemonDatabase.transaction}, but its commit does not wait for the disk
   * (`synchronous = NORMAL` for this one commit). A process kill loses nothing, because the
   * write-ahead log is written before the commit returns; a power cut may lose this commit and
   * any others like it since the last full one. The next ordinary commit makes them durable too.
   * Only for writes whose loss costs a repeat and never a loss, such as removing a confirmed
   * report. Inside an open transaction it joins it, and that transaction's commit decides.
   */
  readonly relaxedTransaction: <T>(fn: () => T) => T
}

const connections = new WeakMap<DaemonDatabase, DaemonConnection>()

export function registerConnection(db: DaemonDatabase, connection: DaemonConnection): void {
  connections.set(db, connection)
}

export function forgetConnection(db: DaemonDatabase): void {
  connections.delete(db)
}

/** The connection behind a handle, for code inside `db/`. Throws once the handle is closed. */
export function connectionOf(db: DaemonDatabase): DaemonConnection {
  const connection = connections.get(db)
  if (!connection) throw new Error(`the daemon database ${db.path} is closed`)
  return connection
}
