// workspace-scoped (POD-6959)
/**
 * Events/steward aggregate — owns the durable orchestrator event log
 * (`podium_events`), the steward's KV state (`steward_state`) and the
 * event-subscription tables (`subscriptions`, `subscription_deliveries`,
 * event-subscriptions design Phase B).
 */

import { AgentRuntimeState, FEED_EVENT_KINDS, isFeedEventKind, type SessionId } from '@podium/model'
import { ISSUE_EVENTS_DEFAULT_LIMIT, ProviderCursor } from '@podium/protocol'
import { RuntimeEvent } from '@podium/protocol/daemon'
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  max,
  ne,
  not,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { captureWrite } from '../sync/capture-pg'
import { type ChangeLogCommit, inChangeLogTransaction } from './change-log-commit'
import { runAtRoot } from './executor/context'
import { dialectOf, dialectPrepared } from './executor/dialect-prepared'
import { afterCommit, spanOpen } from './executor/executor'
import { withOwnOperation } from './executor/operation-scope'
import type {
  StoreDrizzle,
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  notInListOf,
  param,
  prepared,
  preparedFamily,
  WORKSPACE,
} from './executor/sync-drizzle'
import { RUNTIME_EVENT_LOG_KIND } from './runtime-event-kind'
import type { Subscription } from './types'

/**
 * Captured at load: a test that fakes timers must not stall the store's own
 * grouping, which is not a timer anyone advances (see `appendEventGrouped`).
 */
const nextMacrotask = globalThis.setImmediate

/** One append waiting for its group's transaction. */
interface PendingAppend {
  event: Parameters<EventsRepository['appendEvent']>[0]
  resolve: (id: number) => void
  reject: (error: unknown) => void
}

export interface PodiumEventRecord {
  id: number
  ts: string
  kind: string
  subject: string
  repoPath: string | null
  payload: unknown
}

/** One `podium_events` row as the schema types it. */
type PodiumEventRow = {
  id: number
  ts: string
  kind: string
  subject: string
  repoPath: string | null
  payload: string
}

function rowToEvent(r: PodiumEventRow): PodiumEventRecord {
  let payload: unknown = {}
  try {
    payload = JSON.parse(r.payload)
  } catch {}
  return {
    id: r.id,
    ts: r.ts,
    kind: r.kind,
    subject: r.subject,
    repoPath: r.repoPath,
    payload,
  }
}

/** The operator listing's keyset cursor: the last row of the previous page. */
export interface SubscriptionPageCursor {
  createdAt: string
  id: string
}

export const SUBSCRIPTION_PAGE_DEFAULT = 200
export const SUBSCRIPTION_PAGE_MAX = 500

/** One `subscriptions` row as the schema types it. */
type SubscriptionRow = {
  id: string
  subscriberKind: string
  subscriberId: string
  event: string
  sourceKind: string
  sourceRef: string
  deliverNudge: boolean
  deliverNotify: boolean
  origin: string
  enabled: boolean
  createdAt: string
}

function rowToSubscription(r: SubscriptionRow): Subscription {
  return {
    id: r.id,
    // The three unions are DECISIONS, not driver artefacts: the column is a free
    // TEXT column and these narrow it to the shapes the domain accepts.
    subscriberKind: r.subscriberKind as Subscription['subscriberKind'],
    subscriberId: r.subscriberId,
    event: r.event,
    sourceKind: r.sourceKind as Subscription['sourceKind'],
    sourceRef: r.sourceRef,
    deliverNudge: r.deliverNudge,
    deliverNotify: r.deliverNotify,
    origin: r.origin as Subscription['origin'],
    enabled: r.enabled,
    createdAt: r.createdAt,
  }
}

export { RUNTIME_EVENT_LOG_KIND }

/** The projector whose head fences runtime-event pruning. */
const RUNTIME_BOARD_PROJECTOR = 'runtime.board.v1'

/** The steward-state key whose presence records the janitor's claim. */
const JANITOR_OWNERSHIP_KEY = 'janitor-ownership-v1'

// Every query this repository runs, prepared once per store [POD-6147].

const checkpointOf = prepared((db, t) =>
  db
    .select({
      observerGeneration: t.runtimeEventCheckpoints.observerGeneration,
      cursorJson: t.runtimeEventCheckpoints.cursorJson,
      turnEpoch: t.runtimeEventCheckpoints.turnEpoch,
      closedTurnEpoch: t.runtimeEventCheckpoints.closedTurnEpoch,
      updatedAt: t.runtimeEventCheckpoints.updatedAt,
      turnStateJson: t.runtimeEventCheckpoints.turnStateJson,
    })
    .from(t.runtimeEventCheckpoints)
    .where(
      inWorkspace(
        t.runtimeEventCheckpoints,
        eq(
          t.runtimeEventCheckpoints.sessionId,
          param(t.runtimeEventCheckpoints.sessionId, 'sessionId'),
        ),
      ),
    )
    .prepare(),
)

/** The recorded turn states of a set of sessions (POD-6160 D2h). */
const turnStatesOfIds = preparedFamily((db, t, size: number) =>
  db
    .select({
      sessionId: t.runtimeEventCheckpoints.sessionId,
      turnStateJson: t.runtimeEventCheckpoints.turnStateJson,
    })
    .from(t.runtimeEventCheckpoints)
    .where(
      inWorkspace(t.runtimeEventCheckpoints, inListOf(t.runtimeEventCheckpoints.sessionId, size)),
    )
    .prepare(),
)

const upsertCheckpoint = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.runtimeEventCheckpoints)
      .values({
        workspaceId: WORKSPACE,
        sessionId: sql.placeholder('sessionId'),
        observerGeneration: sql.placeholder('observerGeneration'),
        cursorJson: sql.placeholder('cursorJson'),
        turnEpoch: sql.placeholder('turnEpoch'),
        closedTurnEpoch: sql.placeholder('closedTurnEpoch'),
        updatedAt: sql.placeholder('updatedAt'),
        turnStateJson: sql.placeholder('turnStateJson'),
      })
      .onConflictDoUpdate({
        target: [t.runtimeEventCheckpoints.workspaceId, t.runtimeEventCheckpoints.sessionId],
        set: {
          observerGeneration: sql.placeholder('observerGeneration'),
          cursorJson: sql.placeholder('cursorJson'),
          turnEpoch: sql.placeholder('turnEpoch'),
          closedTurnEpoch: sql.placeholder('closedTurnEpoch'),
          updatedAt: sql.placeholder('updatedAt'),
          turnStateJson: sql.placeholder('turnStateJson'),
        },
      }),
  ).prepare(),
)

/**
 * A range search on `idx_podium_events_kind_subject_id`, already newest first,
 * stopping at the limit (POD-6224). `ts` is the agent's clock, so the ts index
 * is not in id order: through it the read sorted the session's whole history.
 */
const recentRuntimeEventPayloads = prepared((db, t) =>
  db
    .select({ payload: t.podiumEvents.payload })
    .from(t.podiumEvents)
    .where(
      inWorkspace(
        t.podiumEvents,
        eq(t.podiumEvents.kind, RUNTIME_EVENT_LOG_KIND),
        eq(t.podiumEvents.subject, param(t.podiumEvents.subject, 'sessionId')),
      ),
    )
    .orderBy(desc(t.podiumEvents.id))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

const runtimeEventSubjects = prepared((db, t) =>
  db
    .selectDistinct({ subject: t.podiumEvents.subject })
    .from(t.podiumEvents)
    .where(inWorkspace(t.podiumEvents, eq(t.podiumEvents.kind, RUNTIME_EVENT_LOG_KIND)))
    .prepare(),
)

/**
 * THE PAYLOAD FIELDS THESE READS FILTER ON, per engine. SQLite stores the payload as
 * text and reads it with `json_extract`; Postgres stores `json` and reads it with
 * `->>` / `#>>`, as text in byte order (`COLLATE "C"`, design 2.3 rule 13). A number
 * is compared as a number on both; a missing field is NULL on both. Postgres also
 * yields NULL for a field that holds no number, where SQLite would compare its text
 * (the fields read here, `turnEpoch`, are always numbers when present).
 */
interface PayloadFields {
  /** `$.t`, the event's type. */
  readonly type: (payload: SQL) => SQL
  /** A nested text field, by its path. */
  readonly text: (payload: SQL, path: readonly string[]) => SQL
  /** A numeric field, NULL when it is not a number. */
  readonly number: (payload: SQL, field: string) => SQL
  /** Whether a field holds an array with at least one element. */
  readonly nonEmptyArray: (payload: SQL, field: string) => SQL
}

const SQLITE_PAYLOAD: PayloadFields = {
  type: (payload) => sql`json_extract(${payload}, '$.t')`,
  text: (payload, path) => sql`json_extract(${payload}, ${sql.raw(`'$.${path.join('.')}'`)})`,
  number: (payload, field) => sql`json_extract(${payload}, ${sql.raw(`'$.${field}'`)})`,
  nonEmptyArray: (payload, field) =>
    sql`coalesce(json_array_length(${payload}, ${sql.raw(`'$.${field}'`)}), 0) > 0`,
}

const PG_PAYLOAD: PayloadFields = {
  type: (payload) => sql`(${payload} ->> 't') COLLATE "C"`,
  text: (payload, path) => sql`(${payload} #>> ${sql.raw(`'{${path.join(',')}}'`)}) COLLATE "C"`,
  number: (payload, field) =>
    sql`(CASE WHEN json_typeof(${payload} -> ${sql.raw(`'${field}'`)}) = 'number' THEN (${payload} ->> ${sql.raw(`'${field}'`)})::numeric END)`,
  // `-> 0` is an array's first element, and NULL for an empty array or anything else.
  nonEmptyArray: (payload, field) => sql`(${payload} -> ${sql.raw(`'${field}'`)} -> 0) IS NOT NULL`,
}

const payloadFieldsOf = (db: StoreDrizzle): PayloadFields =>
  dialectOf(db) === 'pg' ? PG_PAYLOAD : SQLITE_PAYLOAD

/**
 * The inner query takes the NEWEST `limit` matching rows and the outer one puts
 * them back in ascending order. Both orderings are load-bearing: taking the
 * newest is what bounds the read, and returning them oldest-first is what the
 * transcript reader expects.
 */
const runtimeTranscriptPayloads = prepared((db, t) => {
  const f = payloadFieldsOf(db)
  const payload = sql`${t.podiumEvents.payload}`
  const recent = db
    .select({ id: t.podiumEvents.id, payload: t.podiumEvents.payload })
    .from(t.podiumEvents)
    .where(
      inWorkspace(
        t.podiumEvents,
        eq(t.podiumEvents.kind, RUNTIME_EVENT_LOG_KIND),
        eq(t.podiumEvents.subject, param(t.podiumEvents.subject, 'sessionId')),
        sql`(${f.type(payload)} = 'transcript-reset'
          OR (${f.type(payload)} = 'item'
            AND ${f.text(payload, ['item', 'kind'])} = 'complete'))`,
      ),
    )
    .orderBy(desc(t.podiumEvents.id))
    .limit(sql.placeholder('limit'))
    .as('recent')
  return db.select({ payload: recent.payload }).from(recent).orderBy(asc(recent.id)).prepare()
})

/**
 * WHICH OF THESE SESSIONS HAS A RUNTIME TRANSCRIPT (POD-6160): items since the
 * session's last `transcript-reset`, counting the reset's own items. It is the
 * one fact the boot replay of {@link runtimeTranscriptPayloads} sets on a
 * restored session (`transcriptAvailable`), asked for a set of durable records
 * without replaying their items. One statement per 500 ids.
 *
 * The NEWEST reset-or-complete-item decides it: a complete item is newer than
 * every reset, so there are items; a reset is available exactly when it carried
 * items. Each session reads that one row newest-first through
 * `idx_podium_events_kind_subject_id` and stops. It used to aggregate EVERY
 * runtime event of the session, parsing each payload, and the session record
 * build runs this on every transcript item the capture sees: a busy session
 * paid for its whole history (11 MB, about 70 ms) on each new item.
 */
const runtimeTranscriptSubjectsOfIds = preparedFamily((db, t, size: number) => {
  const f = payloadFieldsOf(db)
  const payload = sql`${t.podiumEvents.payload}`
  const type = f.type(payload)
  const newestDecides = sql`(SELECT CASE
      WHEN ${type} = 'item' THEN 1
      WHEN ${f.nonEmptyArray(payload, 'items')} THEN 1
      ELSE 0 END
    FROM ${t.podiumEvents}
    WHERE ${t.podiumEvents.workspaceId} = ${WORKSPACE}
      AND ${t.podiumEvents.kind} = ${RUNTIME_EVENT_LOG_KIND}
      AND ${t.podiumEvents.subject} = ${t.sessions.id}
      AND (${type} = 'transcript-reset'
        OR (${type} = 'item' AND ${f.text(payload, ['item', 'kind'])} = 'complete'))
    ORDER BY ${t.podiumEvents.id} DESC
    LIMIT 1)`
  return db
    .select({ subject: t.sessions.id })
    .from(t.sessions)
    .where(inWorkspace(t.sessions, inListOf(t.sessions.id, size), sql`${newestDecides} = 1`))
    .prepare()
})

const liveTurnFailure = prepared((db, t) => {
  const f = payloadFieldsOf(db)
  const payload = sql`${t.podiumEvents.payload}`
  return db
    .select({ present: sql<number>`1` })
    .from(t.podiumEvents)
    .where(
      inWorkspace(
        t.podiumEvents,
        eq(t.podiumEvents.kind, RUNTIME_EVENT_LOG_KIND),
        eq(t.podiumEvents.subject, param(t.podiumEvents.subject, 'sessionId')),
        sql`${f.type(payload)} = 'turn'`,
        sql`${f.text(payload, ['ev', 'ev'])} = 'failed'`,
        sql`${f.text(payload, ['provenance'])} = 'live'`,
        sql`${f.number(payload, 'turnEpoch')} >= ${sql.placeholder('turnEpoch')}`,
      ),
    )
    .limit(1)
    .prepare()
})

const runtimeEventsAfter = prepared((db, t) =>
  db
    .select({
      id: t.podiumEvents.id,
      subject: t.podiumEvents.subject,
      payload: t.podiumEvents.payload,
    })
    .from(t.podiumEvents)
    .where(
      inWorkspace(
        t.podiumEvents,
        eq(t.podiumEvents.kind, RUNTIME_EVENT_LOG_KIND),
        gt(t.podiumEvents.id, param(t.podiumEvents.id, 'afterId')),
      ),
    )
    .orderBy(asc(t.podiumEvents.id))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

const projectionCursorOf = prepared((db, t) =>
  db
    .select({ lastEventId: t.runtimeEventProjectionCursors.lastEventId })
    .from(t.runtimeEventProjectionCursors)
    .where(
      inWorkspace(
        t.runtimeEventProjectionCursors,
        eq(
          t.runtimeEventProjectionCursors.projector,
          param(t.runtimeEventProjectionCursors.projector, 'projector'),
        ),
      ),
    )
    .prepare(),
)

const advanceProjectionCursor = prepared((db, t) =>
  db
    .insert(t.runtimeEventProjectionCursors)
    .values({
      workspaceId: WORKSPACE,
      projector: sql.placeholder('projector'),
      lastEventId: sql.placeholder('lastEventId'),
      updatedAt: sql.placeholder('updatedAt'),
    })
    .onConflictDoUpdate({
      target: [
        t.runtimeEventProjectionCursors.workspaceId,
        t.runtimeEventProjectionCursors.projector,
      ],
      set: { lastEventId: sql.placeholder('lastEventId'), updatedAt: sql.placeholder('updatedAt') },
      // MONOTONIC, and the guard belongs in the statement rather than in a
      // caller: a replaying projector must not rewind the head, because
      // `pruneEventBatch` refuses to delete runtime rows above it and a rewind
      // would make already-projected rows undeletable. `setWhere` guards the
      // UPDATE; `targetWhere` would filter which rows conflict, which is a
      // different statement.
      setWhere: sql`excluded.last_event_id > ${t.runtimeEventProjectionCursors.lastEventId}`,
    })
    .prepare(),
)

const insertEvent = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.podiumEvents)
      .values({
        workspaceId: WORKSPACE,
        ts: sql.placeholder('ts'),
        kind: sql.placeholder('kind'),
        subject: sql.placeholder('subject'),
        repoPath: sql.placeholder('repoPath'),
        payload: sql.placeholder('payload'),
      })
      // The new id by RETURNING, on both engines: Postgres has no last insert rowid.
      .returning({ id: t.podiumEvents.id }),
  ).prepare(),
)

const eventById = prepared((db, t) =>
  db
    .select()
    .from(t.podiumEvents)
    .where(inWorkspace(t.podiumEvents, eq(t.podiumEvents.id, param(t.podiumEvents.id, 'id'))))
    .prepare(),
)

/**
 * `listEventsSince`, one statement per SHAPE: which optional filters are set
 * (`b` before, `r` repoPath, `s` subject), the bucketed size of each kind list
 * (`k`, `x`; 0 means the filter is absent), and the order.
 */
const eventsSince = preparedFamily((db, t, shape: string) => {
  const [before, kinds, excludeKinds, repoPath, subject, order] = shape.split('|')
  const kindsSize = Number(kinds!.slice(1))
  const excludeSize = Number(excludeKinds!.slice(1))
  const where: SQL[] = [gt(t.podiumEvents.id, param(t.podiumEvents.id, 'sinceId'))]
  if (before === 'b1') where.push(lt(t.podiumEvents.id, param(t.podiumEvents.id, 'before')))
  if (kindsSize > 0) where.push(inListOf(t.podiumEvents.kind, kindsSize, 'kind'))
  if (excludeSize > 0) where.push(notInListOf(t.podiumEvents.kind, excludeSize, 'xkind'))
  if (repoPath === 'r1')
    where.push(eq(t.podiumEvents.repoPath, param(t.podiumEvents.repoPath, 'repoPath')))
  if (subject === 's1')
    where.push(eq(t.podiumEvents.subject, param(t.podiumEvents.subject, 'subject')))
  return db
    .select()
    .from(t.podiumEvents)
    .where(inWorkspace(t.podiumEvents, ...where))
    .orderBy(order === 'desc' ? desc(t.podiumEvents.id) : asc(t.podiumEvents.id))
    .limit(sql.placeholder('limit'))
    .prepare()
})

/**
 * THE ISSUE-EVENT FEED'S WINDOW AS A QUERY (POD-6766, design POD-6253 §1):
 * the newest `limit` events of the feed kinds that name a subject, at or
 * below `through`, newest first, skipping the newest `offset`. One arm per
 * feed kind, each walking `idx_podium_events_kind` (kind, then id) newest
 * first and stopping at its LIMIT, joined by `UNION ALL` and cut to the
 * limit: the sort reads at most `limit` rows of each kind, never the log.
 * Two statements: whole rows, or ids and subjects.
 */
function feedPage(db: StoreDrizzle, t: StoreTables, kind: string, i: number) {
  return db
    .select()
    .from(t.podiumEvents)
    .where(
      inWorkspace(
        t.podiumEvents,
        eq(t.podiumEvents.kind, kind),
        ne(t.podiumEvents.subject, ''),
        lte(t.podiumEvents.id, param(t.podiumEvents.id, 'through')),
      ),
    )
    .orderBy(desc(t.podiumEvents.id))
    .limit(sql.placeholder('reach'))
    .as(`feed${i}`)
}

const feedWindowRows = prepared((db, t) => {
  const [first, ...rest] = FEED_EVENT_KINDS.map((kind, i) =>
    db.select().from(feedPage(db, t, kind, i)),
  )
  let union = first!.$dynamic()
  for (const next of rest) union = union.unionAll(next).$dynamic()
  return union
    .orderBy(desc(sql`id`))
    .limit(sql.placeholder('limit'))
    .offset(sql.placeholder('offset'))
    .prepare()
})

const feedWindowIds = prepared((db, t) => {
  const [first, ...rest] = FEED_EVENT_KINDS.map((kind, i) => {
    const page = feedPage(db, t, kind, i)
    return db.select({ id: page.id, subject: page.subject }).from(page)
  })
  let union = first!.$dynamic()
  for (const next of rest) union = union.unionAll(next).$dynamic()
  return union
    .orderBy(desc(sql`id`))
    .limit(sql.placeholder('limit'))
    .offset(sql.placeholder('offset'))
    .prepare()
})

/** Requested feed-kind rows still at or above the current window's floor. */
const feedEventsOfIds = preparedFamily((db, t, size: number) =>
  db
    .select()
    .from(t.podiumEvents)
    .where(
      inWorkspace(
        t.podiumEvents,
        inListOf(t.podiumEvents.id, size),
        gte(t.podiumEvents.id, param(t.podiumEvents.id, 'floor')),
        inArray(t.podiumEvents.kind, [...FEED_EVENT_KINDS]),
        ne(t.podiumEvents.subject, ''),
      ),
    )
    .prepare(),
)

/** The feed-kind events of these subjects at or above `floor` (the window's
 *  oldest), oldest first; keyed by the subject list's bucketed size. */
const feedEventsOfSubjects = preparedFamily((db, t, size: number) =>
  db
    .select({ id: t.podiumEvents.id, subject: t.podiumEvents.subject })
    .from(t.podiumEvents)
    .where(
      inWorkspace(
        t.podiumEvents,
        inArray(t.podiumEvents.kind, [...FEED_EVENT_KINDS]),
        inListOf(t.podiumEvents.subject, size, 'subject'),
        gte(t.podiumEvents.id, param(t.podiumEvents.id, 'floor')),
      ),
    )
    .orderBy(asc(t.podiumEvents.id))
    .prepare(),
)

const kindSubjectPrior = prepared((db, t) =>
  db
    .select()
    .from(t.podiumEvents)
    .where(
      inWorkspace(
        t.podiumEvents,
        eq(t.podiumEvents.kind, param(t.podiumEvents.kind, 'kind')),
        eq(t.podiumEvents.subject, param(t.podiumEvents.subject, 'subject')),
        sql`${t.podiumEvents.ts} < ${sql.placeholder('since')}`,
      ),
    )
    .orderBy(desc(t.podiumEvents.ts), desc(t.podiumEvents.id))
    .limit(1)
    .prepare(),
)

const kindSubjectSince = prepared((db, t) =>
  db
    .select()
    .from(t.podiumEvents)
    .where(
      inWorkspace(
        t.podiumEvents,
        eq(t.podiumEvents.kind, param(t.podiumEvents.kind, 'kind')),
        eq(t.podiumEvents.subject, param(t.podiumEvents.subject, 'subject')),
        sql`${t.podiumEvents.ts} >= ${sql.placeholder('since')}`,
      ),
    )
    .orderBy(asc(t.podiumEvents.ts), asc(t.podiumEvents.id))
    .prepare(),
)

const highestEventId = prepared((db, t) =>
  db
    .select({ m: max(t.podiumEvents.id) })
    .from(t.podiumEvents)
    .where(inWorkspace(t.podiumEvents))
    .prepare(),
)

/**
 * THE EVENT-LOG CAP AS A SEEK (POD-7035). The cap keeps the newest `maxRows`
 * events; the cut is the id of the next one down. `ORDER BY id DESC OFFSET
 * maxRows` found it by walking `maxRows` table rows, payloads and all: about
 * 0.9 s per call on a 150 MB log, under the server's one event loop.
 *
 * Ids are AUTOINCREMENT, so the newest `maxRows` ids span at least `maxRows`
 * values and the cut is never above `max(id) - maxRows`. It is below that only
 * by the ids missing above it (an aged-out row the agent's clock dated old, a
 * rolled-back insert). So: count the rows above the guess, then step down
 * from the guess past exactly the missing number of rows.
 *
 * The count reads the narrowest index whole (a kind and a rowid per entry, about
 * 1 MB at the 50k cap) and never a table page: a rowid range would walk the
 * same leaf pages, payloads included, that the OFFSET did. The step-down walks
 * only as many rows as ids are missing.
 */
const eventsAboveIdWhere = (t: StoreTables) =>
  inWorkspace(t.podiumEvents, gt(t.podiumEvents.id, param(t.podiumEvents.id, 'guess')))
/** SQLite is told the index; Postgres counts off `(workspace_id, id)` by its own plan. */
const eventsAboveId = dialectPrepared<{ readonly guess: number }, { n: number }>()({
  sqlite: (db, t) =>
    db
      .select({ n: count() })
      .from(sql`${t.podiumEvents} INDEXED BY idx_podium_events_kind`)
      .where(eventsAboveIdWhere(t))
      .prepare(),
  pg: (db, t) =>
    db.select({ n: count() }).from(t.podiumEvents).where(eventsAboveIdWhere(t)).prepare(),
})

/** The event kinds that charge the per-issue daily spawn budget (brake 2). */
export const SPAWN_BUDGET_EVENT_KINDS = ['message.spawned', 'agent.spawned'] as const

/**
 * ONE UTC DAY'S SPAWN EVENTS, READ BY KIND (POD-7764). The spawn budget used to
 * count today's spawns with `listEventsSince(0, { kinds, limit: 5000 })`: SQLite
 * took the (workspace_id, id) key and walked the whole log, payloads and all,
 * to find a few dozen rows (42 s and 50 s server stalls on 2026-12-03), and the
 * ascending limit kept the OLDEST spawns, so a long history hid today's.
 *
 * This reads the two spawn kinds' entries of `idx_podium_events_kind` and keeps
 * the rows of the day's `[from, to)` ts range. Spawns are few (the budget caps
 * them) and the log is held to the retention cap, so the kinds' entries are a
 * few hundred at most, whatever else the log holds. SQLite is told the index:
 * `idx_podium_events_ts` would read every event of the day, payloads and all.
 */
const spawnEventsOfDayWhere = (t: StoreTables) =>
  inWorkspace(
    t.podiumEvents,
    inArray(t.podiumEvents.kind, [...SPAWN_BUDGET_EVENT_KINDS]),
    sql`${t.podiumEvents.ts} >= ${sql.placeholder('from')}`,
    sql`${t.podiumEvents.ts} < ${sql.placeholder('to')}`,
  )
const spawnEventsOfDayColumns = (t: StoreTables) => ({
  kind: t.podiumEvents.kind,
  ts: t.podiumEvents.ts,
  payload: t.podiumEvents.payload,
})
const spawnEventsOfDay = dialectPrepared<
  { readonly from: string; readonly to: string },
  { kind: string; ts: string; payload: string }
>()({
  sqlite: (db, t) =>
    db
      .select(spawnEventsOfDayColumns(t))
      .from(sql`${t.podiumEvents} INDEXED BY idx_podium_events_kind`)
      .where(spawnEventsOfDayWhere(t))
      .prepare(),
  pg: (db, t) =>
    db
      .select(spawnEventsOfDayColumns(t))
      .from(t.podiumEvents)
      .where(spawnEventsOfDayWhere(t))
      .prepare(),
})

const eventIdAtOrBelow = prepared((db, t) =>
  db
    .select({ id: t.podiumEvents.id })
    .from(t.podiumEvents)
    .where(inWorkspace(t.podiumEvents, lte(t.podiumEvents.id, param(t.podiumEvents.id, 'guess'))))
    .orderBy(desc(t.podiumEvents.id))
    .limit(1)
    .offset(sql.placeholder('missing'))
    .prepare(),
)

/**
 * THE RETENTION VICTIMS AS TWO BOUNDED SEEKS (POD-7435).
 *
 * An event is prunable when it is beyond the row cap (`id <= capThroughId`) or
 * older than the age cutoff (`ts < cutoff`). The two limits are independent:
 * ids do not follow ts, because a historical transcript replay appends old
 * timestamps under new ids. One `OR` over both had no index to seek, so the
 * candidate read walked the workspace's whole log in id order (about 50 MB on
 * the operator's database) to find the few dozen rows a steady-state pass
 * deletes.
 *
 * Each limit is its own arm, read in its index's order and cut to `budget`
 * candidates: the cap arm walks `(workspace_id, id)` up from the oldest id and
 * ends at `capThroughId`; the age arm walks `idx_podium_events_ts` up from the
 * oldest ts and ends at the cutoff. A unit therefore reads at most `budget`
 * entries per arm, and only as many as there are victims when fewer qualify.
 * The arms are merged without duplicates, the projector fence applied, and the
 * LOWEST IDS of what is left are the batch: across both arms the oldest ids go
 * first, as before; among age victims the arm's order picks the oldest ts.
 *
 * The projector's head fences runtime rows: anything above it has not been
 * projected yet and must survive retention. COALESCE covers the projector
 * never having run, where the head is 0 and every runtime row is fenced. The
 * fence is applied to the budgeted candidates, so unprojected rows at the
 * front of an arm hold back that arm's later victims until the projector
 * passes them; it advances on each accepted runtime event.
 */
const pruneCandidates = (db: StoreDrizzle, t: StoreTables) => {
  const projectedThrough = db
    .select({ head: t.runtimeEventProjectionCursors.lastEventId })
    .from(t.runtimeEventProjectionCursors)
    .where(
      inWorkspace(
        t.runtimeEventProjectionCursors,
        eq(t.runtimeEventProjectionCursors.projector, RUNTIME_BOARD_PROJECTOR),
      ),
    )
  const overCap = db
    .select({ id: t.podiumEvents.id, kind: t.podiumEvents.kind })
    .from(t.podiumEvents)
    .where(
      inWorkspace(t.podiumEvents, lte(t.podiumEvents.id, param(t.podiumEvents.id, 'capThroughId'))),
    )
    .orderBy(asc(t.podiumEvents.id))
    .limit(sql.placeholder('budget'))
    .as('over_cap')
  const tooOld = db
    .select({ id: t.podiumEvents.id, kind: t.podiumEvents.kind })
    .from(t.podiumEvents)
    .where(
      inWorkspace(
        t.podiumEvents,
        sql`${t.podiumEvents.ts} < ${param(t.podiumEvents.ts, 'cutoff')}`,
      ),
    )
    .orderBy(asc(t.podiumEvents.ts), asc(t.podiumEvents.id))
    .limit(sql.placeholder('budget'))
    .as('too_old')
  const candidates = db
    .select({ id: overCap.id, kind: overCap.kind })
    .from(overCap)
    .union(db.select({ id: tooOld.id, kind: tooOld.kind }).from(tooOld))
    .as('candidates')
  return db
    .select({ id: candidates.id })
    .from(candidates)
    .where(
      not(
        and(
          eq(candidates.kind, RUNTIME_EVENT_LOG_KIND),
          gt(candidates.id, sql`COALESCE((${projectedThrough}), 0)`),
        ) ?? sql`0`,
      ),
    )
    .orderBy(asc(candidates.id))
    .limit(sql.placeholder('batchSize'))
}

const deletePruneBatch = prepared((db, t) => {
  const victims = pruneCandidates(db, t).as('victims')
  return captureWrite(
    db
      .delete(t.podiumEvents)
      .where(
        inWorkspace(
          t.podiumEvents,
          inArray(t.podiumEvents.id, db.select({ id: victims.id }).from(victims)),
        ),
      )
      .returning({
        id: t.podiumEvents.id,
        kind: t.podiumEvents.kind,
        subject: t.podiumEvents.subject,
      }),
  ).prepare()
})

const stewardValueOf = prepared((db, t) =>
  db
    .select({ value: t.stewardState.value })
    .from(t.stewardState)
    .where(inWorkspace(t.stewardState, eq(t.stewardState.key, param(t.stewardState.key, 'key'))))
    .prepare(),
)

const upsertStewardValue = prepared((db, t) =>
  db
    .insert(t.stewardState)
    .values({
      workspaceId: WORKSPACE,
      key: sql.placeholder('key'),
      value: sql.placeholder('value'),
    })
    .onConflictDoUpdate({
      target: [t.stewardState.workspaceId, t.stewardState.key],
      set: { value: sql.placeholder('value') },
    })
    .prepare(),
)

const janitorOwnership = prepared((db, t) =>
  db
    .select({ present: sql<number>`1` })
    .from(t.stewardState)
    .where(inWorkspace(t.stewardState, eq(t.stewardState.key, JANITOR_OWNERSHIP_KEY)))
    .prepare(),
)

const insertSubscription = prepared((db, t) =>
  captureWrite(
    db.insert(t.subscriptions).values({
      workspaceId: WORKSPACE,
      id: sql.placeholder('id'),
      subscriberKind: sql.placeholder('subscriberKind'),
      subscriberId: sql.placeholder('subscriberId'),
      event: sql.placeholder('event'),
      sourceKind: sql.placeholder('sourceKind'),
      sourceRef: sql.placeholder('sourceRef'),
      deliverNudge: sql.placeholder('deliverNudge'),
      deliverNotify: sql.placeholder('deliverNotify'),
      origin: sql.placeholder('origin'),
      enabled: sql.placeholder('enabled'),
      createdAt: sql.placeholder('createdAt'),
    }),
  ).prepare(),
)

const deleteSubscription = prepared((db, t) =>
  captureWrite(
    db
      .delete(t.subscriptions)
      .where(inWorkspace(t.subscriptions, eq(t.subscriptions.id, param(t.subscriptions.id, 'id')))),
  ).prepare(),
)

/** One keyset page of ONE MEMBER'S subscriptions, oldest first (POD-6288):
 *  the rows whose subscriber is a session they own or a task assigned to them.
 *  Subscriptions are per-user state (design §4.1), so this is every person's
 *  listing, admins included. Walks `idx_subscriptions_created` like the
 *  unfiltered page and answers each row's owner by primary key. */
const ownSubscriptionsPage = prepared((db, t) =>
  db
    .select()
    .from(t.subscriptions)
    .where(
      inWorkspace(
        t.subscriptions,
        sql`(${t.subscriptions.createdAt}, ${t.subscriptions.id}) > (${param(t.subscriptions.createdAt, 'afterCreatedAt')}, ${param(t.subscriptions.id, 'afterId')})`,
        or(
          and(
            eq(t.subscriptions.subscriberKind, 'session'),
            sql`EXISTS (SELECT 1 FROM ${t.sessions} WHERE ${t.sessions.workspaceId} = ${WORKSPACE} AND ${t.sessions.id} = ${t.subscriptions.subscriberId} AND ${t.sessions.ownerUserId} = ${sql.placeholder('userId')})`,
          ),
          and(
            eq(t.subscriptions.subscriberKind, 'issue'),
            sql`EXISTS (SELECT 1 FROM ${t.issues} WHERE ${t.issues.workspaceId} = ${WORKSPACE} AND ${t.issues.id} = ${t.subscriptions.subscriberId} AND ${t.issues.ownerUserId} = ${sql.placeholder('userId')})`,
          ),
        ),
      ),
    )
    .orderBy(asc(t.subscriptions.createdAt), asc(t.subscriptions.id))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

/** One keyset page of every subscription, oldest first, through
 *  `idx_subscriptions_created` (POD-6208): the rows after the cursor's
 *  `(created_at, id)`. The first page starts after `('', '')`, before every row. */
const subscriptionsPage = prepared((db, t) =>
  db
    .select()
    .from(t.subscriptions)
    .where(
      inWorkspace(
        t.subscriptions,
        sql`(${t.subscriptions.createdAt}, ${t.subscriptions.id}) > (${param(t.subscriptions.createdAt, 'afterCreatedAt')}, ${param(t.subscriptions.id, 'afterId')})`,
      ),
    )
    .orderBy(asc(t.subscriptions.createdAt), asc(t.subscriptions.id))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

const subscriptionsOf = prepared((db, t) =>
  db
    .select()
    .from(t.subscriptions)
    .where(
      inWorkspace(
        t.subscriptions,
        eq(t.subscriptions.subscriberId, param(t.subscriptions.subscriberId, 'subscriberId')),
      ),
    )
    .orderBy(asc(t.subscriptions.createdAt))
    .prepare(),
)

const setSubscriptionEnabledById = prepared((db, t) =>
  captureWrite(
    db
      .update(t.subscriptions)
      .set({ enabled: sql.placeholder('enabled') })
      .where(inWorkspace(t.subscriptions, eq(t.subscriptions.id, param(t.subscriptions.id, 'id')))),
  ).prepare(),
)

/** Subscriptions by id, for building `subscription` records by id (POD-6763). */
const subscriptionsOfIds = preparedFamily((db, t, size: number) =>
  db
    .select()
    .from(t.subscriptions)
    .where(inWorkspace(t.subscriptions, inListOf(t.subscriptions.id, size, 'ids')))
    .prepare(),
)

const subscriptionById = prepared((db, t) =>
  db
    .select()
    .from(t.subscriptions)
    .where(inWorkspace(t.subscriptions, eq(t.subscriptions.id, param(t.subscriptions.id, 'id'))))
    .prepare(),
)

/**
 * Is any enabled RELATIONSHIP subscription waiting for one of these event kinds?
 * One seek per kind on `idx_subscriptions_match`; the steward walks the event
 * issues' ancestors only when the answer is yes (POD-6208). Keyed by the
 * bucketed size of the kind list.
 */
const relationshipSubscriptionFor = preparedFamily((db, t, size: number) =>
  db
    .select({ id: t.subscriptions.id })
    .from(t.subscriptions)
    .where(
      inWorkspace(
        t.subscriptions,
        inListOf(t.subscriptions.event, size, 'kind'),
        eq(t.subscriptions.sourceKind, 'relationship'),
        eq(t.subscriptions.enabled, true),
      ),
    )
    .limit(1)
    .prepare(),
)

/**
 * THE SUBSCRIPTIONS THAT CAN MATCH ONE POLL (POD-6208), instead of every
 * enabled one. One SELECT per arm, each on its own index:
 *  - explicit sources (`r`): rows watching one of the polled sessions or issues
 *    for one of the polled kinds, through `idx_subscriptions_match`;
 *  - relationship sources (`a`): rows whose subscriber is an ANCHOR, an
 *    ancestor issue of an event's issue, or a session bound to one, through
 *    `idx_subscriptions_subscriber_event`. Only an ancestor's subscriber can
 *    be a parent ('my-children') or an ancestor ('my-subtree') of the event.
 * The steward still checks each row (`sourceMatches`); this read only bounds
 * the rows it checks by the poll, not by how many subscriptions exist. Every
 * list is padded to one bucketed `size`, so the family is keyed by that size
 * and which arms are present. The arms are disjoint (by source kind, then by
 * subscriber kind), so `UNION ALL`; the few candidates are sorted as the
 * whole-table read sorted them, oldest first.
 */
const matchingSubscriptions = preparedFamily((db, t, shape: string) => {
  const [arms, sizeText] = shape.split('|')
  const size = Number(sizeText)
  const kinds = () => inListOf(t.subscriptions.event, size, 'kind')
  const relationship = (subscriberKind: 'issue' | 'session', subscriber: SQL) =>
    db
      .select()
      .from(t.subscriptions)
      .where(
        inWorkspace(
          t.subscriptions,
          subscriber,
          eq(t.subscriptions.subscriberKind, subscriberKind),
          eq(t.subscriptions.sourceKind, 'relationship'),
          kinds(),
          eq(t.subscriptions.enabled, true),
        ),
      )
  const selects = []
  if (arms!.includes('r')) {
    selects.push(
      db
        .select()
        .from(t.subscriptions)
        .where(
          inWorkspace(
            t.subscriptions,
            kinds(),
            inArray(t.subscriptions.sourceKind, ['session', 'issue']),
            inListOf(t.subscriptions.sourceRef, size, 'ref'),
            eq(t.subscriptions.enabled, true),
          ),
        ),
    )
  }
  if (arms!.includes('a')) {
    selects.push(
      relationship('issue', inListOf(t.subscriptions.subscriberId, size, 'anchor')),
      relationship(
        'session',
        inArray(
          t.subscriptions.subscriberId,
          // Through `idx_sessions_issue` by name on SQLite (POD-7034): the list is
          // padded to the largest of the poll's three lists, and at a few hundred
          // anchors the planner prices the seeks above a scan of every session.
          // Postgres has no INDEXED BY.
          db
            // Selected by name: drizzle refuses a table column over a raw FROM.
            .select({ id: sql<string>`${sql.identifier('id')}` })
            .from(
              dialectOf(db) === 'pg'
                ? sql`${t.sessions}`
                : sql`${t.sessions} INDEXED BY idx_sessions_issue`,
            )
            .where(
              inWorkspace(
                t.sessions,
                inListOf(t.sessions.issueId, size, 'anchor'),
                isNull(t.sessions.deletedAt),
              ),
            ),
        ),
      ),
    )
  }
  const [first, ...rest] = selects
  let union = first!.$dynamic()
  for (const arm of rest) union = union.unionAll(arm).$dynamic()
  return union.orderBy(asc(t.subscriptions.createdAt), asc(t.subscriptions.id)).prepare()
})

const insertDeliveryIfNew = prepared((db, t) =>
  db
    .insert(t.subscriptionDeliveries)
    .values({
      workspaceId: WORKSPACE,
      subscriptionId: sql.placeholder('subscriptionId'),
      eventId: sql.placeholder('eventId'),
    })
    .onConflictDoNothing()
    .prepare(),
)

export interface RuntimeEventCheckpoint {
  sessionId: SessionId
  observerGeneration: number
  cursor: ProviderCursor
  turnEpoch: number
  closedTurnEpoch: number | null
  updatedAt: string
  /** The session's turn state as of this event (POD-6160 D2h); null = none. */
  turnState?: AgentRuntimeState | null
}

export interface RuntimeEventLogRecord {
  id: number
  sessionId: SessionId
  event: RuntimeEvent
}

export interface EventPrunePlan {
  cutoff: string
  capThroughId: number
}

/** What an appended event is announced to, after it is durable (POD-1772). */
export type EventAppendListener = (
  id: number,
  event: { ts: string; kind: string; subject: string; repoPath: string | null; payload: unknown },
) => void | Promise<void>

/**
 * The change-log commit an event write runs in: it drains what the insert or
 * the retention batch captured, so the records they changed (the
 * issue-event window, a session's transcript flag) are appended with them
 * (POD-6920). A failure rolls both back.
 */
export type EventLogCommit = ChangeLogCommit

export class EventsRepository {
  /** Optional post-commit observer, separate from the transactional log commit. */
  private appendListener: EventAppendListener | undefined
  private logCommit: EventLogCommit | undefined

  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  /** Appends waiting for the next group transaction (`appendEventGrouped`). */
  private readonly pendingAppends: PendingAppend[] = []
  /** The group drain in flight, if any: one at a time, like the board drain. */
  private appendDrain: Promise<void> | undefined

  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  /**
   * The query layer. `StoreQueries` is wiring and is named here and nowhere else
   * (spec rule 34), so a call site reads as a query.
   *
   * A GETTER, not a field (rule 34a): once transaction routing is ambient
   * (rule 35) this resolves the ENCLOSING transaction on every access, and a
   * field frozen at construction could never do that. B1 changes this one line.
   */
  protected get db(): WorkspaceDb {
    return this.scope
  }

  /** Install the post-append announcement. One listener: this is the feed's
   *  seam, not a general event bus (the orchestrator already has one). */
  async onAppend(listener: EventAppendListener): Promise<void> {
    this.appendListener = listener
  }

  /** Install the change-log commit every captured event write runs. */
  setLogCommit(commit: EventLogCommit): void {
    this.logCommit = commit
  }

  // ---- coarse runtime event log + restart head ----

  async runtimeEventCheckpoint(sessionId: SessionId): Promise<RuntimeEventCheckpoint | null> {
    const row = await checkpointOf(this.db).get({ sessionId })
    if (!row) return null
    try {
      const cursor = ProviderCursor.parse(JSON.parse(row.cursorJson))
      return {
        sessionId,
        observerGeneration: row.observerGeneration,
        cursor,
        turnEpoch: row.turnEpoch,
        // NOT `Number(row.closedTurnEpoch)`: null means no turn has closed, and
        // `Number(null)` is 0, which reads as "turn 0 closed".
        closedTurnEpoch: row.closedTurnEpoch ?? null,
        updatedAt: row.updatedAt,
        turnState: parseTurnState(row.turnStateJson),
      }
    } catch {
      // A corrupt cursor quarantines the WHOLE checkpoint: the session looks
      // uncheckpointed, which is the safe direction.
      return null
    }
  }

  async saveRuntimeEventCheckpoint(checkpoint: RuntimeEventCheckpoint): Promise<void> {
    await upsertCheckpoint(this.db).run({
      sessionId: checkpoint.sessionId,
      observerGeneration: checkpoint.observerGeneration,
      cursorJson: JSON.stringify(checkpoint.cursor),
      turnEpoch: checkpoint.turnEpoch,
      closedTurnEpoch: checkpoint.closedTurnEpoch,
      updatedAt: checkpoint.updatedAt,
      turnStateJson: checkpoint.turnState ? JSON.stringify(checkpoint.turnState) : null,
    })
  }

  /** The recorded turn state of each of these sessions that has one
   *  (POD-6160 D2h), one statement per 500 ids. */
  async runtimeTurnStatesOf(
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, AgentRuntimeState>> {
    const out = new Map<SessionId, AgentRuntimeState>()
    for (let at = 0; at < sessionIds.length; at += 500) {
      const chunk = sessionIds.slice(at, at + 500)
      const size = inListSize(chunk.length)
      for (const row of await turnStatesOfIds(this.db, size).all(inListValues(chunk, size))) {
        const state = parseTurnState(row.turnStateJson)
        if (state) out.set(row.sessionId as SessionId, state)
      }
    }
    return out
  }

  async listRuntimeEvents(sessionId: SessionId, limit = 64): Promise<RuntimeEvent[]> {
    const rows = await recentRuntimeEventPayloads(this.db).all({ sessionId, limit })
    const events: RuntimeEvent[] = []
    for (const row of rows.reverse()) {
      try {
        events.push(RuntimeEvent.parse(JSON.parse(row.payload)))
      } catch {}
    }
    return events
  }

  /** Boot census: legacy sessions with no runtime stream need no transcript query. */
  async runtimeTranscriptSessionIds(): Promise<Set<string>> {
    const rows = await runtimeEventSubjects(this.db).all()
    return new Set(rows.map((row) => row.subject))
  }

  /** The sessions among these whose runtime transcript has items since its last
   *  reset — see {@link runtimeTranscriptSubjectsOfIds}. */
  async runtimeTranscriptAvailableOf(sessionIds: readonly SessionId[]): Promise<Set<SessionId>> {
    const out = new Set<SessionId>()
    for (let at = 0; at < sessionIds.length; at += 500) {
      const chunk = sessionIds.slice(at, at + 500)
      const size = inListSize(chunk.length)
      for (const row of await runtimeTranscriptSubjectsOfIds(this.db, size).all(
        inListValues(chunk, size),
      )) {
        if (row.subject) out.add(row.subject as SessionId)
      }
    }
    return out
  }

  /** Read complete transcript items committed by a runtime driver. */
  async listRuntimeTranscriptEvents(sessionId: SessionId, limit = 12_000): Promise<RuntimeEvent[]> {
    // Newest `limit` rows, returned oldest-first (see runtimeTranscriptPayloads).
    const rows = await runtimeTranscriptPayloads(this.db).all({ sessionId, limit })
    const events: RuntimeEvent[] = []
    for (const row of rows) {
      try {
        events.push(RuntimeEvent.parse(JSON.parse(row.payload)))
      } catch {}
    }
    return events
  }
  /**
   * Has this session's causal stream actually REPORTED A FAILURE in the turn
   * the checkpoint is sitting on (POD-2414 third pass)?
   *
   * CHECKPOINT EXISTENCE IS NOT THIS, which is the bug this replaces.
   * `RuntimeEventGate.record` writes a checkpoint for EVERY accepted coarse
   * event and {@link RuntimeEventCheckpoint} carries no kind or disposition, so
   * a session that only ever emitted `state` or `turn/completed` looked
   * failure-owned. The aggregate then suppressed the `errored` recovery ask as
   * a duplicate shadow of a causal failure THAT NEVER HAPPENED, and a session
   * needing human recovery went quiet — the exact failure this issue exists to
   * prevent, reintroduced by its own fix.
   *
   * SCOPED TO THE TURN, not the session's whole history: a failure two turns
   * ago is not evidence about the failure being materialized now, and a session
   * that recovers and fails again through the legacy path must still be able to
   * ask.
   *
   * LIVE ONLY, because `projectBoard` materializes failures only from live
   * events. A replayed or bootstrap `turn/failed` never minted an ask, so
   * counting it as ownership would silence the shadow with nothing in its
   * place.
   */
  async hasCausalTurnFailure(sessionId: SessionId, turnEpoch: number): Promise<boolean> {
    const row = await liveTurnFailure(this.db).get({ sessionId, turnEpoch })
    return row !== undefined && row !== null
  }

  async listRuntimeEventsAfter(afterId: number, limit = 128): Promise<RuntimeEventLogRecord[]> {
    const rows = await runtimeEventsAfter(this.db).all({ afterId, limit })
    return rows.map((row) => ({
      id: row.id,
      // POLYMORPHIC BRAND DECODE: `subject` cannot carry one schema brand; the
      // kind filter above establishes that these subjects are session ids.
      sessionId: row.subject as SessionId,
      event: RuntimeEvent.parse(JSON.parse(row.payload)),
    }))
  }

  async runtimeEventProjectionCursor(projector: string): Promise<number> {
    const row = await projectionCursorOf(this.db).get({ projector })
    return row ? row.lastEventId : 0
  }

  async saveRuntimeEventProjectionCursor(
    projector: string,
    eventId: number,
    updatedAt: string,
  ): Promise<void> {
    // MONOTONIC: the statement's `setWhere` never rewinds the head (see
    // advanceProjectionCursor).
    await advanceProjectionCursor(this.db).run({ projector, lastEventId: eventId, updatedAt })
  }

  // ---- event log ----

  async appendEvent(
    e: {
      ts: string
      kind: string
      subject: string
      repoPath?: string | null
      payload?: unknown
    },
    options: { announce?: boolean } = {},
  ): Promise<number> {
    // A feed-kind event moves the issue-event window, and a runtime event may
    // change its session's transcript flag: both are captured, and the append
    // runs as a change-log commit that appends them (POD-6920).
    const logged =
      (e.subject !== '' && isFeedEventKind(e.kind)) || e.kind === RUNTIME_EVENT_LOG_KIND
    return await inChangeLogTransaction(
      logged ? this.logCommit : undefined,
      this.createOrJoinTransaction,
      async () => {
        const inserted = await insertEvent(this.db).get({
          ts: e.ts,
          kind: e.kind,
          subject: e.subject,
          repoPath: e.repoPath ?? null,
          payload: JSON.stringify(e.payload ?? {}),
        })
        if (inserted === undefined) throw new Error('podium event insert returned no row')
        const id = Number(inserted.id)
        // AFTER the insert, never before: the feed must not carry a row the log does
        // not have. The listener is documented as non-throwing, and this call is not
        // guarded here on purpose — a swallow at both ends hides a wiring fault
        // behind a pane that simply never updates.
        //
        // AND AFTER THE COMMIT, when this append is inside one [POD-3260, spec §3.3
        // mechanism 3]. Publication is an EXTERNAL EFFECT, and "after the insert" is
        // not the same statement as "after the commit": a caller that appends inside
        // a transaction was announcing a row that the enclosing span could still roll
        // back, so a listener saw an event the log ended up not having — the exact
        // direction this comment was written to prevent, one level up. The 22 call
        // sites that reach this from a span body needed no change: the rule belongs
        // at the one place the announcement happens, not on a list somebody has to
        // keep complete. `persistManyWith` already did this by hand with
        // `announce: false` plus `announceEvent`, and that convention still works
        // unchanged — this makes it the default rather than the exception.
        if (options.announce !== false) {
          const announced = {
            ts: e.ts,
            kind: e.kind,
            subject: e.subject,
            repoPath: e.repoPath ?? null,
            payload: e.payload ?? {},
          }
          afterCommit(() => this.appendListener?.(id, announced), `podium-event:${e.kind}`)
        }
        return id
      },
    )
  }

  /**
   * {@link appendEvent} for a row nobody reads in the caller's own flow, written
   * in a GROUP TRANSACTION with the other appends of the same moment [POD-6233].
   *
   * WHY. Outside a transaction an insert is its own commit, and a commit in WAL
   * mode with `synchronous=FULL` syncs the WAL to disk: 1.3 ms against 0.08 ms
   * for the same insert inside a transaction (POD-6232, measured on the polaris
   * VM). The phase recorders append from bus listeners, after the commit that
   * changed the state, so every phase transition paid that twice or three times:
   * `session.phase` (notify), `session.phase_sample` (activity history) and the
   * fleet concurrency count, one listener each on the same
   * `session.stateChanged` emit.
   *
   * HOW, like the board drain: one drain at a time. The first append schedules
   * it for the next macrotask, so the sibling listeners of the same emit (which
   * reach their append through a chain of microtasks) land in the same group;
   * appends that arrive while a group's transaction runs form the next group.
   * The promise resolves with the row id once its group COMMITTED, so the
   * caller still learns only of a durable row, and the announcement still
   * follows that commit (`appendEvent` registers it on the group's span).
   *
   * Inside an open span there is nothing to group: the row joins that span.
   * A group that fails rejects every append in it: they share one commit.
   */
  async appendEventGrouped(e: Parameters<EventsRepository['appendEvent']>[0]): Promise<number> {
    if (spanOpen()) return await this.appendEvent(e)
    return await new Promise<number>((resolve, reject) => {
      this.pendingAppends.push({ event: e, resolve, reject })
      this.appendDrain ??= new Promise<void>((next) => nextMacrotask(next)).then(
        async () => await this.drainGroupedAppends(),
      )
    })
  }

  /** Wait until every grouped append so far is written (store close). */
  async settleGroupedAppends(): Promise<void> {
    while (this.appendDrain) await this.appendDrain
  }

  private async drainGroupedAppends(): Promise<void> {
    try {
      while (this.pendingAppends.length > 0) {
        const group = this.pendingAppends.splice(0)
        try {
          // Its own operation at the root: the drain serves every caller in the
          // group, and the first one's scope is not the others'.
          const ids = await runAtRoot(() =>
            withOwnOperation(
              async () =>
                await this.createOrJoinTransaction(async () => {
                  const out: number[] = []
                  for (const pending of group) out.push(await this.appendEvent(pending.event))
                  return out
                }),
            ),
          )
          group.forEach((pending, i) => {
            pending.resolve(ids[i]!)
          })
        } catch (error) {
          for (const pending of group) pending.reject(error)
        }
      }
    } finally {
      this.appendDrain = undefined
    }
  }

  /** One diagnostic per (kind, subject), across replay, restart and retention.
   * Its durable watermark and append share the serialized write transaction. */
  async appendEventOnce(e: {
    ts: string
    kind: string
    subject: string
    repoPath?: string | null
    payload?: unknown
  }): Promise<number | undefined> {
    return await this.createOrJoinTransaction(async () => {
      const key = `event-once:${JSON.stringify([e.kind, e.subject])}`
      if ((await this.getStewardState(key)) !== undefined) return undefined
      const id = await this.appendEvent(e)
      await this.setStewardState(key, String(id))
      return id
    })
  }

  /** Announce an event that was inserted silently inside a wider transaction.
   * The caller invokes this only after that transaction commits. */
  async announceEvent(id: number): Promise<void> {
    if (!this.appendListener) return
    const row = await eventById(this.db).get({ id })
    if (!row) throw new Error(`unknown podium event ${id}`)
    const event = rowToEvent(row)
    // AWAITED. The installed listener publishes to the metadata feed and is
    // async; the slot used to be `=> void`, which accepts a promise silently,
    // so this call returned before the publish and swallowed its rejection.
    // The append path does not have that hole — it registers through
    // `afterCommit`, whose scheduler tracks the returned promise and drains it.
    // This path has no scheduler behind it, so the await is the whole guarantee
    // the doc comment above already claims [POD-3733].
    await this.appendListener(id, {
      ts: event.ts,
      kind: event.kind,
      subject: event.subject,
      repoPath: event.repoPath,
      payload: event.payload,
    })
  }

  /**
   * Cursor read over the event log, ascending from `sinceId`.
   *
   * `subject` narrows to one subject's events IN SQL (POD-532). It exists so a
   * per-issue activity feed can ask for that issue instead of draining the
   * repo-wide log and filtering in the browser — the old shape both shipped
   * thousands of irrelevant rows over the wire and lost any issue whose events
   * fell outside the newest page. `idx_podium_events_subject` makes the narrowed
   * read a search rather than a table walk.
   *
   * `order: 'desc'` pages BACKWARD instead (POD-5832): the newest rows below
   * `before` (or the newest overall without it), newest first. A view that shows
   * the last few things asks for one bounded page here rather than draining the
   * log from its start. `excludeKinds` drops bookkeeping kinds the feed never
   * shows, so a page holds rows a reader can use. Both ride the same subject
   * index: `id` is the rowid, so the index is already in id order.
   */
  async listEventsSince(
    sinceId: number,
    opts?: {
      kinds?: string[]
      excludeKinds?: string[]
      repoPath?: string
      subject?: string
      limit?: number
      before?: number
      order?: 'asc' | 'desc'
    },
  ): Promise<PodiumEventRecord[]> {
    const values: Record<string, unknown> = {
      sinceId,
      limit: opts?.limit ?? ISSUE_EVENTS_DEFAULT_LIMIT,
    }
    const before = opts?.before != null
    if (before) values.before = opts?.before
    const kinds = opts?.kinds?.length ? opts.kinds : []
    const kindsSize = inListSize(kinds.length)
    inListValues(kinds, kindsSize, 'kind', values)
    const excludeKinds = opts?.excludeKinds?.length ? opts.excludeKinds : []
    const excludeSize = inListSize(excludeKinds.length)
    inListValues(excludeKinds, excludeSize, 'xkind', values)
    if (opts?.repoPath) values.repoPath = opts.repoPath
    if (opts?.subject) values.subject = opts.subject
    const shape = [
      before ? 'b1' : 'b0',
      `k${kindsSize}`,
      `x${excludeSize}`,
      opts?.repoPath ? 'r1' : 'r0',
      opts?.subject ? 's1' : 's0',
      opts?.order === 'desc' ? 'desc' : 'asc',
    ].join('|')
    const rows = await eventsSince(this.db, shape).all(values)
    return rows.map(rowToEvent)
  }

  /**
   * The spawn events ({@link SPAWN_BUDGET_EVENT_KINDS}) of one UTC day
   * (`YYYY-MM-DD`), every one of them, read by kind (see {@link spawnEventsOfDay}).
   * Serves the spawn budget's count after a restart or at a day's first spawn.
   */
  async listSpawnEventsOfDay(
    day: string,
  ): Promise<{ kind: string; ts: string; payload: unknown }[]> {
    const start = Date.parse(`${day}T00:00:00.000Z`)
    if (!Number.isFinite(start)) throw new RangeError(`not a UTC day: ${day}`)
    // ts is an ISO-8601 string, so the day is the range [day, next day).
    const to = new Date(start + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const rows = await spawnEventsOfDay(this.db).all({ from: day, to })
    return rows.map((r) => {
      let payload: unknown = {}
      try {
        payload = JSON.parse(r.payload)
      } catch {}
      return { kind: r.kind, ts: r.ts, payload }
    })
  }

  /**
   * One event kind for ONE subject over a time window, plus the last row
   * before the window. A step-function reader needs the prior row to know the
   * value carried into its first bucket; keeping that lookup here avoids
   * teaching feature modules about the event table's JSON column or ordering
   * tie-breaker. Serves the per-session phase history and the fleet
   * concurrency graph (subject `fleet`).
   *
   * Both statements are range searches on `idx_podium_events_kind_subject_ts`,
   * already in ts order (POD-4644). Keyed on kind alone they fetched and
   * sorted every row the kind had ever kept — seconds of frozen server on a
   * real-size log.
   */
  async listKindSubjectSinceWithPrior(
    kind: string,
    subject: string,
    since: string,
  ): Promise<PodiumEventRecord[]> {
    const prior = await kindSubjectPrior(this.db).get({ kind, subject, since })
    const rows = await kindSubjectSince(this.db).all({ kind, subject, since })
    return [...(prior ? [rowToEvent(prior)] : []), ...rows.map(rowToEvent)]
  }

  /**
   * The issue-event feed's window ({@link feedWindow}): the newest `limit`
   * feed-kind events with a subject, at or below `through` (default: all),
   * newest first. The window the feed carries is `limit = FEED_WINDOW`.
   */
  async feedWindow(opts: { limit: number; through?: number }): Promise<PodiumEventRecord[]> {
    return (await feedWindowRows(this.db).all(this.feedWindowValues(opts))).map(rowToEvent)
  }

  /** {@link feedWindow}, ids and subjects only, skipping the newest `offset`. */
  async feedWindowIds(opts: {
    limit: number
    through?: number
    offset?: number
  }): Promise<{ id: number; subject: string }[]> {
    return await feedWindowIds(this.db).all(this.feedWindowValues(opts))
  }

  /** Only these events' payloads, provided the current feed window holds them. */
  async feedWindowByIds(ids: readonly number[], windowSize: number): Promise<PodiumEventRecord[]> {
    const unique = [...new Set(ids)]
    if (unique.length === 0) return []
    const [oldest] = await this.feedWindowIds({ limit: 1, offset: Math.max(windowSize - 1, 0) })
    const floor = oldest?.id ?? 0
    const out: PodiumEventRecord[] = []
    for (let at = 0; at < unique.length; at += 500) {
      const chunk = unique.slice(at, at + 500)
      const size = inListSize(chunk.length)
      for (const row of await feedEventsOfIds(this.db, size).all({
        floor,
        ...inListValues(chunk, size),
      }))
        out.push(rowToEvent(row))
    }
    return out
  }

  /**
   * The events of these subjects that a window of `windowSize` holds, oldest
   * first: the window's oldest id, then the subjects' feed-kind events from
   * there up. Two reads whatever the size of the log.
   */
  async feedWindowOfSubjects(
    subjects: readonly string[],
    windowSize: number,
  ): Promise<{ id: number; subject: string }[]> {
    const unique = [...new Set(subjects)].filter((subject) => subject !== '')
    if (unique.length === 0) return []
    const [oldest] = await this.feedWindowIds({ limit: 1, offset: Math.max(windowSize - 1, 0) })
    const floor = oldest?.id ?? 0
    const out: { id: number; subject: string }[] = []
    for (let at = 0; at < unique.length; at += 500) {
      const chunk = unique.slice(at, at + 500)
      const size = inListSize(chunk.length)
      out.push(
        ...(await feedEventsOfSubjects(this.db, size).all({
          floor,
          ...inListValues(chunk, size, 'subject'),
        })),
      )
    }
    return out.sort((a, b) => a.id - b.id)
  }

  private feedWindowValues(opts: {
    limit: number
    through?: number
    offset?: number
  }): Record<string, unknown> {
    const offset = opts.offset ?? 0
    return {
      through: opts.through ?? Number.MAX_SAFE_INTEGER,
      limit: opts.limit,
      offset,
      reach: opts.limit + offset,
    }
  }

  /** The highest event id in the log (0 when empty) — the "now" mark for
   *  seeding a consumer cursor that must not replay history. */
  async maxEventId(): Promise<number> {
    const r = await highestEventId(this.db).get()
    return r?.m ?? 0
  }

  /**
   * Event-log retention (issue #61): delete rows older than maxAgeDays, and always
   * keep the total row count ≤ maxRows (dropping the oldest beyond the cap even if
   * young). Returns the number of rows deleted.
   *
   * Cursor safety: `id` is AUTOINCREMENT, so ids are never reused after deletion —
   * a consumer cursor (e.g. the steward's persisted `steward_state` cursor) stays
   * valid across pruning: listEventsSince(cursor) simply returns whatever retained
   * rows still lie above it. The one intentional gap: a consumer that was disabled
   * for longer than the retention window will silently miss the pruned events.
   * That is BY DESIGN — first-enable seeds the cursor to MAX(id) ("now") anyway,
   * so replaying deep history was never part of the contract.
   */
  async planEventPrune(opts: { maxAgeDays: number; maxRows: number }): Promise<EventPrunePlan> {
    if (!Number.isInteger(opts.maxRows) || opts.maxRows < 0) {
      throw new RangeError('maxRows must be a non-negative integer')
    }

    // ts is an ISO-8601 string, so lexicographic comparison == chronological.
    const cutoff = new Date(Date.now() - opts.maxAgeDays * 24 * 60 * 60 * 1000).toISOString()
    // Compute the cap threshold once per job. Repeating this OFFSET scan before
    // every delete unit made a 50k-row retention pass itself monopolize the loop.
    // Rows appended after this snapshot are intentionally handled by the next pass.
    return { cutoff, capThroughId: await this.eventCapThroughId(opts.maxRows) }
  }

  /**
   * The highest event id the row cap prunes: the id of the newest event beyond
   * the newest `maxRows`, or 0 when the log holds no more than `maxRows`. Exact
   * with gaps in the ids; see {@link eventsAboveId}.
   */
  async eventCapThroughId(maxRows: number): Promise<number> {
    // `max(id)` alone, so SQLite reads it off the end of the primary key.
    const guess = ((await highestEventId(this.db).get())?.m ?? 0) - maxRows
    if (guess <= 0) return 0
    const above = (await eventsAboveId(this.db).get({ guess }))?.n ?? 0
    const missing = Math.max(0, maxRows - above)
    return (await eventIdAtOrBelow(this.db).get({ guess, missing }))?.id ?? 0
  }

  /** One bounded synchronous DELETE unit from a fixed plan. */
  async pruneEventBatch(plan: EventPrunePlan, batchSize = 500): Promise<number> {
    if (!Number.isInteger(batchSize) || batchSize <= 0) {
      throw new RangeError('batchSize must be a positive integer')
    }
    // Each arm reads at most a batch of candidates; the projector's head fences
    // runtime rows (see pruneCandidates).
    const params = {
      cutoff: plan.cutoff,
      capThroughId: plan.capThroughId,
      batchSize,
      budget: batchSize,
    }
    // Retention can take events of the feed window and a session's transcript
    // evidence: the batch runs as a change-log commit, so what moved is
    // appended in the batch's own transaction (POD-6920).
    const deleted = await inChangeLogTransaction(
      this.logCommit,
      this.createOrJoinTransaction,
      async () => await deletePruneBatch(this.db).all(params),
    )
    return deleted.length
  }

  // ---- steward state ----

  async getStewardState(key: string): Promise<string | undefined> {
    const row = await stewardValueOf(this.db).get({ key })
    return row?.value
  }

  async setStewardState(key: string, value: string): Promise<void> {
    // `INSERT OR REPLACE` before the conversion. `steward_state` is
    // `(key PRIMARY KEY, value NOT NULL)` and carries no second uniqueness
    // constraint — checked in schema.ts and in the baseline migration — so the
    // conflict target is unambiguous and there is no third column for a replace
    // to have blanked (spec rule 27, amended checklist item 1).
    await upsertStewardValue(this.db).run({ key, value })
  }

  /**
   * Claim the janitor-owned steward cadence once, seeding it at the event-log
   * head in the same transaction.
   *
   * Source-run deployments retired the server timer before they gained the
   * supervisor-owned janitor. Their old cursor can therefore be weeks behind
   * even though the steward was intentionally dark. Replaying that history on
   * the first installed boot violates the existing first-enable contract and,
   * on a mature database, can monopolize the server loop for tens of seconds.
   *
   * Returns the seeded head only for the caller that made the claim. A crash
   * cannot leave a new cursor without its ownership watermark (or vice versa).
   */
  async activateJanitorSteward(): Promise<number | undefined> {
    return await this.createOrJoinTransaction(async () => {
      const ownershipKey = JANITOR_OWNERSHIP_KEY
      const owned = await janitorOwnership(this.db).get()
      if (owned) return undefined
      const head = await this.maxEventId()
      await this.setStewardState('cursor', String(head))
      await this.setStewardState(ownershipKey, String(head))
      return head
    })
  }

  // ---- event subscriptions (event-subscriptions design, Phase B) ----

  async addSubscription(sub: Subscription): Promise<void> {
    await insertSubscription(this.db).run({
      id: sub.id,
      subscriberKind: sub.subscriberKind,
      subscriberId: sub.subscriberId,
      event: sub.event,
      sourceKind: sub.sourceKind,
      sourceRef: sub.sourceRef,
      deliverNudge: sub.deliverNudge,
      deliverNotify: sub.deliverNotify,
      origin: sub.origin,
      enabled: sub.enabled,
      createdAt: sub.createdAt,
    })
  }

  async removeSubscription(id: string): Promise<void> {
    await deleteSubscription(this.db).run({ id })
  }

  /** One subscriber's subscriptions, oldest first. Every subscription is read
   *  a page at a time ({@link listSubscriptionsPage}, POD-6209). */
  async listSubscriptions(filter: { subscriberId: string }): Promise<Subscription[]> {
    return (await subscriptionsOf(this.db).all({ subscriberId: filter.subscriberId })).map(
      rowToSubscription,
    )
  }

  /** One keyset page of every subscription, oldest first (the operator's
   *  listing, POD-6208). The cursor is the last row of the previous page. */
  async listSubscriptionsPage(
    opts: { after?: SubscriptionPageCursor; limit?: number } = {},
  ): Promise<Subscription[]> {
    const after = opts.after ?? { createdAt: '', id: '' }
    const rows = await subscriptionsPage(this.db).all({
      afterCreatedAt: after.createdAt,
      afterId: after.id,
      limit: Math.min(
        Math.max(1, Math.trunc(opts.limit ?? SUBSCRIPTION_PAGE_DEFAULT)),
        SUBSCRIPTION_PAGE_MAX,
      ),
    })
    return rows.map(rowToSubscription)
  }

  /** {@link listSubscriptionsPage} narrowed to one member's own subscriptions
   *  (POD-6288): subscriber = a session they own or a task assigned to them. */
  async listOwnSubscriptionsPage(
    userId: string,
    opts: { after?: SubscriptionPageCursor; limit?: number } = {},
  ): Promise<Subscription[]> {
    const after = opts.after ?? { createdAt: '', id: '' }
    const rows = await ownSubscriptionsPage(this.db).all({
      userId,
      afterCreatedAt: after.createdAt,
      afterId: after.id,
      limit: Math.min(
        Math.max(1, Math.trunc(opts.limit ?? SUBSCRIPTION_PAGE_DEFAULT)),
        SUBSCRIPTION_PAGE_MAX,
      ),
    })
    return rows.map(rowToSubscription)
  }

  /** Every subscription, for the boot reconcile (POD-6676): one keyset walk of
   *  `idx_subscriptions_created`, a page per {@link SUBSCRIPTION_PAGE_MAX} rows. */
  async allSubscriptionsForBootReconcile(): Promise<Subscription[]> {
    const out: Subscription[] = []
    let after: SubscriptionPageCursor | undefined
    for (;;) {
      const page = await this.listSubscriptionsPage({
        ...(after ? { after } : {}),
        limit: SUBSCRIPTION_PAGE_MAX,
      })
      out.push(...page)
      const last = page.at(-1)
      if (page.length < SUBSCRIPTION_PAGE_MAX || last === undefined) return out
      after = { createdAt: last.createdAt, id: last.id }
    }
  }

  /** Flip a subscription's enabled flag. Returns true when a row was updated. */
  async setSubscriptionEnabled(id: string, enabled: boolean): Promise<boolean> {
    const r = await setSubscriptionEnabledById(this.db).run({ id, enabled })
    return r.changes > 0
  }

  /** {@link getSubscription} for many ids, one read per 500 (POD-6763). */
  async subscriptionsByIds(ids: readonly string[]): Promise<Subscription[]> {
    const unique = [...new Set(ids)]
    const out: Subscription[] = []
    for (let at = 0; at < unique.length; at += 500) {
      const chunk = unique.slice(at, at + 500)
      const size = inListSize(chunk.length)
      for (const row of await subscriptionsOfIds(this.db, size).all(
        inListValues(chunk, size, 'ids'),
      ))
        out.push(rowToSubscription(row))
    }
    return out
  }

  async getSubscription(id: string): Promise<Subscription | undefined> {
    const row = await subscriptionById(this.db).get({ id })
    return row ? rowToSubscription(row) : undefined
  }

  /** Is any enabled relationship subscription waiting for one of these event
   *  kinds? The steward asks before it walks ancestors (POD-6208). */
  async hasRelationshipSubscription(events: readonly string[]): Promise<boolean> {
    const kinds = [...new Set(events)]
    if (kinds.length === 0) return false
    const size = inListSize(kinds.length)
    const row = await relationshipSubscriptionFor(this.db, size).get(
      inListValues(kinds, size, 'kind'),
    )
    return row !== undefined
  }

  /**
   * The enabled subscriptions that can match one steward poll, oldest first
   * (POD-6208): those for one of `events` whose explicit source is one of
   * `sources` (the polled sessions and issues), and the relationship ones whose
   * subscriber is one of `anchorIssueIds` (the event issues' ancestors) or a
   * session bound to one. A superset of the matches; the steward decides each.
   */
  async listMatchingSubscriptions(q: {
    events: readonly string[]
    sources: readonly string[]
    anchorIssueIds: readonly string[]
  }): Promise<Subscription[]> {
    const kinds = [...new Set(q.events)]
    const sources = [...new Set(q.sources)]
    const anchors = [...new Set(q.anchorIssueIds)]
    const arms = `${sources.length ? 'r' : ''}${anchors.length ? 'a' : ''}`
    if (kinds.length === 0 || arms === '') return []
    const size = inListSize(Math.max(kinds.length, sources.length, anchors.length))
    const values = inListValues(kinds, size, 'kind')
    if (sources.length) inListValues(sources, size, 'ref', values)
    if (anchors.length) inListValues(anchors, size, 'anchor', values)
    const rows = await matchingSubscriptions(this.db, `${arms}|${size}`).all(values)
    return rows.map(rowToSubscription)
  }

  /** Record a (subscription, event) delivery. Returns true only when the pair was
   *  NEWLY inserted — a replay (or a same-poll double-match) returns false so the
   *  steward delivers exactly once. */
  async markDelivered(subscriptionId: string, eventId: number): Promise<boolean> {
    // `INSERT OR IGNORE` before the conversion, and EQUIVALENT here (spec rule
    // 31), which matters because this RETURN VALUE is the steward's
    // exactly-once guard. The forms differ only on NOT NULL and CHECK:
    // `subscription_deliveries` is `(subscription_id TEXT NOT NULL, event_id
    // INTEGER NOT NULL, PRIMARY KEY (subscription_id, event_id))` with no CHECK
    // and no foreign key, and its one production caller (`steward.ts`) passes a
    // subscription id and an event id that are both non-nullable. So the
    // primary-key conflict is the only thing OR IGNORE could have suppressed,
    // and `changes > 0` keeps meaning exactly what it meant.
    const r = await insertDeliveryIfNew(this.db).run({ subscriptionId, eventId })
    return Number(r.changes) > 0
  }
}

/** A stored turn state, or null when absent or corrupt (a corrupt one is read
 *  as none recorded, never as a reason to drop the checkpoint). */
function parseTurnState(raw: string | null | undefined): AgentRuntimeState | null {
  if (!raw) return null
  try {
    const parsed = AgentRuntimeState.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
