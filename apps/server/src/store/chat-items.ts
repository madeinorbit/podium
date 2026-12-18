// workspace-scoped (POD-6959)
/**
 * THE CONVERSATION ITEM STORE (POD-9053; design POD-9047, "transcript proposal by role").
 *
 * Every finished conversation item of a session is one `chat_items` row, written by the machine
 * role in the same commit that confirms the item to the daemon (`RuntimeEventGate`). Text still
 * being written is never stored. Nothing reads the table yet.
 *
 * POSITIONS. One counter per session, `rev`. A new item takes the next rev, which is also its
 * `seq`, its place on screen, never changed. A changed item (a tool call that got its result)
 * keeps its seq and takes the next rev. So seqs rise with gaps, and "everything new or changed
 * since rev N" is one range of `idx_chat_items_rev`.
 *
 * THE KEY of an item is its `id` when not empty, else its `cursor`; unique per session. An item
 * with neither, or a key over {@link CHAT_ITEM_KEY_MAX_BYTES} UTF-8 bytes, is refused and logged.
 *
 * THE COST is a constant number of statements for any batch: one read (the head rev and which of
 * the batch's keys are stored, and whether their body is the same), one upsert (the new and the
 * changed rows; a changed row keeps its seq), each with ONE JSON parameter, the pattern of
 * `blob-deletions.ts`. The session's first row also sets `sessions.has_transcript`, once. The
 * head rev is read inside the caller's write transaction, which holds the workspace write lock,
 * so no other writer can take the same rev. It is never kept on the session row: that row is
 * synced and would change on every item.
 */

import { createLogger } from '@podium/logger'
import type { SessionId, TranscriptItem } from '@podium/model'
import { and, eq, sql } from 'drizzle-orm'
import { captureWrite } from '../sync/capture-pg'
import { dialectOf } from './executor/dialect-prepared'
import {
  inWorkspace,
  param,
  prepared,
  type StoreDrizzle,
  type StoreTables,
  WORKSPACE,
  type WorkspaceDb,
  type WorkspaceQueries,
} from './executor/sync-drizzle'

const log = createLogger('server:chat-items')

/** The longest item key stored, in UTF-8 bytes. */
export const CHAT_ITEM_KEY_MAX_BYTES = 512

/** Where an appended item stands after the append. */
export type ChatItemPosition =
  | {
      readonly key: string
      readonly seq: number
      readonly rev: number
      /** `new`: stored now; `changed`: its body replaced, same seq; `same`: nothing written. */
      readonly change: 'new' | 'changed' | 'same'
    }
  | {
      readonly key: string | undefined
      readonly change: 'refused'
      readonly reason: 'no-key' | 'key-too-long' | 'key-not-text'
    }

export interface AppendChatItemsOptions {
  /**
   * A key that is already stored is left as it is (a `transcript-reset` re-sends what the
   * session already holds; an older observer must not overwrite a newer one): only new keys
   * are written. One flag for the batch, or one per item.
   */
  readonly insertOnly?: boolean | readonly boolean[]
}

/** The key an item is stored under, or why it has none. */
export function chatItemKey(
  item: Pick<TranscriptItem, 'id' | 'cursor'>,
): { key: string } | { refused: 'no-key' | 'key-too-long' | 'key-not-text'; key?: string } {
  const key = item.id !== '' ? item.id : (item.cursor ?? '')
  if (key === '') return { refused: 'no-key' }
  if (Buffer.byteLength(key, 'utf8') > CHAT_ITEM_KEY_MAX_BYTES)
    return { refused: 'key-too-long', key }
  // Postgres text holds no U+0000, and its JSON parameter cannot carry one into text.
  if (key.includes('\u0000')) return { refused: 'key-not-text', key }
  return { key }
}

/** An item's time as stored: exact ISO form, or none. Harness times are not trusted. */
function storedTime(ts: string | undefined): string | null {
  if (ts === undefined) return null
  const ms = Date.parse(ts)
  if (!Number.isFinite(ms)) return null
  const iso = new Date(ms).toISOString()
  // Years 0..9999 only: the extended form (`+010000-…`) is no timestamp both engines read.
  return iso.length === 24 ? iso : null
}

const P = (name: string) => sql.placeholder(name)
const items = (t: StoreTables) => t.chatItems

/**
 * The fields of the JSON parameter's rows: `json_each` on SQLite, `json_to_recordset` on
 * Postgres, which declares each field's type.
 */
function jsonRows(db: StoreDrizzle, columns: string) {
  const pg = dialectOf(db) === 'pg'
  return {
    pg,
    rows: pg
      ? sql`json_to_recordset(CAST(${P('rows')} AS json)) AS r(${sql.raw(columns)})`
      : sql`json_each(${P('rows')}) AS r`,
    field: (name: string) =>
      pg ? sql`r.${sql.identifier(name)}` : sql`json_extract(r.value, ${`$.${name}`})`,
  }
}

/**
 * THE ONE READ: the session's head rev, and the stored seq and rev of each listed key with
 * whether its body equals the listed body. One row for the head (always: no key, the highest
 * rev in `rev`), then one per stored key. The head
 * is the last entry of `idx_chat_items_rev` for the session: a seek, whatever the session's size.
 * `ChatItemsRepository.head` reads the head through this same statement with no keys: the one
 * store function the head is read by ("Old item packing" extends it to packed sessions).
 */
const readPositions = prepared((db, t) => {
  const c = items(t)
  const { pg, rows, field } = jsonRows(db, 'k text, b text')
  const session = eq(c.sessionId, param(c.sessionId, 'sessionId'))
  const head = db
    .select({
      key: sql<string | null>`CAST(NULL AS text)`.as('item_key'),
      seq: sql<number | null>`CAST(NULL AS bigint)`.as('seq'),
      rev: sql<number | null>`max(${c.rev})`.as('rev'),
      same: sql<number | null>`CAST(NULL AS integer)`.as('same'),
    })
    .from(c)
    .where(inWorkspace(c, session))
  if (pg) {
    // One probe of `chat_items_key` a listed key. A join lets the planner hash the whole
    // session while the table's statistics are stale (a new table, a growing session): one key
    // read 3,000 rows and 352 buffers that way, against 4 buffers a key here (POD-9053).
    const probe = sql`(SELECT ${c.itemKey}, ${c.seq}, ${c.rev}, ${c.body} FROM ${c}
      WHERE ${inWorkspace(c, session, sql`${c.itemKey} = ${field('k')} COLLATE "C"`)}
      LIMIT 1) AS s`
    const stored = db
      .select({
        key: sql<string | null>`s.item_key`.as('item_key'),
        seq: sql<number | null>`s.seq`.as('seq'),
        rev: sql<number | null>`s.rev`.as('rev'),
        same: sql<
          number | null
        >`CASE WHEN CAST(s.body AS text) = ${field('b')} THEN 1 ELSE 0 END`.as('same'),
      })
      .from(sql`${rows} CROSS JOIN LATERAL ${probe}`)
    return head.unionAll(stored).prepare()
  }
  const stored = db
    .select({
      key: sql<string | null>`${c.itemKey}`.as('item_key'),
      seq: sql<number | null>`${c.seq}`.as('seq'),
      rev: sql<number | null>`${c.rev}`.as('rev'),
      same: sql<number | null>`CASE WHEN ${c.body} = ${field('b')} THEN 1 ELSE 0 END`.as('same'),
    })
    .from(rows)
    .innerJoin(c, sql`${c.itemKey} = ${field('k')}`)
    .where(inWorkspace(c, session))
  return head.unionAll(stored).prepare()
})

/**
 * THE ONE WRITE: every new and changed row, from one JSON parameter. A new row takes its seq and
 * rev; a changed row conflicts on its key and takes the rev and the body, keeping its seq.
 */
const upsertItems = prepared((db, t) => {
  const c = items(t)
  const { pg, rows, field } = jsonRows(
    db,
    'seq bigint, k text, rev bigint, role text, ts timestamptz, b text, n bigint',
  )
  const selected = db
    .select({
      workspaceId: sql`${WORKSPACE}`.as('workspace_id'),
      sessionId: sql`${P('sessionId')}`.as('session_id'),
      seq: sql`${field('seq')}`.as('seq'),
      itemKey: sql`${field('k')}`.as('item_key'),
      rev: sql`${field('rev')}`.as('rev'),
      role: sql`${field('role')}`.as('role'),
      ts: sql`${field('ts')}`.as('ts'),
      body: (pg ? sql`CAST(${field('b')} AS json)` : sql`${field('b')}`).as('body'),
      bodyBytes: sql`${field('n')}`.as('body_bytes'),
    })
    .from(rows)
    .where(sql`true`)
  return db
    .insert(c)
    .select(selected as never)
    .onConflictDoUpdate({
      target: [c.workspaceId, c.sessionId, c.itemKey],
      set: {
        rev: sql`excluded.rev`,
        role: sql`excluded.role`,
        ts: sql`excluded.ts`,
        body: sql`excluded.body`,
        bodyBytes: sql`excluded.body_bytes`,
      },
    })
    .prepare()
})

/** The session's first stored item: the flag, set once. Captures nothing (no record reads it). */
const markHasTranscript = prepared((db, t) =>
  captureWrite(
    db
      .update(t.sessions)
      .set({ hasTranscript: true })
      .where(
        inWorkspace(
          t.sessions,
          eq(t.sessions.id, param(t.sessions.id, 'sessionId')),
          eq(t.sessions.hasTranscript, false),
        ),
      ),
  ).prepare(),
)

/** The hard delete of a session takes its items (`purgeSession`). */
const deleteOfSession = prepared((db, t) =>
  db
    .delete(items(t))
    .where(inWorkspace(items(t), and(eq(items(t).sessionId, param(items(t).sessionId, 'id')))))
    .prepare(),
)

/** Remove a session's items, in the caller's transaction (`purgeSession`). */
export async function deleteChatItemsOfSession(
  db: WorkspaceDb,
  sessionId: SessionId,
): Promise<void> {
  await deleteOfSession(db).run({ id: sessionId })
}

interface PositionRow {
  readonly key: string | null
  readonly seq: number | string | null
  readonly rev: number | string | null
  readonly same: number | string | null
}

/**
 * One distinct key of a batch: the place of its first item, the body of its last. An
 * insert-only item never replaces the body an ordinary one of the same key brought, and the
 * key is insert-only only when every item of it is.
 */
interface Pending {
  readonly key: string
  item: TranscriptItem
  body: string
  insertOnly: boolean
}

export class ChatItemsRepository {
  private readonly db: WorkspaceDb
  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /** The session's head rev: 0 for a session with no stored item. */
  async head(sessionId: SessionId): Promise<number> {
    const rows = (await readPositions(this.db).all({ sessionId, rows: '[]' })) as PositionRow[]
    return Number(rows.find((row) => row.key === null)?.rev ?? 0)
  }

  /**
   * Store a batch of finished items of one session, in the caller's transaction (which must
   * hold the workspace write lock: the gate's commit does). Answers each item's position, in
   * the batch's order. A key twice in the batch is one item: the place of the first, the body
   * of the last; both answer the same position.
   */
  async append(
    sessionId: SessionId,
    batch: readonly TranscriptItem[],
    options: AppendChatItemsOptions = {},
  ): Promise<ChatItemPosition[]> {
    const answers: (ChatItemPosition | string)[] = []
    const pending = new Map<string, Pending>()
    const flags = options.insertOnly
    for (const [index, item] of batch.entries()) {
      const insertOnly = Array.isArray(flags) ? flags[index] === true : flags === true
      const keyed = chatItemKey(item)
      if ('refused' in keyed) {
        log.warn('conversation item refused', {
          sessionId,
          reason: keyed.refused,
          keyBytes: keyed.key === undefined ? 0 : Buffer.byteLength(keyed.key, 'utf8'),
          role: item.role,
        })
        answers.push({ key: keyed.key, change: 'refused', reason: keyed.refused })
        continue
      }
      const body = JSON.stringify(item)
      const seen = pending.get(keyed.key)
      if (!seen) pending.set(keyed.key, { key: keyed.key, item, body, insertOnly })
      else if (!insertOnly || seen.insertOnly) {
        seen.item = item
        seen.body = body
        seen.insertOnly = seen.insertOnly && insertOnly
      }
      answers.push(keyed.key)
    }
    if (pending.size === 0) return answers.filter((answer) => typeof answer !== 'string')

    const listed = [...pending.values()].map((entry) =>
      entry.insertOnly ? { k: entry.key } : { k: entry.key, b: entry.body },
    )
    const rows = (await readPositions(this.db).all({
      sessionId,
      rows: JSON.stringify(listed),
    })) as PositionRow[]
    let head = 0
    const stored = new Map<string, { seq: number; rev: number; same: boolean }>()
    for (const row of rows) {
      if (row.key === null) head = Number(row.rev ?? 0)
      else
        stored.set(row.key, {
          seq: Number(row.seq),
          rev: Number(row.rev),
          same: Number(row.same) === 1,
        })
    }
    const hadRows = head > 0
    const positions = new Map<string, ChatItemPosition>()
    const writes: {
      seq: number
      k: string
      rev: number
      role: string
      ts: string | null
      b: string
      n: number
    }[] = []
    for (const entry of pending.values()) {
      const before = stored.get(entry.key)
      if (before && (entry.insertOnly || before.same)) {
        // Unchanged, or a reset's copy of what is stored: nothing is written, nothing moves.
        positions.set(entry.key, {
          key: entry.key,
          seq: before.seq,
          rev: before.rev,
          change: 'same',
        })
        continue
      }
      head += 1
      const seq = before ? before.seq : head
      positions.set(entry.key, {
        key: entry.key,
        seq,
        rev: head,
        change: before ? 'changed' : 'new',
      })
      writes.push({
        seq,
        k: entry.key,
        rev: head,
        role: entry.item.role,
        ts: storedTime(entry.item.ts),
        b: entry.body,
        n: Buffer.byteLength(entry.body, 'utf8'),
      })
    }
    if (writes.length > 0) {
      await upsertItems(this.db).run({ sessionId, rows: JSON.stringify(writes) })
      if (!hadRows) await markHasTranscript(this.db).run({ sessionId })
    }
    return answers.map((answer) => {
      if (typeof answer !== 'string') return answer
      const position = positions.get(answer)
      if (!position) throw new Error(`conversation item append lost a key's position`)
      return position
    })
  }
}
