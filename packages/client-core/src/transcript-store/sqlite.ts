import {
  type AsyncSqlDatabaseLike,
  type SqlDatabaseLike,
  type SqlValue,
  sqliteInsertBatches,
} from '@podium/sync/adapters/mobile-sqlite'
import type {
  StoredTranscriptChat,
  StoredTranscriptMessage,
  TranscriptBackendChange,
  TranscriptStoreBackend,
} from './backend'

export interface SqliteTranscriptBackendInit {
  /** Opens THIS user's transcript file with a private connection. */
  open(): SqlDatabaseLike | AsyncSqlDatabaseLike | Promise<SqlDatabaseLike | AsyncSqlDatabaseLike>
  /** Deletes the file after the connection is closed. */
  deleteDatabase(): void | Promise<void>
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS transcript_messages (
     chat TEXT NOT NULL, id TEXT NOT NULL, seq REAL NOT NULL, json TEXT NOT NULL, bytes INTEGER NOT NULL,
     PRIMARY KEY (chat, id)
   ) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS transcript_messages_order ON transcript_messages (chat, seq)',
  `CREATE TABLE IF NOT EXISTS transcript_chats (
     chat TEXT PRIMARY KEY NOT NULL, opened_at INTEGER NOT NULL, saved_at INTEGER NOT NULL,
     newest_seq REAL, count INTEGER NOT NULL, bytes INTEGER NOT NULL
   )`,
]

interface ChatRow {
  chat: string
  opened_at: number
  saved_at: number
  newest_seq: number | null
  count: number
  bytes: number
}

const toChat = (row: ChatRow): StoredTranscriptChat => ({
  chat: row.chat,
  openedAt: row.opened_at,
  savedAt: row.saved_at,
  newestSeq: row.newest_seq,
  count: row.count,
  bytes: row.bytes,
})

/**
 * Transcript SQL awaits the native driver, including COMMIT/fsync. Reads join the
 * same queue as writes so they cannot observe or join a transaction across awaits.
 * Bounded multi-row inserts amortize native bridge calls; rows and exact totals
 * still commit together. The replica's synchronous publication port is unchanged.
 */
export async function openSqliteTranscriptBackend(
  init: SqliteTranscriptBackendInit,
): Promise<TranscriptStoreBackend> {
  const db = await init.open()
  try {
    for (const statement of SCHEMA) await db.exec(statement)
  } catch (error) {
    try {
      await db.close()
    } catch {
      // Preserve the open failure.
    }
    throw error
  }
  let accepting = true
  let queue: Promise<void> = Promise.resolve()
  let closing: Promise<void> | undefined

  const enqueue = <T>(body: () => Promise<T>): Promise<T> => {
    if (!accepting) return Promise.reject(new Error('transcript database is closed'))
    const result = queue.then(body)
    // A failed transaction rolls back without stranding later reads or retries.
    queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
  const close = (): Promise<void> => {
    accepting = false
    closing ??= queue.then(() => db.close())
    return closing
  }
  const run = (sql: string, ...params: SqlValue[]) => db.prepare(sql).run(...params)
  const all = async <T>(sql: string, ...params: SqlValue[]) =>
    (await db.prepare(sql).all(...params)) as T[]
  const get = async <T>(sql: string, ...params: SqlValue[]) =>
    (await db.prepare(sql).get(...params)) as T | undefined | null

  const transaction = async <T>(body: () => Promise<T>): Promise<T> => {
    await db.exec('BEGIN IMMEDIATE')
    try {
      const result = await body()
      await db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        await db.exec('ROLLBACK')
      } catch {
        // A dead connection recovers its uncommitted journal on the next open.
      }
      throw error
    }
  }

  return {
    chats: () =>
      enqueue(async () => (await all<ChatRow>('SELECT * FROM transcript_chats')).map(toChat)),
    messages: (chat, before, limit) =>
      enqueue(async () => {
        const rows =
          before === undefined
            ? await all<StoredTranscriptMessage>(
                'SELECT id, seq, json FROM transcript_messages WHERE chat = ? ORDER BY seq DESC LIMIT ?',
                chat,
                limit,
              )
            : await all<StoredTranscriptMessage>(
                'SELECT id, seq, json FROM transcript_messages WHERE chat = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
                chat,
                before,
                limit,
              )
        return rows.map((row) => ({ id: row.id, seq: row.seq, json: row.json })).reverse()
      }),
    commit: (chat, change: TranscriptBackendChange) =>
      enqueue(() =>
        transaction(async () => {
          if (change.clear) await run('DELETE FROM transcript_messages WHERE chat = ?', chat)
          if (change.removeBelow !== undefined)
            await run(
              'DELETE FROM transcript_messages WHERE chat = ? AND seq < ?',
              chat,
              change.removeBelow,
            )
          if (change.removeFrom !== undefined)
            await run(
              'DELETE FROM transcript_messages WHERE chat = ? AND seq >= ?',
              chat,
              change.removeFrom,
            )
          for (const id of change.remove ?? [])
            await run('DELETE FROM transcript_messages WHERE chat = ? AND id = ?', chat, id)
          for (const batch of sqliteInsertBatches(
            change.upsert ?? [],
            (row) => [chat, row.id, row.seq, row.json, row.json.length],
            'INSERT OR REPLACE INTO transcript_messages (chat, id, seq, json, bytes) VALUES ',
          ))
            await run(batch.sql, ...batch.params)
          if (change.keepNewest !== undefined) {
            const cutoff = await get<{ seq: number }>(
              'SELECT seq FROM transcript_messages WHERE chat = ? ORDER BY seq DESC LIMIT 1 OFFSET ?',
              chat,
              change.keepNewest,
            )
            if (cutoff)
              await run(
                'DELETE FROM transcript_messages WHERE chat = ? AND seq <= ?',
                chat,
                cutoff.seq,
              )
          }
          const totals = await get<{ count: number; bytes: number; newest: number | null }>(
            'SELECT count(*) AS count, coalesce(sum(bytes), 0) AS bytes, max(seq) AS newest FROM transcript_messages WHERE chat = ?',
            chat,
          )
          const prev = await get<ChatRow>('SELECT * FROM transcript_chats WHERE chat = ?', chat)
          const next: StoredTranscriptChat = {
            chat,
            openedAt: change.openedAt ?? prev?.opened_at ?? 0,
            savedAt: change.savedAt ?? prev?.saved_at ?? 0,
            newestSeq: totals?.newest ?? null,
            count: totals?.count ?? 0,
            bytes: totals?.bytes ?? 0,
          }
          await run(
            'INSERT OR REPLACE INTO transcript_chats (chat, opened_at, saved_at, newest_seq, count, bytes) VALUES (?, ?, ?, ?, ?, ?)',
            chat,
            next.openedAt,
            next.savedAt,
            next.newestSeq,
            next.count,
            next.bytes,
          )
          return next
        }),
      ),
    remove: (chats) =>
      enqueue(() =>
        transaction(async () => {
          for (const chat of chats) {
            await run('DELETE FROM transcript_messages WHERE chat = ?', chat)
            await run('DELETE FROM transcript_chats WHERE chat = ?', chat)
          }
        }),
      ),
    async erase() {
      await close()
      await init.deleteDatabase()
    },
    close,
  }
}
