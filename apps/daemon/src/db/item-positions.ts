/**
 * THE ITEM POSITION ROWS (POD-9055): one `item_positions` row per session, the last finished
 * conversation item the daemon put in its outbox (`schema.ts` says what a row means).
 *
 * {@link ItemPositionStore.advance} joins the caller's transaction: the runtime event outbox calls
 * it in the transaction that stores the item's row, so a kill of the daemon loses both or
 * neither. Only the outbox (`runtime-event-outbox.ts`) and the session item flow
 * (`session-item-flow.ts`) call this store.
 */
import { itemFingerprint, type ReadOnStart } from '@podium/harness/driver/host'
import { decodeCursor } from '@podium/harness/store'
import type { TranscriptItem } from '@podium/model'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'

export interface ItemPositionStore {
  /** Where a read-on of the session starts (see `ReadOnStart`). */
  startFor(sessionId: string): ReadOnStart
  /**
   * A session this daemon starts: every item of its source is new, so there is nothing to check
   * with the server. Keeps a stored position.
   */
  markStarted(sessionId: string): void
  /**
   * Whether the session's position says what the SERVER has (POD-9567): it was read on from the
   * server's own newest item, or the session began under this daemon.
   */
  checked(sessionId: string): boolean
  /** The session was read on from the server's newest item. Does nothing without a position. */
  markChecked(sessionId: string): void
  /**
   * The item was put in the outbox, or a read-on placed the session at it: move the session's
   * position to it unless that would move it back. Joins the caller's transaction.
   */
  advance(
    sessionId: string,
    item: Pick<TranscriptItem, 'id' | 'cursor' | 'ts' | 'role' | 'text' | 'toolUseId'>,
  ): void
}

interface Row {
  item_key: string | null
  item_cursor: string | null
  item_ts: string | null
  item_fingerprint: string | null
  server_checked: number
}

/** The key the server's item store keys an item by (POD-9053): its id, else its cursor. */
function keyOf(item: Pick<TranscriptItem, 'id' | 'cursor'>): string | undefined {
  const key = item.id !== '' ? item.id : (item.cursor ?? '')
  return key === '' ? undefined : key
}

/**
 * Whether `next` lies after the stored position. Within one file of a chain the cursor decides;
 * across files, or for cursors that are not file positions, the item's own time does when both
 * have one. Otherwise it is taken as later: items reach the outbox in source order, and only a
 * changed item (a tool call that got its result) comes again, with its first cursor.
 */
export function isAfter(
  stored: { cursor: string | null; ts: string | null },
  next: Pick<TranscriptItem, 'cursor' | 'ts'>,
): boolean {
  const was = stored.cursor ? decodeCursor(stored.cursor) : null
  const is = next.cursor ? decodeCursor(next.cursor) : null
  if (was && is && was.fileId === is.fileId)
    return is.offset > was.offset || (is.offset === was.offset && is.sub > was.sub)
  const wasAt = stored.ts ? Date.parse(stored.ts) : Number.NaN
  const isAt = next.ts ? Date.parse(next.ts) : Number.NaN
  if (Number.isFinite(wasAt) && Number.isFinite(isAt)) return isAt >= wasAt
  return true
}

export function openItemPositionStore(
  db: DaemonDatabase,
  opts: { readonly now?: () => number } = {},
): ItemPositionStore {
  const { sql } = connectionOf(db)
  const now = opts.now ?? Date.now
  const statement = (text: string): SqlStatement => sql.prepare(text)
  const select = statement(
    'SELECT item_key, item_cursor, item_ts, item_fingerprint, server_checked ' +
      'FROM item_positions WHERE session_id = ?',
  )
  const insertStart = statement(
    'INSERT INTO item_positions ' +
      '(session_id, item_key, item_cursor, item_ts, server_checked, updated_at) ' +
      'VALUES (?, NULL, NULL, NULL, 1, ?) ON CONFLICT (session_id) DO NOTHING',
  )
  const setChecked = statement(
    'UPDATE item_positions SET server_checked = 1, updated_at = ? WHERE session_id = ?',
  )
  const upsert = statement(
    'INSERT INTO item_positions ' +
      '(session_id, item_key, item_cursor, item_ts, item_fingerprint, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET ' +
      'item_key = excluded.item_key, item_cursor = excluded.item_cursor, ' +
      'item_ts = excluded.item_ts, item_fingerprint = excluded.item_fingerprint, ' +
      'updated_at = excluded.updated_at',
  )
  return {
    startFor(sessionId) {
      const row = select.get(sessionId) as Row | undefined
      if (!row) return { kind: 'end' }
      if (row.item_key === null) return { kind: 'start' }
      return {
        kind: 'after',
        key: row.item_key,
        ...(row.item_cursor !== null ? { cursor: row.item_cursor } : {}),
        ...(row.item_fingerprint !== null ? { fingerprint: row.item_fingerprint } : {}),
        ...(row.item_ts !== null ? { ts: row.item_ts } : {}),
      }
    },
    markStarted(sessionId) {
      insertStart.run(sessionId, now())
    },
    checked(sessionId) {
      return (select.get(sessionId) as Row | undefined)?.server_checked === 1
    },
    markChecked(sessionId) {
      setChecked.run(now(), sessionId)
    },
    advance(sessionId, item) {
      const key = keyOf(item)
      if (key === undefined) return
      const row = select.get(sessionId) as Row | undefined
      if (row && row.item_key !== null) {
        if (row.item_key === key) return
        if (!isAfter({ cursor: row.item_cursor, ts: row.item_ts }, item)) return
      }
      upsert.run(sessionId, key, item.cursor ?? null, item.ts ?? null, itemFingerprint(item), now())
    },
  }
}
