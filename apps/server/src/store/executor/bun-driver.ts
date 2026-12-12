/**
 * The bun:sqlite implementation of {@link StoreDriver} [POD-3248].
 *
 * The engine is synchronous and in-process, so this driver adds no concurrency
 * of its own: it hands out ONE session at a time on the shared connection and
 * lets the scheduler's size-one queue be the thing that serialises. That is
 * deliberate — SQLite's busy wait is synchronous, so a second connection waiting
 * for the write lock would block the very loop the first connection's `await`
 * needs (spec §2.8). Serialisation is done by whoever hands out the connection.
 *
 * The one place a second connection IS correct is {@link openReader}: a WAL
 * reader does not wait for the writer, so the committed-view read
 * (`store.outsideTransaction`) gets its own handle instead of deadlocking on the
 * queue. It is supplied by the caller precisely because it needs WAL and a real
 * file, which not every caller has.
 */

import type { SqlDatabase, SqlStatement } from '@podium/runtime/sqlite'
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
  Statement,
  StatementResult,
  StatementRouter,
  StoreDriver,
} from './driver'
import { NO_BUSY_RETRY, queryClientOver, UNBOUNDED_WRITE_BUDGET_MS } from './driver'
import { WorkspaceOwnershipLost, WorkspaceSuspendedError } from './errors'
import { createStoreExecutor, type RootStoreExecutor, type StoreExecutorOptions } from './executor'
import { attachLaneIntentAudit } from './lane-intent-audit'
import {
  installQueryAttributionProbe,
  instrumentDriver,
  statementProbeHubFor,
} from './statement-probe'
import { ownerFenceOf, passesSuspension, type StoreContext } from './transaction-context'

/**
 * THE SUSPENSION CHECK ON SQLITE (POD-8490). Postgres refuses a suspended workspace in its
 * write lock (`pg-driver.ts`); SQLite has no row lock, and its write lock (`BEGIN IMMEDIATE`)
 * is the file's, so the write path reads the workspace's `sync_feed.suspended_level` inside
 * the write transaction, after the lock, and refuses before the body runs. A system write
 * (`SystemWrite`) passes. Driver-internal: the statement probe does not count it.
 */
const SUSPENDED_LEVEL_SQL = 'SELECT suspended_level AS level FROM sync_feed WHERE workspace_id = ?'
/**
 * THE OWNER FENCE ON SQLITE (POD-8469): for a write of a workspace this process holds live
 * (`LiveOwnership`, `transaction-context.ts`), the same read takes the row's owner number too,
 * inside the write lock and before the first write, and the write is refused when another
 * process took the workspace over. One statement either way: the fence adds none.
 */
const FENCED_SQL =
  'SELECT suspended_level AS level, live_epoch AS epoch FROM sync_feed WHERE workspace_id = ?'

/**
 * A database without the column (a test's own `sync_feed`, a file before its migration) has
 * no suspension to read. Nothing else is forgiven.
 */
function missingSuspensionColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : ''
  return /no such (table: sync_feed|column: suspended_level)/.test(message)
}

export interface BunDriverOptions {
  /** The shared connection. The scheduler's queue owns it. */
  database: SqlDatabase
  /**
   * Opens a SECOND, read-only connection to the same database for the
   * committed-view read. Omit it and `outsideTransaction` refuses from inside a
   * body rather than deadlocking.
   */
  openReader?: () => SqlDatabase
  /** Called once when the driver closes, after the connections are closed. */
  onClose?: () => void
  /**
   * THE STORE'S WRITER CONNECTION, ONE OF POSSIBLY SEVERAL ON THE FILE (POD-7704).
   * Absent, the driver is what it always was: the only writer, its busy wait the
   * connection's own synchronous `busy_timeout`. Present, see {@link SqliteWriterOptions}.
   */
  writer?: SqliteWriterOptions
}

/**
 * A WRITER CONNECTION OF A FILE THAT MAY HAVE ANOTHER WRITER (POD-7704).
 *
 * The server and a second writer (a second server process with its own connection: the
 * background worker, POD-7291) each hold a connection to the same WAL file
 * and take its one write lock in turn with `BEGIN IMMEDIATE`. The lock decides who writes.
 * Three things change for such a connection:
 *
 * 1. IT NEVER WAITS SYNCHRONOUSLY FOR THE LOCK. SQLite's busy wait sleeps inside the call,
 *    which on the server is a stalled event loop. So `busy_timeout` is 0, and a
 *    `BEGIN IMMEDIATE` (or the implicit transaction of a batch or of one write) that finds
 *    the lock held fails at once, before any of the unit ran. The driver classifies that
 *    `busy` and the scheduler retries it with `busyRetry`, awaiting between tries, for at
 *    most its `maxWaitMs`. The EXCLUSIVE lane is the one exception: its statements
 *    (`ANALYZE`, a checkpoint, the transfer fence) write in autocommit and are rare and
 *    operator-driven, so for its lease the connection waits synchronously as before,
 *    {@link EXCLUSIVE_BUSY_TIMEOUT_MS}.
 * 2. A BACKGROUND WRITER LEAVES A GAP. SQLite's lock is not a queue: a writer that commits
 *    and begins again at once takes the lock back before a waiting one has polled it free,
 *    so the server's write could wait for a whole run of the other's transactions. The
 *    second writer therefore waits `pauseBetweenTransactionsMs` after each of its write
 *    transactions ends before it begins the next, longer than the server's longest retry
 *    delay, so a waiting server always finds the lock free in that gap. Its wait for the
 *    lock is then one transaction of the other writer and one retry delay.
 *
 * Nothing on the connection remembers rows between operations (POD-8387), so neither writer
 * needs to know when the other committed: every read reads the file.
 */
export interface SqliteWriterOptions {
  /**
   * Run once a write transaction holds the lock, before its body: a second writer checks
   * there that the file still takes its writes (`secondWriterGuard`). A throw rolls the
   * transaction back; a {@link SecondWriterPausedError} is retried like a held lock. With
   * it set, a write outside a transaction runs in one of its own, so the check runs there too.
   */
  readonly insideLock?: () => void
  /** A background writer's gap after each write transaction, in ms. Absent: none. */
  readonly pauseBetweenTransactionsMs?: number
  /** The bounded async retry of a busy acquisition. Default {@link SQLITE_WRITER_BUSY_RETRY}. */
  readonly busyRetry?: BusyRetryPolicy
}

/** A writer connection's busy timeout outside the exclusive lane: never wait inside a call. */
export const WRITER_BUSY_TIMEOUT_MS = 0
/** The exclusive lane's synchronous busy wait, the connection's setting before POD-7704. */
export const EXCLUSIVE_BUSY_TIMEOUT_MS = 5000

/**
 * The server's retry of a busy acquisition: 1 ms, then 2 ms, for at most 5 s (the 5 s the
 * synchronous `busy_timeout` gave). A short top delay on purpose: each try is one
 * `BEGIN IMMEDIATE` that fails without I/O, and the server's wait for the lock is the other
 * writer's transaction plus at most one delay.
 */
export const SQLITE_WRITER_BUSY_RETRY: BusyRetryPolicy = {
  attempts: Number.POSITIVE_INFINITY,
  initialDelayMs: 1,
  maxDelayMs: 2,
  maxWaitMs: 5000,
}

/**
 * A background writer's retry: the same delays, for at most 30 s. It yields to the server,
 * so under a busy server it waits longer; past this its job fails and runs again later.
 */
export const SQLITE_BACKGROUND_WRITER_BUSY_RETRY: BusyRetryPolicy = {
  ...SQLITE_WRITER_BUSY_RETRY,
  maxWaitMs: 30_000,
}

/**
 * A background writer's gap between its write transactions: more than twice the server's
 * longest retry delay, so a server waiting for the lock tries at least once inside it.
 */
export const SECOND_WRITER_PAUSE_MS = 5

/**
 * A second writer's WAL auto-checkpoint, in pages: a quarter of SQLite's default 1,000, which
 * the server keeps. SQLite checkpoints inside the commit that leaves the WAL past the limit,
 * synchronously, and on the server that commit blocks its event loop: every request waits.
 * The background writer writes most of the pages, so with the lower limit its own commits
 * cross it first and it checkpoints in its own process, after its lock is released. The
 * server still checkpoints when there is no second writer, as before.
 */
export const SECOND_WRITER_WAL_AUTOCHECKPOINT_PAGES = 250

/**
 * A second writer may not write now, for a while (`secondWriterGuard`: the server is booting
 * and its change capture is off). Classified `busy`: the transaction is retried like one that
 * found the lock held, within the writer's `busyRetry`.
 */
export class SecondWriterPausedError extends Error {
  constructor(reason: string) {
    super(`the second writer waits: ${reason}`)
    this.name = 'SecondWriterPausedError'
  }
}

/** Whether `error` is SQLite's "the lock is held" (`SQLITE_BUSY` and its extended codes). */
export function isSqliteBusy(error: unknown): boolean {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 4; depth++) {
    const coded = at as Error & { code?: unknown; errno?: unknown }
    if (typeof coded.code === 'string' && coded.code.startsWith('SQLITE_BUSY')) return true
    if (typeof coded.errno === 'number' && (coded.errno & 0xff) === 5) return true
    at = at.cause
  }
  return false
}

/**
 * Reads take the write slot: with one connection there is no second lane, and a
 * read outside a transaction waiting behind an open body is exactly today's
 * behaviour.
 */
const BUN_LANES: LanePolicy = { readConcurrency: 0 }

/**
 * In-process and single-writer by construction: no server ends a transaction
 * under us, and the scheduler's size-one queue means a second writer never
 * reaches the engine, so there is no busy error to retry. Both numbers are
 * DECLARED rather than assumed by the scheduler, because the remote driver's
 * are neither (spec §6 rule 7: about 9 s and a real busy shape on Turso).
 */
const BUN_LIMITS: DriverLimits = {
  writeBudgetMs: UNBOUNDED_WRITE_BUDGET_MS,
  busyRetry: NO_BUSY_RETRY,
}

export function createBunSqliteDriver(options: BunDriverOptions): StoreDriver<QueryClient> {
  const readers: SqlDatabase[] = []
  const writer = options.writer === undefined ? undefined : writerState(options)
  /**
   * ONE prepared-statement cache per CONNECTION, owned here and cleared only
   * when that connection closes.
   *
   * It used to live inside `session()`, which is built fresh for every scheduler
   * lease over the same connection — so every root operation re-prepared every
   * statement it used, which is the opposite of what the cache is for and would
   * make a converted repository slower than the raw one it replaced.
   */
  const caches = new Map<SqlDatabase, Map<string, SqlStatement>>()
  const cacheFor = (db: SqlDatabase): Map<string, SqlStatement> => {
    const existing = caches.get(db)
    if (existing) return existing
    const made = new Map<string, SqlStatement>()
    caches.set(db, made)
    return made
  }
  let closed = false
  return {
    kind: 'bun-sqlite',
    lanes: BUN_LANES,
    limits: options.writer === undefined ? BUN_LIMITS : writerLimits(options.writer),
    ...(writer === undefined
      ? {}
      : {
          classify: (error: unknown): FailureClass =>
            isSqliteBusy(error) || error instanceof SecondWriterPausedError ? 'busy' : 'fatal',
        }),
    async open(lane) {
      if (closed) throw new Error('bun-sqlite driver is closed')
      if (writer === undefined) {
        return session(
          options.database,
          lane === 'read' ? 'shared-read' : 'owner',
          cacheFor(options.database),
        )
      }
      // A background writer keeps its gap here, before the lease's first statement: the
      // statements themselves run synchronously (`beginImmediate`).
      if (lane !== 'read') {
        const waiting = writer.pause()
        if (waiting !== undefined) await waiting
      }
      const exclusive = lane === 'exclusive'
      if (exclusive) options.database.exec(`PRAGMA busy_timeout = ${EXCLUSIVE_BUSY_TIMEOUT_MS}`)
      return session(
        options.database,
        lane === 'read' ? 'shared-read' : 'owner',
        cacheFor(options.database),
        exclusive
          ? () => options.database.exec(`PRAGMA busy_timeout = ${WRITER_BUSY_TIMEOUT_MS}`)
          : undefined,
        writer,
      )
    },
    ...(options.openReader
      ? {
          async openReader(): Promise<DriverSession> {
            if (closed) throw new Error('bun-sqlite driver is closed')
            const handle = (options.openReader as () => SqlDatabase)()
            readers.push(handle)
            return session(handle, 'detached-reader', cacheFor(handle), () => {
              handle.close()
              caches.delete(handle)
              const at = readers.indexOf(handle)
              if (at >= 0) readers.splice(at, 1)
            })
          },
        }
      : {}),
    client(route: StatementRouter, routeBatch: BatchRouter): QueryClient {
      return queryClientOver(route, routeBatch)
    },
    async close() {
      if (closed) return
      closed = true
      for (const handle of readers.splice(0)) handle.close()
      options.database.close()
      caches.clear()
      options.onClose?.()
    },
  }
}

/** A writer connection's limits: the bounded async retry of a busy acquisition. */
function writerLimits(writer: SqliteWriterOptions): DriverLimits {
  return {
    writeBudgetMs: UNBOUNDED_WRITE_BUDGET_MS,
    busyRetry: writer.busyRetry ?? SQLITE_WRITER_BUSY_RETRY,
  }
}

/** What a writer connection's sessions share: its lock check and its gap. */
interface WriterState {
  readonly insideLock?: () => void
  /**
   * A background writer: wait out the gap since its last write transaction ended. Undefined
   * when there is nothing to wait for, so a caller with no gap to keep never awaits.
   */
  pause(): Promise<void> | undefined
  /** A write transaction (or an implicit one) ended now. */
  ended(): void
}

function writerState(options: BunDriverOptions): WriterState {
  const writer = options.writer as SqliteWriterOptions
  options.database.exec(`PRAGMA busy_timeout = ${WRITER_BUSY_TIMEOUT_MS}`)
  const gap = writer.pauseBetweenTransactionsMs ?? 0
  let endedAt = Number.NEGATIVE_INFINITY
  return {
    ...(writer.insideLock === undefined ? {} : { insideLock: writer.insideLock }),
    pause() {
      if (gap <= 0) return undefined
      const left = endedAt + gap - performance.now()
      if (left <= 0) return undefined
      return new Promise<void>((resolve) => setTimeout(resolve, Math.ceil(left)))
    },
    ended() {
      if (gap > 0) endedAt = performance.now()
    },
  }
}

type SessionRole = 'owner' | 'shared-read' | 'detached-reader'

function session(
  db: SqlDatabase,
  role: SessionRole,
  /**
   * One prepared statement per distinct SQL text, per connection — owned by the
   * DRIVER and passed in, because a lease is not a connection. bun:sqlite makes
   * `prepare` cheap but not free, and the repositories reuse a small, fixed set
   * of texts. A dynamic `IN` list is the case that would defeat it, which is why
   * the Stage A checklist asks about it.
   */
  prepared: Map<string, SqlStatement>,
  onClose?: () => void,
  writer?: WriterState,
): DriverSession {
  const statement = (sql: string): SqlStatement => {
    const hit = prepared.get(sql)
    if (hit) return hit
    const made = db.prepare(sql)
    prepared.set(sql, made)
    return made
  }
  let closed = false
  /**
   * Names the savepoint a batch inside an open transaction takes as its own
   * boundary. Per session and monotonic, so it can never collide with the
   * executor's `podium_nested_<depth>` frames or with another batch's.
   */
  let nextBatchBoundary = 1
  // Whether `begin` actually opened a transaction on this connection. `commit`
  // and `rollback` are no-ops when it did not, so the scheduler can drive the
  // same begin/commit shape on every lane and let the driver decide which lanes
  // need a transaction at all.
  let open = false
  const live = () => {
    if (closed) throw new Error('driver session is closed')
  }
  /**
   * Take the write lock: `BEGIN IMMEDIATE`. On a writer connection a held lock fails at
   * once (busy, retried above the transaction by the scheduler). Once the lock is held, no
   * other connection can commit until it is released, so this is where a second writer checks
   * that the file still takes its writes.
   *
   * SYNCHRONOUS ON PURPOSE. The statement probe counts a statement by the synchronous body
   * of `execute` and `executeBatch` (`statement-probe.ts`), so the lock and the statements
   * it guards run with no await before them. A background writer's gap is waited out
   * before that: when its lease opens, and in `begin`.
   */
  const beginImmediate = (): void => {
    db.exec('BEGIN IMMEDIATE')
    try {
      writer?.insideLock?.()
    } catch (error) {
      db.exec('ROLLBACK')
      writer?.ended()
      throw error
    }
  }
  /**
   * A session that is not the owner may not be written on.
   *
   * The `shared-read` role is the SAME connection as the owner, so bun would
   * happily autocommit a write issued on a read lease — outside the unit of
   * work and outside the write lane. The detached reader is read-only by
   * construction and would refuse with an engine error instead, which says the
   * same thing far less clearly. `intent` is DECLARED by the caller and never
   * read off `method`, which for an `INSERT ... RETURNING` says `all`.
   */
  const assertMayWrite = (request: Statement): void => {
    if (request.intent !== 'write' || role === 'owner') return
    throw new Error(`cannot write on a ${role} session: ${request.sql}`)
  }
  /**
   * Refuse a write of `context`'s workspace while it is suspended ({@link SUSPENDED_LEVEL_SQL}),
   * or once another process holds it live (the owner fence, {@link FENCED_SQL}).
   */
  const refuseIfSuspended = (context: StoreContext | undefined): void => {
    if (context?.kind !== 'workspace') return
    const fence = ownerFenceOf(context)
    if (fence.kind === 'lost') throw new WorkspaceOwnershipLost(context.workspaceId, fence.epoch)
    const system = passesSuspension(context)
    if (system && fence.kind === 'none') return
    let row: { level?: unknown; epoch?: unknown } | undefined | null
    try {
      row = statement(fence.kind === 'held' ? FENCED_SQL : SUSPENDED_LEVEL_SQL).get(
        context.workspaceId,
      ) as typeof row
    } catch (error) {
      if (missingSuspensionColumn(error)) return
      throw error
    }
    const level = row?.level
    if (!system && (level === 'suspended' || level === 'deleting')) {
      throw new WorkspaceSuspendedError(context.workspaceId, level)
    }
    if (fence.kind === 'held' && row != null && Number(row.epoch) !== fence.epoch) {
      context.owner?.lose(fence.epoch)
      throw new WorkspaceOwnershipLost(context.workspaceId, fence.epoch)
    }
  }
  const runOne = (request: Statement): StatementResult => {
    assertMayWrite(request)
    const st = statement(request.sql)
    const params = [...request.params]
    if (request.method === 'run') return { rows: [], run: st.run(...params) }
    if (request.method === 'get') {
      const row = st.get(...params)
      return { rows: row === undefined ? [] : [row] }
    }
    return { rows: st.all(...params) }
  }
  return {
    async execute(request: Statement): Promise<StatementResult> {
      live()
      const rootWrite = !open && request.intent === 'write' && role === 'owner'
      // A write outside a transaction is its own implicit one: it takes the lock too.
      if (writer === undefined || !rootWrite) {
        // One connection, statements run synchronously: nothing of this process runs between
        // the check and the write.
        if (rootWrite) refuseIfSuspended(rootStatementContext())
        return runOne(request)
      }
      if (writer.insideLock !== undefined) {
        // Checked inside the lock: the write runs in a transaction of its own.
        beginImmediate()
        try {
          refuseIfSuspended(rootStatementContext())
          const result = runOne(request)
          db.exec('COMMIT')
          return result
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        } finally {
          writer.ended()
        }
      }
      try {
        refuseIfSuspended(rootStatementContext())
        return runOne(request)
      } finally {
        writer.ended()
      }
    },
    async executeBatch(requests: readonly Statement[]): Promise<readonly StatementResult[]> {
      live()
      if (requests.length === 0) return []
      /**
       * ATOMIC, like the remote `client.batch` this stands in for: all of it
       * applies or none of it does. A read-only session has nothing to make
       * atomic; a writer gets a boundary either way.
       *
       * THE ENCLOSING TRANSACTION IS NOT THE BATCH'S BOUNDARY. It used to be
       * treated as one, so inside `transact` the statements ran in a bare loop:
       * a caller that CAUGHT the batch's error and let the outer body commit
       * committed the prefix that had already applied, which is precisely what
       * the contract says cannot happen. So an open transaction gets a
       * SAVEPOINT of its own, rolled back and released on failure, leaving the
       * transaction exactly as the batch found it.
       */
      const implicit = !open && role === 'owner'
      const boundary = open && role === 'owner' ? `podium_batch_${nextBatchBoundary++}` : undefined
      if (implicit) beginImmediate()
      else if (boundary) db.exec(`SAVEPOINT ${boundary}`)
      try {
        if (implicit && requests.some((request) => request.intent === 'write')) {
          refuseIfSuspended(rootStatementContext())
        }
        const results: StatementResult[] = []
        for (const request of requests) results.push(runOne(request))
        if (implicit) {
          db.exec('COMMIT')
          writer?.ended()
        } else if (boundary) db.exec(`RELEASE SAVEPOINT ${boundary}`)
        return results
      } catch (error) {
        if (implicit) {
          db.exec('ROLLBACK')
          writer?.ended()
        } else if (boundary) {
          db.exec(`ROLLBACK TO SAVEPOINT ${boundary}`)
          db.exec(`RELEASE SAVEPOINT ${boundary}`)
        }
        throw error
      }
    },
    async begin(lane: Lane) {
      live()
      // A read lane opens no transaction: the queue already gives it a snapshot
      // no writer can move under it, and the detached reader is read-only by
      // construction. `exclusive` opens nothing by contract.
      if (lane !== 'write') return
      if (role !== 'owner') throw new Error(`cannot write on a ${role} session`)
      const waiting = writer?.pause()
      if (waiting !== undefined) await waiting
      beginImmediate()
      try {
        refuseIfSuspended(currentStoreContext())
      } catch (error) {
        db.exec('ROLLBACK')
        writer?.ended()
        throw error
      }
      open = true
    },
    async commit() {
      live()
      if (!open) return
      open = false
      try {
        db.exec('COMMIT')
        writer?.ended()
      } catch (error) {
        writer?.ended()
        // A refused COMMIT (a deferred constraint: an undrained change
        // capture, POD-6920) leaves SQLite's transaction open. Name what was
        // left undrained, then roll it back so the connection is clean and
        // nothing of it is kept.
        const undrained = undrainedCapture(db)
        try {
          db.exec('ROLLBACK')
        } catch {
          // Already rolled back by SQLite (a non-deferred failure).
        }
        if (undrained === undefined) throw error
        throw new UndrainedChangeCapture(undrained, error)
      }
    },
    async rollback() {
      live()
      if (!open) return
      open = false
      try {
        db.exec('ROLLBACK')
      } finally {
        writer?.ended()
      }
    },
    async enterSavepoint(name) {
      live()
      db.exec(`SAVEPOINT ${name}`)
    },
    async releaseSavepoint(name) {
      live()
      db.exec(`RELEASE SAVEPOINT ${name}`)
    },
    async rollbackToSavepoint(name) {
      live()
      db.exec(`ROLLBACK TO SAVEPOINT ${name}`)
    },
    async close() {
      if (closed) return
      closed = true
      // The cache belongs to the connection, not to this lease: clearing it
      // here is what made it useless.
      onClose?.()
    },
  }
}

export interface BunStoreExecutorOptions extends Omit<StoreExecutorOptions<QueryClient>, 'driver'> {
  /** The driver's shared connection. */
  database: SqlDatabase
  /** See {@link BunDriverOptions.openReader}. */
  openReader?: () => SqlDatabase
  /** See {@link BunDriverOptions.onClose}. */
  onClose?: () => void
  /** See {@link BunDriverOptions.writer}. */
  writer?: SqliteWriterOptions
}

/**
 * The bun:sqlite composition root: one driver and executor factory for
 * SessionStore and direct repository tests [POD-3254]. Both paths bind their
 * repositories to the same scheduler and transaction routing.
 */
export function createBunStoreExecutor(
  options: BunStoreExecutorOptions,
): RootStoreExecutor<QueryClient> {
  const { database, openReader, onClose, writer, ...executor } = options
  const probes = statementProbeHubFor(database)
  installQueryAttributionProbe(probes)
  // Include direct executor and SessionStore constructions in corpus runs.
  // Ordinary production stores do not install the test lane's audit.
  if (process.env.PODIUM_STATEMENT_INTENT_REPORT) attachLaneIntentAudit(probes)
  return createStoreExecutor<QueryClient>({
    driver: instrumentDriver(
      createBunSqliteDriver({
        database,
        ...(openReader ? { openReader } : {}),
        ...(onClose ? { onClose } : {}),
        ...(writer ? { writer } : {}),
      }),
      probes,
    ),
    ...executor,
  })
}

/**
 * A write transaction changed rows a synced record reads and committed
 * without draining the change capture into the log (POD-6920): the database
 * refused it. The message names the first captured changes, which say what
 * wrote outside a change-log commit.
 */
export class UndrainedChangeCapture extends Error {
  constructor(rows: readonly string[], cause: unknown) {
    super(
      `write refused: it changed synced rows outside a change-log commit (undrained capture: ${rows.join('; ')})`,
      { cause },
    )
    this.name = 'UndrainedChangeCapture'
  }
}

/** The first captured changes of the open transaction, or undefined when
 *  there are none (the refusal was something else). */
function undrainedCapture(db: SqlDatabase): string[] | undefined {
  try {
    const rows = db
      .prepare('SELECT kind, source, op, old_key, new_key FROM sync_capture ORDER BY id LIMIT 5')
      .all() as {
      kind: string
      source: number
      op: string
      old_key: string | null
      new_key: string | null
    }[]
    if (rows.length === 0) return undefined
    return rows.map(
      (row) => `${row.kind}#${row.source} ${row.op} ${row.old_key ?? '-'} -> ${row.new_key ?? '-'}`,
    )
  } catch {
    return undefined
  }
}
