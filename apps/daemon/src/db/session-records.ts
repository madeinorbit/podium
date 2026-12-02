/**
 * THE SESSION RECORDS (POD-7709): one small JSON record per namespace and session in
 * `session_records`, read, written and removed by key.
 *
 * - A WRITE IS ONE UPSERT, all or nothing: a kill at any moment leaves the old record or the new
 *   one, never a broken one. Its commit does not wait for the disk (`relaxedTransaction`): the
 *   write-ahead log holds the row before the commit returns, so a kill of the daemon process
 *   loses nothing; a power cut can lose the newest records since the last full commit. The file
 *   each record was before POD-7709 was not flushed either, and the engine binding is written
 *   on the turn-open path, which an fsync per write would slow down.
 * - A REMOVE is one delete, with the same kind of commit.
 * - A write or remove that fails THROWS. The caller (`session/journal.ts`) logs and swallows it,
 *   because losing a record must never take a live session down.
 *
 * Only `session/journal.ts` and the import of the old files (`session/legacy-record-files.ts`)
 * call this store.
 */
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'

export interface SessionRecordStore {
  /** The stored record's JSON text, or `undefined` when there is none. */
  read(namespace: string, sessionId: string): string | undefined
  /** Store `body` (JSON text) as the record, replacing the one stored. Throws on failure. */
  write(namespace: string, sessionId: string, body: string): void
  /** Remove the record; nothing when there is none. Throws on failure. */
  clear(namespace: string, sessionId: string): void
  /**
   * Store every record in one transaction whose commit waits for the disk, so the caller can
   * remove what they came from once this returns. Throws, storing none, on failure.
   */
  writeAll(records: readonly SessionRecordInput[]): void
}

export interface SessionRecordInput {
  readonly namespace: string
  readonly sessionId: string
  readonly body: string
}

export function openSessionRecordStore(
  db: DaemonDatabase,
  opts: { readonly now?: () => number } = {},
): SessionRecordStore {
  const connection = connectionOf(db)
  const now = opts.now ?? Date.now
  const statement = (text: string): SqlStatement => connection.sql.prepare(text)
  const select = statement(
    'SELECT body FROM session_records WHERE namespace = ? AND session_id = ?',
  )
  const upsert = statement(
    'INSERT INTO session_records (namespace, session_id, body, updated_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT (namespace, session_id) DO UPDATE SET body = excluded.body, ' +
      'updated_at = excluded.updated_at',
  )
  const remove = statement('DELETE FROM session_records WHERE namespace = ? AND session_id = ?')
  return {
    read(namespace, sessionId) {
      const row = select.get(namespace, sessionId) as { body: string } | undefined
      return row?.body
    },
    write(namespace, sessionId, body) {
      connection.relaxedTransaction(() => upsert.run(namespace, sessionId, body, now()))
    },
    clear(namespace, sessionId) {
      connection.relaxedTransaction(() => remove.run(namespace, sessionId))
    },
    writeAll(records) {
      if (records.length === 0) return
      db.transaction(() => {
        const at = now()
        for (const record of records)
          upsert.run(record.namespace, record.sessionId, record.body, at)
      })
    },
  }
}
