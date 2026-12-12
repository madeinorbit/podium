/**
 * The driver interface the scheduler is written against [POD-3248].
 *
 * TWO IMPLEMENTATIONS ARE IN MIND and the interface may assume neither's
 * conveniences (spec §3.7):
 *
 *   bun:sqlite — synchronous, in-process, one shared connection. The size-one
 *     queue owns it; a transaction is `BEGIN IMMEDIATE` … `COMMIT`; statements
 *     are free once prepared, so the driver caches one statement per SQL text.
 *
 *   libsql remote (Turso, E.5) — asynchronous; every statement is a network
 *     round trip; there is no free `prepare`; writers are serialised by the
 *     platform and a concurrent writer gets a busy error; reads may run
 *     concurrently on separate connections; an interactive transaction is held
 *     open ON THE SERVER across awaits, with a measured budget of about nine
 *     seconds (POD-3251, spec §6 rule 7) that the driver DECLARES in
 *     {@link DriverLimits} rather than the caller assuming a number.
 *
 * So: everything returns a promise, a "connection" is whatever `open` hands
 * back rather than a process-wide singleton, and nothing here is allowed to
 * assume that issuing a statement is cheap.
 *
 * The query layer is NOT part of this interface. The driver builds the client
 * the repositories will use ({@link StoreDriver.client}) from a router — one
 * async callback per statement — because that is the only client shape both
 * drizzle drivers can be given (drizzle's `sqlite-proxy` driver takes exactly
 * `(sql, params, method)`), and it is what makes ambient routing possible: the
 * root client's router resolves the AsyncLocalStorage scope per statement
 * instead of closing over a connection.
 */

import { queryCallerStacksEnabled } from '@podium/runtime/query-attribution'
import type { SqlParam, SqlRunResult } from '@podium/runtime/sqlite'
import type { StoreDialect } from './binding'

export type { SqlParam, SqlRunResult }

/**
 * The three lanes, each with a stated isolation (spec §3.2):
 *
 * - `read` — a consistent snapshot at one head.
 * - `write` — serialised with all other writes; sees its own writes.
 * - `exclusive` — nothing else runs. Not a transaction: it is the lane the
 *   migrator, `wal_checkpoint`, backup, the transfer fence and `close` take,
 *   each of which manages its own transaction or needs none. Snapshot proof of
 *   a retained copy is not on this list (spec §6 rule 67): it uses a different
 *   file on a child connection.
 */
export type Lane = 'read' | 'write' | 'exclusive'

/**
 * How the DRIVER should decode the result, and nothing else.
 *
 * IT IS NOT WRITE INTENT (POD-3316/POD-3318, spec §6 rule 2). drizzle's async
 * sqlite-proxy path prepares every `INSERT`, `UPDATE` and `DELETE` carrying a
 * `RETURNING` clause with method `all` — the argument in
 * `drizzle-orm/sqlite-core/async/{insert,update,delete}.js` is literally
 * `this.config.returning ? "all" : "run"`. A router that read `method === 'run'`
 * as "this writes" would therefore route a `RETURNING` write to the READ lane:
 * past the single write slot, alongside a real writer, and on a driver with
 * {@link StoreDriver.openReader} onto a read-only connection. The store already
 * has such a statement (`store/notification-facts.ts`), so this is live.
 */
export type StatementMethod = 'run' | 'get' | 'all'

/**
 * Whether this statement MUTATES, declared by the caller.
 *
 * Separate from {@link StatementMethod} because result shape and write intent
 * are independent: `INSERT ... RETURNING` is a write that decodes as `all`, and
 * a `SELECT` decodes as `all` too. Nothing in this package may infer one from
 * the other.
 */
export type StatementIntent = 'read' | 'write'

export interface Statement {
  readonly sql: string
  readonly params: readonly SqlParam[]
  /** RESULT DECODING ONLY. See {@link StatementMethod}. */
  readonly method: StatementMethod
  /** WRITE INTENT, declared rather than inferred. See {@link StatementIntent}. */
  readonly intent: StatementIntent
  /**
   * WHO ISSUED IT — a raw stack captured in the CALLER'S OWN TURN, present only
   * while caller stacks are on (POD-3851).
   *
   * It rides on the statement because nothing else survives the trip. Between a
   * repository and the driver's door the call crosses the scheduler's admission
   * await and the executor's in-flight tracker, so a stack built at the door —
   * or later, in a probe's `finally` — reconstructs to `driver.ts`,
   * `scheduler.ts`, `executor.ts` and stops. {@link queryClientOver} is the last
   * synchronous point at which the caller still exists, so that is where it is
   * taken and this field is how it reaches {@link StatementObservation}.
   *
   * RAW AND UNPARSED: which frame is "the call site" is the consumer's question.
   */
  readonly issueStack?: string
}

export interface StatementResult {
  /** Rows for `all`; the single row (or none) for `get`; empty for `run`. */
  readonly rows: readonly unknown[]
  /** Present for `run` only. */
  readonly run?: SqlRunResult
}

/** One statement, routed to whatever scope the caller is in. */
export type StatementRouter = (statement: Statement) => Promise<StatementResult>

/**
 * SEVERAL statements as ONE driver call, routed the same way.
 *
 * This is not an optimisation on the remote path, it is the difference between
 * working and not: measured on Turso (POD-3251), the issue frame's 371
 * statements cost 37.6 s issued one at a time and 0.22 s as one batch, and
 * batch size is not a constraint (20,000 statements took 2.75 s). A contract
 * with no batch in it forces the libsql driver either to change this interface
 * later or to reach around it, and issuing each statement as its own round trip
 * inside an interactive transaction spends the write budget below.
 *
 * A batch is ATOMIC: `client.batch` runs its statements in one implicit
 * server-side transaction with a full rollback on failure, and a driver that
 * has no such call must reproduce that, not approximate it.
 *
 * INSIDE AN OPEN TRANSACTION IT IS STILL ATOMIC, and that is the case a loop
 * gets wrong. The enclosing transaction is not the batch's boundary: a caller
 * that CATCHES the batch's error and carries on would otherwise commit the
 * prefix that did apply. A driver reproducing this must therefore open a
 * savepoint of its own around a batch issued inside a transaction, so a failed
 * batch leaves the transaction exactly as it found it.
 */
export type BatchRouter = (statements: readonly Statement[]) => Promise<readonly StatementResult[]>

/** How a failure the driver raised should be treated. */
export type FailureClass = 'busy' | 'fatal'

/**
 * A BOUNDED retry for a busy acquisition, declared by the driver.
 *
 * Retry belongs ABOVE the transaction, never inside it: on Turso a network blip
 * closes the transaction permanently (`TRANSACTION_CLOSED`, work lost), so the
 * only safe place to try again is before any of the body has run. `attempts`
 * counts the first try, so 1 means no retry at all.
 */
export interface BusyRetryPolicy {
  readonly attempts: number
  readonly initialDelayMs: number
  readonly maxDelayMs: number
  /**
   * The longest the retries may wait in all, from the first try: a policy that counts
   * tries in the thousands (a SQLite writer connection's, POD-7704) states its bound as
   * a time instead. Absent: only `attempts` and the driver's write budget bound it.
   */
  readonly maxWaitMs?: number
}

/**
 * What the driver's ENGINE imposes, declared instead of assumed by the caller.
 *
 * `writeBudgetMs` bounds THE GAP BETWEEN STATEMENTS on an open write
 * transaction — how long the stream may go quiet before the server reaps it —
 * and NOT the transaction's total duration. The distinction is measured, not
 * stylistic (POD-3250 proof 9, POD-3345): on Turso a 21.6 s transaction issuing
 * a statement every 2 s COMMITTED, a 12.2 s one with a single idle gap was
 * reaped with `SQLITE_BUSY: … the stream was idle for too long`, and a 27.8 s
 * append of continuous statements committed. Measured at about 9 s (POD-3251,
 * alive at an 8 s gap and dead at 10).
 *
 * A watchdog budget therefore has to sit below it rather than being an
 * independently chosen number, and has to measure the SAME quantity — time
 * since the lease's last statement, never time since `begin`. One measuring
 * duration would report the chatty transactions the server is happy with and
 * miss the silences that kill them.
 */
export interface DriverLimits {
  readonly writeBudgetMs: number
  readonly busyRetry: BusyRetryPolicy
}

/** No server-side limit: an in-process engine holds a transaction as long as it likes. */
export const UNBOUNDED_WRITE_BUDGET_MS = Number.POSITIVE_INFINITY

/** One attempt, no retry — the correct policy for a driver with no contention. */
export const NO_BUSY_RETRY: BusyRetryPolicy = {
  attempts: 1,
  initialDelayMs: 0,
  maxDelayMs: 0,
}

/**
 * What the driver can run at once, per lane.
 *
 * `readConcurrency: 0` means "reads have no lane of their own": they take the
 * write slot, which is what reproduces today's bun:sqlite semantics exactly —
 * one connection, so a read outside a transaction waits behind an open body.
 * The libsql implementation sets it to the client's concurrent-request budget
 * and keeps ONE write lane, because Turso serialises writers per database and a
 * second write lane would only manufacture busy errors.
 */
export interface LanePolicy {
  readonly readConcurrency: number
  /**
   * How many write bodies of DIFFERENT workspaces may run at once [POD-6996,
   * POD-6958 design 2.4]. Declaring it is a claim about the engine: a second
   * writer of the same workspace would queue on the driver's own lock (Postgres:
   * the workspace's `sync_feed` row, contract C4), so the scheduler can give each
   * workspace a write slot of its own without changing what any writer sees.
   * Absent, the process has ONE write slot, which is what a single connection
   * (bun:sqlite) or a database-wide writer (libsql) needs.
   */
  readonly workspaceWrites?: number
  /** Reserve the last write slot for a workspace that has waited this long. */
  readonly reserveWriteAfterMs?: number
}

/**
 * A connection lease. The scheduler is the only caller: it opens one per lane
 * body, drives the transaction boundary on it, and closes it in a `finally`.
 */
export interface DriverSession {
  /** A database timeout can end a parked transaction while its body awaits unrelated work. */
  onWriteTimeout?(expire: (error: Error) => void): void
  execute(statement: Statement): Promise<StatementResult>
  /**
   * Run every statement as ONE driver call, atomically. See {@link BatchRouter}
   * for why this is on the interface rather than left to the caller to loop.
   */
  executeBatch(statements: readonly Statement[]): Promise<readonly StatementResult[]>
  /**
   * Open the transaction this lane needs. `write` is `BEGIN IMMEDIATE`
   * (`client.transaction("write")` remotely — never drizzle's own transaction
   * method, whose bun-sqlite default is deferred and whose libsql default is
   * deprecated, spec §6 rule 7). `read` may be a no-op where the lane policy
   * already guarantees the snapshot; `exclusive` opens nothing.
   */
  begin(lane: Lane): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  enterSavepoint(name: string): Promise<void>
  releaseSavepoint(name: string): Promise<void>
  rollbackToSavepoint(name: string): Promise<void>
  /** Return the connection to the driver. Always called, exactly once. */
  close(): Promise<void>
}

export interface StoreDriver<TClient = QueryClient> {
  readonly kind: string
  /**
   * The engine's SQL dialect [POD-6979]: which drizzle dialect and table set the
   * store's query layer builds on. Absent means `sqlite`, so the bun:sqlite driver and
   * every test double keep their shape.
   */
  readonly dialect?: StoreDialect
  readonly lanes: LanePolicy
  readonly limits: DriverLimits
  /**
   * Classify a failure this driver raised. Only `busy` is retried, and only for
   * an acquisition — opening the connection, opening the transaction — because
   * nothing of the body has run yet. A driver that leaves this out classifies
   * everything as `fatal`, which is the safe default: a retry of work that may
   * already have applied is worse than a failure.
   */
  classify?(error: unknown): FailureClass
  open(lane: Lane): Promise<DriverSession>
  /**
   * A connection OUTSIDE the lanes, for the one deliberate committed-view read
   * from inside an open body (`store.outsideTransaction`). Optional because it
   * is a real capability, not a formality: it needs a second connection that can
   * read while the write connection holds the write lock, which on bun:sqlite
   * means WAL and a second handle on the same file. A driver that cannot do it
   * says so by leaving this out, and `outsideTransaction` refuses from inside a
   * body instead of deadlocking on the size-one queue.
   */
  openReader?(): Promise<DriverSession>
  /**
   * The query-layer client whose every statement goes through `route` and whose
   * batches go through `routeBatch`. Both are ambient: they resolve the scope
   * per call, which is what a client that closed over a connection could not do.
   */
  client(route: StatementRouter, routeBatch: BatchRouter): TClient
  close(): Promise<void>
}

/**
 * The prototype's stand-in for the drizzle database (spec §3.1's `drizzle`
 * field). It is deliberately the smallest thing a repository could be written
 * against, because no query layer exists yet (this issue lands before it): what
 * the interface fixes is that the client is BUILT FROM A ROUTER and is
 * therefore scope-bound, not that it is this shape.
 */
export interface QueryClient {
  /** A WRITE returning no rows. */
  run(sql: string, ...params: SqlParam[]): Promise<SqlRunResult>
  /** A READ of at most one row. */
  get(sql: string, ...params: SqlParam[]): Promise<unknown>
  /** A READ of every row. */
  all(sql: string, ...params: SqlParam[]): Promise<unknown[]>
  /**
   * A WRITE that returns one row — `INSERT ... RETURNING`, and the reason
   * intent cannot be read off the method: this decodes exactly like
   * {@link QueryClient.get} and is nothing like it.
   */
  writeGet(sql: string, ...params: SqlParam[]): Promise<unknown>
  /** A WRITE that returns rows. */
  writeAll(sql: string, ...params: SqlParam[]): Promise<unknown[]>
  /**
   * Every statement in one driver call, atomically. Each statement carries its
   * own {@link Statement.intent}; the batch takes the write lane if any of them
   * writes.
   */
  batch(statements: readonly Statement[]): Promise<readonly StatementResult[]>
}

/**
 * Build a {@link QueryClient} over a router. Shared by every driver.
 *
 * IT IS ALSO WHERE {@link Statement.issueStack} IS TAKEN [POD-3851]. Every store
 * statement passes through these six verbs, and they are the last frame the
 * caller is still on: `run`/`get`/`all` are called synchronously by drizzle's
 * remote callback, which is called synchronously by the repository's terminal.
 * One step further down — the router, the scheduler, the driver's door — and the
 * call has been awaited and the caller's frames are gone.
 *
 * `captureIssueSites` defaults to the resolved profile level but is a parameter
 * for the reason `attributeQueries` takes `enabled`: a caller (and a test) can
 * state the answer instead of inheriting it from the ambient environment.
 */
export function queryClientOver(
  route: StatementRouter,
  routeBatch: BatchRouter,
  captureIssueSites: boolean = queryCallerStacksEnabled,
): QueryClient {
  // `{}` when off, so a statement carries no extra property and no Error is
  // built: below `full` this client costs exactly what it did before.
  const issuedHere = (): { issueStack?: string } =>
    captureIssueSites ? { issueStack: new Error('statement issued').stack } : {}
  return {
    batch(statements) {
      if (!captureIssueSites) return routeBatch(statements)
      // ONE stack for the batch, not one per member: a batch is one call from
      // one call site, and n Errors would price the capture by batch size.
      const site = issuedHere()
      return routeBatch(statements.map((statement) => ({ ...statement, ...site })))
    },
    async run(sql, ...params) {
      const result = await route({ sql, params, method: 'run', intent: 'write', ...issuedHere() })
      if (!result.run) throw new Error(`driver returned no run result for: ${sql}`)
      return result.run
    },
    async get(sql, ...params) {
      const result = await route({ sql, params, method: 'get', intent: 'read', ...issuedHere() })
      return result.rows[0]
    },
    async all(sql, ...params) {
      const result = await route({ sql, params, method: 'all', intent: 'read', ...issuedHere() })
      return [...result.rows]
    },
    async writeGet(sql, ...params) {
      const result = await route({ sql, params, method: 'get', intent: 'write', ...issuedHere() })
      return result.rows[0]
    },
    async writeAll(sql, ...params) {
      const result = await route({ sql, params, method: 'all', intent: 'write', ...issuedHere() })
      return [...result.rows]
    },
  }
}
