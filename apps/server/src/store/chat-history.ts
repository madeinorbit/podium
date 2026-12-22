// workspace-scoped (POD-6959)
/**
 * A CONVERSATION'S HISTORY FROM BEFORE THE ITEM STORE (POD-9060; design POD-9047).
 *
 * The daemon uploads what a harness wrote before `chat_items` existed as pack files (the format
 * of `@podium/runtime/chat-pack`), one `chat_packs` row each, numbered downward from just below
 * the session's lowest stored seq, every item with rev 0 (so `max_rev` is 0: a history pack
 * never moves the session's head rev).
 *
 * THE BOUNDARY of a session is its lowest stored seq: the lowest `chat_items` row, or the lowest
 * pack of rows (`max_rev > 0`, written by the pack job) when that is lower. History packs lie
 * below it. A history upload names the boundary its daemon numbered below; one whose session no
 * longer stands there is refused, so an item the live path stored since is never doubled.
 *
 * `sessions.history_state` records what became of a session's history: null while not handled,
 * then `done`, `none` or `cannot-join`, written by the machine role from the daemon's report.
 * A session started fresh is born `none`: the daemon sends everything in the source it starts
 * (POD-9195). `reopen` takes that back when the session turns to a conversation that may be older.
 */

import type { MachineId, SessionId } from '@podium/model'
import type { WriteScope } from '@podium/sync'
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { captureWrite } from '../sync/capture-pg'
import { dialectOf } from './executor/dialect-prepared'
import {
  inWorkspace,
  param,
  prepared,
  WORKSPACE,
  type WorkspaceDb,
  type WorkspaceQueries,
} from './executor/sync-drizzle'

export type ChatHistoryState = 'done' | 'none' | 'cannot-join'
export type ChatHistoryProblem = 'unreadable' | 'not-sent'

/** A session whose history is not handled, with its lowest stored item's place. */
export interface ChatHistoryCandidate {
  readonly sessionId: SessionId
  readonly createdAt: string
  readonly agentKind: string
  readonly cwd: string
  readonly resumeKind: string | null
  readonly resumeValue: string | null
  readonly status: string
  /** The lowest `chat_items` row, when the session has one, with its item (JSON). */
  readonly lowestRow:
    | { readonly seq: number; readonly key: string; readonly body: string | undefined }
    | undefined
  /** The lowest pack of rows (`max_rev > 0`), when the session has one. */
  readonly lowestPack:
    | { readonly firstSeq: number; readonly fileKey: string; readonly sha256: string }
    | undefined
}

/** Where the list continues: the last session of the page before. */
export interface ChatHistoryCursor {
  readonly createdAt: string
  readonly id: string
}

/** Higher than any stored time: the first page's cursor. */
const FIRST_PAGE: ChatHistoryCursor = { createdAt: '9999-12-31T23:59:59.999Z', id: '' }

/**
 * A page of the machine's sessions whose history is not handled, newest first: a range of
 * `idx_sessions_history_pending`. Each carries its lowest row and its lowest pack of rows, each a
 * seek on its table's primary key.
 */
const candidatesPage = prepared((db, t) => {
  const s = t.sessions
  const c = t.chatItems
  const p = t.chatPacks
  const ofSession = (table: typeof c | typeof p) =>
    and(eq(table.workspaceId, s.workspaceId), eq(table.sessionId, s.id))
  const lowestRow = (column: SQL | typeof c.seq | typeof c.itemKey) =>
    db.select({ v: column }).from(c).where(ofSession(c)).orderBy(asc(c.seq)).limit(1)
  // The body is `json` on Postgres: read as text on both engines.
  const body = dialectOf(db) === 'pg' ? sql`CAST(${c.body} AS text)` : sql`${c.body}`
  const lowestPack = (column: typeof p.firstSeq | typeof p.fileKey | typeof p.sha256) =>
    db
      .select({ v: column })
      .from(p)
      .where(and(ofSession(p), gt(p.maxRev, 0)))
      .orderBy(asc(p.firstSeq))
      .limit(1)
  const createdAt = param(s.createdAt, 'createdAt')
  return db
    .select({
      id: s.id,
      createdAt: s.createdAt,
      agentKind: s.agentKind,
      cwd: s.cwd,
      resumeKind: s.resumeKind,
      resumeValue: s.resumeValue,
      status: s.status,
      // Each subquery named: Postgres names one after its inner column, and two of a name would
      // collapse into one in a row read by name.
      rowSeq: sql<number | string | null>`(${lowestRow(c.seq)})`.as('row_seq'),
      rowKey: sql<string | null>`(${lowestRow(c.itemKey)})`.as('row_key'),
      // Its item: the daemon finds it by content when the source names it differently.
      rowBody: sql<string | null>`(${lowestRow(body)})`.as('row_body'),
      packSeq: sql<number | string | null>`(${lowestPack(p.firstSeq)})`.as('pack_seq'),
      packFile: sql<string | null>`(${lowestPack(p.fileKey)})`.as('pack_file'),
      packSha: sql<string | null>`(${lowestPack(p.sha256)})`.as('pack_sha'),
    })
    .from(s)
    .where(
      inWorkspace(
        s,
        eq(s.machineId, param(s.machineId, 'machineId')),
        isNull(s.historyState),
        isNull(s.deletedAt),
        or(
          sql`${s.createdAt} < ${createdAt}`,
          and(eq(s.createdAt, createdAt), sql`${s.id} < ${param(s.id, 'id')}`),
        ),
      ),
    )
    .orderBy(desc(s.createdAt), desc(s.id))
    .limit(sql.placeholder('limit'))
    .prepare()
})

/** The machine's report, once: only a session of that machine whose history is not handled. */
const setState = prepared((db, t) =>
  captureWrite(
    db
      .update(t.sessions)
      .set({ historyState: sql.placeholder('state') as never, historyProblem: null })
      .where(
        inWorkspace(
          t.sessions,
          eq(t.sessions.id, param(t.sessions.id, 'sessionId')),
          eq(t.sessions.machineId, param(t.sessions.machineId, 'machineId')),
          isNull(t.sessions.deletedAt),
          isNull(t.sessions.historyState),
        ),
      )
      .returning({ id: t.sessions.id }),
  ).prepare(),
)

/**
 * THE ONE READ OF AN UPLOAD'S CHECK, on the session's row (a seek on its primary key): its
 * machine, history state and tombstone; its boundary (the lowest row, the lowest pack of rows);
 * and the pack with the highest first seq at or below the range's last, the only pack that can
 * overlap the range, as packs never overlap each other. No row: the session does not exist.
 */
const rangeState = prepared((db, t) => {
  const s = t.sessions
  const c = t.chatItems
  const p = t.chatPacks
  const ofSession = (table: typeof c | typeof p) =>
    and(eq(table.workspaceId, s.workspaceId), eq(table.sessionId, s.id))
  const lowestRow = db.select({ v: c.seq }).from(c).where(ofSession(c)).orderBy(asc(c.seq)).limit(1)
  const lowestPack = db
    .select({ v: p.firstSeq })
    .from(p)
    .where(and(ofSession(p), gt(p.maxRev, 0)))
    .orderBy(asc(p.firstSeq))
    .limit(1)
  const near = (column: typeof p.firstSeq | typeof p.lastSeq | typeof p.sha256) =>
    db
      .select({ v: column })
      .from(p)
      .where(and(ofSession(p), lte(p.firstSeq, param(p.firstSeq, 'last'))))
      .orderBy(desc(p.firstSeq))
      .limit(1)
  return db
    .select({
      machineId: s.machineId,
      historyState: s.historyState,
      deletedAt: s.deletedAt,
      // Each subquery named: Postgres names one after its inner column (`first_seq` twice here),
      // and two of a name collapse into one in a row read by name.
      rowSeq: sql<number | string | null>`(${lowestRow})`.as('row_seq'),
      packSeq: sql<number | string | null>`(${lowestPack})`.as('pack_seq'),
      nearFirst: sql<number | string | null>`(${near(p.firstSeq)})`.as('near_first'),
      nearLast: sql<number | string | null>`(${near(p.lastSeq)})`.as('near_last'),
      nearSha: sql<string | null>`(${near(p.sha256)})`.as('near_sha'),
    })
    .from(s)
    .where(inWorkspace(s, eq(s.id, param(s.id, 'sessionId'))))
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
      maxRev: 0,
      fileKey: sql.placeholder('fileKey'),
      bytes: sql.placeholder('bytes'),
      items: sql.placeholder('items'),
      sha256: sql.placeholder('sha256'),
    })
    .onConflictDoNothing()
    .prepare(),
)

/** One history pack the daemon uploads. */
export interface ChatHistoryPack {
  readonly firstSeq: number
  readonly lastSeq: number
  readonly sha256: string
  readonly fileKey: string
  readonly bytes: number
  readonly items: number
}

/** The seq the history was numbered below, or none when the session had no stored item. */
export type ChatHistoryBelow = number | 'none'

/** What a history upload's check found. */
export type ChatHistoryRangeCheck =
  /** The range is free and below the boundary: store it. */
  | { readonly kind: 'free' }
  /** The same range with the same file is stored already. */
  | { readonly kind: 'done' }
  /** Why the range is refused. */
  | {
      readonly kind: 'refused'
      readonly reason:
        | 'no-session'
        | 'other-machine'
        | 'handled'
        | 'moved'
        | 'not-below'
        | 'overlap'
        | 'other-file'
    }

/** Why the history keeps failing, on a session `setState` would still take; not the same again. */
const setProblem = prepared((db, t) =>
  captureWrite(
    db
      .update(t.sessions)
      .set({ historyProblem: sql.placeholder('problem') as never })
      .where(
        inWorkspace(
          t.sessions,
          eq(t.sessions.id, param(t.sessions.id, 'sessionId')),
          eq(t.sessions.machineId, param(t.sessions.machineId, 'machineId')),
          isNull(t.sessions.deletedAt),
          isNull(t.sessions.historyState),
          or(
            isNull(t.sessions.historyProblem),
            ne(t.sessions.historyProblem, param(t.sessions.historyProblem, 'problem')),
          ),
        ),
      )
      .returning({ id: t.sessions.id }),
  ).prepare(),
)

/**
 * `none` back to not handled, while the session has no stored item: for a conversation the session
 * did not start, `replaced` when it left another one for it, else only one older than the session.
 */
const reopen = prepared((db, t) => {
  const s = t.sessions
  const ofSession = (table: typeof t.chatItems | typeof t.chatPacks) =>
    db
      .select({ one: sql`1` })
      .from(table)
      .where(and(eq(table.workspaceId, s.workspaceId), eq(table.sessionId, s.id)))
  const older = db
    .select({ one: sql`1` })
    .from(t.conversations)
    .where(
      and(
        eq(t.conversations.workspaceId, s.workspaceId),
        eq(t.conversations.id, param(t.conversations.id, 'nativeId')),
        lt(t.conversations.createdAt, s.createdAt),
      ),
    )
  return captureWrite(
    db
      .update(s)
      .set({ historyState: null })
      .where(
        inWorkspace(
          s,
          eq(s.id, param(s.id, 'sessionId')),
          eq(s.machineId, param(s.machineId, 'machineId')),
          isNull(s.deletedAt),
          eq(s.historyState, 'none'),
          notExists(ofSession(t.chatItems)),
          notExists(ofSession(t.chatPacks)),
          or(sql`${sql.placeholder('replaced')} = 1`, exists(older)),
        ),
      )
      .returning({ id: s.id }),
  ).prepare()
})

interface RangeStateRow {
  machineId: MachineId
  historyState: ChatHistoryState | null
  deletedAt: string | null
  rowSeq: number | string | null
  packSeq: number | string | null
  nearFirst: number | string | null
  nearLast: number | string | null
  nearSha: string | null
}

const num = (value: number | string | null | undefined): number | undefined =>
  value === null || value === undefined ? undefined : Number(value)

/** The lowest stored seq: the lower of the lowest row and the lowest pack of rows. */
export function lowestStoredSeq(
  rowSeq: number | undefined,
  packSeq: number | undefined,
): number | undefined {
  if (rowSeq === undefined) return packSeq
  if (packSeq === undefined) return rowSeq
  return Math.min(rowSeq, packSeq)
}

export class ChatHistoryRepository {
  private readonly db: WorkspaceDb
  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /** A page of the machine's sessions whose history is not handled, newest first. */
  async candidates(
    machineId: MachineId,
    after: ChatHistoryCursor | undefined,
    limit: number,
  ): Promise<ChatHistoryCandidate[]> {
    const cursor = after ?? FIRST_PAGE
    const rows = (await candidatesPage(this.db).all({
      machineId,
      createdAt: cursor.createdAt,
      id: cursor.id,
      limit,
    })) as {
      id: SessionId
      createdAt: string
      agentKind: string
      cwd: string
      resumeKind: string | null
      resumeValue: string | null
      status: string
      rowSeq: number | string | null
      rowKey: string | null
      rowBody: string | null
      packSeq: number | string | null
      packFile: string | null
      packSha: string | null
    }[]
    return rows.map((row) => {
      const rowSeq = num(row.rowSeq)
      const packSeq = num(row.packSeq)
      return {
        sessionId: row.id,
        createdAt: String(row.createdAt),
        agentKind: row.agentKind,
        cwd: row.cwd,
        resumeKind: row.resumeKind,
        resumeValue: row.resumeValue,
        status: row.status,
        lowestRow:
          rowSeq !== undefined && row.rowKey !== null
            ? { seq: rowSeq, key: row.rowKey, body: row.rowBody ?? undefined }
            : undefined,
        lowestPack:
          packSeq !== undefined && row.packFile !== null && row.packSha !== null
            ? { firstSeq: packSeq, fileKey: row.packFile, sha256: row.packSha }
            : undefined,
      }
    })
  }

  /**
   * Record what became of a session's history, inside the caller's ledger commit (the row is a
   * synced session record, so its change capture must be drained there): only for a live
   * session of `machineId` whose history is not handled. Answers whether the row changed.
   */
  async setState(
    _scope: WriteScope,
    sessionId: SessionId,
    machineId: MachineId,
    state: ChatHistoryState,
  ): Promise<boolean> {
    const rows = (await setState(this.db).all({ sessionId, machineId, state })) as unknown[]
    return rows.length > 0
  }

  /**
   * Record why a session's history keeps failing to come up (POD-9195), as `setState` records its
   * end. The session stays not handled, so its machine is asked for it again.
   */
  async setProblem(
    _scope: WriteScope,
    sessionId: SessionId,
    machineId: MachineId,
    problem: ChatHistoryProblem,
  ): Promise<boolean> {
    const rows = (await setProblem(this.db).all({ sessionId, machineId, problem })) as unknown[]
    return rows.length > 0
  }

  /**
   * A session that has stored nothing yet turned to the conversation `nativeId` (an older one
   * opened in its terminal, a fork): its history is asked for again when it was born `none`
   * (POD-9195). `replaced`: it left another conversation for it. Answers whether the row changed.
   */
  async reopen(
    _scope: WriteScope,
    sessionId: SessionId,
    machineId: MachineId,
    by: { nativeId: string; replaced: boolean },
  ): Promise<boolean> {
    const rows = (await reopen(this.db).all({
      sessionId,
      machineId,
      nativeId: by.nativeId,
      replaced: by.replaced ? 1 : 0,
    })) as unknown[]
    return rows.length > 0
  }

  /**
   * Whether a history range can be stored for `machineId`'s session, numbered below `below`. Run
   * it before writing the file, and again in the commit that inserts the row.
   */
  async checkRange(
    sessionId: SessionId,
    machineId: MachineId,
    below: ChatHistoryBelow,
    range: { firstSeq: number; lastSeq: number; sha256: string },
  ): Promise<ChatHistoryRangeCheck> {
    const state = (await rangeState(this.db).get({ sessionId, last: range.lastSeq })) as
      | RangeStateRow
      | undefined
    if (!state || state.deletedAt !== null) return { kind: 'refused', reason: 'no-session' }
    if (state.machineId !== machineId) return { kind: 'refused', reason: 'other-machine' }
    const nearFirst = num(state.nearFirst)
    const nearLast = num(state.nearLast)
    if (nearFirst === range.firstSeq) {
      return nearLast === range.lastSeq && state.nearSha === range.sha256
        ? { kind: 'done' }
        : { kind: 'refused', reason: 'other-file' }
    }
    if (state.historyState !== null) return { kind: 'refused', reason: 'handled' }
    const lowest = lowestStoredSeq(num(state.rowSeq), num(state.packSeq))
    if ((below === 'none' ? undefined : below) !== lowest)
      return { kind: 'refused', reason: 'moved' }
    if (range.lastSeq >= (lowest ?? 1)) return { kind: 'refused', reason: 'not-below' }
    if (nearLast !== undefined && nearLast >= range.firstSeq)
      return { kind: 'refused', reason: 'overlap' }
    return { kind: 'free' }
  }

  /**
   * Store a history pack's row, in the caller's transaction (which holds the workspace write
   * lock): the range is checked again, and inserted only when still free.
   */
  async insert(
    sessionId: SessionId,
    machineId: MachineId,
    below: ChatHistoryBelow,
    pack: ChatHistoryPack,
  ): Promise<ChatHistoryRangeCheck> {
    const check = await this.checkRange(sessionId, machineId, below, pack)
    if (check.kind !== 'free') return check
    await insertPack(this.db).run({
      sessionId,
      first: pack.firstSeq,
      last: pack.lastSeq,
      fileKey: pack.fileKey,
      bytes: pack.bytes,
      items: pack.items,
      sha256: pack.sha256,
    })
    return { kind: 'free' }
  }
}
