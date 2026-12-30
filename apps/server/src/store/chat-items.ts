// workspace-scoped (POD-6959)
/**
 * THE CONVERSATION ITEM STORE (POD-9053; design POD-9047, "transcript proposal by role").
 *
 * Every finished conversation item of a session is one `chat_items` row, written by the machine
 * role in the same commit that confirms the item to the daemon (`RuntimeEventGate`). Text still
 * being written is never stored.
 *
 * READS (POD-9054): every server reader of a session's finished items reads here, through one
 * page read ({@link ChatItemsRepository.newest}, `before`, `after`, `since`), each returning the
 * session's head rev from the same statement. Order is by seq, the order the items arrived in.
 * Items from before this store are copied in by the job `chat.copy-runtime-items`, below the
 * gate's rows ({@link ChatItemsRepository.copyOlder}).
 *
 * POSITIONS. One counter per session, `rev`. A new item takes the next rev, which is also its
 * `seq`, its place on screen, never changed. A changed item (a tool call that got its result)
 * keeps its seq and takes the next rev. So seqs rise with gaps, and "everything new or changed
 * since rev N" is one range of `idx_chat_items_rev`.
 *
 * THE KEY of an item is its `id` when not empty, else its `cursor`; unique per session. An item
 * with neither, or a key over {@link CHAT_ITEM_KEY_MAX_BYTES} UTF-8 bytes, is refused and logged.
 *
 * PACKING (POD-9058). A session quiet for 7 days has its rows moved to pack files
 * (`chat_packs`, `store/chat-packs.ts`, the job `chat.pack`). Its head rev is then the greater of
 * its rows' highest rev and its packs' highest `max_rev`, so a new item after packing continues
 * the count. The key check sees only rows: the daemon never sends an item again. The append that
 * writes a session's first row (again, after packing) inserts the session's `chat.pack` job,
 * due in 7 days, if it is absent.
 *
 * THE COST is a constant number of statements for any batch: one read (the head rev and which of
 * the batch's keys are stored, and whether their body is the same), one upsert (the new and the
 * changed rows; a changed row keeps its seq), each with ONE JSON parameter, the pattern of
 * `blob-deletions.ts`. The session's first row also sets `sessions.has_transcript`, once, in a
 * change-log commit ({@link ChatItemsRepository.sessionRecordWrite}): that row is synced. The
 * head rev is read inside the caller's write transaction, which holds the workspace write lock,
 * so no other writer can take the same rev. It is never kept on the session row: that row is
 * synced and would change on every item.
 */

import { type BlobStore, blobKey } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import type { SessionId, TranscriptItem } from '@podium/model'
import { and, asc, desc, eq, gt, lt, type SQL, sql } from 'drizzle-orm'
import { captureWrite } from '../sync/capture-pg'
import { type ChangeLogCommit, throughChangeLog } from './change-log-commit'
import { chatPackSha256, decodeChatPack, readAll } from './chat-pack-file'
import {
  CHAT_PACK_AFTER_MS,
  CHAT_PACK_JOB_KIND,
  type ChatPack,
  type ChatPacksRepository,
} from './chat-packs'
import { dialectOf } from './executor/dialect-prepared'
import {
  inWorkspace,
  param,
  prepared,
  preparedFamily,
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
  /** When the rows are written, epoch ms (`stored_at`). Default: now. */
  readonly now?: number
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
export function jsonRows(db: StoreDrizzle, columns: SQL) {
  const pg = dialectOf(db) === 'pg'
  return {
    pg,
    rows: pg
      ? sql`json_to_recordset(CAST(${P('rows')} AS json)) AS r(${columns})`
      : sql`json_each(${P('rows')}) AS r`,
    field: (name: string) =>
      pg ? sql`r.${sql.identifier(name)}` : sql`json_extract(r.value, ${`$.${name}`})`,
  }
}

/**
 * THE SESSION'S HEAD REV, as the first branch of a page read's `UNION ALL`: one row, no key, the
 * highest rev of its rows and packs in `rev` (0 for a session with neither), and the number of
 * its packs in `seq` (POD-9058): a page read of a session with none reads no further.
 */
function headBranch(db: StoreDrizzle, t: StoreTables) {
  const c = items(t)
  const p = t.chatPacks
  const ofPacks = eq(p.sessionId, param(p.sessionId, 'sessionId'))
  const packedHead = db
    .select({ rev: sql<number | null>`max(${p.maxRev})` })
    .from(p)
    .where(inWorkspace(p, ofPacks))
  const packs = db.select({ n: sql<number>`count(*)` }).from(p).where(inWorkspace(p, ofPacks))
  const greatest = dialectOf(db) === 'pg' ? sql.raw('GREATEST') : sql.raw('max')
  return db
    .select({
      key: sql<string | null>`CAST(NULL AS text)`.as('item_key'),
      seq: sql<number | null>`CAST((${packs}) AS bigint)`.as('seq'),
      rev: sql<
        number | null
      >`${greatest}(coalesce(max(${c.rev}), 0), coalesce((${packedHead}), 0))`.as('rev'),
      body: sql<string | null>`CAST(NULL AS text)`.as('body'),
    })
    .from(c)
    .where(inWorkspace(c, eq(c.sessionId, param(c.sessionId, 'sessionId'))))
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
  const p = t.chatPacks
  const { pg, rows, field } = jsonRows(db, sql.raw('k text, b text'))
  const session = eq(c.sessionId, param(c.sessionId, 'sessionId'))
  // The packs' highest rev (POD-9058): a walk of the session's few `chat_packs_pk` entries.
  const packedHead = db
    .select({ rev: sql<number | null>`max(${p.maxRev})` })
    .from(p)
    .where(inWorkspace(p, eq(p.sessionId, param(p.sessionId, 'sessionId'))))
  const head = db
    .select({
      key: sql<string | null>`CAST(NULL AS text)`.as('item_key'),
      seq: sql<number | null>`CAST(NULL AS bigint)`.as('seq'),
      rev: sql<number | null>`max(${c.rev})`.as('rev'),
      same: sql<number | null>`CAST(NULL AS integer)`.as('same'),
      packed: sql<number | null>`(${packedHead})`.as('packed'),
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
        packed: sql<number | null>`CAST(NULL AS bigint)`.as('packed'),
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
      packed: sql<number | null>`CAST(NULL AS bigint)`.as('packed'),
    })
    // CROSS JOIN fixes SQLite's join order: each listed key probes `chat_items_key`. An inner
    // join let the planner walk the session's rows outside and the keys inside, every key
    // against every row: 7 ms an append at 20,000 rows, 15 s for a 2,000-key copy (POD-9054).
    .from(sql`${rows} CROSS JOIN ${c}`)
    .where(inWorkspace(c, session, sql`${c.itemKey} = ${field('k')}`))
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
    sql.raw('seq bigint, k text, rev bigint, role text, ts timestamptz, b text, n bigint'),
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
      storedAt: sql`CAST(${P('now')} AS bigint)`.as('stored_at'),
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
        storedAt: sql`excluded.stored_at`,
      },
    })
    .prepare()
})

/**
 * THE COPY'S WRITE (POD-9054, `copyOlder`): the same rows as {@link upsertItems}, insert only. A
 * row that conflicts on its key OR its seq inserts nothing: a stored key keeps its row, and a
 * seq already taken (a copy started over after retention pruned events it counted) skips the
 * item rather than failing the job on every run.
 */
const insertOlderItems = prepared((db, t) => {
  const c = items(t)
  const { pg, rows, field } = jsonRows(
    db,
    sql.raw('seq bigint, k text, rev bigint, role text, ts timestamptz, b text, n bigint'),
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
      storedAt: sql`CAST(${P('now')} AS bigint)`.as('stored_at'),
    })
    .from(rows)
    .where(sql`true`)
  return db
    .insert(c)
    .select(selected as never)
    .onConflictDoNothing()
    .prepare()
})

/**
 * The session's first stored item: the flag, set once. The session record's `transcriptAvailable`
 * (POD-9054, `SESSION_TRANSCRIPT_FLAG`) reads it, so the update is captured.
 */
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

/**
 * THE SESSION'S PACK JOB (POD-9058), inserted by the append that writes the session's first row,
 * due when the session could first be quiet. A row already there keeps its due time: the job
 * reads the newest row when it runs and comes back later if the session is not quiet yet.
 */
const ensurePackJob = prepared((db, t) =>
  db
    .insert(t.jobs)
    .values({
      workspaceId: WORKSPACE,
      kind: CHAT_PACK_JOB_KIND,
      jobKey: sql.placeholder('sessionId'),
      lane: 'worker',
      dueAt: sql.placeholder('due'),
      createdAt: sql.placeholder('now'),
      updatedAt: sql.placeholder('now'),
    })
    .onConflictDoNothing()
    .prepare(),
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

/**
 * WHICH ROWS A PAGE READ TAKES (POD-9054): the newest; those before or after a seq; those whose
 * rev is above a rev, in rev order ("everything new or changed since"). Four statements.
 */
export type ChatItemsPageShape = 'newest' | 'before' | 'after' | 'since'

/**
 * THE PAGE READ: the head row of {@link headBranch}, then the page, in ONE statement, so the head
 * a reader gets is the one its rows were read at. The page is a seek on the primary key (seq) or
 * on `idx_chat_items_rev`, `limit` rows long.
 */
const pageRows = preparedFamily((db, t, shape: ChatItemsPageShape) => {
  const c = items(t)
  const pg = dialectOf(db) === 'pg'
  const bound =
    shape === 'before'
      ? lt(c.seq, param(c.seq, 'at'))
      : shape === 'after'
        ? gt(c.seq, param(c.seq, 'at'))
        : shape === 'since'
          ? gt(c.rev, param(c.rev, 'at'))
          : undefined
  const order = shape === 'since' ? asc(c.rev) : shape === 'after' ? asc(c.seq) : desc(c.seq)
  const page = db
    .select({
      key: sql<string | null>`${c.itemKey}`.as('item_key'),
      seq: sql<number | null>`${c.seq}`.as('seq'),
      rev: sql<number | null>`${c.rev}`.as('rev'),
      body: (pg ? sql<string | null>`CAST(${c.body} AS text)` : sql<string | null>`${c.body}`).as(
        'body',
      ),
    })
    .from(c)
    .where(inWorkspace(c, eq(c.sessionId, param(c.sessionId, 'sessionId')), bound))
    .orderBy(order)
    .limit(sql.placeholder('limit'))
    .as('page')
  const head = headBranch(db, t)
  return head
    .unionAll(
      db.select({ key: page.key, seq: page.seq, rev: page.rev, body: page.body }).from(page),
    )
    .prepare()
})

/** A stored conversation item and where it stands. */
export interface StoredChatItem {
  readonly seq: number
  readonly rev: number
  readonly key: string
  readonly item: TranscriptItem
}

/**
 * A page of a session's items with the session's head rev read in the same statement. The items
 * are in seq order (on screen, oldest first), or in rev order for `since`.
 */
export interface ChatItemsPage {
  readonly head: number
  readonly items: readonly StoredChatItem[]
  /**
   * The session has packs (POD-9058): a page that reached one read at most one file, and may
   * hold fewer than `limit` items though older ones exist. A reader wanting `limit` asks again.
   */
  readonly packed?: true
}

/** The most rows one page read returns: the bound the event-log readers had. */
export const CHAT_ITEMS_PAGE_MAX = 12_000

interface PageRow {
  readonly key: string | null
  readonly seq: number | string | null
  readonly rev: number | string | null
  readonly body: string | Record<string, unknown> | null
}

/**
 * AN OLDER ITEM COPIED BELOW THE SESSION'S ROWS (POD-9054, `chat.copy-runtime-items`): an item
 * from before this store, with its final body and the seq it takes if its key is not stored
 * yet. The caller gives each key the seq of its first occurrence, below every seq the gate
 * writes (`<=` {@link COPIED_SEQ_CEILING}), rising in event order.
 */
export interface OlderChatItem {
  readonly item: TranscriptItem
  readonly seq: number
}

/**
 * The highest seq a copied item takes. The gate's first item of a session takes seq 1 (the head
 * rev plus one), so every seq at or below this one is a copy's, and every seq above it the
 * gate's.
 */
export const COPIED_SEQ_CEILING = 0

/**
 * WHERE THE COPY OF OLDER ITEMS STANDS (`chat.copy-runtime-items`, POD-9054): one
 * `workspace_meta` row. The job's payload cannot carry a cursor, so its cursor is here, written
 * in the commit of the batch it follows. Left out of a workspace package: its event ids are the
 * source's, and the job runs again on the new home (`IMPLIED_JOB_CASES`).
 */
export const CHAT_COPY_PROGRESS_KEY = 'chat.copy-runtime-items.v1'

/**
 * WHAT A SESSION'S PACK FILES HOLD (POD-9189), read before the copy's transaction: a key in a
 * pack is stored as much as a key in a row, and the key check of the transaction sees only rows.
 */
export interface PackedKeys {
  /** The files read: a pack missing here was written since. */
  readonly files: ReadonlySet<string>
  readonly keys: ReadonlySet<string>
}

/**
 * A pack file that cannot be read back. `damaged`: the file is missing, or is not the one its row
 * names, so another read finds the same. Not `damaged`: its storage did not answer this read.
 */
export class UnreadableChatPack extends Error {
  constructor(
    readonly fileKey: string,
    readonly damaged: boolean,
    reason: string,
    options?: ErrorOptions,
  ) {
    super(`${reason}: ${fileKey}`, options)
    this.name = 'UnreadableChatPack'
  }
}

/**
 * WHAT A PAGE SHOWS FOR A PACK THAT CANNOT BE READ (POD-9535): one system item at the pack's first
 * seq, so the chat says there that messages are missing and a reader pages on past them. Never
 * stored: the pack's row and its file stay as they are, and a file that comes back is read again.
 */
export function missingPackItem(pack: Pick<ChatPack, 'firstSeq' | 'maxRev'>): StoredChatItem {
  const key = `podium:chat-pack-missing:${pack.firstSeq}`
  return {
    seq: pack.firstSeq,
    rev: pack.maxRev,
    key,
    item: { id: key, role: 'system', text: MISSING_PACK_TEXT },
  }
}

export const MISSING_PACK_TEXT =
  'Some messages of this chat can’t be shown here. The file that holds them is missing or damaged on the server.'

/** The copied items of one session. */
export interface OlderChatItems {
  readonly sessionId: SessionId
  readonly items: readonly OlderChatItem[]
  /** {@link ChatItemsRepository.packedKeys} of the session. */
  readonly packed: PackedKeys
}

/** The copy's cursor. `session` null: the copy is done. */
export interface ChatCopyProgress {
  /** The highest runtime event id when the copy began: newer events are the gate's own. */
  readonly through: number
  /** The session being copied, or null when every session is done. */
  readonly session: SessionId | null
  /** The last event id of `session` copied. */
  readonly after: number
  /** The items of `session` given a seq so far. */
  readonly slot: number
  /** The items `session`'s events up to `through` carry: its seqs end at {@link COPIED_SEQ_CEILING}. */
  readonly total: number
}

const progressRow = prepared((db, t) =>
  db
    .select({ value: t.workspaceMeta.value })
    .from(t.workspaceMeta)
    .where(inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, CHAT_COPY_PROGRESS_KEY)))
    .prepare(),
)

const saveProgressRow = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.workspaceMeta)
      .values({
        workspaceId: WORKSPACE,
        key: CHAT_COPY_PROGRESS_KEY,
        value: sql.placeholder('value'),
      })
      .onConflictDoUpdate({
        target: [t.workspaceMeta.workspaceId, t.workspaceMeta.key],
        set: { value: sql`excluded.value` },
      }),
  ).prepare(),
)

interface PositionRow {
  readonly key: string | null
  readonly seq: number | string | null
  readonly rev: number | string | null
  readonly same: number | string | null
  readonly packed: number | string | null
}

/**
 * The head row's two revs, the rows' highest and the greater of that and the packs' highest, and
 * whether the session has a pack.
 */
function headOf(rows: readonly PositionRow[]): { rows: number; head: number; packed: boolean } {
  const row = rows.find((entry) => entry.key === null)
  const ofRows = Number(row?.rev ?? 0)
  const packed = row?.packed ?? null
  return { rows: ofRows, head: Math.max(ofRows, Number(packed ?? 0)), packed: packed !== null }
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

/** The highest seq a page bound takes: "newest" reads below it. */
const TOP_SEQ = Number.MAX_SAFE_INTEGER

export class ChatItemsRepository {
  private readonly db: WorkspaceDb
  /**
   * The change-log commit a write of the session row runs in (POD-9189): `has_transcript` is in
   * the synced session record, so a bare transaction that sets it is refused at commit. It joins
   * a commit already running (the gate's). Installed with the ledger composition
   * (`installSessionSourceWrites`).
   */
  sessionRecordWrite?: ChangeLogCommit
  /** The unreadable pack files this process logged: each is logged once (POD-9535). */
  private readonly loggedUnreadable = new Set<string>()
  /**
   * @param packs the session's packs (POD-9058), for a page that reaches into them.
   * @param packFiles the workspace's files, where a page reads a pack's items; undefined in a
   *   process composed without them, where reading a packed range throws.
   */
  constructor(
    queries: WorkspaceQueries,
    private readonly packs?: ChatPacksRepository,
    private readonly packFiles: () => BlobStore | undefined = () => undefined,
  ) {
    this.db = queries.db
  }

  /**
   * The session's head rev: 0 for a session with no stored item. A packed session's head counts
   * its packs (POD-9058).
   */
  async head(sessionId: SessionId): Promise<number> {
    const rows = (await readPositions(this.db).all({ sessionId, rows: '[]' })) as PositionRow[]
    return headOf(rows).head
  }

  /** The session's newest `limit` items, in seq order, with the head rev. */
  async newest(sessionId: SessionId, limit: number): Promise<ChatItemsPage> {
    return await this.page('newest', sessionId, 0, limit)
  }

  /** Up to `limit` items just before `seq` (the nearest ones), in seq order, with the head rev. */
  async before(sessionId: SessionId, seq: number, limit: number): Promise<ChatItemsPage> {
    return await this.page('before', sessionId, seq, limit)
  }

  /** Up to `limit` items just after `seq`, in seq order, with the head rev. */
  async after(sessionId: SessionId, seq: number, limit: number): Promise<ChatItemsPage> {
    return await this.page('after', sessionId, seq, limit)
  }

  /**
   * Up to `limit` items new or changed since `rev` (their rev above it), in rev order, with the
   * head rev: a reader that got fewer than `limit` is at the head.
   */
  async since(sessionId: SessionId, rev: number, limit: number): Promise<ChatItemsPage> {
    return await this.page('since', sessionId, rev, limit)
  }

  /**
   * WHAT A FOLLOW CATCHES UP ON (POD-9057): up to `limit` rows new or changed since `rev`, in rev
   * order, with the head rev read in the same statement, so every item up to the head is either
   * here or above `limit`. Never reads a pack file: `packedAbove` says a pack holds a rev above
   * `rev` (the session's items moved into packs since), which a follow does not catch up on.
   * One statement; a session with packs takes a second, a read of its few `chat_packs` rows.
   */
  async follow(
    sessionId: SessionId,
    rev: number,
    limit: number,
  ): Promise<{ head: number; items: readonly StoredChatItem[]; packedAbove: boolean }> {
    const bounded = Math.max(0, Math.min(CHAT_ITEMS_PAGE_MAX, Math.floor(limit)))
    const rows = (await pageRows(this.db, 'since').all({
      sessionId,
      at: rev,
      limit: bounded,
    })) as unknown as PageRow[]
    let head = 0
    let packCount = 0
    const out: StoredChatItem[] = []
    for (const row of rows) {
      if (row.key === null) {
        head = Number(row.rev ?? 0)
        packCount = Number(row.seq ?? 0)
        continue
      }
      const item = (
        typeof row.body === 'string' ? JSON.parse(row.body) : row.body
      ) as TranscriptItem
      out.push({ seq: Number(row.seq), rev: Number(row.rev), key: row.key, item })
    }
    out.sort((a, b) => a.rev - b.rev)
    const packedAbove =
      packCount > 0 &&
      this.packs !== undefined &&
      (await this.packs.since(sessionId, rev)).length > 0
    return { head, items: out, packedAbove }
  }

  private async page(
    shape: ChatItemsPageShape,
    sessionId: SessionId,
    at: number,
    limit: number,
  ): Promise<ChatItemsPage> {
    const bounded = Math.max(0, Math.min(CHAT_ITEMS_PAGE_MAX, Math.floor(limit)))
    const rows = (await pageRows(this.db, shape).all({
      sessionId,
      at,
      limit: bounded,
    })) as unknown as PageRow[]
    let head = 0
    let packCount = 0
    const out: StoredChatItem[] = []
    for (const row of rows) {
      if (row.key === null) {
        head = Number(row.rev ?? 0)
        packCount = Number(row.seq ?? 0)
        continue
      }
      const item = (
        typeof row.body === 'string' ? JSON.parse(row.body) : row.body
      ) as TranscriptItem
      out.push({ seq: Number(row.seq), rev: Number(row.rev), key: row.key, item })
    }
    out.sort(shape === 'since' ? (a, b) => a.rev - b.rev : (a, b) => a.seq - b.seq)
    if (packCount === 0 || bounded === 0 || this.packs === undefined) return { head, items: out }
    return { head, items: await this.withPacks(shape, sessionId, at, bounded, out), packed: true }
  }

  /**
   * A PAGE THAT REACHES INTO THE SESSION'S PACKS (POD-9058). The rows the page read found, merged
   * with the items of the one pack nearest the page's bound, when the page reaches it: the rows
   * were fewer than `limit`, or the pack's range lies among them. A page reads at most one file
   * and stays contiguous: when a second pack lies beyond the one read, the page ends at the read
   * pack's far end, and the reader's next page goes on from there.
   *
   * `since` is in rev order, and a pack's revs are not a range: it reads every pack holding a rev
   * above the cursor. Only a cursor older than the session's packing has one; it is normally one
   * pack (one packing run's files are one per 8 MiB of items).
   *
   * A DAMAGED PACK NEVER FAILS A PAGE (POD-9535): {@link missingPackItem} stands for its items.
   * When the storage does not answer, the page is the rows beyond the pack, and fails only when
   * there are none: the reader asks again.
   */
  private async withPacks(
    shape: ChatItemsPageShape,
    sessionId: SessionId,
    at: number,
    limit: number,
    rows: readonly StoredChatItem[],
  ): Promise<StoredChatItem[]> {
    const packs = this.packs
    if (packs === undefined) return [...rows]
    if (shape === 'since') {
      const read: StoredChatItem[] = [...rows]
      for (const pack of await packs.since(sessionId, at)) {
        for (const item of (await this.pageOfPack(sessionId, pack, false)) ?? [])
          if (item.rev > at) read.push(item)
      }
      return read.sort((a, b) => a.rev - b.rev).slice(0, limit)
    }
    if (shape === 'after') {
      for (let from = at; ; ) {
        const [pack, beyond] = await packs.above(sessionId, from)
        const highest = rows.at(-1)?.seq
        if (!pack || (rows.length >= limit && highest !== undefined && pack.firstSeq > highest))
          return [...rows]
        const nearer = rows.filter((item) => item.seq < pack.firstSeq)
        const packed = await this.pageOfPack(sessionId, pack, nearer.length > 0)
        if (packed === undefined) return nearer
        const merged = [...rows]
        for (const item of packed) if (item.seq > at) merged.push(item)
        merged.sort((a, b) => a.seq - b.seq)
        const contiguous = beyond ? merged.filter((item) => item.seq <= pack.lastSeq) : merged
        // Only a damaged pack has nothing above the cursor: its one item is at its first seq.
        if (contiguous.length === 0 && beyond) {
          from = pack.lastSeq
          continue
        }
        return contiguous.slice(0, limit)
      }
    }
    const bound = shape === 'newest' ? TOP_SEQ : at
    const [pack, beyond] = await packs.below(sessionId, bound)
    const lowest = rows[0]?.seq
    if (!pack || (rows.length >= limit && lowest !== undefined && pack.lastSeq < lowest))
      return [...rows]
    const nearer = rows.filter((item) => item.seq > pack.lastSeq)
    const packed = await this.pageOfPack(sessionId, pack, nearer.length > 0)
    if (packed === undefined) return nearer
    const merged = [...rows]
    for (const item of packed) if (item.seq < bound) merged.push(item)
    merged.sort((a, b) => b.seq - a.seq)
    const contiguous = beyond ? merged.filter((item) => item.seq >= pack.firstSeq) : merged
    return contiguous.slice(0, limit).reverse()
  }

  /**
   * A pack's items for a page: {@link missingPackItem} alone when its file is damaged, and
   * undefined when the storage did not answer and the page has `nearer` rows to show without it.
   */
  private async pageOfPack(
    sessionId: SessionId,
    pack: ChatPack,
    nearer: boolean,
  ): Promise<StoredChatItem[] | undefined> {
    try {
      return await this.readPack(pack)
    } catch (err) {
      if (!(err instanceof UnreadableChatPack)) throw err
      const logged = `${err.damaged} ${err.fileKey}`
      if (!this.loggedUnreadable.has(logged)) {
        this.loggedUnreadable.add(logged)
        log.error('a saved chat file cannot be read', {
          sessionId,
          fileKey: err.fileKey,
          items: pack.items,
          damaged: err.damaged,
          err,
        })
      }
      if (err.damaged) return [missingPackItem(pack)]
      if (nearer) return undefined
      throw err
    }
  }

  /**
   * One pack's items, read from its file and checked against its row. A file that cannot be read
   * is an {@link UnreadableChatPack}, so a caller over many sessions can pass one by. A store
   * with no files at all is a composition fault, and fails as a plain error.
   */
  private async readPack(pack: ChatPack): Promise<StoredChatItem[]> {
    const { fileKey } = pack
    const files = this.packFiles()
    if (files === undefined) throw new Error('reading a packed conversation needs its files')
    let bytes: Uint8Array | undefined
    try {
      const got = await files.get(blobKey(fileKey))
      bytes = got ? await readAll(got.body) : undefined
    } catch (cause) {
      const reason = 'conversation pack file could not be read'
      throw new UnreadableChatPack(fileKey, false, reason, { cause })
    }
    if (!bytes) throw new UnreadableChatPack(fileKey, true, 'conversation pack file missing')
    if (chatPackSha256(bytes) !== pack.sha256)
      throw new UnreadableChatPack(fileKey, true, 'conversation pack file does not match its row')
    try {
      return await decodeChatPack(bytes)
    } catch (cause) {
      const reason = 'conversation pack file does not decode'
      throw new UnreadableChatPack(fileKey, true, reason, { cause })
    }
  }

  /** Where the copy of older items stands; undefined before it began. */
  async copyProgress(): Promise<ChatCopyProgress | undefined> {
    const row = await progressRow(this.db).get()
    if (!row) return undefined
    try {
      const value = JSON.parse(row.value) as ChatCopyProgress
      if (typeof value.through !== 'number') return undefined
      return value
    } catch {
      return undefined
    }
  }

  /** Save where the copy stands, in the caller's transaction (the batch's commit). */
  async saveCopyProgress(progress: ChatCopyProgress): Promise<void> {
    await saveProgressRow(this.db).run({ value: JSON.stringify(progress) })
  }

  /**
   * The keys the session's pack files hold, read from the files: never inside a transaction.
   * Throws {@link UnreadableChatPack} when one cannot be read: which keys it holds is unknown.
   */
  async packedKeys(sessionId: SessionId): Promise<PackedKeys> {
    const files = new Set<string>()
    const keys = new Set<string>()
    for (const pack of (await this.packs?.ofSession(sessionId)) ?? []) {
      for (const { key } of await this.readPack(pack)) keys.add(key)
      files.add(pack.fileKey)
    }
    return { files, keys }
  }

  /**
   * One copy batch, in the caller's transaction: every session's older items in ONE change-log
   * commit, so the session records whose flag it sets are built and appended together.
   */
  async copyOlderBatch(sessions: readonly OlderChatItems[], now = Date.now()): Promise<number> {
    if (sessions.length === 0) return 0
    return await throughChangeLog(this.sessionRecordWrite, async () => {
      let written = 0
      for (const { sessionId, items, packed } of sessions)
        written += await this.copyOlder(sessionId, items, packed, now)
      return written
    })
  }

  /**
   * COPY OLDER ITEMS BELOW THE SESSION'S ROWS (POD-9054), in the caller's transaction (the
   * job's commit, which holds the workspace write lock). INSERT ONLY: a key not stored takes its
   * given seq and the next rev; a stored key is left as it is, whoever wrote it (the gate's body
   * is newer, and the copy wrote its own with its final body), in a row or in a pack (`packed`);
   * a taken seq skips the item ({@link insertOlderItems}). Two statements, and the flag with the
   * session's first row, for any batch size; a session with packs takes a third.
   *
   * A pack written since `packed` was read throws: its keys are in no row any more. The job's
   * next attempt reads it.
   */
  async copyOlder(
    sessionId: SessionId,
    batch: readonly OlderChatItem[],
    packed: PackedKeys,
    now = Date.now(),
  ): Promise<number> {
    const pending = new Map<string, { item: TranscriptItem; seq: number }>()
    for (const older of batch) {
      if (older.seq > COPIED_SEQ_CEILING) throw new Error('a copied item takes a seq below 1')
      const keyed = chatItemKey(older.item)
      if ('refused' in keyed) {
        log.warn('older conversation item refused', {
          sessionId,
          reason: keyed.refused,
          role: older.item.role,
        })
        continue
      }
      if (!pending.has(keyed.key)) pending.set(keyed.key, { item: older.item, seq: older.seq })
    }
    if (pending.size === 0) return 0
    const rows = (await readPositions(this.db).all({
      sessionId,
      rows: JSON.stringify([...pending.keys()].map((k) => ({ k }))),
    })) as PositionRow[]
    // A packed session's head counts its packs (POD-9058): a copied rev is above every packed one.
    const read = headOf(rows)
    let head = read.head
    const stored = new Set<string>()
    for (const row of rows) if (row.key !== null) stored.add(row.key)
    const hadRows = read.rows > 0
    // A seq inside one of the session's packs is taken (POD-9058). Read only when the session
    // has packs; the pack commit and this one both hold the workspace write lock.
    const packs = read.packed && this.packs ? await this.packs.ofSession(sessionId) : []
    if (packs.some((pack) => !packed.files.has(pack.fileKey)))
      throw new Error(`the session was packed while its older items were read: ${sessionId}`)
    const inPack = (seq: number) =>
      packs.some((pack) => pack.firstSeq <= seq && seq <= pack.lastSeq)
    const writes: {
      seq: number
      k: string
      rev: number
      role: string
      ts: string | null
      b: string
      n: number
    }[] = []
    for (const [key, entry] of pending) {
      if (stored.has(key) || packed.keys.has(key) || inPack(entry.seq)) continue
      head += 1
      const body = JSON.stringify(entry.item)
      writes.push({
        seq: entry.seq,
        k: key,
        rev: head,
        role: entry.item.role,
        ts: storedTime(entry.item.ts),
        b: body,
        n: Buffer.byteLength(body, 'utf8'),
      })
    }
    if (writes.length > 0) {
      await insertOlderItems(this.db).run({ sessionId, rows: JSON.stringify(writes), now })
      if (!hadRows) {
        await this.setHasTranscript(sessionId)
        await ensurePackJob(this.db).run({ sessionId, due: now + CHAT_PACK_AFTER_MS, now })
      }
    }
    return writes.length
  }

  /** The session's first stored item: the flag, in a change-log commit of its own or the caller's. */
  private async setHasTranscript(sessionId: SessionId): Promise<void> {
    await throughChangeLog(
      this.sessionRecordWrite,
      async () => await markHasTranscript(this.db).run({ sessionId }),
    )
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
    const read = headOf(rows)
    let head = read.head
    const stored = new Map<string, { seq: number; rev: number; same: boolean }>()
    for (const row of rows) {
      if (row.key !== null)
        stored.set(row.key, {
          seq: Number(row.seq),
          rev: Number(row.rev),
          same: Number(row.same) === 1,
        })
    }
    const hadRows = read.rows > 0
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
      const now = options.now ?? Date.now()
      await upsertItems(this.db).run({ sessionId, rows: JSON.stringify(writes), now })
      if (!hadRows) {
        await this.setHasTranscript(sessionId)
        await ensurePackJob(this.db).run({ sessionId, due: now + CHAT_PACK_AFTER_MS, now })
      }
    }
    return answers.map((answer) => {
      if (typeof answer !== 'string') return answer
      const position = positions.get(answer)
      if (!position) throw new Error(`conversation item append lost a key's position`)
      return position
    })
  }
}
