/**
 * The Postgres implementation of {@link StoreDriver} [POD-6979, POD-6958 design 2.4].
 *
 * A postgres.js pool (on hosted Postgres, PgBouncer's port), with the type handlers of
 * `pg-types.ts` and `TimeZone=UTC`. The driver sends every statement itself with
 * `unsafe(sql, params, { prepare: true })` on a connection it has reserved for the
 * lease: postgres.js prepares a statement once per server connection, and the type
 * serializers only run on a prepared statement's described parameters.
 *
 * THE LANES.
 *
 * - `read`: `readConcurrency` is the pool size minus the write slots, so reads run in
 *   parallel beside the writers. A read body runs in `BEGIN ISOLATION LEVEL REPEATABLE READ
 *   READ ONLY`: one snapshot for the whole body. The BEGIN is not sent on its own; it
 *   goes out in the same pipeline as the body's first statement, so it costs no round
 *   trip, and a body that issues nothing sends nothing.
 * - `write`: one scheduler slot per workspace, at most `writeSlots` of them at once
 *   (declared as `lanes.workspaceWrites`, POD-6996), so workspaces write in parallel and
 *   the lock below only ever waits for another process. `begin('write')` in a workspace sends `BEGIN`,
 *   `SET LOCAL lock_timeout` and `SELECT 1 FROM sync_feed WHERE workspace_id = $1 FOR
 *   UPDATE` as one pipelined round trip. That lock is the single-writer rule per
 *   workspace (contract C4): every statement after it sees every earlier commit of
 *   the workspace, because those writers had to commit before the lock was granted.
 *   The workspace comes from the frame's context (`currentStoreContext()`, contract
 *   C3); a global transaction takes no workspace lock, and its BEGIN is pipelined
 *   with its first statement like a read's.
 * - `exclusive`: an in-process barrier only. Its users (migrator, checkpoint, backup,
 *   transfer fence) do not run on Postgres (design 2.7, 2.9).
 *
 * ROOT WRITES. A write outside any transaction through a WORKSPACE handle carries its
 * workspace (`rootStatementContext()`, set by the handle's bound view on Postgres), so
 * it runs `BEGIN; SET LOCAL lock_timeout; lock; statements; COMMIT` as one pipeline:
 * one round trip, atomic, and under the workspace's lock. A root write through the
 * global handle carries none. Batches and hosted writes are wrapped in a transaction.
 * A single self-hosted global statement autocommits.
 *
 * BATCHES INSIDE A TRANSACTION take a savepoint of their own, pipelined with the
 * statements, so a failed batch leaves the transaction as it found it
 * ({@link BatchRouter}). On failure one more round trip rolls the savepoint back.
 *
 * BUSY. Only an acquisition is retried (driver.ts, `classify`): a pool timeout or a
 * refused connection while reserving a connection, and a lock timeout (`55P03`) on
 * the workspace lock at `begin` or in a root write's pipeline. The same codes raised
 * by a body statement are fatal: part of the body may have applied. Serialization
 * failures (`40001`, `40P01`) are fatal; under the workspace lock they need a
 * transaction that spans workspaces or install tables.
 *
 * RE-PLANNING AS A WRITE TRANSACTION GROWS [POD-7587]. Every statement is a named
 * prepared statement, and after five executions Postgres may keep one generic plan for
 * it, costed for the tables as they were then. Nothing re-plans it while one transaction
 * grows them: its rows are not committed, so no ANALYZE sees them and no invalidation
 * comes. A transaction that starts on small tables and writes thousands of rows (an
 * import, a migration, a backfill, a seed) therefore runs every statement on plans made
 * for empty tables: sequential scans for key lookups, and the asks_user maintenance CTE
 * computing its value for every session before it joins to the written one. Each
 * statement then costs more than the one before, by the table size or its square.
 * So a write transaction counts the rows its write statements return or change, and each
 * time that count reaches {@link PgDriverOptions.replanRowsWritten} times a power of two,
 * `DISCARD PLANS` goes out in the pipeline of its next statement: no round trip of its
 * own, and the prepared statements stay (only `DISCARD ALL` deallocates them). The next
 * executions are planned for the tables as they now are. A transaction of a few writes
 * never sends it; one that writes n rows sends it about log2(n / threshold) times.
 *
 * A QUIET TRANSACTION IS CUT [POD-7899]. Every BEGIN the driver sends is followed, in the same
 * pipeline, by `SET LOCAL idle_in_transaction_session_timeout` at the write budget
 * ({@link PgDriverOptions.writeBudgetMs}, default 60 s). A process that stops inside a
 * transaction (frozen by a debugger or SIGSTOP, a VM pause, swap, a hung await between two
 * statements) would otherwise hold its locks, the workspace's `sync_feed` row among them,
 * until it resumed, and every other process's write to that workspace would wait on it.
 * Postgres now ends that session once it has been quiet for the budget, and its locks go
 * with it. SET LOCAL, not a startup parameter or a session SET: it costs no round trip, it
 * ends with the transaction, and it works through a transaction-mode pooler, which refuses
 * unknown startup parameters and hands a session SET to other clients. The budget bounds
 * the gap between statements (driver.ts, `DriverLimits`). Migrations run on
 * a connection of their own with separate timeouts (`migrations/pg/index.ts`). The sync worker's
 * read session sets its own budget after this one (`sync-worker/pg-read-session.ts`).
 *
 * HOSTED WRITES (POD-8461) have a total budget too. Postgres 17+ enforces it with
 * transaction_timeout. Earlier versions get a statement timeout reduced by time already
 * spent in the transaction, including time waiting for the workspace lock. All settings
 * are transaction-local and pipelined. A database disconnect can also end a parked
 * writer's lease, so its slot is freed even if the body never resumes.
 *
 * When Postgres ends the session it closes the socket while no query is in flight, and
 * postgres.js reports that to no one: a pooled connection that closes is reconnected for
 * the next lease that asks, and a reserved handle would then send the resumed body's next
 * statement on that NEW session, outside the transaction and its lock, where it would
 * autocommit. So the session watches its connection from its BEGIN (postgres.js's own
 * `onclose` hook, the one its `begin` uses), and once the connection has closed it refuses
 * every further statement with {@link PgConnectionLostError} and never hands the
 * connection back to the pool.
 *
 * ONE POSTGRES DIFFERENCE THE DRIVER DOES NOT HIDE. A failed statement aborts the
 * whole Postgres transaction (later statements fail with `25P02` until it ends),
 * where SQLite carries on. A body that catches a statement's failure and continues
 * must use a nested transaction (a savepoint) or a batch. The COMMIT of an aborted
 * transaction is refused here with {@link PgTransactionAbortedError} rather than
 * reported as a success, which is what Postgres's own `ROLLBACK` reply to it would be.
 */

import { currentLogContext, runOutsideLogContext } from '@podium/logger/node'
import postgres from 'postgres'
import { runtimeCounters } from '../../runtime-health'
import type { PgTableSet } from './binding'
import { currentStoreContext, rootStatementContext } from './context'
import type {
  BatchRouter,
  BusyRetryPolicy,
  DriverLimits,
  DriverSession,
  FailureClass,
  Lane,
  LanePolicy,
  QueryClient,
  SqlRunResult,
  Statement,
  StatementResult,
  StatementRouter,
  StoreDriver,
} from './driver'
import { queryClientOver } from './driver'
import { WorkspaceOwnershipLost, WorkspaceSuspendedError, type WriteRefusingLevel } from './errors'
import {
  createStoreExecutor,
  type RootStoreExecutor,
  type StoreContext,
  type StoreExecutorOptions,
} from './executor'
import { pgQueryLayer } from './pg-drizzle'
import {
  notePgStatementPipeline,
  pgStatementFiguresCollecting,
  pgStatementTextNoter,
} from './pg-statement-figures'
import {
  PG_CONNECTION_PARAMETERS,
  pgTypeHandlers,
  strictTimestampsFromEnvironment,
  translatePgError,
} from './pg-types'
import {
  currentQueryComment,
  currentQueryRoute,
  type QueryTagMode,
  queryTagModeFrom,
  SET_APPLICATION_NAME,
  withSqlComment,
  workspaceApplicationName,
} from './query-tags'
import type { WorkspaceReadLeases } from './scheduler'
import { ownerFenceOf, passesSuspension } from './transaction-context'
import { PlainRoundTripBaseline, WorkspaceWriteTiming } from './workspace-write-metrics'

export interface PgDriverOptions {
  /** `postgres://` URL of the store's database. */
  readonly url: string
  /** Connections in the pool, shared by the write slots and the reads. Default 10. */
  readonly poolSize?: number
  /** Hosted serving pool: bound whole writes and reserve a slot for a waiting workspace. */
  readonly hostedWrites?: boolean
  /**
   * Workspaces whose write bodies may run at once (POD-6996): the scheduler's write
   * slots, one per workspace. Default half the pool, at least one, plus the hosted
   * reserve where there is room. An explicit count includes the reserve.
   */
  readonly writeSlots?: number
  /**
   * Read bodies run at once. Default the pool size minus the write slots. `0` makes
   * reads take a write slot, as on bun:sqlite; the committed-view reader still gets a
   * connection of its own. Write slots and reads together may not exceed the pool.
   */
  readonly readConcurrency?: number
  /** How long a write waits for its workspace's lock before it is busy. Default 5 s. */
  readonly lockTimeoutMs?: number
  /** How long opening a lease waits for a pooled connection before it is busy. Default 5 s. */
  readonly acquireTimeoutMs?: number
  /** Seconds a new connection may take to connect. Default 10. */
  readonly connectTimeoutSeconds?: number
  /**
   * The gap an open transaction may leave between statements before Postgres ends its
   * session: the `idle_in_transaction_session_timeout` the driver sets on every transaction
   * it opens (POD-7899), and declares (driver.ts, {@link DriverLimits}). Default 60 s.
   * On hosted writes this also limits the entire transaction and defaults to
   * PODIUM_WRITE_BUDGET_MS or 10 s. Reads keep their original idle budget.
   */
  readonly writeBudgetMs?: number
  /** Bounded retry of a busy acquisition. */
  readonly busyRetry?: BusyRetryPolicy
  /**
   * Refuse timestamp parameters that are not exact `toISOString()` form (design 2.3,
   * rule 1). Defaults to {@link strictTimestampsFromEnvironment}.
   */
  readonly strictTimestamps?: boolean
  /** Called once when the driver closes, after the pool has ended. */
  readonly onClose?: () => void
  /**
   * The rows a write transaction writes before its statements are first re-planned, and
   * again at each doubling (`DISCARD PLANS`, see the module comment). Default
   * {@link DEFAULT_REPLAN_ROWS_WRITTEN}; `null` never re-plans (the pre-POD-7587 driver,
   * for a bench's before arm).
   */
  readonly replanRowsWritten?: number | null
  /**
   * POD-7766 — every session's transactions are read only (`default_transaction_read_only`):
   * the Sync process's pool. A write, or a write transaction's workspace lock, fails at the
   * engine.
   */
  readonly readOnly?: boolean
  /**
   * POD-8545 — how statements name their role, route and workspace (query-tags.ts). Defaults to
   * `PODIUM_DATABASE_QUERY_TAGS` ({@link queryTagModeFrom}): off unless it is set.
   */
  readonly queryTags?: QueryTagMode
}

export interface PgStoreDriver extends StoreDriver<QueryClient> {
  readonly dialect: 'pg'
  /** Always present: only acquisition failures this driver marked are busy. */
  classify(error: unknown): FailureClass
  /** Always present: the committed-view reader is another pooled connection. */
  openReader(): Promise<DriverSession>
}

/** Default bounded retry: four attempts over about half a second, before any lock wait. */
export const PG_BUSY_RETRY: BusyRetryPolicy = {
  attempts: 4,
  initialDelayMs: 25,
  maxDelayMs: 400,
}

const DEFAULT_POOL_SIZE = 10
const DEFAULT_LOCK_TIMEOUT_MS = 5_000
const DEFAULT_ACQUIRE_TIMEOUT_MS = 5_000
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 10
const DEFAULT_WRITE_BUDGET_MS = 60_000
const HOSTED_WRITE_BUDGET_MS = 10_000
const RESERVE_WRITE_AFTER_MS = 1_000
/** See {@link PgDriverOptions.replanRowsWritten}. */
export const DEFAULT_REPLAN_ROWS_WRITTEN = 128
/** Drops this connection's cached plans; its prepared statements stay. */
export const REPLAN_SQL = 'DISCARD PLANS'

const BEGIN_READ = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
/** READ COMMITTED: the workspace lock, not the isolation level, serialises writers (2.4). */
const BEGIN_WRITE = 'BEGIN'
/**
 * The workspace lock: `SELECT 1 FROM sync_feed WHERE workspace_id = $1 FOR UPDATE`, in a
 * form that FAILS when the row is missing (division by zero, `22012`). A lock that
 * merely returned no row would let the statements pipelined behind it run and commit
 * unlocked; a failing one aborts the transaction, so they do not.
 *
 * It also FAILS WHEN THE WORKSPACE IS SUSPENDED (POD-8490): the locked row's
 * `suspended_level` is set, and casting the marked level to an integer raises `22P02`
 * ({@link SUSPENDED}), so nothing pipelined behind it applies. Still one statement. The
 * level is read from the row the lock returns: under READ COMMITTED a lock that waited for
 * the suspension's transaction returns the row as that transaction committed it, so a writer
 * queued behind a suspension is refused (a read of another table would see the old snapshot).
 */
const WORKSPACE_LOCK =
  'WITH locked AS (SELECT suspended_level FROM sync_feed WHERE workspace_id = $1 FOR UPDATE) ' +
  'SELECT 1 / (SELECT count(*)::int FROM locked) AS locked, ' +
  "(SELECT ('podium_workspace_suspended:' || suspended_level)::int FROM locked " +
  'WHERE suspended_level IS NOT NULL) AS suspended'
/**
 * A SYSTEM WRITE's lock (POD-8490, `SystemWrite` in `transaction-context.ts`): the same
 * `FOR UPDATE` on the same row, so it serialises with every other writer of the workspace,
 * without the suspension check.
 */
const WORKSPACE_LOCK_SYSTEM =
  'WITH locked AS (SELECT 1 FROM sync_feed WHERE workspace_id = $1 FOR UPDATE) ' +
  'SELECT 1 / (SELECT count(*)::int FROM locked) AS locked'
/**
 * THE FENCED LOCKS (POD-8469): the two forms above, for a write of a workspace this process holds
 * live (`LiveOwnership`, `transaction-context.ts`). `$2` is the owner number this process took
 * the workspace at; the locked row's `live_epoch` must still be it. Another process that took
 * the workspace over raised it, and the cast of the marked epoch to an integer raises `22P02`
 * as the suspension does ({@link OWNER_LOST_MARK}), so nothing pipelined behind it applies.
 * Still one statement: the fence costs no round trip. Read from the row the lock returns, so a
 * writer queued behind the take-over's update is refused.
 */
const WORKSPACE_LOCK_FENCED =
  'WITH locked AS (SELECT suspended_level, live_epoch FROM sync_feed WHERE workspace_id = $1 FOR UPDATE) ' +
  'SELECT 1 / (SELECT count(*)::int FROM locked) AS locked, ' +
  "(SELECT ('podium_workspace_suspended:' || suspended_level)::int FROM locked " +
  'WHERE suspended_level IS NOT NULL) AS suspended, ' +
  "(SELECT ('podium_workspace_owner_lost:' || live_epoch)::int FROM locked " +
  'WHERE live_epoch <> $2::bigint) AS owner'
/** A fenced system write's lock: {@link WORKSPACE_LOCK_SYSTEM} with the owner check. */
const WORKSPACE_LOCK_SYSTEM_FENCED =
  'WITH locked AS (SELECT live_epoch FROM sync_feed WHERE workspace_id = $1 FOR UPDATE) ' +
  'SELECT 1 / (SELECT count(*)::int FROM locked) AS locked, ' +
  "(SELECT ('podium_workspace_owner_lost:' || live_epoch)::int FROM locked " +
  'WHERE live_epoch <> $2::bigint) AS owner'
/** What {@link WORKSPACE_LOCK} raises when the workspace has no feed row. */
const NO_FEED_ROW = '22012'
/**
 * What {@link WORKSPACE_LOCK} raises when the workspace is suspended: `invalid_text_representation`,
 * whose message quotes the marked level. In a fenced lock the owner check raises it too, its
 * message quoting {@link OWNER_LOST_MARK}; nothing else in those statements can.
 */
const SUSPENDED = '22P02'
/** The marker of a fenced lock's refusal, in the message of its `22P02`. */
const OWNER_LOST_MARK = 'podium_workspace_owner_lost:'

/** The write-refusing level a suspension refusal names: `deleting` when its message says so. */
function suspendedLevelOf(error: unknown): WriteRefusingLevel {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('podium_workspace_suspended:deleting') ? 'deleting' : 'suspended'
}

/** Whether a lock's `22P02` is the owner check's (POD-8469) rather than the suspension's. */
function ownerLost(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes(OWNER_LOST_MARK)
}
/** `idle_in_transaction_session_timeout` takes an int of milliseconds. */
const MAX_TIMEOUT_MS = 2_147_483_647

function hostedWriteBudget(): number {
  const raw = process.env.PODIUM_WRITE_BUDGET_MS?.trim()
  if (!raw) return HOSTED_WRITE_BUDGET_MS
  const ms = Number(raw)
  if (!/^\d+$/.test(raw) || ms < 1 || ms > MAX_TIMEOUT_MS) {
    throw new Error(`PODIUM_WRITE_BUDGET_MS must be a whole number from 1 to ${MAX_TIMEOUT_MS}`)
  }
  return ms
}

/** The read leases one workspace holds at most (POD-8093, scheduler.ts). */
export const WORKSPACE_READ_LEASES = 3

/**
 * READ LEASES PER WORKSPACE on this pool (POD-8093): at most {@link WORKSPACE_READ_LEASES} of a
 * workspace's reads hold a connection at once; one past them waits the pool's acquisition
 * timeout for a lease of its workspace, then fails as a pool timeout does.
 */
export function pgWorkspaceReadLeases(
  exempt: (workspaceId: string) => boolean,
  waitMs: number = DEFAULT_ACQUIRE_TIMEOUT_MS,
): WorkspaceReadLeases {
  return {
    perWorkspace: WORKSPACE_READ_LEASES,
    waitMs,
    exempt,
    timeout: () => {
      const error = new PgPoolTimeoutError(waitMs)
      markBusy(error)
      return error
    },
  }
}

/** No pooled connection became free within the acquisition timeout. */
export class PgPoolTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`no Postgres connection became free within ${timeoutMs}ms`)
    this.name = 'PgPoolTimeoutError'
  }
}

/** The operation is the bounded route or job name, even when SQL tags are off. */
export class PgWriteTimeoutError extends Error {
  constructor(
    readonly operation: string,
    readonly workspaceId: string | undefined,
    readonly budgetMs: number,
    cause: unknown,
  ) {
    super(
      `Postgres write ${operation} for workspace ${workspaceId ?? 'global'} exceeded ${budgetMs}ms`,
      { cause },
    )
    this.name = 'PgWriteTimeoutError'
  }
}

/** A write in a workspace whose `sync_feed` row does not exist (contract C4). */
export class WorkspaceFeedRowMissingError extends Error {
  constructor(readonly workspaceId: string) {
    super(
      `write refused: workspace ${workspaceId} has no sync_feed row to lock. A workspace's ` +
        'feed row is created when it is provisioned, before its first write (POD-6959 C4).',
    )
    this.name = 'WorkspaceFeedRowMissingError'
  }
}

/**
 * COMMIT reached a transaction that an earlier statement's failure had aborted.
 * Postgres rolled it back; nothing of it was kept.
 */
export class PgTransactionAbortedError extends Error {
  constructor() {
    super(
      'commit refused: a statement in this transaction failed and Postgres aborted the ' +
        'transaction, so it was rolled back. On Postgres a failed statement ends the ' +
        'transaction; catch it inside a nested transaction (a savepoint) to carry on.',
    )
    this.name = 'PgTransactionAbortedError'
  }
}

/**
 * The session's connection closed inside its transaction: Postgres ended the session (an
 * idle-in-transaction timeout cut a transaction quiet for longer than the write budget, an
 * administrator terminated it, or the server restarted) or the network dropped it.
 * Postgres rolled the transaction back; nothing of it was kept, and the session sends
 * nothing more.
 */
export class PgConnectionLostError extends Error {
  constructor(cause: unknown) {
    super(
      'the Postgres connection closed inside a transaction, so Postgres rolled the ' +
        'transaction back. A transaction quiet for longer than the write budget is ended ' +
        'by the server (idle_in_transaction_session_timeout, POD-7899).',
      { cause },
    )
    this.name = 'PgConnectionLostError'
  }
}

/**
 * Failures raised while ACQUIRING (a connection, or the workspace lock before the body
 * ran). Only these are `busy`; the same error raised by a body statement is not, so a
 * marker on the error object rather than its code decides.
 */
const busyAtAcquisition = new WeakSet<object>()

function markBusy(error: unknown): void {
  if (error !== null && typeof error === 'object') busyAtAcquisition.add(error)
}

/** Postgres and postgres.js codes that mean "could not get a connection now". */
const CONNECTION_BUSY_CODES = new Set([
  '57P03', // cannot_connect_now: the server is starting or shutting down
  '53300', // too_many_connections
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'CONNECT_TIMEOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
])

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** A lost connection or expired write can be replayed from a durable import cursor. */
export function isPgInterruption(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (
      cause instanceof PgConnectionLostError ||
      cause instanceof PgWriteTimeoutError ||
      cause instanceof PgPoolTimeoutError
    )
      return true
    const code = errorCode(cause)
    if (
      code &&
      (CONNECTION_BUSY_CODES.has(code) ||
        /^08[A-Z0-9]{3}$/.test(code) ||
        code === '57P01' ||
        code === '57P02' ||
        code === 'EPIPE')
    )
      return true
  }
  return false
}

const LOCK_NOT_AVAILABLE = '55P03'

type Reserved = postgres.ReservedSql<Record<string, never>>
type Rows = postgres.RowList<postgres.Row[]>

/**
 * The part of a postgres.js connection the driver touches: `onclose`, which postgres.js
 * calls once, synchronously, when the connection closes, before it can reconnect it for
 * another lease. Reached through a query's `onexecute` option, as postgres.js's own
 * `begin` does; neither is in its type declarations.
 */
interface WatchedConnection {
  onclose: ((error: unknown) => void) | null
}

/** One pipelined step: a statement and its parameters. */
interface Step {
  readonly sql: string
  readonly params?: readonly unknown[]
  /** Refresh the remaining time before a body statement or COMMIT on Postgres <17. */
  readonly budgeted?: boolean
  /** Called with the connection when the step is sent (postgres.js `onexecute`). */
  readonly onexecute?: (connection: WatchedConnection) => boolean
}

/**
 * Send every step on `connection` at once, in order, and wait for all of them: one
 * round trip. postgres.js writes queries issued in the same turn into one socket
 * write; `.execute()` sends each now rather than when it is first awaited.
 */
async function sendPipeline(
  connection: Reserved,
  steps: readonly Step[],
  timing: WorkspaceWriteTiming,
  statements: number,
  lockAt: number,
): Promise<PromiseSettledResult<Rows>[]> {
  const startedAt = performance.now()
  const queries = steps.map((step, index) => {
    const query = connection
      .unsafe(
        step.sql,
        [...(step.params ?? [])] as postgres.ParameterOrJSON<never>[],
        (step.onexecute === undefined
          ? { prepare: true }
          : { prepare: true, onexecute: step.onexecute }) as postgres.UnsafeQueryOptions,
      )
      .execute()
    const failed = (error: unknown): never => {
      throw translatePgError(error)
    }
    return index === lockAt
      ? query.then((rows) => {
          timing.acquired()
          return rows
        }, failed)
      : query.catch(failed)
  })
  const results = await Promise.allSettled(queries)
  if (statements > 0 && pgStatementFiguresCollecting()) {
    notePgStatementPipeline(performance.now() - startedAt)
  }
  timing.pipeline(
    performance.now() - startedAt,
    steps.length,
    statements,
    results.every((result) => result.status === 'fulfilled'),
    lockAt >= 0,
  )
  return results
}

function firstFailure(results: readonly PromiseSettledResult<Rows>[]): unknown {
  for (const result of results) if (result.status === 'rejected') return result.reason
  return undefined
}

function settledRows(result: PromiseSettledResult<Rows> | undefined): Rows {
  if (result === undefined || result.status === 'rejected') {
    throw new Error('pipeline result missing')
  }
  return result.value
}

/** A postgres.js result as the driver contract's {@link StatementResult}. */
function statementResult(statement: Statement, rows: Rows): StatementResult {
  if (statement.method === 'run') {
    // `lastInsertRowid` has no Postgres value; its users move to RETURNING (design 1.1).
    const run = { changes: rows.count ?? 0, lastInsertRowid: undefined } as unknown as SqlRunResult
    return { rows: [], run }
  }
  if (statement.method === 'get') return { rows: rows.length === 0 ? [] : [rows[0]] }
  return { rows: Array.from(rows) }
}

/**
 * The workspace a statement is sent for (POD-8545): its transaction's or root statement's
 * workspace, else the workspace whose work the call is (the log context: a global statement
 * run while serving a workspace is that workspace's load).
 */
function callWorkspace(): string | undefined {
  const context = currentStoreContext() ?? rootStatementContext()
  if (context?.kind === 'workspace') return context.workspaceId
  const logged = currentLogContext()?.workspaceId
  return typeof logged === 'string' ? logged : undefined
}

type SessionRole = 'writer' | 'reader' | 'detached-reader' | 'exclusive'

/**
 * Where the session's transaction stands. `pending` holds a BEGIN not sent yet: it
 * goes out with the next statement, so it costs no round trip of its own.
 */
type TransactionState =
  | { readonly kind: 'none' }
  | { readonly kind: 'pending'; readonly begin: string }
  | { readonly kind: 'open' }

const NONE: TransactionState = Object.freeze({ kind: 'none' })
const OPEN: TransactionState = Object.freeze({ kind: 'open' })

interface SessionConfig {
  readonly lockTimeoutMs: number
  /** `idle_in_transaction_session_timeout` of every transaction, ms (POD-7899). */
  readonly idleInTransactionMs: number
  readonly writeTimeoutMs: number | undefined
  readonly baseline: PlainRoundTripBaseline
  readonly replanRowsWritten: number | null
  readonly queryTags: QueryTagMode
}

/** The rows a write statement returned or changed, as postgres.js counts them. */
function rowsWritten(statement: Statement, result: PromiseSettledResult<Rows> | undefined): number {
  if (statement.intent !== 'write' || result?.status !== 'fulfilled') return 0
  return result.value.count ?? result.value.length
}

// Before Postgres 17, statement_timeout alone restarts for every statement. Compute
// the remaining milliseconds on the database clock, including within a pipelined batch.
// Zero would turn off the limit. An expired transaction must instead fail before the
// next statement (including COMMIT), as the workspace lock fails a root write.
const EXPIRED = 'podium_write_budget_exceeded'
function remainingWriteTime(ms: number): Step {
  return {
    sql: `SELECT set_config('statement_timeout', remaining, true),
                 set_config('idle_in_transaction_session_timeout', remaining, true)
          FROM (SELECT CASE WHEN ms > 0 THEN ms::text ELSE '${EXPIRED}' END AS remaining
                FROM (SELECT ${ms} - floor(extract(epoch FROM clock_timestamp() - transaction_timestamp()) * 1000)::bigint AS ms) elapsed) budget`,
  }
}

/** Only a package rows part needs the longer window. Keep the workspace lock timeout. */
export function hostedTransactionBudget(ordinaryMs: number): number {
  const context = currentStoreContext()
  return context?.kind === 'workspace' && context.importPart && passesSuspension(context)
    ? Math.max(ordinaryMs, 60_000)
    : ordinaryMs
}

function createSession(
  connection: Reserved,
  role: SessionRole,
  config: SessionConfig,
  supportsTransactionTimeout = false,
): DriverSession {
  let closed = false
  let state: TransactionState = NONE
  let nextBatchBoundary = 1
  const setLockTimeout = `SET LOCAL lock_timeout = '${config.lockTimeoutMs}ms'`
  const setIdleTimeout = `SET LOCAL idle_in_transaction_session_timeout = '${config.idleInTransactionMs}ms'`
  const ordinaryBudget =
    role === 'writer' || role === 'exclusive' ? config.writeTimeoutMs : undefined
  let write:
    | {
        operation: string
        workspaceId: string | undefined
        deadline: number
        budgetMs: number
        remaining: Step | undefined
      }
    | undefined
  const closeListeners = new Set<(error: Error) => void>()
  let timedOut: PgWriteTimeoutError | undefined
  let expire: ((error: Error) => void) | undefined
  /**
   * THE STATEMENT TAGS (POD-8545, query-tags.ts): the comment of the call, read when its
   * pipeline is built, so a pipeline's statements carry one comment.
   */
  const tagged = (): ((sql: string) => string) => {
    if (config.queryTags === 'off') return (sql) => sql
    const comment = currentQueryComment(
      config.queryTags === 'text-workspace' ? callWorkspace() : undefined,
    )
    return (sql) => withSqlComment(sql, comment)
  }
  const stepsOf = (statements: readonly Statement[]): Step[] => {
    const tag = tagged()
    return statements.map((statement) => ({
      sql: tag(statement.sql),
      params: statement.params,
      budgeted: true,
    }))
  }
  /** The transaction names its workspace in `application_name` (mode `role-route`). */
  const applicationNameSteps = (): Step[] => {
    if (config.queryTags !== 'role-route') return []
    const workspace = callWorkspace()
    return workspace === undefined
      ? []
      : [{ sql: SET_APPLICATION_NAME, params: [workspaceApplicationName(workspace)] }]
  }
  /** Set once the connection closed while this session held it (see the module comment). */
  let lost: PgConnectionLostError | PgWriteTimeoutError | undefined
  let watched: WatchedConnection | undefined
  // A fatal transaction/idle timeout closes the connection. When the client was
  // idle postgres.js only reports CONNECTION_CLOSED, without the server's SQLSTATE.
  const writeFailure = (error: unknown): unknown => {
    if (!write) return error
    const { remaining, budgetMs } = write
    const code = errorCode(error)
    const ended =
      code === '25P04' ||
      code === '25P03' ||
      (code === 'CONNECTION_CLOSED' && performance.now() >= write.deadline)
    const expiredStatement =
      remaining &&
      error instanceof Error &&
      ((code === '57014' && error.message.includes('statement timeout')) ||
        (code === '22023' && error.message.includes(EXPIRED)))
    if (!ended && !expiredStatement) return error
    timedOut ??= new PgWriteTimeoutError(write.operation, write.workspaceId, budgetMs, error)
    if (ended) lost = timedOut
    return timedOut
  }
  const onConnectionClose = (error: unknown): void => {
    writeFailure(error)
    lost ??= new PgConnectionLostError(error)
    for (const notify of closeListeners) notify(lost)
    closeListeners.clear()
    if (timedOut && state.kind === 'open') expire?.(timedOut)
  }
  /** Sent with every BEGIN: from here on a close of the connection fences the session. */
  const watch = (watching: WatchedConnection): boolean => {
    watched = watching
    watching.onclose = onConnectionClose
    // postgres.js reads the result as "the connection may take more of the pipeline".
    return true
  }
  /** Capture the caller before any driver await, including for a pipelined root write. */
  const beginSteps = (begin: string): Step[] => {
    const steps: Step[] = [{ sql: begin, onexecute: watch }]
    if (begin === BEGIN_WRITE && ordinaryBudget !== undefined) {
      const { role, route } = currentQueryRoute()
      const budgetMs = hostedTransactionBudget(ordinaryBudget)
      write = {
        budgetMs,
        remaining: supportsTransactionTimeout ? undefined : remainingWriteTime(budgetMs),
        workspaceId: callWorkspace(),
        operation: route === '-' ? `${role} transaction` : route,
        deadline: performance.now() + budgetMs,
      }
      steps.push(
        { sql: `SET LOCAL idle_in_transaction_session_timeout = '${budgetMs}ms'` },
        {
          sql: `SET LOCAL ${supportsTransactionTimeout ? 'transaction_timeout' : 'statement_timeout'} = '${budgetMs}ms'`,
        },
      )
    } else steps.push({ sql: setIdleTimeout })
    return [...steps, ...applicationNameSteps()]
  }
  const timing = new WorkspaceWriteTiming(config.baseline)
  // The open transaction's rows written, and the count at which it next re-plans.
  let written = 0
  let replanAt = config.replanRowsWritten
  const growthEnds = (): void => {
    written = 0
    replanAt = config.replanRowsWritten
  }
  /** `DISCARD PLANS` for the next pipeline, once the transaction has written enough. */
  const replanSteps = (): Step[] => {
    if (replanAt === null || written < replanAt) return []
    while (replanAt <= written) replanAt *= 2
    return [{ sql: REPLAN_SQL }]
  }
  const countWritten = (
    statements: readonly Statement[],
    results: readonly PromiseSettledResult<Rows>[],
    offset: number,
  ): void => {
    statements.forEach((statement, index) => {
      written += rowsWritten(statement, results[offset + index])
    })
  }
  const pipeline = async (
    connection: Reserved,
    steps: readonly Step[],
    statements = 0,
    lockAt = -1,
  ) => {
    if (lost) throw lost
    if (!write) return await sendPipeline(connection, steps, timing, statements, lockAt)
    // The lock precedes every budgeted step, so its pipeline index stays fixed.
    const { remaining } = write
    let wire = steps
    if (remaining) {
      const adjusted = steps.flatMap((step) => (step.budgeted ? [remaining, step] : [step]))
      // Re-arm the idle limit after a slow lock or statement. Otherwise a parked
      // body gets the full time the preceding statement had to run.
      if (state.kind === 'open' || lockAt === steps.length - 1) adjusted.push(remaining)
      wire = adjusted
    }
    // On a fatal timeout postgres.js rejects the queries already sent, but a
    // reserved connection's private queue (e.g. behind a first Prepare) will
    // never run. Settle that pipeline from onclose as well.
    const sent = sendPipeline(connection, wire, timing, statements, lockAt)
    const results =
      wire.length === 1
        ? await sent
        : await new Promise<PromiseSettledResult<Rows>[]>((resolve, reject) => {
            closeListeners.add(reject)
            void sent.then(resolve, reject).finally(() => closeListeners.delete(reject))
          })
    // Keep the result indices of the original steps. Charge a failed timeout
    // adjustment to the query it prevented, ahead of the ensuing 25P02.
    let index = 0
    const mapped = steps.map((step) => {
      const check = remaining && step.budgeted ? results[index++] : undefined
      const result = results[index++] as PromiseSettledResult<Rows>
      if (check?.status === 'rejected' && errorCode(check.reason) === '25P02') return result
      const failure = check?.status === 'rejected' ? check : result
      if (failure.status === 'fulfilled') return failure
      return { status: 'rejected' as const, reason: writeFailure(failure.reason) }
    })
    const idle = results[index]
    if (idle?.status === 'rejected' && errorCode(idle.reason) !== '25P02') {
      mapped[mapped.length - 1] = { status: 'rejected', reason: writeFailure(idle.reason) }
    }
    return mapped
  }

  const live = (): void => {
    if (closed) throw new Error('driver session is closed')
    if (timedOut) throw timedOut
    if (lost !== undefined) throw lost
  }
  /** Only the write lane's session writes; a reader's write would autocommit outside the lane. */
  const assertMayWrite = (statements: readonly Statement[]): void => {
    if (role === 'writer' || role === 'exclusive') return
    const write = statements.find((statement) => statement.intent === 'write')
    if (write) throw new Error(`cannot write on a ${role} session: ${write.sql}`)
  }
  /** Take the pending BEGIN, if any, as the first step of the next pipeline. */
  const takePendingBegin = (): Step[] => {
    if (state.kind !== 'pending') return []
    const begin = state.begin
    state = OPEN
    return beginSteps(begin)
  }
  /**
   * The workspace lock's steps, for a write in `context`; none for a global write. A write of a
   * workspace this process holds live takes the fenced form (POD-8469); one it lost is refused
   * here, before any round trip.
   */
  const lockSteps = (context: StoreContext | undefined): Step[] => {
    if (context?.kind !== 'workspace') return []
    const fence = ownerFenceOf(context)
    if (fence.kind === 'lost') throw new WorkspaceOwnershipLost(context.workspaceId, fence.epoch)
    const system = passesSuspension(context)
    const lock: Step =
      fence.kind === 'held'
        ? {
            sql: tagged()(system ? WORKSPACE_LOCK_SYSTEM_FENCED : WORKSPACE_LOCK_FENCED),
            params: [context.workspaceId, String(fence.epoch)],
          }
        : {
            sql: tagged()(system ? WORKSPACE_LOCK_SYSTEM : WORKSPACE_LOCK),
            params: [context.workspaceId],
          }
    return [{ sql: setLockTimeout }, lock]
  }
  /**
   * The failure of the lock steps, which end at index `lockAt` of `results`, or
   * undefined. A lock timeout there is busy: nothing of the body has applied.
   */
  const lockFailure = (
    results: readonly PromiseSettledResult<Rows>[],
    lockAt: number,
    context: StoreContext | undefined,
  ): unknown => {
    if (context?.kind !== 'workspace') return undefined
    for (let at = 0; at <= lockAt; at++) {
      const result = results[at]
      if (result?.status !== 'rejected') continue
      const code = errorCode(result.reason)
      if (code === NO_FEED_ROW) return new WorkspaceFeedRowMissingError(context.workspaceId)
      if (code === SUSPENDED && ownerLost(result.reason)) {
        // Another process took the workspace over (POD-8469): this one stops acting on it.
        const fence = ownerFenceOf(context)
        const epoch = fence.kind === 'none' ? 0 : fence.epoch
        context.owner?.lose(epoch)
        return new WorkspaceOwnershipLost(context.workspaceId, epoch)
      }
      if (code === SUSPENDED)
        return new WorkspaceSuspendedError(context.workspaceId, suspendedLevelOf(result.reason))
      if (code === LOCK_NOT_AVAILABLE) markBusy(result.reason)
      return result.reason
    }
    return undefined
  }
  const rollbackQuietly = async (): Promise<void> => {
    if (lost) return
    try {
      await pipeline(connection, [{ sql: 'ROLLBACK' }])
    } catch {
      // The connection is gone; postgres.js ends its transaction with it.
    }
  }

  /**
   * A root unit: one statement or a batch outside any transaction. Reads and a single
   * self-hosted global write autocommit; anything else is wrapped `BEGIN; [lock;] …; COMMIT` and
   * pipelined, so it is atomic and costs one round trip.
   */
  const runAtRoot = async (statements: readonly Statement[]): Promise<StatementResult[]> => {
    const writes = statements.some((statement) => statement.intent === 'write')
    // A workspace handle's root statement names its workspace (context.ts,
    // `runRootStatementIn`); a global one names none and takes no lock.
    const context = writes ? (currentStoreContext() ?? rootStatementContext()) : undefined
    const locked = context?.kind === 'workspace'
    if (statements.length === 1 && !locked && !(writes && ordinaryBudget !== undefined)) {
      const [statement] = statements as [Statement]
      const [result] = await pipeline(connection, stepsOf([statement]), 1)
      if (result?.status === 'rejected') throw result.reason
      return [statementResult(statement, settledRows(result))]
    }
    const head: Step[] = [...beginSteps(writes ? BEGIN_WRITE : BEGIN_READ), ...lockSteps(context)]
    if (locked) timing.begin(context.workspaceId)
    const results = await pipeline(
      connection,
      [...head, ...stepsOf(statements), { sql: 'COMMIT', budgeted: true }],
      statements.length,
      locked ? head.length - 1 : -1,
    )
    write = undefined
    // A failed lock aborted the transaction: the statements behind it failed with
    // 25P02 and the COMMIT rolled back, so nothing applied.
    const locking = lockFailure(results, head.length - 1, context)
    if (locking !== undefined) {
      timing.end('acquisition-failed')
      throw locking
    }
    const failure = firstFailure(results)
    if (failure !== undefined) {
      const ending = results.at(-1)
      timing.end(
        ending?.status === 'fulfilled' && ending.value.command === 'ROLLBACK'
          ? 'rolled-back'
          : 'failed',
      )
      throw failure
    }
    const commit = settledRows(results.at(-1))
    timing.end(commit.command === 'ROLLBACK' ? 'rolled-back' : 'committed')
    if (commit.command === 'ROLLBACK') throw new PgTransactionAbortedError()
    return statements.map((statement, index) =>
      statementResult(statement, settledRows(results[head.length + index])),
    )
  }

  return {
    onWriteTimeout(notify) {
      expire = notify
    },
    async execute(statement) {
      live()
      assertMayWrite([statement])
      if (state.kind === 'none') return (await runAtRoot([statement]))[0] as StatementResult
      const steps = [...takePendingBegin(), ...replanSteps(), ...stepsOf([statement])]
      const results = await pipeline(connection, steps, 1)
      const failure = firstFailure(results)
      if (failure !== undefined) throw failure
      countWritten([statement], results, steps.length - 1)
      return statementResult(statement, settledRows(results.at(-1)))
    },

    async executeBatch(statements) {
      live()
      if (statements.length === 0) return []
      assertMayWrite(statements)
      if (state.kind === 'none') return await runAtRoot(statements)
      // Inside a transaction the transaction is not the batch's boundary: a savepoint
      // of its own, so a caller that catches the failure keeps a clean transaction.
      const boundary = `podium_batch_${nextBatchBoundary++}`
      const head = [...takePendingBegin(), ...replanSteps(), { sql: `SAVEPOINT ${boundary}` }]
      const results = await pipeline(
        connection,
        [...head, ...stepsOf(statements), { sql: `RELEASE SAVEPOINT ${boundary}` }],
        statements.length,
      )
      const failure = firstFailure(results)
      if (failure !== undefined) {
        if (timedOut) throw timedOut
        const undo = await pipeline(connection, [
          { sql: `ROLLBACK TO SAVEPOINT ${boundary}` },
          { sql: `RELEASE SAVEPOINT ${boundary}` },
        ])
        const undoFailure = firstFailure(undo)
        if (undoFailure !== undefined)
          throw new AggregateError([failure, undoFailure], String(failure))
        throw failure
      }
      countWritten(statements, results, head.length)
      return statements.map((statement, index) =>
        statementResult(statement, settledRows(results[head.length + index])),
      )
    },

    async begin(lane: Lane) {
      live()
      if (state.kind !== 'none') throw new Error('a transaction is already open on this session')
      growthEnds()
      if (lane === 'exclusive') return
      if (lane === 'read') {
        state = { kind: 'pending', begin: BEGIN_READ }
        return
      }
      if (role !== 'writer') throw new Error(`cannot write on a ${role} session`)
      const context = currentStoreContext()
      if (context?.kind !== 'workspace') {
        state = { kind: 'pending', begin: BEGIN_WRITE }
        return
      }
      const steps: Step[] = [...beginSteps(BEGIN_WRITE), ...lockSteps(context)]
      timing.begin(context.workspaceId)
      const results = await pipeline(connection, steps, 0, steps.length - 1)
      const failure = lockFailure(results, steps.length - 1, context)
      if (failure !== undefined) {
        timing.end('acquisition-failed')
        if (results[0]?.status === 'fulfilled') await rollbackQuietly()
        write = undefined
        throw failure
      }
      state = OPEN
    },

    async commit() {
      live()
      growthEnds()
      if (state.kind !== 'open') {
        state = NONE
        return
      }
      state = NONE
      const [result] = await pipeline(connection, [{ sql: 'COMMIT', budgeted: true }])
      write = undefined
      if (result?.status === 'rejected') {
        timing.end('failed')
        throw result.reason
      }
      const aborted = settledRows(result).command === 'ROLLBACK'
      timing.end(aborted ? 'rolled-back' : 'committed')
      if (aborted) throw new PgTransactionAbortedError()
    },

    async rollback() {
      if (closed) throw new Error('driver session is closed')
      write = undefined
      growthEnds()
      if (state.kind !== 'open') {
        state = NONE
        return
      }
      if (lost !== undefined) {
        // Postgres rolled the transaction back when it ended the session.
        state = NONE
        timing.end('failed')
        return
      }
      state = NONE
      const [result] = await pipeline(connection, [{ sql: 'ROLLBACK' }])
      timing.end(result?.status === 'fulfilled' ? 'rolled-back' : 'failed')
      if (result?.status === 'rejected') throw result.reason
    },

    async enterSavepoint(name) {
      live()
      const results = await pipeline(connection, [
        ...takePendingBegin(),
        { sql: `SAVEPOINT ${name}` },
      ])
      const failure = firstFailure(results)
      if (failure !== undefined) throw failure
    },

    async releaseSavepoint(name) {
      live()
      const [result] = await pipeline(connection, [{ sql: `RELEASE SAVEPOINT ${name}` }])
      if (result?.status === 'rejected') throw result.reason
    },

    async rollbackToSavepoint(name) {
      live()
      const [result] = await pipeline(connection, [{ sql: `ROLLBACK TO SAVEPOINT ${name}` }])
      if (result?.status === 'rejected') throw result.reason
    },

    async close() {
      if (closed) return
      closed = true
      runtimeCounters.poolInUse--
      if (lost !== undefined) {
        // A FATAL response arrives just before the socket closes. Wait for
        // postgres.js to put the connection in its closed queue before the next
        // reserve: a reservation queued during that transition can be lost.
        if (watched?.onclose === onConnectionClose) {
          await new Promise<void>((resolve) => closeListeners.add(() => resolve()))
        }
        // postgres.js has already taken the closed connection back, and may have
        // reconnected it for another lease: releasing it here would free that lease's.
        if (state.kind === 'open') timing.end('failed')
        state = NONE
        return
      }
      // The scheduler always ends the transaction first; a connection must never go
      // back to the pool inside one, so a session closed with one open rolls it back.
      if (state.kind === 'open') {
        await rollbackQuietly()
        timing.end('rolled-back')
      }
      state = NONE
      if (watched?.onclose === onConnectionClose) watched.onclose = null
      connection.release()
    },
  }
}

/**
 * The pool's split between write slots and reads [POD-6996, POD-6958 design 2.4].
 *
 * Every write slot and every read body holds a pooled connection for its whole lease,
 * so the two together may not ask for more than the pool: a lease past it would wait
 * in postgres.js's queue and then fail as busy after the acquisition timeout, under
 * load rather than at startup. A split that adds up to more is refused here instead.
 * The default gives half the pool to writes (workspaces writing in parallel is what
 * the per-workspace lock is for) and the rest to reads.
 */
function pgLanes(poolSize: number, options: PgDriverOptions): LanePolicy {
  const ordinary = Math.max(1, Math.floor(poolSize / 2))
  // Keep the five normal writers in a ten-connection pool. Fund the reserve
  // from the read side only when it leaves at least one dedicated reader.
  const spare = options.hostedWrites && ordinary + (options.readConcurrency ?? 1) < poolSize ? 1 : 0
  const writeSlots = Math.floor(options.writeSlots ?? ordinary + spare)
  if (!Number.isInteger(writeSlots) || writeSlots < 1) {
    throw new Error(`pg driver: writeSlots must be a positive integer, got ${options.writeSlots}`)
  }
  const readConcurrency = Math.max(0, Math.floor(options.readConcurrency ?? poolSize - writeSlots))
  if (!Number.isInteger(readConcurrency) || writeSlots + readConcurrency > poolSize) {
    throw new Error(
      `pg driver: ${writeSlots} write slots and ${readConcurrency} concurrent reads need ` +
        `${writeSlots + readConcurrency} connections, more than the pool of ${poolSize}`,
    )
  }
  return {
    readConcurrency,
    workspaceWrites: writeSlots,
    ...(options.hostedWrites && writeSlots > 1
      ? { reserveWriteAfterMs: RESERVE_WRITE_AFTER_MS }
      : {}),
  }
}

function replanThreshold(value: number | null | undefined): number | null {
  if (value === null) return null
  const threshold = value ?? DEFAULT_REPLAN_ROWS_WRITTEN
  if (!Number.isInteger(threshold) || threshold < 1) {
    throw new Error(`pg driver: replanRowsWritten must be a positive integer, got ${value}`)
  }
  return threshold
}

/** Open a Postgres store driver over a new pool on `options.url`. */
export function createPgStoreDriver(options: PgDriverOptions): PgStoreDriver {
  const poolSize = Math.max(1, Math.floor(options.poolSize ?? DEFAULT_POOL_SIZE))
  // Before the pool exists, so a refused split leaves nothing to end.
  const lanes = pgLanes(poolSize, options)
  const acquireTimeoutMs = options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS
  const writeBudgetMs =
    options.writeBudgetMs ?? (options.hostedWrites ? hostedWriteBudget() : DEFAULT_WRITE_BUDGET_MS)
  if (!Number.isInteger(writeBudgetMs) || writeBudgetMs < 1 || writeBudgetMs > MAX_TIMEOUT_MS) {
    throw new Error(
      `pg driver: writeBudgetMs must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, got ${options.writeBudgetMs}`,
    )
  }
  const config: SessionConfig = {
    idleInTransactionMs: options.writeBudgetMs ?? DEFAULT_WRITE_BUDGET_MS,
    writeTimeoutMs: options.hostedWrites ? writeBudgetMs : undefined,
    lockTimeoutMs: Math.max(1, Math.floor(options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS)),
    baseline: new PlainRoundTripBaseline(),
    replanRowsWritten: replanThreshold(options.replanRowsWritten),
    queryTags: options.queryTags ?? queryTagModeFrom(),
  }
  const sql = postgres(options.url, {
    max: poolSize,
    prepare: true,
    connect_timeout: options.connectTimeoutSeconds ?? DEFAULT_CONNECT_TIMEOUT_SECONDS,
    // POD-7766: a read-only pool (the Sync process) refuses every write in the engine.
    connection:
      options.readOnly === true
        ? { ...PG_CONNECTION_PARAMETERS, default_transaction_read_only: 'on' }
        : PG_CONNECTION_PARAMETERS,
    types: pgTypeHandlers({
      strictTimestamps: options.strictTimestamps ?? strictTimestampsFromEnvironment(),
    }) as unknown as Record<string, postgres.PostgresType>,
    onnotice: () => undefined,
    // A measurement's count of the texts each connection prepares (pg-statement-figures.ts):
    // postgres.js calls `debug` with the connection's id for every query it builds.
    ...(pgStatementFiguresCollecting() ? { debug: pgStatementTextNoter() } : {}),
  })
  const limits: DriverLimits = {
    writeBudgetMs,
    busyRetry: options.busyRetry ?? PG_BUSY_RETRY,
  }
  let closed = false

  /** A pooled connection for one lease, or busy after the acquisition timeout. */
  const reserve = async (): Promise<Reserved> => {
    if (closed) throw new Error('pg driver is closed')
    // THE POOL IS THE PROCESS'S (POD-8104): a reservation may open a connection, whose socket
    // and callbacks outlive the call that asked first, so the pool's queue is entered outside
    // any workspace's log context. The caller's own continuation keeps its context.
    const started = performance.now()
    const reserving = runOutsideLogContext(() => sql.reserve() as Promise<Reserved>)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PgPoolTimeoutError(acquireTimeoutMs)), acquireTimeoutMs)
    })
    try {
      const lease = await Promise.race([reserving, timeout])
      runtimeCounters.poolInUse++
      return lease
    } catch (error) {
      if (error instanceof PgPoolTimeoutError) {
        // The reservation may still be granted later; hand it straight back.
        reserving.then(
          (connection) => connection.release(),
          () => undefined,
        )
      }
      const code = errorCode(error)
      if (error instanceof PgPoolTimeoutError || (code && CONNECTION_BUSY_CODES.has(code))) {
        markBusy(error)
      }
      throw error
    } finally {
      runtimeCounters.poolWait.record(performance.now() - started)
      clearTimeout(timer)
    }
  }

  return {
    kind: 'postgres',
    dialect: 'pg',
    lanes,
    limits,
    classify(error: unknown): FailureClass {
      return error !== null && typeof error === 'object' && busyAtAcquisition.has(error)
        ? 'busy'
        : 'fatal'
    },
    async open(lane) {
      const connection = await reserve()
      const role: SessionRole =
        lane === 'read' ? 'reader' : lane === 'exclusive' ? 'exclusive' : 'writer'
      // The server reports its version at connection startup, before reserve resolves.
      const nativeTimeout =
        options.hostedWrites && Number.parseInt(String(sql.parameters.server_version), 10) >= 17
      return createSession(connection, role, config, nativeTimeout)
    },
    async openReader() {
      return createSession(await reserve(), 'detached-reader', config)
    },
    client(route: StatementRouter, routeBatch: BatchRouter): QueryClient {
      return queryClientOver(route, routeBatch)
    },
    async close() {
      if (closed) return
      closed = true
      await sql.end({ timeout: 5 })
      options.onClose?.()
    },
  }
}

export interface PgStoreExecutorOptions
  extends Omit<StoreExecutorOptions<QueryClient>, 'driver' | 'queryLayer'>,
    PgDriverOptions {
  /**
   * The Postgres tables the store's queries build on. Until POD-6978's Postgres schema
   * exists, the opener supplies the twins it has (a test's own); default none.
   */
  readonly pgTables?: PgTableSet
}

/** The Postgres composition root: one driver and its executor. */
export function createPgStoreExecutor(
  options: PgStoreExecutorOptions,
): RootStoreExecutor<QueryClient> {
  const {
    url,
    hostedWrites,
    poolSize,
    writeSlots,
    readConcurrency,
    lockTimeoutMs,
    acquireTimeoutMs,
    connectTimeoutSeconds,
    writeBudgetMs,
    busyRetry,
    strictTimestamps,
    onClose,
    replanRowsWritten,
    queryTags,
    pgTables,
    ...executor
  } = options
  const driverOptions: PgDriverOptions = {
    url,
    ...(hostedWrites !== undefined ? { hostedWrites } : {}),
    ...(poolSize !== undefined ? { poolSize } : {}),
    ...(writeSlots !== undefined ? { writeSlots } : {}),
    ...(readConcurrency !== undefined ? { readConcurrency } : {}),
    ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}),
    ...(acquireTimeoutMs !== undefined ? { acquireTimeoutMs } : {}),
    ...(connectTimeoutSeconds !== undefined ? { connectTimeoutSeconds } : {}),
    ...(writeBudgetMs !== undefined ? { writeBudgetMs } : {}),
    ...(busyRetry !== undefined ? { busyRetry } : {}),
    ...(strictTimestamps !== undefined ? { strictTimestamps } : {}),
    ...(onClose !== undefined ? { onClose } : {}),
    ...(replanRowsWritten !== undefined ? { replanRowsWritten } : {}),
    ...(queryTags !== undefined ? { queryTags } : {}),
  }
  return createStoreExecutor<QueryClient>({
    driver: createPgStoreDriver(driverOptions),
    queryLayer: pgQueryLayer(pgTables ?? {}),
    ...executor,
  })
}
