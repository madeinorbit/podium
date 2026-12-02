/**
 * THE REPORTS THAT WAIT FOR THE SERVER'S CONFIRMATION, IN THE DAEMON DATABASE (POD-7687).
 *
 * Every message the daemon has promised to deliver is one row of `reports` until the server
 * confirms it; `delivery_records` holds what the harness's delivery queue must still know about a
 * row it types into an agent. The rules on the outbox's write path are the ones an incident
 * taught (POD-4261, see `runtime-event-outbox.ts`):
 *
 * - AN ENQUEUE IS ONE INSERTED ROW AND ONE COMMIT, durable on disk before it returns.
 * - AN ACKNOWLEDGE IS ONE DELETED ROW. Its commit does not wait for the disk (POD-7438: a
 *   reconnect confirms its whole backlog in one burst, and an fsync per confirmation stalled the
 *   daemon for seconds). A process kill loses nothing; a power cut can lose a confirmation,
 *   which costs one repeat the server already ignores, never a report.
 * - NOTHING ON THOSE PATHS READS, REWRITES OR SERIALISES THE BACKLOG. Every statement there is a
 *   lookup or a write by key; the counts are kept in memory, read once at open and moved only
 *   after a commit, so a rolled-back transaction cannot move them.
 *
 * Only {@link ReportStore.list} reads the backlog, and only because its callers send all of it.
 *
 * A WRITE THAT FAILS (the disk is full) throws and rolls its transaction back, so the tables keep
 * their last committed state and every count stays true. The cause is logged, at most once a
 * minute while the failures go on, and the store goes on writing once there is room again.
 */
import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'

const log = createLogger('daemon:reports')

/** How often a run of failed writes is logged. */
const FAILURE_LOG_INTERVAL_MS = 60_000

/** One waiting report, as stored. */
export interface StoredReport {
  /** The id the server confirms. */
  readonly deliveryId: string
  /** The message's own `type`. */
  readonly type: string
  /** The whole message as JSON, exactly as it is sent. */
  readonly body: string
  /** Set for a value: only the newest report with this key waits. */
  readonly valueKey?: string
}

/** What the delivery queue keeps about one row it types; see `delivery_records` in schema.ts. */
export interface DeliveryRecordRow {
  readonly sessionId: string
  readonly rowId: string
  readonly storedAt?: string
  readonly startedAt?: string
  /** The newest delivery outcome as JSON. */
  readonly outcome?: string
}

/** A message the daemon promises to deliver. Its delivery id is assigned if it has none. */
export interface DurableMessage {
  readonly type: string
  readonly deliveryId?: string
}

export interface ReportStore {
  /** The database the store writes; a caller may wrap several calls in its `transaction`. */
  readonly db: DaemonDatabase
  /**
   * Store `report` at the end of the send order, in one transaction (the caller's, when one is
   * open). For a value, the waiting report with the same key is removed first and returned.
   * Returns `stored: false` when a report with this delivery id already waits with the same
   * body; throws when it waits with a different one.
   */
  insert(report: StoredReport): { stored: boolean; replaced?: StoredReport }
  /** The waiting report with this id and type, or `undefined`. */
  get(deliveryId: string, type: string): StoredReport | undefined
  /**
   * Remove the waiting report with this id and type and return it; `undefined` when there is
   * none. Joins the caller's transaction; otherwise one relaxed commit (see the header).
   */
  remove(deliveryId: string, type: string): StoredReport | undefined
  /** Every waiting report of one type, or of all types, in send order. Reads the backlog. */
  list(type?: string): StoredReport[]
  /** Every waiting report of the given types, in the one send order. Reads those types' rows. */
  listOf(types: readonly string[]): StoredReport[]
  /** How many reports of one type wait. Kept in memory: no read of the table. */
  count(type: string): number
  /**
   * Store any durable message for the server, in the same order as the other reports, and
   * return its delivery id (the message's own, or a new one). Joins the caller's transaction,
   * so a result and its report can be stored together.
   */
  enqueueDurable<M extends DurableMessage>(message: M): string
  /**
   * THE VALUE KIND (ADR 15 D6) for any durable message: store `message` under `key`, removing
   * the report that waits under the same key, and put it at the end of the send order under a
   * new delivery id. Joins the caller's transaction. Returns the message as stored, delivery id
   * included.
   */
  enqueueValue<M extends { readonly type: string }>(
    key: string,
    message: M,
  ): M & { deliveryId: string }
  readDeliveryRecord(sessionId: string, rowId: string): DeliveryRecordRow | undefined
  /** Insert or replace the record of `(sessionId, rowId)`. */
  writeDeliveryRecord(record: DeliveryRecordRow): void
  deleteDeliveryRecord(sessionId: string, rowId: string): void
  /** Run `fn` in one transaction whose commit waits for the disk. */
  transaction<T>(fn: () => T): T
  /** Run `fn` in one transaction whose commit does not wait for the disk; see the header. */
  relaxedTransaction<T>(fn: () => T): T
}

interface ReportRow {
  delivery_id: string
  type: string
  body: string
  value_key: string | null
}

interface RecordRow {
  session_id: string
  row_id: string
  stored_at: string | null
  started_at: string | null
  outcome: string | null
}

const toReport = (row: ReportRow): StoredReport => ({
  deliveryId: row.delivery_id,
  type: row.type,
  body: row.body,
  ...(row.value_key !== null ? { valueKey: row.value_key } : {}),
})

const toRecord = (row: RecordRow): DeliveryRecordRow => ({
  sessionId: row.session_id,
  rowId: row.row_id,
  ...(row.stored_at !== null ? { storedAt: row.stored_at } : {}),
  ...(row.started_at !== null ? { startedAt: row.started_at } : {}),
  ...(row.outcome !== null ? { outcome: row.outcome } : {}),
})

/** True for SQLite's and the file system's "no space left" errors. */
export function isDiskFull(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown }
  return (
    code === 'SQLITE_FULL' ||
    code === 'ENOSPC' ||
    (typeof message === 'string' && /database or disk is full|no space left/i.test(message))
  )
}

/**
 * The store on an open database. One per database: the counts it keeps are only true while it
 * makes every write to `reports`. Prepares its statements once.
 */
export function openReportStore(
  db: DaemonDatabase,
  opts: { readonly now?: () => number } = {},
): ReportStore {
  const connection = connectionOf(db)
  const { sql } = connection
  const now = opts.now ?? Date.now
  const statement = (text: string): SqlStatement => sql.prepare(text)
  const insertReport = statement(
    'INSERT INTO reports (delivery_id, type, value_key, body, enqueued_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT (delivery_id) DO NOTHING',
  )
  const selectById = statement(
    'SELECT delivery_id, type, body, value_key FROM reports WHERE delivery_id = ?',
  )
  const selectByKey = statement(
    'SELECT delivery_id, type, body, value_key FROM reports WHERE value_key = ?',
  )
  const deleteById = statement(
    'DELETE FROM reports WHERE delivery_id = ? AND type = ? ' +
      'RETURNING delivery_id, type, body, value_key',
  )
  const listAll = statement('SELECT delivery_id, type, body, value_key FROM reports ORDER BY seq')
  const listType = statement(
    'SELECT delivery_id, type, body, value_key FROM reports WHERE type = ? ORDER BY seq',
  )
  const selectRecord = statement(
    'SELECT session_id, row_id, stored_at, started_at, outcome FROM delivery_records ' +
      'WHERE session_id = ? AND row_id = ?',
  )
  const upsertRecord = statement(
    'INSERT INTO delivery_records (session_id, row_id, stored_at, started_at, outcome) ' +
      'VALUES (?, ?, ?, ?, ?) ON CONFLICT (session_id, row_id) DO UPDATE SET ' +
      'stored_at = excluded.stored_at, started_at = excluded.started_at, outcome = excluded.outcome',
  )
  const deleteRecord = statement('DELETE FROM delivery_records WHERE session_id = ? AND row_id = ?')

  // The one read of the whole table, at open; from here on the counts move with each commit.
  const counts = new Map<string, number>()
  for (const row of sql.prepare('SELECT type, COUNT(*) AS n FROM reports GROUP BY type').all() as {
    type: string
    n: number
  }[])
    counts.set(row.type, row.n)
  const moveCount = (type: string, by: number): void =>
    connection.afterCommit(() => counts.set(type, (counts.get(type) ?? 0) + by))

  let failures = 0
  let lastFailureLog = Number.NEGATIVE_INFINITY
  /** Nested guards (a store call inside {@link ReportStore.transaction}) leave it to the outer one. */
  let guardDepth = 0
  /** Log a failed write with its cause, at most once a minute while failures go on. */
  const guarded = <T>(what: string, run: () => T): T => {
    if (guardDepth > 0) return run()
    guardDepth += 1
    try {
      const result = run()
      if (failures > 0) {
        log.info('daemon report store writes again', { failedWrites: failures })
        failures = 0
        lastFailureLog = Number.NEGATIVE_INFINITY
      }
      return result
    } catch (error) {
      failures += 1
      const at = Date.now()
      if (at - lastFailureLog >= FAILURE_LOG_INTERVAL_MS) {
        lastFailureLog = at
        log.error(
          isDiskFull(error)
            ? 'daemon report store: the disk is full, so a report could not be stored; nothing ' +
                'was written and what was stored before is intact. Free disk space: the store ' +
                'goes on as soon as there is room.'
            : 'daemon report store: a write failed; nothing was written and what was stored ' +
                'before is intact',
          { write: what, failedWrites: failures, diskFull: isDiskFull(error), err: error },
        )
      }
      throw error
    } finally {
      guardDepth -= 1
    }
  }

  const insertInTransaction = (
    report: StoredReport,
  ): { stored: boolean; replaced?: StoredReport } => {
    let replaced: StoredReport | undefined
    if (report.valueKey !== undefined) {
      const row = selectByKey.get(report.valueKey) as ReportRow | undefined
      if (row) {
        if (row.delivery_id === report.deliveryId) {
          if (row.body === report.body) return { stored: false }
          throw new Error(
            `a value that replaces another needs a new delivery id: ${report.deliveryId}`,
          )
        }
        replaced = toReport(row)
        deleteById.run(row.delivery_id, row.type)
        moveCount(row.type, -1)
      }
    }
    const result = insertReport.run(
      report.deliveryId,
      report.type,
      report.valueKey ?? null,
      report.body,
      now(),
    )
    if (result.changes === 0) {
      const existing = selectById.get(report.deliveryId) as ReportRow | undefined
      if (existing && existing.body === report.body && existing.type === report.type)
        return { stored: false }
      throw new Error(`report delivery id collision: ${report.deliveryId}`)
    }
    moveCount(report.type, 1)
    return { stored: true, ...(replaced ? { replaced } : {}) }
  }

  const store: ReportStore = {
    db,
    insert(report) {
      return guarded('enqueue', () => db.transaction(() => insertInTransaction(report)))
    },
    get(deliveryId, type) {
      const row = selectById.get(deliveryId) as ReportRow | undefined
      return row && row.type === type ? toReport(row) : undefined
    },
    remove(deliveryId, type) {
      return guarded('acknowledge', () =>
        connection.relaxedTransaction(() => {
          const row = deleteById.get(deliveryId, type) as ReportRow | undefined
          if (!row) return undefined
          moveCount(row.type, -1)
          return toReport(row)
        }),
      )
    },
    list(type) {
      const rows = (type === undefined ? listAll.all() : listType.all(type)) as ReportRow[]
      return rows.map(toReport)
    },
    listOf(types) {
      if (types.length === 0) return []
      const rows = sql
        .prepare(
          'SELECT delivery_id, type, body, value_key FROM reports ' +
            `WHERE type IN (${types.map(() => '?').join(', ')}) ORDER BY seq`,
        )
        .all(...types) as ReportRow[]
      return rows.map(toReport)
    },
    count(type) {
      return counts.get(type) ?? 0
    },
    enqueueDurable(message) {
      const deliveryId = message.deliveryId ?? randomUUID()
      store.insert({
        deliveryId,
        type: message.type,
        body: JSON.stringify({ ...message, deliveryId }),
      })
      return deliveryId
    },
    enqueueValue(key, message) {
      const stored = { ...message, deliveryId: randomUUID() }
      store.insert({
        deliveryId: stored.deliveryId,
        type: message.type,
        body: JSON.stringify(stored),
        valueKey: key,
      })
      return stored
    },
    readDeliveryRecord(sessionId, rowId) {
      const row = selectRecord.get(sessionId, rowId) as RecordRow | undefined
      return row ? toRecord(row) : undefined
    },
    writeDeliveryRecord(record) {
      guarded('delivery record', () =>
        db.transaction(() => {
          upsertRecord.run(
            record.sessionId,
            record.rowId,
            record.storedAt ?? null,
            record.startedAt ?? null,
            record.outcome ?? null,
          )
        }),
      )
    },
    deleteDeliveryRecord(sessionId, rowId) {
      guarded('delivery record', () =>
        db.transaction(() => {
          deleteRecord.run(sessionId, rowId)
        }),
      )
    },
    transaction: (fn) => guarded('transaction', () => db.transaction(fn)),
    relaxedTransaction: (fn) => guarded('transaction', () => connection.relaxedTransaction(fn)),
  }
  return store
}
