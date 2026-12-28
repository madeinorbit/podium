import { statSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { opencodeDbPath } from '../adapters/opencode/paths.js'
import type { OpencodeMessagePartRow } from '../transcript-types.js'

// Path helpers live beside the adapter that owns them (POD-4737 D3);
// re-exported here so existing readers keep working.
export {
  opencodeDataRoot,
  opencodeDbPath,
  opencodeDbPathForSession,
  opencodeSessionDbPath,
} from '../adapters/opencode/paths.js'
// The row TYPE is pure data in `transcript-types.js` (importable by adapters,
// the Store and this reader alike); re-exported here for compatibility (this
// module is the SQLite producer of it).
export type { OpencodeMessagePartRow } from '../transcript-types.js'

export type OpencodeSessionRow = {
  id: string
  directory: string
  title: string
  /** JSON encoded provider model selection, e.g. { id, providerID, variant }. */
  model: string | null
  timeCreated: number
  timeUpdated: number
  timeCompacting: number | null
  messageCount: number
}

/** Open one exact opencode database file read-only (a session's own store). */
export function openOpencodeDbFile(databasePath: string): SqlDatabase | undefined {
  try {
    return openDatabase(databasePath, { readOnly: true })
  } catch {
    return undefined
  }
}

export function openOpencodeDb(homeDir: string, databasePath?: string): SqlDatabase | undefined {
  try {
    return openDatabase(databasePath ?? opencodeDbPath(homeDir), { readOnly: true })
  } catch {
    return undefined
  }
}

/**
 * Open the opencode DB that lives directly under a given data root (i.e.
 * `<dataRoot>/opencode.db`). Use this when a caller already holds the scan root
 * and must read exactly that DB — don't re-derive the path from `homedir()`,
 * which reads the process's home lazily (and, under Bun, is snapshotted at
 * startup so a runtime `process.env.HOME` override is ignored).
 */
export function openOpencodeDbAt(dataRoot: string): SqlDatabase | undefined {
  try {
    return openDatabase(join(dataRoot, 'opencode.db'), { readOnly: true })
  } catch {
    return undefined
  }
}

/**
 * Freshest mtime (ms) across the opencode DB and its WAL sidecars, for polling
 * change-detection. opencode.db runs in WAL mode, so a write usually lands in
 * `opencode.db-wal`/`-shm` and bumps THEIR mtime while the main `.db` mtime stays
 * put until a checkpoint — gating on the main file alone would miss live writes.
 * Returns `undefined` if even the main DB can't be statted (caller must then treat
 * the change-state as unknown and do a fresh read rather than trust a cache).
 */
export function opencodeDbMtimeMs(homeDir: string, databasePath?: string): number | undefined {
  const base = databasePath ?? opencodeDbPath(homeDir)
  let main: number
  try {
    main = statSync(base).mtimeMs
  } catch {
    return undefined
  }
  let newest = main
  for (const suffix of ['-wal', '-shm']) {
    try {
      newest = Math.max(newest, statSync(base + suffix).mtimeMs)
    } catch {
      // sidecar absent (non-WAL or checkpointed) — ignore; the main mtime stands.
    }
  }
  return newest
}

// A migrated database may still have the v1 tables. Use v2 when it has
// sessions, including in an isolated database that is empty at first poll.
function usesV2(db: SqlDatabase): boolean {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session', 'session_v2')",
    )
    .all() as { name: string }[]
  return (
    tables.some(({ name }) => name === 'session_v2') &&
    (tables.length === 1 || !!db.prepare('SELECT 1 FROM session_v2 LIMIT 1').get())
  )
}

function sessions(db: SqlDatabase): string {
  const v2 = usesV2(db)
  return `SELECT s.id, s.directory, coalesce(s.title, '') AS title, s.time_created AS timeCreated,
                 s.model, s.time_updated AS timeUpdated, s.time_compacting AS timeCompacting,
                 (SELECT COUNT(*) FROM ${v2 ? 'session_message' : 'message'} m
                  WHERE m.session_id = s.id) AS messageCount
          FROM ${v2 ? 'session_v2' : 'session'} s`
}

export function listOpencodeSessions(db: SqlDatabase): OpencodeSessionRow[] {
  return db
    .prepare(`${sessions(db)} WHERE s.time_archived IS NULL ORDER BY s.time_updated DESC`)
    .all() as OpencodeSessionRow[]
}

export function getOpencodeSession(
  db: SqlDatabase,
  sessionId: string,
): OpencodeSessionRow | undefined {
  return db.prepare(`${sessions(db)} WHERE s.id = ? LIMIT 1`).get(sessionId) as
    | OpencodeSessionRow
    | undefined
}

export function findLatestOpencodeSession(
  db: SqlDatabase,
  cwd: string,
  sinceMs?: number,
): OpencodeSessionRow | undefined {
  return findOpencodeSessions(db, cwd, sinceMs)[0]
}

/** Find fresh directory candidates without collapsing an identity decision to "latest". */
export function findOpencodeSessions(
  db: SqlDatabase,
  cwd: string,
  sinceMs?: number,
): OpencodeSessionRow[] {
  return db
    .prepare(
      `${sessions(db)}
       WHERE s.directory = ?
         AND (? IS NULL OR s.time_updated >= ?)
       ORDER BY s.time_updated DESC
       LIMIT 5`,
    )
    .all(cwd, sinceMs ?? null, sinceMs ?? 0) as OpencodeSessionRow[]
}

// Both the live observer and the on-demand Store consume the same part
// identities. 2.6.7 stores user text on the message itself, assistant content
// by (message, ordinal), and a separate idle marker at the end of the turn.
function parts(db: SqlDatabase): string {
  if (usesV2(db))
    return `
    SELECT m.id AS messageId, m.id AS partId, m.session_id AS sessionId,
           m.time_created AS timeCreated, m.time_updated AS timeUpdated,
           json_set(m.data, '$.role', m.type) AS messageData,
           CASE m.type
             WHEN 'user' THEN json_object('type', 'text', 'text', json_extract(m.data, '$.text'))
             ELSE '{"type":"idle"}'
           END AS partData
    FROM session_message m
    WHERE m.session_id = ? AND m.type IN ('user', 'idle')
    UNION ALL
    SELECT m.id, m.id || ':' || printf('%08d', p.ordinal), m.session_id,
           p.time_created, max(p.time_updated, m.time_updated),
           json_set(m.data, '$.role', 'assistant'),
           CASE p.type
             WHEN 'tool' THEN json_set(p.data, '$.tool', json_extract(p.data, '$.name'),
               '$.callID', json_extract(p.data, '$.id'),
               '$.state.output', json_extract(p.data, '$.state.content[0].text'))
             WHEN 'reasoning' THEN json_set(p.data, '$.time.start', json_extract(p.data, '$.time.created'),
               '$.time.end', json_extract(p.data, '$.time.completed'))
             ELSE p.data
           END
    FROM session_part p JOIN session_message m ON m.id = p.message_id
    WHERE p.session_id = ? AND m.type = 'assistant'`
  return `SELECT m.id AS messageId, p.id AS partId, p.session_id AS sessionId,
                p.time_created AS timeCreated, p.time_updated AS timeUpdated,
                m.data AS messageData, p.data AS partData
         FROM part p
         JOIN message m ON m.id = p.message_id
         WHERE p.session_id = ?
         UNION ALL
         SELECT m.id AS messageId, 'interrupt:' || m.id AS partId, m.session_id AS sessionId,
                m.time_updated AS timeCreated, m.time_updated AS timeUpdated,
                m.data AS messageData, '{"type":"interrupt"}' AS partData
         FROM message m
         WHERE m.session_id = ?
           AND json_valid(m.data)
           AND json_extract(m.data, '$.error.name') IN ('MessageAborted', 'MessageAbortedError')`
}

export function loadOpencodeMessageParts(
  db: SqlDatabase,
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  sessionId: string,
  sinceTimeUpdated = 0,
  sincePartId?: string,
): OpencodeMessagePartRow[] {
  const cursorClause =
    sincePartId === undefined
      ? 'timeUpdated > ?'
      : '(timeUpdated > ? OR (timeUpdated = ? AND partId > ?))'
  const params =
    sincePartId === undefined
      ? [sessionId, sessionId, sinceTimeUpdated]
      : [sessionId, sessionId, sinceTimeUpdated, sinceTimeUpdated, sincePartId]
  return db
    .prepare(
      `SELECT messageId, partId, sessionId, timeCreated, timeUpdated, messageData, partData
       FROM (${parts(db)})
       WHERE ${cursorClause}
       ORDER BY timeUpdated ASC, partId ASC`,
    )
    .all(...params) as OpencodeMessagePartRow[]
}

export function loadOpencodeTranscriptTail(
  db: SqlDatabase,
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  sessionId: string,
  maxParts = 8000,
): OpencodeMessagePartRow[] {
  const rows = db
    .prepare(
      `SELECT messageId, partId, sessionId, timeCreated, timeUpdated, messageData, partData
       FROM (${parts(db)})
       ORDER BY timeCreated DESC, partId DESC
       LIMIT ?`,
    )
    .all(sessionId, sessionId, maxParts) as OpencodeMessagePartRow[]
  return rows.reverse()
}
