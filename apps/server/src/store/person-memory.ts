// workspace-scoped (POD-6959)
/**
 * PERSON MEMORY STORE (POD-7745, person memory design §9.1).
 *
 * `memory_facts` holds one row per fact about a person, replaced ones included
 * (history); `memory_fact_evidence` one row per write that made or kept a fact.
 * Every query here is prepared once and served by an index; the service
 * (`modules/person-memory/service.ts`) asks by intent.
 *
 * `memory_facts` is a synced table (record `memoryFact`): every write runs as one
 * change-log commit (`ChangeLogCommit`, POD-6920), so the change log and the
 * table commit or roll back together, as the notice inbox and the Concertmaster
 * conversation do.
 *
 * SEARCH (`memory_facts_search`, design §7.2). SQLite searches through an FTS5
 * table over the fact text, external content on `memory_facts`, fed by three
 * triggers and rebuilt at boot ({@link PersonMemoryRepository.ensureSearch}), as
 * the conversation search does. Postgres matches the same `tsvector` the
 * conversation search uses (`search-pg.ts`), computed over the one person's facts
 * that `idx_memory_facts_owner` finds (a few hundred at most), so it has no text
 * index of its own: the planner seeks the owner index first. A store without FTS5 (or a further
 * workspace on a SQLite database) falls back to the substring match, which
 * recall runs after the ranked match anyway.
 *
 * RETENTION IN THE QUERY (§9.1). The memory section orders a scope's recent slice
 * by retention, computed from the stored epoch-millisecond numbers as the age in
 * half-lives, `(now − reinforced_at_ms) / half_life_ms`, which runs the same on
 * both engines; retention is `2^−age`, so the smallest age is the highest
 * retention. Nothing stores retention: it changes every minute.
 */

import type { SessionId, UserId } from '@podium/model'
import { asc, count, eq, gt, inArray, type SQL, sql } from 'drizzle-orm'
import { memoryFactSearchVector } from '../migrations/pg/schema-overrides'
import type { memoryFacts } from '../migrations/schema'
import { captureWrite } from '../sync/capture-pg'
import { type ChangeLogCommit, inChangeLogTransaction } from './change-log-commit'
import { onSqliteOnly, tsqueryAnyOf } from './conversations/search-pg'
import { dialectOf } from './executor/dialect-prepared'
import type {
  StoreDrizzle,
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import {
  executeRaw,
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  WORKSPACE,
} from './executor/sync-drizzle'

type StoredFact = Omit<typeof memoryFacts.$inferSelect, 'workspaceId'>

/** A fact as the domain reads it. */
export interface MemoryFactRow {
  readonly id: string
  readonly ownerUserId: UserId
  readonly scope: string
  /** The bot's session id for an `agent` fact; `''` for the shared memory. */
  readonly botId: string
  readonly tier: string
  readonly text: string
  readonly normalized: string
  readonly saidByPerson: boolean
  readonly learnedBySessionId: SessionId | null
  readonly learnedByName: string | null
  readonly createdAt: string
  readonly halfLifeMs: number | null
  readonly reinforcedAtMs: number
  readonly fadesAtMs: number | null
  readonly replacedBy: string | null
  readonly validUntil: string | null
  readonly pinned: boolean
}

/** A fact of the memory section, with its age in half-lives (`null` for a profile fact). */
export interface MemorySectionRow extends MemoryFactRow {
  readonly ageHalfLives: number | null
}

/** One scope a read covers: the shared memory (`user`, bot `''`) or one bot's own. */
export interface MemoryScopeKey {
  readonly scope: string
  readonly botId: string
}

/** One write that made or kept a fact. */
export interface NewMemoryEvidence {
  readonly id: string
  readonly factId: string
  readonly kind: 'write' | 'reinforce' | 'replace' | 'edit' | 'pin' | 'unpin'
  readonly at: string
  readonly atMs: number
  readonly sessionId: SessionId | null
  readonly messageId: string | null
  readonly saidByPerson: boolean
}

/** One evidence row as the export reads it. */
export type MemoryEvidenceRow = NewMemoryEvidence

/** The evidence kinds an agent's write adds: what the per-session limit counts. */
export const AGENT_WRITE_KINDS = ['write', 'reinforce', 'replace'] as const

/** Runs every write as one change-log commit (POD-6920). */
export type PersonMemoryFeedCapture = ChangeLogCommit

const toNumber = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)

/** A raw row (aliased columns) as the domain reads it: SQLite's 0/1 and Postgres's booleans alike. */
function rowOfRaw(raw: Record<string, unknown>): MemoryFactRow {
  return {
    id: String(raw.id),
    ownerUserId: String(raw.ownerUserId) as UserId,
    scope: String(raw.scope),
    botId: String(raw.botId),
    tier: String(raw.tier),
    text: String(raw.text),
    normalized: String(raw.normalized),
    saidByPerson: raw.saidByPerson === true || raw.saidByPerson === 1,
    learnedBySessionId: (raw.learnedBySessionId ?? null) as SessionId | null,
    learnedByName: (raw.learnedByName ?? null) as string | null,
    createdAt: String(raw.createdAt),
    halfLifeMs: toNumber(raw.halfLifeMs),
    reinforcedAtMs: Number(raw.reinforcedAtMs),
    fadesAtMs: toNumber(raw.fadesAtMs),
    replacedBy: (raw.replacedBy ?? null) as string | null,
    validUntil: (raw.validUntil ?? null) as string | null,
    pinned: raw.pinned === true || raw.pinned === 1,
  }
}

const rowOf = (stored: StoredFact): MemoryFactRow => rowOfRaw(stored as Record<string, unknown>)

// Every query this repository runs, prepared once per store [POD-6147].

/** Every column of a fact but its workspace, which a row never carries out. */
const FACT_COLUMNS = (t: StoreTables) => ({
  id: t.memoryFacts.id,
  ownerUserId: t.memoryFacts.ownerUserId,
  scope: t.memoryFacts.scope,
  botId: t.memoryFacts.botId,
  tier: t.memoryFacts.tier,
  text: t.memoryFacts.text,
  normalized: t.memoryFacts.normalized,
  saidByPerson: t.memoryFacts.saidByPerson,
  learnedBySessionId: t.memoryFacts.learnedBySessionId,
  learnedByName: t.memoryFacts.learnedByName,
  createdAt: t.memoryFacts.createdAt,
  halfLifeMs: t.memoryFacts.halfLifeMs,
  reinforcedAtMs: t.memoryFacts.reinforcedAtMs,
  fadesAtMs: t.memoryFacts.fadesAtMs,
  replacedBy: t.memoryFacts.replacedBy,
  validUntil: t.memoryFacts.validUntil,
  pinned: t.memoryFacts.pinned,
})

/** The same columns in a raw statement over the alias `f`, named as {@link rowOfRaw} reads them. */
const RAW_COLUMNS = sql.join(
  (
    [
      ['id', 'id'],
      ['owner_user_id', 'ownerUserId'],
      ['scope', 'scope'],
      ['bot_id', 'botId'],
      ['tier', 'tier'],
      ['text', 'text'],
      ['normalized', 'normalized'],
      ['said_by_person', 'saidByPerson'],
      ['learned_by_session_id', 'learnedBySessionId'],
      ['learned_by_name', 'learnedByName'],
      ['created_at', 'createdAt'],
      ['half_life_ms', 'halfLifeMs'],
      ['reinforced_at_ms', 'reinforcedAtMs'],
      ['fades_at_ms', 'fadesAtMs'],
      ['replaced_by', 'replacedBy'],
      ['valid_until', 'validUntil'],
      ['pinned', 'pinned'],
    ] as const
  ).map(([column, alias]) => sql`f.${sql.identifier(column)} AS ${sql.identifier(alias)}`),
  sql`, `,
)

const idIs = (t: StoreTables) => eq(t.memoryFacts.id, param(t.memoryFacts.id, 'id'))
const ownerIs = (t: StoreTables) =>
  eq(t.memoryFacts.ownerUserId, param(t.memoryFacts.ownerUserId, 'owner'))

/** Navigation needs a yes/no answer even when the device has never opened Memory.
 * Seek the owner's index, including history, and leave the text on the server. */
const firstFactOfOwner = prepared((db, t) =>
  db
    .select({ id: t.memoryFacts.id })
    .from(t.memoryFacts)
    .where(inWorkspace(t.memoryFacts, ownerIs(t)))
    .limit(1)
    .prepare(),
)

/** Facts by id: what the `memoryFact` record builder reads. */
const factsOfIds = preparedFamily((db, t, size: number) =>
  db
    .select(FACT_COLUMNS(t))
    .from(t.memoryFacts)
    .where(inWorkspace(t.memoryFacts, inListOf(t.memoryFacts.id, size, 'ids')))
    .prepare(),
)

/**
 * One page of every fact in id order: the record builder's full stream walks the
 * primary key a page at a time. An id is never empty, so the walk starts after `''`.
 */
const factsAfter = prepared((db, t) =>
  db
    .select(FACT_COLUMNS(t))
    .from(t.memoryFacts)
    .where(inWorkspace(t.memoryFacts, gt(t.memoryFacts.id, param(t.memoryFacts.id, 'after'))))
    .orderBy(asc(t.memoryFacts.id))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

const factOfId = prepared((db, t) =>
  db
    .select(FACT_COLUMNS(t))
    .from(t.memoryFacts)
    .where(inWorkspace(t.memoryFacts, idIs(t)))
    .limit(1)
    .prepare(),
)

/**
 * A person's facts whose text normalizes to one key, in every scope, history
 * included: a duplicate write and `forget "<exact text>"` pick among these few
 * (the service ranks them), so the read takes them in index order, unsorted.
 */
const factsOfNormalized = prepared((db, t) =>
  db
    .select(FACT_COLUMNS(t))
    .from(t.memoryFacts)
    .where(
      inWorkspace(
        t.memoryFacts,
        ownerIs(t),
        eq(t.memoryFacts.normalized, param(t.memoryFacts.normalized, 'normalized')),
      ),
    )
    .limit(50)
    .prepare(),
)

/** One scope's current profile facts: what a profile write's budget counts. */
const profileOfScope = prepared((db, t) =>
  db
    .select(FACT_COLUMNS(t))
    .from(t.memoryFacts)
    .where(
      inWorkspace(
        t.memoryFacts,
        ownerIs(t),
        eq(t.memoryFacts.scope, param(t.memoryFacts.scope, 'scope')),
        eq(t.memoryFacts.botId, param(t.memoryFacts.botId, 'botId')),
        eq(t.memoryFacts.tier, 'profile'),
        sql`${t.memoryFacts.replacedBy} IS NULL`,
      ),
    )
    .limit(sql.placeholder('limit'))
    .prepare(),
)

/**
 * THE MEMORY SECTION'S READ OF ONE SCOPE (design §7.1, §9.1): its profile, then its
 * recent slice (log and note facts not yet faded), highest retention first, at most
 * `limit` rows. Two arms, each sought on `idx_memory_facts_owner`: the profile by
 * its tier, the recent slice by its tiers and the `fades_at_ms` range. The age in
 * half-lives is plain arithmetic on the epoch-millisecond columns, the same on both
 * engines; `NULL` (a profile fact) sorts first.
 */
const sectionOfScope = prepared((db) =>
  db.all<Record<string, unknown>>(
    sql`SELECT ${RAW_COLUMNS}, NULL AS "ageHalfLives" FROM memory_facts f
      WHERE f.workspace_id = ${WORKSPACE} AND f.owner_user_id = ${sql.placeholder('owner')}
        AND f.scope = ${sql.placeholder('scope')} AND f.bot_id = ${sql.placeholder('botId')}
        AND f.tier = 'profile' AND f.replaced_by IS NULL
      UNION ALL
      SELECT ${RAW_COLUMNS},
        CAST((${sql.placeholder('now')} - f.reinforced_at_ms) AS DOUBLE PRECISION) / f.half_life_ms AS "ageHalfLives"
      FROM memory_facts f
      WHERE f.workspace_id = ${WORKSPACE} AND f.owner_user_id = ${sql.placeholder('owner')}
        AND f.scope = ${sql.placeholder('scope')} AND f.bot_id = ${sql.placeholder('botId')}
        AND f.tier IN ('log', 'note') AND f.fades_at_ms > ${sql.placeholder('now')}
        AND f.replaced_by IS NULL
      ORDER BY "ageHalfLives" ASC NULLS FIRST, "createdAt" DESC, "id" ASC
      LIMIT ${sql.placeholder('limit')}`,
  ),
)

/** Which facts a recall shape keeps: the current ones, or history and faded ones too. */
type RecallWhich = 'current' | 'all'
/** How a recall matches: the engine's full-text search, or the substring fallback. */
type RecallMatch = 'fts' | 'substring'

/**
 * A person's facts in two scopes (the same scope twice for one), and for a
 * `current` read only the ones neither replaced nor faded: what recall filters
 * every match by.
 */
const recallFilter = (which: RecallWhich): SQL =>
  sql`f.owner_user_id = ${sql.placeholder('owner')}
    AND ((f.scope = ${sql.placeholder('scopeA')} AND f.bot_id = ${sql.placeholder('botA')})
      OR (f.scope = ${sql.placeholder('scopeB')} AND f.bot_id = ${sql.placeholder('botB')}))${
        which === 'current'
          ? sql` AND f.replaced_by IS NULL AND (f.fades_at_ms IS NULL OR f.fades_at_ms > ${sql.placeholder('now')})`
          : sql``
      }`

/**
 * RECALL (design §7.2): the ranked full-text match (FTS5's `bm25` on SQLite, where
 * the rarer word ranks higher; `ts_rank` over the person's rows on Postgres, where the
 * rank order may differ, as the conversation search's does) or the substring match,
 * which finds what a tokenizer splits, such as a ticket id. Case is ignored for
 * ASCII on both engines.
 */
const recallFacts = preparedFamily((db, _t, shape: `${RecallMatch}|${RecallWhich}`) => {
  const [match, which] = shape.split('|') as [RecallMatch, RecallWhich]
  const filter = recallFilter(which)
  const pg = dialectOf(db) === 'pg'
  if (match === 'fts') {
    if (pg) {
      const vector = sql.raw(memoryFactSearchVector((name) => `f."${name}"`))
      return db.all<Record<string, unknown>>(
        sql`SELECT ${RAW_COLUMNS} FROM memory_facts f
          WHERE f.workspace_id = ${WORKSPACE}
            AND ${vector} @@ to_tsquery('simple', ${sql.placeholder('fts')}) AND ${filter}
          ORDER BY ts_rank(${vector}, to_tsquery('simple', ${sql.placeholder('fts')})) DESC, f.id ASC
          LIMIT ${sql.placeholder('limit')}`,
      )
    }
    return db.all<Record<string, unknown>>(
      sql`SELECT ${RAW_COLUMNS} FROM memory_facts_search s JOIN memory_facts f ON f.rowid = s.rowid
        WHERE f.workspace_id = ${WORKSPACE}
          AND memory_facts_search MATCH ${sql.placeholder('fts')} AND ${filter}
        ORDER BY bm25(memory_facts_search) ASC, f.id ASC
        LIMIT ${sql.placeholder('limit')}`,
    )
  }
  const contains = pg
    ? sql`strpos(lower(f.text), lower(${sql.placeholder('needle')})) > 0`
    : sql`instr(lower(f.text), lower(${sql.placeholder('needle')})) > 0`
  return db.all<Record<string, unknown>>(
    sql`SELECT ${RAW_COLUMNS} FROM memory_facts f
      WHERE f.workspace_id = ${WORKSPACE} AND ${filter} AND ${contains}
      ORDER BY f.created_at DESC, f.id ASC
      LIMIT ${sql.placeholder('limit')}`,
  )
})

/**
 * Every fact of one person, history included: the Memory screen's export (POD-7748,
 * design §10). Sought on `idx_memory_facts_owner`; a person has a few hundred facts,
 * so the read takes them all, unsorted (the export orders them).
 */
const factsOfOwner = prepared((db, t) =>
  db
    .select(FACT_COLUMNS(t))
    .from(t.memoryFacts)
    .where(inWorkspace(t.memoryFacts, ownerIs(t)))
    .prepare(),
)

/**
 * Every evidence row of one person's facts: the export's "how each fact was learned".
 * The person's facts by the owner index, then each fact's evidence by its own index.
 */
const evidenceOfOwner = prepared((db) =>
  db.all<Record<string, unknown>>(
    sql`SELECT e.id AS "id", e.fact_id AS "factId", e.kind AS "kind", e.at AS "at",
        e.at_ms AS "atMs", e.session_id AS "sessionId", e.message_id AS "messageId",
        e.said_by_person AS "saidByPerson"
      FROM memory_facts f
      JOIN memory_fact_evidence e ON e.workspace_id = f.workspace_id AND e.fact_id = f.id
      WHERE f.workspace_id = ${WORKSPACE} AND f.owner_user_id = ${sql.placeholder('owner')}`,
  ),
)

/** How many writes one session made since a moment: the per-session limit (§8.5). */
const writesOfSessionSince = prepared((db, t) =>
  db
    .select({ count: count() })
    .from(t.memoryFactEvidence)
    .where(
      inWorkspace(
        t.memoryFactEvidence,
        eq(t.memoryFactEvidence.sessionId, param(t.memoryFactEvidence.sessionId, 'sessionId')),
        gt(t.memoryFactEvidence.atMs, param(t.memoryFactEvidence.atMs, 'since')),
        inArray(t.memoryFactEvidence.kind, [...AGENT_WRITE_KINDS]),
      ),
    )
    .prepare(),
)

const insertFact = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.memoryFacts)
      .values({
        workspaceId: WORKSPACE,
        id: sql.placeholder('id'),
        ownerUserId: sql.placeholder('ownerUserId'),
        scope: sql.placeholder('scope'),
        botId: sql.placeholder('botId'),
        tier: sql.placeholder('tier'),
        text: sql.placeholder('text'),
        normalized: sql.placeholder('normalized'),
        saidByPerson: sql.placeholder('saidByPerson'),
        learnedBySessionId: sql.placeholder('learnedBySessionId'),
        learnedByName: sql.placeholder('learnedByName'),
        createdAt: sql.placeholder('createdAt'),
        halfLifeMs: sql.placeholder('halfLifeMs'),
        reinforcedAtMs: sql.placeholder('reinforcedAtMs'),
        fadesAtMs: sql.placeholder('fadesAtMs'),
        replacedBy: null,
        validUntil: null,
        pinned: sql.placeholder('pinned'),
      })
      .returning(FACT_COLUMNS(t)),
  ).prepare(),
)

/** A duplicate write: the new fading state, and the person's mark once they said it. */
const reinforceFact = prepared((db, t) =>
  captureWrite(
    db
      .update(t.memoryFacts)
      .set({
        halfLifeMs: sql.placeholder('halfLifeMs'),
        reinforcedAtMs: sql.placeholder('reinforcedAtMs'),
        fadesAtMs: sql.placeholder('fadesAtMs'),
        saidByPerson: sql.placeholder('saidByPerson'),
      })
      .where(inWorkspace(t.memoryFacts, idIs(t)))
      .returning(FACT_COLUMNS(t)),
  ).prepare(),
)

/** A correction (G3): the old fact becomes history. Guarded, so a fact is replaced once. */
const replaceFact = prepared((db, t) =>
  captureWrite(
    db
      .update(t.memoryFacts)
      .set({
        replacedBy: sql.placeholder('replacedBy'),
        validUntil: sql.placeholder('validUntil'),
      })
      .where(inWorkspace(t.memoryFacts, idIs(t), sql`${t.memoryFacts.replacedBy} IS NULL`))
      .returning(FACT_COLUMNS(t)),
  ).prepare(),
)

/**
 * Undo of a correction (G5): the replaced fact is current again. Guarded on what
 * replaced it, so a fact corrected since by something else stays history.
 */
const restoreFact = prepared((db, t) =>
  captureWrite(
    db
      .update(t.memoryFacts)
      .set({ replacedBy: null, validUntil: null })
      .where(
        inWorkspace(
          t.memoryFacts,
          idIs(t),
          eq(t.memoryFacts.replacedBy, param(t.memoryFacts.replacedBy, 'replacedBy')),
        ),
      )
      .returning(FACT_COLUMNS(t)),
  ).prepare(),
)

/** The person's edit of the words: their own words from now on (§10). */
const rewriteFact = prepared((db, t) =>
  captureWrite(
    db
      .update(t.memoryFacts)
      .set({
        text: sql.placeholder('text'),
        normalized: sql.placeholder('normalized'),
        saidByPerson: true,
      })
      .where(inWorkspace(t.memoryFacts, idIs(t)))
      .returning(FACT_COLUMNS(t)),
  ).prepare(),
)

/** A pin moves a fact into the profile; an unpin back into the log, fading from now. */
const setFactTier = prepared((db, t) =>
  captureWrite(
    db
      .update(t.memoryFacts)
      .set({
        tier: sql.placeholder('tier'),
        pinned: sql.placeholder('pinned'),
        halfLifeMs: sql.placeholder('halfLifeMs'),
        reinforcedAtMs: sql.placeholder('reinforcedAtMs'),
        fadesAtMs: sql.placeholder('fadesAtMs'),
      })
      .where(inWorkspace(t.memoryFacts, idIs(t)))
      .returning(FACT_COLUMNS(t)),
  ).prepare(),
)

const insertEvidence = prepared((db, t) =>
  db
    .insert(t.memoryFactEvidence)
    .values({
      workspaceId: WORKSPACE,
      id: sql.placeholder('id'),
      factId: sql.placeholder('factId'),
      kind: sql.placeholder('kind'),
      at: sql.placeholder('at'),
      atMs: sql.placeholder('atMs'),
      sessionId: sql.placeholder('sessionId'),
      messageId: sql.placeholder('messageId'),
      saidByPerson: sql.placeholder('saidByPerson'),
    })
    .prepare(),
)

const deleteEvidenceOfFact = prepared((db, t) =>
  db
    .delete(t.memoryFactEvidence)
    .where(
      inWorkspace(
        t.memoryFactEvidence,
        eq(t.memoryFactEvidence.factId, param(t.memoryFactEvidence.factId, 'factId')),
      ),
    )
    .prepare(),
)

const deleteFactOfId = prepared((db, t) =>
  captureWrite(
    db
      .delete(t.memoryFacts)
      .where(inWorkspace(t.memoryFacts, idIs(t)))
      .returning({ id: t.memoryFacts.id }),
  ).prepare(),
)

// Both scopes belong only to one person. "user" is shared among that person's
// agents, never with colleagues. Leave any workspace-shared scope alone.
const privateFacts = (t: StoreTables) =>
  inWorkspace(t.memoryFacts, ownerIs(t), inArray(t.memoryFacts.scope, ['user', 'agent']))

/** Every evidence row of a person's facts: a removed member's memory goes with them (§11). */
const deleteEvidenceOfOwner = prepared((db, t) =>
  db
    .delete(t.memoryFactEvidence)
    .where(
      inWorkspace(
        t.memoryFactEvidence,
        inArray(
          t.memoryFactEvidence.factId,
          db.select({ id: t.memoryFacts.id }).from(t.memoryFacts).where(privateFacts(t)),
        ),
      ),
    )
    .prepare(),
)

const deleteFactsOfOwner = prepared((db, t) =>
  captureWrite(
    db.delete(t.memoryFacts).where(privateFacts(t)).returning({ id: t.memoryFacts.id }),
  ).prepare(),
)

// The FTS5 index and the three triggers that keep it fed (SQLite only, see the module
// comment): on Postgres each is the check that `memory_facts` is there, as recall
// computes the tsvector over the person's rows itself (`memoryFactSearchVector`).
const sqliteOnly = (db: StoreDrizzle, statement: SQL): SQL =>
  onSqliteOnly(db, 'memory_facts', statement)
const createSearchTable = prepared((db) =>
  db.run(
    sqliteOnly(
      db,
      sql`CREATE VIRTUAL TABLE IF NOT EXISTS memory_facts_search USING fts5(
        text, content='memory_facts', content_rowid='rowid')`,
    ),
  ),
)
const createSearchInsertTrigger = prepared((db) =>
  db.run(
    sqliteOnly(
      db,
      sql`CREATE TRIGGER IF NOT EXISTS memory_facts_search_ai AFTER INSERT ON memory_facts BEGIN
        INSERT INTO memory_facts_search(rowid, text) VALUES (new.rowid, new.text); END`,
    ),
  ),
)
const createSearchDeleteTrigger = prepared((db) =>
  db.run(
    sqliteOnly(
      db,
      sql`CREATE TRIGGER IF NOT EXISTS memory_facts_search_ad AFTER DELETE ON memory_facts BEGIN
        INSERT INTO memory_facts_search(memory_facts_search, rowid, text)
        VALUES ('delete', old.rowid, old.text); END`,
    ),
  ),
)
const createSearchUpdateTrigger = prepared((db) =>
  db.run(
    sqliteOnly(
      db,
      sql`CREATE TRIGGER IF NOT EXISTS memory_facts_search_au AFTER UPDATE OF text ON memory_facts BEGIN
        INSERT INTO memory_facts_search(memory_facts_search, rowid, text)
        VALUES ('delete', old.rowid, old.text);
        INSERT INTO memory_facts_search(rowid, text) VALUES (new.rowid, new.text); END`,
    ),
  ),
)
const rebuildSearch = prepared((db) =>
  db.run(
    sqliteOnly(db, sql`INSERT INTO memory_facts_search(memory_facts_search) VALUES ('rebuild')`),
  ),
)

/** A fact to insert. */
export interface NewMemoryFact {
  readonly id: string
  readonly ownerUserId: UserId
  readonly scope: string
  readonly botId: string
  readonly tier: string
  readonly text: string
  readonly normalized: string
  readonly saidByPerson: boolean
  readonly learnedBySessionId: SessionId | null
  readonly learnedByName: string | null
  readonly createdAt: string
  readonly halfLifeMs: number | null
  readonly reinforcedAtMs: number
  readonly fadesAtMs: number | null
  readonly pinned: boolean
}

export class PersonMemoryRepository {
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner
  private feedCapture: PersonMemoryFeedCapture | undefined
  /** Whether the engine's search is there: FTS5 made at boot, or Postgres's tsvector match. */
  private searchAvailable = false

  /** One workspace's queries: its facts are that workspace's (POD-6959). */
  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  /** Resolved on every access so ambient transaction routing applies [POD-3221 rule 34a]. */
  private get db(): WorkspaceDb {
    return this.scope
  }

  /** Install the change-log commit every write runs as (`memoryFact`). */
  setFeedCapture(capture: PersonMemoryFeedCapture): () => void {
    this.feedCapture = capture
    return () => {
      if (this.feedCapture === capture) this.feedCapture = undefined
    }
  }

  /**
   * THE ONE WRITE FUNNEL: each write is one short transaction and one change-log
   * commit, so the records it reached are appended with it. Without a hook (a
   * store-level test) it is a transaction.
   */
  async write<T>(work: () => Promise<T>): Promise<T> {
    return await inChangeLogTransaction(this.feedCapture, this.createOrJoinTransaction, work)
  }

  /**
   * Make the search at boot: on SQLite the FTS5 table, its three triggers and a
   * rebuild from `memory_facts` (a person's few hundred facts); on Postgres the
   * check that `memory_facts` is there. A build without FTS5 leaves the
   * search off, and recall finds by substring alone.
   */
  async ensureSearch(): Promise<void> {
    try {
      if (dialectOf(this.db.drizzle) === 'pg') {
        await executeRaw(createSearchTable(this.db))
        this.searchAvailable = true
        return
      }
      // One statement per call: the query layer runs only a script's first.
      await executeRaw(createSearchTable(this.db))
      await executeRaw(createSearchInsertTrigger(this.db))
      await executeRaw(createSearchDeleteTrigger(this.db))
      await executeRaw(createSearchUpdateTrigger(this.db))
      await executeRaw(rebuildSearch(this.db))
      this.searchAvailable = true
    } catch {
      this.searchAvailable = false
    }
  }

  /** The facts among `ids`, for the record builder. */
  async factsByIds(ids: readonly string[]): Promise<MemoryFactRow[]> {
    const unique = [...new Set(ids)]
    const out: MemoryFactRow[] = []
    for (let at = 0; at < unique.length; at += 500) {
      const chunk = unique.slice(at, at + 500)
      const size = inListSize(chunk.length)
      const rows = await factsOfIds(this.db, size).all(inListValues(chunk, size, 'ids'))
      out.push(...rows.map(rowOf))
    }
    return out
  }

  /** Every fact, a page at a time in id order: the record builder's full stream. */
  async *factPages(pageSize = 500): AsyncGenerator<MemoryFactRow[]> {
    let after = ''
    for (;;) {
      const stored = await factsAfter(this.db).all({ after, limit: pageSize })
      if (stored.length > 0) yield stored.map(rowOf)
      if (stored.length < pageSize) return
      after = stored[stored.length - 1]!.id
    }
  }

  async fact(id: string): Promise<MemoryFactRow | undefined> {
    const stored = await factOfId(this.db).get({ id })
    return stored === undefined ? undefined : rowOf(stored)
  }

  /** A person's facts, in every scope and history included, whose text normalizes to `normalized`. */
  async factsWithNormalized(owner: UserId, normalized: string): Promise<MemoryFactRow[]> {
    return (await factsOfNormalized(this.db).all({ owner, normalized })).map(rowOf)
  }

  /** One scope's current profile facts, at most `limit`. */
  async profile(owner: UserId, key: MemoryScopeKey, limit: number): Promise<MemoryFactRow[]> {
    return (
      await profileOfScope(this.db).all({ owner, scope: key.scope, botId: key.botId, limit })
    ).map(rowOf)
  }

  /** One scope's memory section rows: its profile, then its recent slice by retention. */
  async section(
    owner: UserId,
    key: MemoryScopeKey,
    nowMs: number,
    limit: number,
  ): Promise<MemorySectionRow[]> {
    const rows = await executeRaw(sectionOfScope(this.db), {
      owner,
      scope: key.scope,
      botId: key.botId,
      now: nowMs,
      limit,
    })
    return rows.map((raw) => ({ ...rowOfRaw(raw), ageHalfLives: toNumber(raw.ageHalfLives) }))
  }

  /**
   * The facts of `scopes` (one or two) that match `query`: ranked by the engine's
   * full-text search (`match: 'fts'`, any of the words, each as a prefix) or by a
   * case-insensitive substring. `all` keeps replaced and faded facts too.
   */
  async recall(opts: {
    owner: UserId
    scopes: readonly [MemoryScopeKey] | readonly [MemoryScopeKey, MemoryScopeKey]
    query: string
    match: RecallMatch
    all: boolean
    nowMs: number
    limit: number
  }): Promise<MemoryFactRow[]> {
    const [a, b = a] = opts.scopes
    const values: Record<string, unknown> = {
      owner: opts.owner,
      scopeA: a.scope,
      botA: a.botId,
      scopeB: b.scope,
      botB: b.botId,
      limit: opts.limit,
      ...(opts.all ? {} : { now: opts.nowMs }),
    }
    const which: RecallWhich = opts.all ? 'all' : 'current'
    if (opts.match === 'fts') {
      if (!this.searchAvailable) return []
      const pg = dialectOf(this.db.drizzle) === 'pg'
      const fts = pg ? tsqueryAnyOf(opts.query) : fts5AnyOf(opts.query)
      // A query with no word in it matches nothing (`search-pg.ts`).
      if (fts === undefined) return []
      return (await executeRaw(recallFacts(this.db, `fts|${which}`), { ...values, fts })).map(
        rowOfRaw,
      )
    }
    const needle = opts.query.trim()
    if (needle === '') return []
    return (
      await executeRaw(recallFacts(this.db, `substring|${which}`), { ...values, needle })
    ).map(rowOfRaw)
  }

  async hasFacts(owner: UserId): Promise<boolean> {
    return (await firstFactOfOwner(this.db).get({ owner })) !== undefined
  }

  /** Every fact of `owner`, history included, in no order: the export. */
  async factsOf(owner: UserId): Promise<MemoryFactRow[]> {
    return (await factsOfOwner(this.db).all({ owner })).map(rowOf)
  }

  /** Every evidence row of `owner`'s facts, in no order: the export. */
  async evidenceOf(owner: UserId): Promise<MemoryEvidenceRow[]> {
    const rows = await executeRaw(evidenceOfOwner(this.db), { owner })
    return rows.map((raw) => ({
      id: String(raw.id),
      factId: String(raw.factId),
      kind: String(raw.kind) as MemoryEvidenceRow['kind'],
      at: String(raw.at),
      atMs: Number(raw.atMs),
      sessionId: (raw.sessionId ?? null) as SessionId | null,
      messageId: (raw.messageId ?? null) as string | null,
      saidByPerson: raw.saidByPerson === true || raw.saidByPerson === 1,
    }))
  }

  /** How many agent writes `sessionId` made after `sinceMs`. */
  async writesOfSessionSince(sessionId: SessionId, sinceMs: number): Promise<number> {
    const [row] = await writesOfSessionSince(this.db).all({ sessionId, since: sinceMs })
    return Number(row?.count ?? 0)
  }

  // ---- writes: each called inside {@link write} ----

  async insertFact(fact: NewMemoryFact): Promise<MemoryFactRow> {
    const [stored] = await insertFact(this.db).all({ ...fact })
    if (stored === undefined) throw new Error(`memory fact ${fact.id} was not written`)
    return rowOf(stored)
  }

  async reinforceFact(
    id: string,
    state: {
      halfLifeMs: number | null
      reinforcedAtMs: number
      fadesAtMs: number | null
      saidByPerson: boolean
    },
  ): Promise<MemoryFactRow | undefined> {
    const [stored] = await reinforceFact(this.db).all({ id, ...state })
    return stored === undefined ? undefined : rowOf(stored)
  }

  /** Mark `id` replaced by `replacedBy`; `undefined` when it was replaced already. */
  async replaceFact(
    id: string,
    replacedBy: string,
    validUntil: string,
  ): Promise<MemoryFactRow | undefined> {
    const [stored] = await replaceFact(this.db).all({ id, replacedBy, validUntil })
    return stored === undefined ? undefined : rowOf(stored)
  }

  /** Make the fact `replacedBy` replaced current again; `undefined` when it was not that one's. */
  async restoreFact(id: string, replacedBy: string): Promise<MemoryFactRow | undefined> {
    const [stored] = await restoreFact(this.db).all({ id, replacedBy })
    return stored === undefined ? undefined : rowOf(stored)
  }

  async rewriteFact(
    id: string,
    text: string,
    normalized: string,
  ): Promise<MemoryFactRow | undefined> {
    const [stored] = await rewriteFact(this.db).all({ id, text, normalized })
    return stored === undefined ? undefined : rowOf(stored)
  }

  async setTier(
    id: string,
    state: {
      tier: string
      pinned: boolean
      halfLifeMs: number | null
      reinforcedAtMs: number
      fadesAtMs: number | null
    },
  ): Promise<MemoryFactRow | undefined> {
    const [stored] = await setFactTier(this.db).all({ id, ...state })
    return stored === undefined ? undefined : rowOf(stored)
  }

  async addEvidence(evidence: NewMemoryEvidence): Promise<void> {
    await insertEvidence(this.db).run({ ...evidence })
  }

  /** Delete a fact and its evidence; its search entry goes with it. `false` when there was none. */
  async deleteFact(id: string): Promise<boolean> {
    await deleteEvidenceOfFact(this.db).run({ factId: id })
    const deleted = await deleteFactOfId(this.db).all({ id })
    return deleted.length > 0
  }

  /** Delete every fact of `owner` with its evidence, in one write. How many facts went. */
  async deleteOwner(owner: UserId): Promise<number> {
    return await this.write(async () => {
      await deleteEvidenceOfOwner(this.db).run({ owner })
      return (await deleteFactsOfOwner(this.db).all({ owner })).length
    })
  }
}

/**
 * The user's words as an FTS5 query that matches any of them, each a quoted
 * prefix (`"word"*`), so the rank (`bm25`) decides: the rarer word ranks higher.
 */
export function fts5AnyOf(term: string): string | undefined {
  const tokens = term
    .trim()
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token))
    .map((token) => `"${token.replaceAll('"', '""')}"*`)
  return tokens.length === 0 ? undefined : tokens.join(' OR ')
}
