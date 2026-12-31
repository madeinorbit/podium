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
 *
 * FROM THE SERVER'S RAW COPY (POD-9204). A session whose machine said `none` because the harness's
 * file is gone may still have a raw copy of it here (the transcript lake). The job
 * `chat.history-from-copy` (`modules/chat-history/from-copy-job.ts`) cuts that copy into the same
 * packs, for a session that stored nothing and does not run (also one whose machine was removed
 * before it reported): {@link ChatHistoryRepository.copyCandidate}
 * finds the next one, {@link ChatHistoryRepository.fillFromCopy} stores all its packs and `done` at
 * once, or nothing.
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
  isNotNull,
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
import { type ChangeLogCommit, throughChangeLog } from './change-log-commit'
import { jsonRows } from './chat-items'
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

export type ChatHistoryState = 'done' | 'none' | 'cannot-join'
export type ChatHistoryProblem = 'unreadable' | 'not-sent'

/** A session whose history is not handled, with its lowest stored item's place. */
export interface ChatHistoryCandidate {
  readonly sessionId: SessionId
  readonly machineId: MachineId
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
  const createdAt = param(s.createdAt, 'createdAt')
  return selectCandidates(
    db,
    t,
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

/** One such session, by its id (POD-9520): its messages are read on its machine. */
const candidateById = prepared((db, t) => {
  const s = t.sessions
  return selectCandidates(
    db,
    t,
    inWorkspace(s, eq(s.id, param(s.id, 'sessionId')), isNull(s.historyState), isNull(s.deletedAt)),
  ).prepare()
})

function selectCandidates(db: StoreDrizzle, t: StoreTables, where: SQL | undefined) {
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
  return db
    .select({
      id: s.id,
      machineId: s.machineId,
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
    .where(where)
}

/** A candidate as a row reads it, numbers and all. */
interface CandidateRow {
  id: SessionId
  machineId: MachineId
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
}

function candidateOf(row: CandidateRow): ChatHistoryCandidate {
  const rowSeq = num(row.rowSeq)
  const packSeq = num(row.packSeq)
  return {
    sessionId: row.id,
    machineId: row.machineId,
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
}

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

/** The job that fills chats from the raw copy: one row a workspace (POD-9204). */
export const CHAT_HISTORY_FROM_COPY_KIND = 'chat.history-from-copy'

/** Nothing of the session `s` is stored, in rows or packs. */
function nothingStored(db: StoreDrizzle, t: StoreTables): SQL {
  const s = t.sessions
  const of = (table: typeof t.chatItems | typeof t.chatPacks) =>
    db
      .select({ one: sql`1` })
      .from(table)
      .where(and(eq(table.workspaceId, s.workspaceId), eq(table.sessionId, s.id)))
  return and(notExists(of(t.chatItems)), notExists(of(t.chatPacks))) as SQL
}

/**
 * A session the fill takes, there and with no process: its machine said `none`, or was removed
 * before it said anything and never will. {@link copyPage} finds them by the same rule.
 */
function openToCopy(db: StoreDrizzle, t: StoreTables): SQL {
  const s = t.sessions
  const m = t.machines
  const removed = db
    .select({ one: sql`1` })
    .from(m)
    .where(and(eq(m.workspaceId, s.workspaceId), eq(m.id, s.machineId), isNotNull(m.revokedAt)))
  return and(
    or(eq(s.historyState, 'none'), and(isNull(s.historyState), exists(removed))),
    isNull(s.deletedAt),
    ne(s.status, 'starting'),
    ne(s.status, 'live'),
  ) as SQL
}

/**
 * The mirrored bytes of the session `s`'s raw copy, of all its incarnations: the segment's live
 * cursor, and the retired ones' counts. NULL with no segment.
 */
function copyBytes(db: StoreDrizzle, t: StoreTables): SQL<number | string | null> {
  const s = t.sessions
  const g = t.conversationSegments
  const i = t.conversationSegmentIncarnations
  const retired = db
    .select({ v: sql`CAST(COALESCE(sum(${i.mirroredBytes}), 0) AS bigint)` })
    .from(i)
    .where(
      and(
        eq(i.workspaceId, s.workspaceId),
        eq(i.machineId, s.machineId),
        eq(i.nativeId, s.resumeValue),
        isNotNull(i.retiredAt),
      ),
    )
  return sql<number | string | null>`(${db
    .select({ v: sql`${g.mirroredBytes} + (${retired})` })
    .from(g)
    .where(segmentOf(t))})`
}

/** The segment of the session's conversation on its machine. */
function segmentOf(t: StoreTables): SQL {
  const s = t.sessions
  const g = t.conversationSegments
  return and(
    eq(g.workspaceId, s.workspaceId),
    eq(g.machineId, s.machineId),
    eq(g.nativeId, s.resumeValue),
  ) as SQL
}

/**
 * A page of the ended sessions whose chat has no history, after the id `after`: a walk of
 * `sessions_pk`. What decides whether one can be filled comes with it, each a seek on its table's
 * primary key: a scalar subquery, which neither engine turns into a join over whole tables.
 */
const copyPage = prepared((db, t) => {
  const s = t.sessions
  const g = t.conversationSegments
  const m = t.machines
  const first = (table: typeof t.chatItems | typeof t.chatPacks) => {
    const seq = 'seq' in table ? table.seq : table.firstSeq
    return db
      .select({ v: seq })
      .from(table)
      .where(and(eq(table.workspaceId, s.workspaceId), eq(table.sessionId, s.id)))
      .orderBy(asc(seq))
      .limit(1)
  }
  const removedAt = db
    .select({ v: m.revokedAt })
    .from(m)
    .where(and(eq(m.workspaceId, s.workspaceId), eq(m.id, s.machineId)))
  const readBytes = db.select({ v: g.historyReadBytes }).from(g).where(segmentOf(t))
  return db
    .select({
      id: s.id,
      agentKind: s.agentKind,
      machineId: s.machineId,
      resumeKind: s.resumeKind,
      resumeValue: s.resumeValue,
      historyState: s.historyState,
      // Each subquery named: see `candidatesPage`.
      itemSeq: sql<number | string | null>`(${first(t.chatItems)})`.as('item_seq'),
      packSeq: sql<number | string | null>`(${first(t.chatPacks)})`.as('pack_seq'),
      machineRemovedAt: sql<unknown>`(${removedAt})`.as('machine_removed_at'),
      bytes: copyBytes(db, t).as('bytes'),
      readBytes: sql<number | string | null>`(${readBytes})`.as('read_bytes'),
    })
    .from(s)
    .where(
      inWorkspace(
        s,
        gt(s.id, param(s.id, 'after')),
        isNull(s.deletedAt),
        ne(s.status, 'starting'),
        ne(s.status, 'live'),
        or(isNull(s.historyState), eq(s.historyState, 'none')),
      ),
    )
    .orderBy(asc(s.id))
    .limit(sql.placeholder('limit'))
    .prepare()
})

/** The mirrored bytes of a session's raw copy. */
const rawCopyOf = prepared((db, t) => {
  const s = t.sessions
  return db
    .select({ bytes: copyBytes(db, t).as('bytes') })
    .from(s)
    .where(inWorkspace(s, eq(s.id, param(s.id, 'sessionId'))))
    .prepare()
})

/** To `done`, only while the session is still the one the copy was read for. */
const setFilled = prepared((db, t) => {
  const s = t.sessions
  return captureWrite(
    db
      .update(s)
      .set({ historyState: 'done', historyProblem: null })
      .where(
        inWorkspace(
          s,
          eq(s.id, param(s.id, 'sessionId')),
          eq(s.machineId, param(s.machineId, 'machineId')),
          eq(s.resumeValue, param(s.resumeValue, 'nativeId')),
          openToCopy(db, t),
          nothingStored(db, t),
        ),
      )
      .returning({ id: s.id }),
  ).prepare()
})

/** Every pack of a filled session, in one statement. */
const insertFilledPacks = prepared((db, t) => {
  const { rows, field } = jsonRows(
    db,
    sql.raw('f bigint, l bigint, k text, b bigint, n bigint, h text'),
  )
  const selected = db
    .select({
      sessionId: sql`${sql.placeholder('sessionId')}`.as('session_id'),
      firstSeq: sql`${field('f')}`.as('first_seq'),
      lastSeq: sql`${field('l')}`.as('last_seq'),
      maxRev: sql`0`.as('max_rev'),
      fileKey: sql`${field('k')}`.as('file_key'),
      bytes: sql`${field('b')}`.as('bytes'),
      items: sql`${field('n')}`.as('items'),
      sha256: sql`${field('h')}`.as('sha256'),
      workspaceId: sql`${WORKSPACE}`.as('workspace_id'),
    })
    .from(rows)
    .where(sql`true`)
  return db
    .insert(t.chatPacks)
    .select(selected as never)
    .prepare()
})

/**
 * Where the job stands, in its own row: the last session it looked at. A reason that came during
 * the run (`pending_due_at`) drops it, so the next run looks from the start and meets the session
 * that came with the reason.
 */
const saveCopyCursor = prepared((db, t) => {
  const payload = sql.placeholder('payload')
  const value = dialectOf(db) === 'pg' ? sql`CAST(${payload} AS json)` : sql`${payload}`
  return db
    .update(t.jobs)
    .set({
      payloadJson: sql`CASE WHEN ${t.jobs.pendingDueAt} IS NULL THEN ${value} ELSE NULL END`,
    })
    .where(
      and(
        eq(t.jobs.workspaceId, WORKSPACE),
        eq(t.jobs.kind, CHAT_HISTORY_FROM_COPY_KIND),
        eq(t.jobs.jobKey, ''),
      ),
    )
    .prepare()
})

/** Sessions one run of the job looks at to find a chat to fill. */
const COPY_PAGE = 200

/** A session whose chat may be filled from the server's raw copy of its harness's file. */
export interface ChatCopyCandidate {
  readonly sessionId: SessionId
  readonly agentKind: string
  readonly machineId: MachineId
  readonly resumeKind: string
  readonly nativeId: string
  /** The copy's mirrored bytes, of all its incarnations. */
  readonly bytes: number
}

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
  /**
   * A change-log commit (or the one already running) for a fill's session row, installed with the
   * session source writes: the job that fills commits through no ledger writer of its own.
   */
  sessionRecordWrite?: ChangeLogCommit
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
    })) as CandidateRow[]
    return rows.map(candidateOf)
  }

  /** One session whose history is not handled; undefined for one that is, or is gone. */
  async candidate(sessionId: SessionId): Promise<ChatHistoryCandidate | undefined> {
    const row = (await candidateById(this.db).get({ sessionId })) as CandidateRow | undefined
    return row && candidateOf(row)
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

  /**
   * One page of ended sessions after `after` (by id): the first of them whose chat can be filled
   * from its raw copy, which holds bytes and was not read before with as many of them; and where
   * to look next when there is none, undefined after the last page.
   */
  async copyCandidate(
    after: string,
    limit = COPY_PAGE,
  ): Promise<{ readonly session?: ChatCopyCandidate; readonly next?: SessionId }> {
    const rows = (await copyPage(this.db).all({ after, limit })) as {
      id: SessionId
      agentKind: string
      machineId: MachineId
      resumeKind: string | null
      resumeValue: string | null
      historyState: ChatHistoryState | null
      itemSeq: number | string | null
      packSeq: number | string | null
      machineRemovedAt: unknown
      bytes: number | string | null
      readBytes: number | string | null
    }[]
    for (const row of rows) {
      const bytes = num(row.bytes) ?? 0
      if (row.resumeValue === null || bytes === 0 || bytes === num(row.readBytes)) continue
      if (row.itemSeq !== null || row.packSeq !== null) continue
      if (row.historyState === null && row.machineRemovedAt === null) continue
      return {
        session: {
          sessionId: row.id,
          agentKind: row.agentKind,
          machineId: row.machineId,
          resumeKind: row.resumeKind ?? '',
          nativeId: row.resumeValue,
          bytes,
        },
      }
    }
    const last = rows.at(-1)
    return last && rows.length === limit ? { next: last.id } : {}
  }

  /** Whether the server holds raw bytes of the session's conversation. */
  async hasRawCopy(sessionId: SessionId): Promise<boolean> {
    const row = (await rawCopyOf(this.db).get({ sessionId })) as
      | { bytes: number | string }
      | undefined
    return Number(row?.bytes ?? 0) > 0
  }

  /**
   * FILL A CHAT FROM ITS RAW COPY, in the caller's transaction (the job's commit, which holds the
   * workspace write lock): all its packs, whose files are stored, and `done`, or nothing. Nothing
   * when the session is no longer the one read: it stored an item, runs, was deleted, moved, or
   * turned to another conversation. Answers whether it was filled.
   */
  async fillFromCopy(
    session: Pick<ChatCopyCandidate, 'sessionId' | 'machineId' | 'nativeId'>,
    packs: readonly ChatHistoryPack[],
  ): Promise<boolean> {
    return await throughChangeLog(this.sessionRecordWrite, async () => {
      const { sessionId, machineId, nativeId } = session
      const filled = (await setFilled(this.db).all({
        sessionId,
        machineId,
        nativeId,
      })) as unknown[]
      if (filled.length === 0) return false
      await insertFilledPacks(this.db).run({
        sessionId,
        rows: JSON.stringify(
          packs.map((pack) => ({
            f: pack.firstSeq,
            l: pack.lastSeq,
            k: pack.fileKey,
            b: pack.bytes,
            n: pack.items,
            h: pack.sha256,
          })),
        ),
      })
      return true
    })
  }

  /** Save the job's cursor, in the commit of the session it names. */
  async saveCopyCursor(after: SessionId): Promise<void> {
    await saveCopyCursor(this.db).run({ payload: JSON.stringify({ after }) })
  }
}
