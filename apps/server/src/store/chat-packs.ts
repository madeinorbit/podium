// workspace-scoped (POD-6959)
/**
 * A QUIET SESSION'S ITEMS IN FILES (POD-9058; design POD-9047, "transcript proposal by role").
 *
 * A session whose newest `chat_items` row is {@link CHAT_PACK_AFTER_MS} old has its rows moved to
 * pack files (`store/chat-pack-file.ts`), one `chat_packs` row per file. The job `chat.pack`
 * (`modules/sessions/chat-pack-job.ts`) does it, one file a run: it reads the session's lowest
 * rows, writes the file outside any transaction, then in ONE commit checks that the rows of the
 * range are still the ones it read, inserts the pack row and deletes the rows
 * ({@link ChatPacksRepository.commitPack}). A file with no row (a run that died before its
 * commit) is an orphan the file audit removes, or the next run adopts it (same rows, same file).
 *
 * The session's head rev counts its packs (`chat-items.ts`, the head row's `packed`), so an item
 * appended after packing continues the count.
 */

import type { SessionId } from '@podium/model'
import { asc, desc, eq, gt, gte, lt, lte, sql } from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import {
  inWorkspace,
  param,
  prepared,
  type StoreTables,
  WORKSPACE,
  type WorkspaceDb,
  type WorkspaceQueries,
} from './executor/sync-drizzle'

/** The job kind that packs a session (one row per session, keyed by its id). */
export const CHAT_PACK_JOB_KIND = 'chat.pack'
/** How long a session stays quiet before its rows are packed. */
export const CHAT_PACK_AFTER_MS = 7 * 24 * 60 * 60 * 1000

/** One pack file's row. */
export interface ChatPack {
  readonly firstSeq: number
  readonly lastSeq: number
  readonly maxRev: number
  readonly fileKey: string
  readonly bytes: number
  readonly items: number
  readonly sha256: string
}

/** What the pack job reads first: the session's rows, their bytes, the newest row's time. */
export interface ChatPackState {
  readonly rows: number
  readonly bodyBytes: number
  /** `stored_at` of the row with the highest rev; undefined with no row. */
  readonly newestStoredAt: number | undefined
}

/** A stored row as the pack job reads it: the body as stored JSON text. */
export interface ChatRowToPack {
  readonly seq: number
  readonly rev: number
  readonly key: string
  readonly body: string
}

/** The rows, their bytes and the newest row's time: one read of the session's key range. */
const packStateRow = prepared((db, t) => {
  const c = t.chatItems
  const session = eq(c.sessionId, param(c.sessionId, 'sessionId'))
  const newest = db
    .select({ at: c.storedAt })
    .from(c)
    .where(inWorkspace(c, session))
    .orderBy(desc(c.rev))
    .limit(1)
  return db
    .select({
      rows: sql<number | string>`count(*)`,
      bytes: sql<number | string | null>`sum(${c.bodyBytes})`,
      newest: sql<number | string | null>`(${newest})`,
    })
    .from(c)
    .where(inWorkspace(c, session))
    .prepare()
})

/** The session's lowest `limit` rows, in seq order, the body as stored text. */
const lowestRows = prepared((db, t) => {
  const c = t.chatItems
  const pg = dialectOf(db) === 'pg'
  return db
    .select({
      seq: c.seq,
      rev: c.rev,
      key: c.itemKey,
      body: pg ? sql<string>`CAST(${c.body} AS text)` : sql<string>`${c.body}`,
    })
    .from(c)
    .where(inWorkspace(c, eq(c.sessionId, param(c.sessionId, 'sessionId'))))
    .orderBy(asc(c.seq))
    .limit(sql.placeholder('limit'))
    .prepare()
})

/** The rows of a seq range now: how many, and their highest rev (the commit's check). */
const rangeRows = prepared((db, t) => {
  const c = t.chatItems
  return db
    .select({
      rows: sql<number | string>`count(*)`,
      maxRev: sql<number | string | null>`max(${c.rev})`,
    })
    .from(c)
    .where(
      inWorkspace(
        c,
        eq(c.sessionId, param(c.sessionId, 'sessionId')),
        gte(c.seq, param(c.seq, 'first')),
        lte(c.seq, param(c.seq, 'last')),
      ),
    )
    .prepare()
})

const insertPack = prepared((db, t) =>
  db
    .insert(t.chatPacks)
    .values({
      workspaceId: WORKSPACE,
      sessionId: sql.placeholder('sessionId'),
      firstSeq: sql.placeholder('first'),
      lastSeq: sql.placeholder('last'),
      maxRev: sql.placeholder('maxRev'),
      fileKey: sql.placeholder('fileKey'),
      bytes: sql.placeholder('bytes'),
      items: sql.placeholder('items'),
      sha256: sql.placeholder('sha256'),
    })
    .prepare(),
)

const deleteRange = prepared((db, t) => {
  const c = t.chatItems
  return db
    .delete(c)
    .where(
      inWorkspace(
        c,
        eq(c.sessionId, param(c.sessionId, 'sessionId')),
        gte(c.seq, param(c.seq, 'first')),
        lte(c.seq, param(c.seq, 'last')),
      ),
    )
    .prepare()
})

/** Whether the session has a row left: a seek on the primary key. */
const anyRow = prepared((db, t) => {
  const c = t.chatItems
  return db
    .select({ seq: c.seq })
    .from(c)
    .where(inWorkspace(c, eq(c.sessionId, param(c.sessionId, 'sessionId'))))
    .limit(1)
    .prepare()
})

const packColumns = (t: StoreTables) => ({
  firstSeq: t.chatPacks.firstSeq,
  lastSeq: t.chatPacks.lastSeq,
  maxRev: t.chatPacks.maxRev,
  fileKey: t.chatPacks.fileKey,
  bytes: t.chatPacks.bytes,
  items: t.chatPacks.items,
  sha256: t.chatPacks.sha256,
})

/** Every pack of a session, in seq order: a range of `chat_packs_pk`. */
const packsOfSession = prepared((db, t) =>
  db
    .select(packColumns(t))
    .from(t.chatPacks)
    .where(inWorkspace(t.chatPacks, eq(t.chatPacks.sessionId, param(t.chatPacks.sessionId, 'id'))))
    .orderBy(asc(t.chatPacks.firstSeq))
    .prepare(),
)

/** The pack just below a seq: the one with the highest first seq under it. */
const packBelow = prepared((db, t) => {
  const p = t.chatPacks
  return db
    .select(packColumns(t))
    .from(p)
    .where(
      inWorkspace(
        p,
        eq(p.sessionId, param(p.sessionId, 'sessionId')),
        lt(p.firstSeq, param(p.firstSeq, 'seq')),
      ),
    )
    .orderBy(desc(p.firstSeq))
    .limit(1)
    .prepare()
})

/** The pack just above a seq: the lowest whose range ends above it. */
const packAbove = prepared((db, t) => {
  const p = t.chatPacks
  return db
    .select(packColumns(t))
    .from(p)
    .where(
      inWorkspace(
        p,
        eq(p.sessionId, param(p.sessionId, 'sessionId')),
        gt(p.lastSeq, param(p.lastSeq, 'seq')),
      ),
    )
    .orderBy(asc(p.firstSeq))
    .limit(1)
    .prepare()
})

/** The lowest pack holding an item changed after a rev. */
const packSince = prepared((db, t) => {
  const p = t.chatPacks
  return db
    .select(packColumns(t))
    .from(p)
    .where(
      inWorkspace(
        p,
        eq(p.sessionId, param(p.sessionId, 'sessionId')),
        gt(p.maxRev, param(p.maxRev, 'rev')),
      ),
    )
    .orderBy(asc(p.firstSeq))
    .limit(1)
    .prepare()
})

/** The hard delete of a session takes its packs, and answers their files. */
const deleteOfSession = prepared((db, t) =>
  db
    .delete(t.chatPacks)
    .where(inWorkspace(t.chatPacks, eq(t.chatPacks.sessionId, param(t.chatPacks.sessionId, 'id'))))
    .returning({ fileKey: t.chatPacks.fileKey })
    .prepare(),
)

interface PackRow {
  readonly firstSeq: number | string
  readonly lastSeq: number | string
  readonly maxRev: number | string
  readonly fileKey: string
  readonly bytes: number | string
  readonly items: number | string
  readonly sha256: string
}

function packOf(row: PackRow): ChatPack {
  return {
    firstSeq: Number(row.firstSeq),
    lastSeq: Number(row.lastSeq),
    maxRev: Number(row.maxRev),
    fileKey: row.fileKey,
    bytes: Number(row.bytes),
    items: Number(row.items),
    sha256: row.sha256,
  }
}

/** Why a pack commit wrote nothing: the range's rows are no longer the ones the file holds. */
export type ChatPackCommit =
  | { readonly committed: true; readonly rowsLeft: boolean }
  | { readonly committed: false; readonly reason: 'rows-changed' }

export class ChatPacksRepository {
  private readonly db: WorkspaceDb
  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /** The pack job's first read. */
  async state(sessionId: SessionId): Promise<ChatPackState> {
    const row = (await packStateRow(this.db).get({ sessionId })) as
      | { rows: number | string; bytes: number | string | null; newest: number | string | null }
      | undefined
    const rows = Number(row?.rows ?? 0)
    return {
      rows,
      bodyBytes: Number(row?.bytes ?? 0),
      newestStoredAt: rows === 0 || row?.newest == null ? undefined : Number(row.newest),
    }
  }

  /** The session's lowest `limit` rows, in seq order. */
  async lowestRows(sessionId: SessionId, limit: number): Promise<ChatRowToPack[]> {
    const rows = (await lowestRows(this.db).all({ sessionId, limit })) as {
      seq: number | string
      rev: number | string
      key: string
      body: string
    }[]
    return rows.map((row) => ({
      seq: Number(row.seq),
      rev: Number(row.rev),
      key: row.key,
      body: row.body,
    }))
  }

  /**
   * THE PACK COMMIT, in the caller's transaction (the job's finish, under the workspace write
   * lock): when the rows of `[firstSeq, lastSeq]` are still the ones the file holds (as many,
   * the same highest rev), insert the pack row and delete them. Else write nothing: an item of
   * the range changed since the read, and the file is an orphan.
   */
  async commitPack(sessionId: SessionId, pack: ChatPack): Promise<ChatPackCommit> {
    const range = { sessionId, first: pack.firstSeq, last: pack.lastSeq }
    const now = (await rangeRows(this.db).get(range)) as
      | { rows: number | string; maxRev: number | string | null }
      | undefined
    if (Number(now?.rows ?? 0) !== pack.items || Number(now?.maxRev ?? -1) !== pack.maxRev)
      return { committed: false, reason: 'rows-changed' }
    await insertPack(this.db).run({
      ...range,
      maxRev: pack.maxRev,
      fileKey: pack.fileKey,
      bytes: pack.bytes,
      items: pack.items,
      sha256: pack.sha256,
    })
    await deleteRange(this.db).run(range)
    const left = await anyRow(this.db).get({ sessionId })
    return { committed: true, rowsLeft: left !== undefined }
  }

  /** Every pack of a session, in seq order. */
  async ofSession(sessionId: SessionId): Promise<ChatPack[]> {
    return ((await packsOfSession(this.db).all({ id: sessionId })) as PackRow[]).map(packOf)
  }

  /** The pack with the highest range below `seq`, if any. */
  async below(sessionId: SessionId, seq: number): Promise<ChatPack | undefined> {
    const row = (await packBelow(this.db).get({ sessionId, seq })) as PackRow | undefined
    return row && packOf(row)
  }

  /** The pack with the lowest range that ends above `seq`, if any. */
  async above(sessionId: SessionId, seq: number): Promise<ChatPack | undefined> {
    const row = (await packAbove(this.db).get({ sessionId, seq })) as PackRow | undefined
    return row && packOf(row)
  }

  /** The lowest pack holding an item with a rev above `rev`, if any. */
  async since(sessionId: SessionId, rev: number): Promise<ChatPack | undefined> {
    const row = (await packSince(this.db).get({ sessionId, rev })) as PackRow | undefined
    return row && packOf(row)
  }
}

/** Remove a session's packs, in the caller's transaction (`purgeSession`); answers their files. */
export async function deleteChatPacksOfSession(
  db: WorkspaceDb,
  sessionId: SessionId,
): Promise<string[]> {
  const rows = (await deleteOfSession(db).all({ id: sessionId })) as { fileKey: string }[]
  return rows.map((row) => row.fileKey)
}
