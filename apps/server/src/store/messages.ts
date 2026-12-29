// workspace-scoped (POD-6959)

import {
  type ActorRef,
  actorAgent,
  actorSystem,
  actorUser,
  asAgentIdentityId,
  asIssueId,
  asSessionId,
  asUserId,
  HarnessRef,
  type HarnessRefEntry,
  type IssueId,
  MESSAGE_HANDED_ON,
  MESSAGE_PENDING,
  MessageDelivery,
  type MessageDeliveryStatus,
  type MessageHeld,
  type MoveOutcome,
  mergeHarnessRefs,
  type SessionId,
  type TranscriptItemRef,
} from '@podium/model'
import { MESSAGE_WAIT_TTL_MS } from '@podium/protocol'
import {
  type MessageFailedCause,
  type QueueDrainAbandonedReason,
  RuntimeAttachmentRef,
} from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { alias, type SQLiteUpdateSetSource } from 'drizzle-orm/sqlite-core'
import type { messages as messagesTable } from '../migrations/schema'
import { captureWrite } from '../sync/capture-pg'
import { type ChangeLogCommit, throughChangeLog } from './change-log-commit'
import { CommittedRows } from './committed-rows'
import { dialectOf } from './executor/dialect-prepared'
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
  param,
  placeholdersFor,
  prepared,
  preparedFamily,
  sameWorkspace,
  shapeOf,
  storeTables,
  WORKSPACE,
} from './executor/sync-drizzle'
import { moveStatus } from './guarded-move'
import { throughIndex } from './index-hints'
import { jobDatabaseNow } from './job-clock'
import { jobDeadlineNeeded } from './job-deadline'
import type { MessageRow, MessageToKind } from './types'

/** Bodies past this many characters render as a pointer, not inline
 *  (issue-addressed only — they are readable via `podium issue mail inbox`). */
export const INLINE_BODY_MAX = 6_000

/** Longer than {@link INLINE_BODY_MAX} counted as the database's `length()`
 *  counts text: in characters (code points), where `.length` counts UTF-16 units
 *  and so counts an emoji twice. Units are never fewer than characters and never
 *  more than twice as many, so only a body between the two bounds is walked. A
 *  stored body holds no NUL ({@link withoutNul}), where SQLite would stop counting. */
const longerThanInline = (body: string): boolean => {
  if (body.length <= INLINE_BODY_MAX) return false
  if (body.length > 2 * INLINE_BODY_MAX) return true
  let chars = 0
  for (let i = 0; i < body.length; i += body.codePointAt(i)! > 0xffff ? 2 : 1) {
    if (++chars > INLINE_BODY_MAX) return true
  }
  return false
}

/**
 * TEXT FROM OUTSIDE, WITH EVERY U+0000 AS U+FFFD (POD-6958 design 2.3 rule 9).
 * Postgres `text` cannot hold the NUL character, and SQLite stores it, so a body
 * or sender name an agent or person typed is stored without it on both engines.
 * U+FFFD is Unicode's mark for a character that could not be kept.
 */
export const withoutNul = (text: string): string =>
  text.includes('\u0000') ? text.replaceAll('\u0000', '\uFFFD') : text

/** {@link withoutNul} over a nullable field. */
const withoutNulOrNull = <T extends string | null | undefined>(text: T): T =>
  (typeof text === 'string' ? withoutNul(text) : text) as T

/**
 * THE POINTER RULE — one definition, in code and in SQL, here below the
 * renderer so the pending-mail count reads the same rule the renderer types by.
 *
 * A pointer is exactly a row the renderer types as a pointer to the inbox: an
 * issue-addressed body too long to type inline. It shows no body, so only an
 * inbox read confirms it and it keeps nagging until then. Nothing else is one:
 * fyi mail short enough to type is typed inline in its envelope like any other
 * row, and the daemon's settlement confirms it [POD-4845].
 */
export const isPointerMessage = (message: Pick<MessageRow, 'toKind' | 'body'>): boolean =>
  message.toKind === 'issue' && longerThanInline(message.body)

/** {@link isPointerMessage} as a row predicate. */
const isPointerRow = (t: StoreTables): SQL =>
  and(eq(t.messages.toKind, 'issue'), sql`length(${t.messages.body}) > ${INLINE_BODY_MAX}`) as SQL

/** Handed on toward a session and not confirmed, or handed on and lost track
 *  of: either way the server has done its part and nothing re-pushes it. */
const HANDED_ON: readonly MessageDeliveryStatus[] = MESSAGE_HANDED_ON

/** Still worth a "you have mail" nag: not an INLINE row that was handed to
 *  the `sessionId` placeholder (any session when `handedToSession` is false) and
 *  is on its way into that session's context as a turn [POD-4661]. Written
 *  branch by branch so a NULL column reads as "not handed on", never as
 *  "exclude". */
const notOnItsWay = (t: StoreTables, handedToSession: boolean): SQL =>
  or(
    notInArray(t.messages.deliveryStatus, [...HANDED_ON]),
    isNull(t.messages.deliveredTo),
    ...(handedToSession
      ? [ne(t.messages.deliveredTo, param(t.messages.deliveredTo, 'sessionId'))]
      : []),
    isPointerRow(t),
  ) as SQL

/** Not ended: held, on its way, or lost track of. */
const pending = (t: StoreTables): SQL => inArray(t.messages.deliveryStatus, [...MESSAGE_PENDING])

/** A row the server still holds: never handed on, so a delivery pass may still
 *  try it (POD-7917). Every other pending status is on its way, and a pass
 *  never pushes it again. */
const waiting = (t: StoreTables): SQL => eq(t.messages.deliveryStatus, 'stored')

/** A row addressed to a delivery target: a session or an issue, never the
 *  operator, who has no target and is never tried. */
const toATarget = (t: StoreTables): SQL => inArray(t.messages.toKind, ['session', 'issue'])

/**
 * CONFIRMED INTO `sessionId`, read through `idx_messages_delivered_to_time` (POD-5941).
 *
 * The database carries no `sqlite_stat1`, so the planner cannot know that
 * `confirmed` is nearly every row. Given `delivery_status = ?` it picked
 * `idx_messages_delivery_expiry_explicit` and walked every confirmed row — 32k
 * of 37k on ludovico, ~90 ms a statement — for the reply-owed readers that the
 * daemon path runs about once a second. The unary `+` takes the status term out
 * of index selection, so the session's own delivered rows are the scan: 2 ms,
 * 11 ms for the busiest recipient. `messages-golden.test.ts` pins the plan.
 * The session is the `sessionId` placeholder.
 */
const confirmedInto = (db: StoreDrizzle, t: StoreTables): SQL =>
  and(
    sql`${statusOutOfIndexChoice(db, t)} = ${'confirmed'}`,
    eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'sessionId')),
  ) as SQL

/**
 * `delivery_status` kept out of SQLite's index choice by a unary `+` (see
 * {@link confirmedInto}). Postgres has no unary `+` on text, and its planner
 * reads the column's statistics, so there it is the bare column.
 */
const statusOutOfIndexChoice = (db: StoreDrizzle, t: StoreTables): SQL =>
  dialectOf(db) === 'pg' ? sql`${t.messages.deliveryStatus}` : sql`+${t.messages.deliveryStatus}`

/** The columns a move may set besides the status the move owns. */
type MoveSet = Omit<SQLiteUpdateSetSource<typeof messagesTable>, 'deliveryStatus' | 'id'>

/** Did the move change the row? The one reading most callers need. */
export const moved = (outcome: MoveOutcome<MessageDeliveryStatus>): boolean =>
  outcome.kind === 'applied'

/** RETAINED EXTERNAL/POLYMORPHIC BRAND CASTS: delivery receipt methods accept
 * reader ids as strings, while actor_id is decoded by actor_kind. All
 * monomorphic selected message ids flow from the schema without casts. */
/** A message recipient principal: `issue`/`session` carry an id; `operator` has none. */
export interface MessagePrincipalRef {
  kind: MessageToKind
  id?: string | null
}

/** Stable keyset cursor for bounded queued-message scans. */
export interface MessagePageCursor {
  createdAt: string
  id: string
}

export interface PendingMessageSender {
  fromKind: MessageRow['fromKind']
  fromIssue: string | null
  fromSession: string | null
}

export interface PendingMessageSummary {
  count: number
  senders: PendingMessageSender[]
}

/** Receives every message row a write touched, inside that write's transaction. */
/** The change-log commit a message write runs in its own transaction once it
 *  changed rows: it drains the database's change capture (POD-6920). */
export type MessageFeedCapture = ChangeLogCommit

/** A delivery target as the store names it: a session or an issue (POD-7917). */
export interface MessageDeliveryTarget {
  readonly kind: 'session' | 'issue'
  readonly id: string
}

/** When a delivery job is due: epoch ms (the database's clock) or a delay from now. */
export type MessageDeliveryDue = { readonly at: number } | { readonly delayMs: number }

/** What {@link MessagesRepository.setDeliveryJobs} installs. */
/**
 * How far ahead a new row schedules its target's delivery job (POD-7917, design 8): far enough
 * that the send's own attempt has handed it on and the run finds nothing, near enough to finish a
 * send whose process died after the commit. The insert asks whether the target's row is already
 * due by then, by the database's clock, and schedules only when it is not.
 */
export const DELIVERY_SAFETY_NET_DELAY_MS = 30_000

export interface MessageDeliveryJobs {
  /** A row to `target` was inserted: in its insert transaction. */
  inserted(target: MessageDeliveryTarget): Promise<void>
  /** Schedule each target's job, due as given, in one statement. */
  schedule(targets: readonly MessageDeliveryTarget[], due: MessageDeliveryDue): Promise<void>
}

/** One `messages` row as the schema types it, before mapping. */
type MessageSelect = typeof messagesTable.$inferSelect

export function messageExpiryDeadline(message: MessageRow): number | undefined {
  return message.expiresAt !== null
    ? Date.parse(message.expiresAt)
    : message.lifecycle === 'wait'
      ? Date.parse(message.createdAt) + MESSAGE_WAIT_TTL_MS
      : undefined
}

function storedActor(r: MessageSelect): ActorRef | null {
  const kind = r.actorKind
  const id = r.actorId
  if (!kind || !id) return null
  // POLYMORPHIC BRAND DECODE: actor_id is a UserId, AgentIdentityId, or system
  // job according to actor_kind, so one schema brand would be a lie.
  if (kind === 'user') return actorUser(asUserId(id))
  if (kind === 'agent') return actorAgent(asAgentIdentityId(id))
  return actorSystem(id)
}

function storedAttachments(value: unknown): MessageRow['attachments'] {
  if (typeof value !== 'string') return undefined
  try {
    const parsed = RuntimeAttachmentRef.array().safeParse(JSON.parse(value))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** The stored ids, or undefined when there are none or they cannot be read:
 *  a lookup key the record can live without, so never a failed read. */
function storedHarnessRef(value: unknown): HarnessRefEntry[] | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const parsed = HarnessRef.safeParse(JSON.parse(value))
    return parsed.success && parsed.data.length > 0 ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function mapMessage(r: MessageSelect): MessageRow {
  const actor = storedActor(r)
  const attachments = storedAttachments(r.attachmentsJson)
  const harnessRef = storedHarnessRef(r.harnessRefJson)
  return {
    id: r.id,
    threadId: r.threadId,
    inReplyTo: r.inReplyTo ?? null,
    fromKind: r.fromKind as MessageRow['fromKind'],
    fromSession: r.fromSession ?? null,
    ...(r.fromName !== null && r.fromName !== undefined ? { fromName: r.fromName } : {}),
    fromIssue: r.fromIssue ?? null,
    ...(actor
      ? {
          attribution: {
            actor,
            onBehalfOf: r.onBehalfOf ?? null,
          },
        }
      : {}),
    delegationRef: r.delegationRef ?? null,
    toKind: r.toKind as MessageRow['toKind'],
    toId: r.toId ?? null,
    kind: r.kind as MessageRow['kind'],
    urgency: r.urgency as MessageRow['urgency'],
    lifecycle: r.lifecycle as MessageRow['lifecycle'],
    body: r.body,
    ...(attachments ? { attachments } : {}),
    expiresAt: r.expiresAt ?? null,
    createdAt: r.createdAt,
    deliveryStatus: r.deliveryStatus,
    ...(r.deliveryHeld ? { held: r.deliveryHeld } : {}),
    deliveredAt: r.deliveredAt ?? null,
    deliveredTo: r.deliveredTo ?? null,
    readAt: r.readAt ?? null,
    injectedAt: r.injectedAt ?? null,
    deliveryDeferredAt: r.deliveryDeferredAt ?? null,
    deliveryDeferredReason:
      (r.deliveryDeferredReason as MessageRow['deliveryDeferredReason']) ?? null,
    deadLetteredAt: r.deadLetteredAt ?? null,
    ackedBy: r.ackedBy ?? null,
    hop: r.hop ?? 0,
    clampedFrom: r.clampedFrom ?? null,
    remindedAt: r.remindedAt ?? null,
    factKey: r.factKey ?? null,
    factTarget: r.factTarget ?? null,
    expectsResponse: r.expectsResponse,
    ...(r.transcriptItemId
      ? {
          transcriptItem: {
            id: r.transcriptItemId,
            ...(r.transcriptItemCursor ? { cursor: r.transcriptItemCursor } : {}),
          },
        }
      : {}),
    ...(harnessRef ? { harnessRef } : {}),
    ...(r.noticeDismissedAt ? { noticeDismissedAt: r.noticeDismissedAt } : {}),
    ...(r.retractRequestedAt ? { retractRequestedAt: r.retractRequestedAt } : {}),
    ...(r.context ? { context: r.context } : {}),
    ...(r.contextAt ? { contextAt: r.contextAt } : {}),
    ...(r.focusJson ? { focusJson: r.focusJson } : {}),
  }
}

/**
 * ADDRESSED TO A PRINCIPAL. A principal with no id is `to_id IS NULL`, never a
 * bound null, which matches nothing. Declared once because seven readers ask it.
 *
 * `operator` has no id, and every row addressed to the operator stores none:
 * the send path and the failure notice both write `to_id` null for it, as the
 * substrate has since it began. So the operator is the `no-id` shape, and its
 * reads seek the recipient indexes on `(to_kind, to_id)`; asking `to_kind`
 * alone read every message of that kind [POD-6173].
 *
 * Prepared by SHAPE [POD-6147]: whether the principal has an id is the key,
 * and the kind and id are the `toKind` / `toId` placeholders
 * ({@link addressValues}).
 */
type AddressShape = 'no-id' | 'id'

const addressShape = (to: MessagePrincipalRef): AddressShape =>
  to.kind === 'operator' || (to.id ?? null) === null ? 'no-id' : 'id'

function addressedTo(t: StoreTables, shape: AddressShape): SQL[] {
  return [
    eq(t.messages.toKind, param(t.messages.toKind, 'toKind')),
    shape === 'no-id'
      ? isNull(t.messages.toId)
      : eq(t.messages.toId, param(t.messages.toId, 'toId')),
  ]
}

/** The placeholder values {@link addressedTo} reads. */
const addressValues = (
  to: MessagePrincipalRef,
): { toKind: MessageToKind; toId: string | null } => ({
  toKind: to.kind,
  toId: to.id ?? null,
})

/** The `(created_at, id)` delivery order every queued scan and cursor shares. */
const DELIVERY_ORDER = (t: StoreTables) => [asc(t.messages.createdAt), asc(t.messages.id)] as const

const boundedLimit = (limit: number | undefined, fallback: number, ceiling: number): number =>
  Math.min(ceiling, Math.max(1, limit ?? fallback))

export type MessageQueueFact = Pick<
  typeof messagesTable.$inferSelect,
  'id' | 'toKind' | 'toId' | 'deliveryStatus'
>

// Every query this repository runs, prepared once per store [POD-6147].

/** The row a new message stores; its set keys are its shape (see {@link MessagesRepository.addMessage}). */
const insertMessage = preparedFamily((db, t, shape: string) =>
  captureWrite(
    db
      .insert(t.messages)
      .values({
        ...placeholdersFor(shape),
        workspaceId: WORKSPACE,
      } as unknown as typeof messagesTable.$inferInsert)
      .onConflictDoNothing({ target: [t.messages.workspaceId, t.messages.id] })
      .returning({
        ...getColumns(t.messages),
        expiryNeeded: jobDeadlineNeeded(
          db,
          t,
          'housekeeping.message-expiry',
          '',
          sql`${sql.placeholder('expiryDeadline')}`,
        ).as('expiry_needed'),
        // Two unnamed CASE columns are both `case` on Postgres, and the second hides the first.
        // The target's messages.deliver row, due by the safety net's deadline (POD-7917); a
        // NULL key and delay (no target, or no delivery jobs installed) never ask for one.
        deliveryNeeded: jobDeadlineNeeded(
          db,
          t,
          'messages.deliver',
          sql`${sql.placeholder('deliveryKey')}`,
          sql`${jobDatabaseNow(db)} + CAST(${sql.placeholder('deliveryDelayMs')} AS bigint)`,
        ).as('delivery_needed'),
      }),
  ).prepare(),
)

const messageById = prepared((db, t) =>
  db
    .select()
    .from(t.messages)
    .where(inWorkspace(t.messages, eq(t.messages.id, param(t.messages.id, 'id'))))
    .prepare(),
)

/** One fresh session's launch, through idx_effects_kind_target; no agent phase is read. */
const spawnForMessage = prepared((db, t) => {
  const wakeMessageId =
    dialectOf(db) === 'pg'
      ? sql<string>`(${t.effects.inputJson} #>> '{spawnAgent,wakeMessageId}') COLLATE "C"`
      : sql<string>`json_extract(${t.effects.inputJson}, '$.spawnAgent.wakeMessageId')`
  return db
    .select({ id: t.effects.id })
    .from(t.effects)
    .where(
      inWorkspace(
        t.effects,
        eq(t.effects.kind, 'session.launch'),
        eq(t.effects.targetKind, 'session'),
        eq(t.effects.targetId, param(t.effects.targetId, 'sessionId')),
        eq(wakeMessageId, sql.placeholder('messageId')),
        inArray(t.effects.status, ['pending', 'running', 'succeeded']),
        isNull(t.effects.deletedAt),
      ),
    )
    .limit(1)
    .prepare()
})

/** Keyed by the IN list's prepared size ({@link inListSize}); the ids are `ids0`, `ids1`, ... */
const messagesWithIds = preparedFamily((db, t, size: number) =>
  db
    .select()
    .from(t.messages)
    .where(inWorkspace(t.messages, inListOf(t.messages.id, size, 'ids')))
    .prepare(),
)

/** Operator messages to one session carrying attachments, by transcript item;
 *  the item list is keyed by its padded size. */
const attachmentMessagesOfItems = preparedFamily((db, t, size: number) =>
  db
    .select()
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        eq(t.messages.fromKind, 'operator'),
        eq(t.messages.toKind, 'session'),
        eq(t.messages.toId, param(t.messages.toId, 'sessionId')),
        inListOf(t.messages.transcriptItemId, size, 'items'),
        isNotNull(t.messages.attachmentsJson),
      ),
    )
    .prepare(),
)

const messagesAddressedTo = preparedFamily((db, t, shape: AddressShape) =>
  db
    .select()
    .from(t.messages)
    .where(inWorkspace(t.messages, ...addressedTo(t, shape)))
    .orderBy(...DELIVERY_ORDER(t))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

/** Which principals a ledger read names: an issue, a session, or both. */
type LedgerShape = 'issue' | 'session' | 'both'

/**
 * THE DELIVERY LEDGER, ONE ARM PER WAY A ROW CAN NAME THE PRINCIPAL [POD-6148].
 *
 * A row belongs to an issue's ledger when the issue sent it or it was
 * addressed to the issue; to a session's when the session sent it, it was
 * addressed to the session, or it was handed to the session (`delivered_to`).
 * Written as one `WHERE a OR b OR ...` this read every message and sorted it:
 * SQLite takes the OR-by-union path only when EVERY arm has an index, and even
 * then it sorts the union. Written as a `UNION` of one SELECT per arm, each
 * arm reads its own index newest first (`idx_messages_from_issue`,
 * `idx_messages_recipient_time`, `idx_messages_from_session_time`,
 * `idx_messages_delivered_to_time`, all ending in `created_at, id`), SQLite
 * merges the arms in that order and stops at the limit. `UNION`, not `UNION
 * ALL`: a row an issue both sent and received appears once, as it did.
 *
 * Postgres cannot take that `UNION`: it compares whole rows, and `json` has no
 * equality. There the arms are one `WHERE a OR b OR ...`, which its planner
 * reads as a bitmap OR of the same indexes, and a row matches once by nature.
 */
const ledger = preparedFamily((db, t, shape: LedgerShape) => {
  const arms: SQL[] = []
  if (shape !== 'session') {
    arms.push(
      eq(t.messages.fromIssue, param(t.messages.fromIssue, 'issueId')),
      and(
        eq(t.messages.toKind, 'issue'),
        eq(t.messages.toId, param(t.messages.toId, 'issueId')),
      ) as SQL,
    )
  }
  if (shape !== 'issue') {
    arms.push(
      eq(t.messages.fromSession, param(t.messages.fromSession, 'sessionId')),
      and(
        eq(t.messages.toKind, 'session'),
        eq(t.messages.toId, param(t.messages.toId, 'sessionId')),
      ) as SQL,
      eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'sessionId')),
    )
  }
  if (dialectOf(db) === 'pg') {
    return db
      .select()
      .from(t.messages)
      .where(inWorkspace(t.messages, or(...arms)))
      .orderBy(desc(t.messages.createdAt), desc(t.messages.id))
      .limit(sql.placeholder('limit'))
      .prepare()
  }
  const [first, ...rest] = arms.map((where) =>
    // Each arm of the UNION holds its own scope to the workspace.
    db.select().from(t.messages).where(inWorkspace(t.messages, where)),
  )
  let union = first!.$dynamic()
  for (const arm of rest) union = union.union(arm).$dynamic()
  return union
    .orderBy(desc(t.messages.createdAt), desc(t.messages.id))
    .limit(sql.placeholder('limit'))
    .prepare()
})

/** Still waiting in the `sessionId` placeholder's queue: `stored`, and addressed
 *  to it or aimed at it by `delivered_to`. */
const waitingForSession = (t: StoreTables): SQL | undefined =>
  and(
    eq(t.messages.deliveryStatus, 'stored'),
    or(
      and(
        eq(t.messages.toKind, 'session'),
        eq(t.messages.toId, param(t.messages.toId, 'sessionId')),
      ),
      eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'sessionId')),
    ),
  )

const queuedMessageKey = prepared((db, t) =>
  db
    .select({ createdAt: t.messages.createdAt, id: t.messages.id })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        eq(t.messages.id, param(t.messages.id, 'messageId')),
        waitingForSession(t),
      ),
    )
    .prepare(),
)

const queuedAheadOf = prepared((db, t) =>
  db
    .select({ n: count() })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        waitingForSession(t),
        or(
          lt(t.messages.createdAt, param(t.messages.createdAt, 'createdAt')),
          and(
            eq(t.messages.createdAt, param(t.messages.createdAt, 'createdAt')),
            lte(t.messages.id, param(t.messages.id, 'id')),
          ),
        ),
      ),
    )
    .prepare(),
)

/** Most targets one {@link waitingPages} statement reads. Under SQLite's limit
 *  of 500 terms in one compound SELECT; a larger set is split into several
 *  statements, one per this many targets [POD-6174]. */
const PENDING_PAGES_MAX_TARGETS = 256

/** Waiting rows one page of {@link MessagesRepository.scheduleEveryWaitingTarget} reads. */
const WAITING_ADDRESS_PAGE = 500

/** The cursor of a target with none: it sorts before every row, so the arm
 *  pages from the start. One shape for both cases keeps the family keyed by
 *  size alone. */
const FROM_START: MessagePageCursor = { createdAt: '', id: '' }

/**
 * ONE PAGE OF EACH OF `size` TARGETS, IN ONE STATEMENT [POD-6174].
 *
 * One arm per target, each a keyset page of that recipient's waiting rows
 * with its own cursor and LIMIT, joined by `UNION ALL`. A window function over all the targets
 * would be one arm, but it reads every pending row of every target before
 * cutting each to the limit, and a held issue can have thousands; each arm
 * here reads only its page, by the recipient index in delivery order. The
 * LIMIT sits in a subquery because a compound SELECT allows ORDER BY and
 * LIMIT only on the whole. Arm `i` reads the `toKind{i}`, `toId{i}`,
 * `afterCreatedAt{i}` and `afterId{i}` placeholders; `limit` is shared.
 */
const waitingPages = preparedFamily((db, t, size: number) => {
  const arm = (i: number) =>
    db.select().from(
      db
        .select()
        .from(t.messages)
        .where(
          inWorkspace(
            t.messages,
            eq(t.messages.toKind, param(t.messages.toKind, `toKind${i}`)),
            eq(t.messages.toId, param(t.messages.toId, `toId${i}`)),
            waiting(t),
            or(
              gt(t.messages.createdAt, param(t.messages.createdAt, `afterCreatedAt${i}`)),
              and(
                eq(t.messages.createdAt, param(t.messages.createdAt, `afterCreatedAt${i}`)),
                gt(t.messages.id, param(t.messages.id, `afterId${i}`)),
              ),
            ),
          ),
        )
        .orderBy(...DELIVERY_ORDER(t))
        .limit(sql.placeholder('limit'))
        .as(`page${i}`),
    )
  let union = arm(0).$dynamic()
  for (let i = 1; i < size; i++) union = union.unionAll(arm(i)).$dynamic()
  return union.prepare()
})

/**
 * WHICH OF `size` TARGETS HAVE A WAITING ROW, IN ONE STATEMENT [POD-6219, POD-7917].
 *
 * The targets are a VALUES list (`toKind{i}`, `toId{i}` placeholders) and each
 * is kept when a `stored` row EXISTS for it: one covering
 * `idx_messages_recipient_delivery` seek per target, with no subquery per
 * target. Measured on the bench template (polaris, 2026-10-17): 5 µs for 2
 * targets and 13 µs for 16, where a UNION ALL of LIMIT 1 subqueries took 35 µs
 * for 2 and a page read ({@link waitingPages}) 72 µs for 1, empty. Postgres
 * names VALUES columns `column1`, `column2` as SQLite does.
 *
 * Only `stored`: a row on its way is never pushed again, so a target that holds
 * only such rows needs no delivery job.
 */
const waitingTargetsAmong = preparedFamily((db, t, size: number) => {
  const rows = sql.join(
    Array.from(
      { length: size },
      (_, i) => sql`(${sql.placeholder(`toKind${i}`)}, ${sql.placeholder(`toId${i}`)})`,
    ),
    sql`, `,
  )
  const toKind = sql<string>`"target"."column1"`
  const toId = sql<string>`"target"."column2"`
  return db
    .select({ toKind, toId })
    .from(sql`(values ${rows}) as "target"`)
    .where(
      exists(
        db
          .select({ one: sql`1` })
          .from(t.messages)
          .where(
            inWorkspace(
              t.messages,
              eq(t.messages.toKind, toKind),
              eq(t.messages.toId, toId),
              waiting(t),
            ),
          ),
      ),
    )
    .prepare()
})

/**
 * WHETHER ANY ROW WAITS FOR A SESSION, AND FOR AN ISSUE: ONE STATEMENT (POD-7917).
 *
 * The gate of a local-refresh pass: with no waiting row it reads nothing more.
 * Each EXISTS walks `idx_messages_delivery_order` over the `stored` rows only (a
 * transient set: a row leaves it when it is handed on, expires or ends) and
 * stops at the first one addressed to that kind.
 */
const waitingAddressKinds = prepared((db, t) => {
  // The first waiting row of each address kind in delivery order: the (workspace, stored) range
  // of idx_messages_delivery_order, in its own order, stops at the first row of the kind. Named
  // on SQLite, where the recipient index also leads with the address kind and would walk every
  // message ever sent to that kind; Postgres takes the same index for the order. Each column has
  // its own name: unnamed, both are the same, and a driver that returns rows by column name
  // answers one for both.
  const firstTo = (kind: 'session' | 'issue') => {
    const kindMatches =
      kind === 'session'
        ? sql`${t.messages.toKind} = 'session'`
        : sql`${t.messages.toKind} = 'issue'`
    return (
      db
        .select({ one: sql`1` })
        .from(throughIndex(db, t.messages, 'idx_messages_delivery_order'))
        .where(inWorkspace(t.messages, waiting(t), kindMatches))
        // By time alone: the index's own order on both engines (Postgres sorts `id` in another
        // collation than the index's), and which of two rows of one instant comes first does not
        // matter to whether one waits.
        .orderBy(asc(t.messages.createdAt))
        .limit(1)
    )
  }
  return db
    .select({
      session: sql<number | null>`(${firstTo('session')})`.as('session_waits'),
      issue: sql<number | null>`(${firstTo('issue')})`.as('issue_waits'),
    })
    .from(sql`(select 1) as "one"`)
    .prepare()
})

/**
 * ONE PAGE OF WAITING ROWS IN DELIVERY ORDER, ADDRESSES ONLY (POD-7917): the
 * walk that schedules the delivery job of every target with a waiting row.
 * `idx_messages_delivery_order` reads the `stored` rows only, from the cursor;
 * each row's address is read by its key. Keyed by whether a cursor is given.
 */
const waitingAddressPage = preparedFamily((db, t, from: 'start' | 'after') => {
  const where: SQL[] = [waiting(t), toATarget(t), isNotNull(t.messages.toId)]
  if (from === 'after') where.push(afterCursor(t))
  return db
    .select({
      toKind: t.messages.toKind,
      toId: t.messages.toId,
      createdAt: t.messages.createdAt,
      id: t.messages.id,
    })
    .from(t.messages)
    .where(inWorkspace(t.messages, ...where))
    .orderBy(...DELIVERY_ORDER(t))
    .limit(sql.placeholder('limit'))
    .prepare()
})

const latestPendingOperator = prepared((db, t) =>
  db
    .select()
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        eq(t.messages.toKind, 'session'),
        eq(t.messages.toId, param(t.messages.toId, 'sessionId')),
        eq(t.messages.fromKind, 'operator'),
        pending(t),
      ),
    )
    // Match the recipient history's total order on both engines. Message ids
    // break a same-tick tie deterministically, independent of insertion order.
    .orderBy(desc(t.messages.createdAt), desc(t.messages.id))
    .limit(1)
    .prepare(),
)

/** The newest message handed to one session, through `idx_messages_delivered_to_time`. */
const newestHandedTo = prepared((db, t) =>
  db
    .select()
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'sessionId')),
      ),
    )
    .orderBy(desc(t.messages.createdAt), desc(t.messages.id))
    .limit(1)
    .prepare(),
)

/**
 * "The `sessionId` placeholder has a receipt for this row", the subquery of
 * {@link pendingForSession}. A builder, not a statement: built once per store
 * and rendered into the statements that embed it.
 */
const readBySession = prepared((db, t) =>
  db
    .select({ one: sql`1` })
    .from(t.messageReads)
    .where(
      and(
        sameWorkspace(t.messageReads, t.messages),
        eq(t.messageReads.messageId, t.messages.id),
        eq(t.messageReads.sessionId, param(t.messageReads.sessionId, 'sessionId')),
      ),
    ),
)

/**
 * "The `sessionId` placeholder subscribed to this issue's mail", the
 * subscription POD-6296 delivers another person's task mail by (its own
 * enabled `issue.mail` row sourced on the `issueId` placeholder). A builder,
 * like {@link readBySession}.
 */
const subscribedToIssueMail = prepared((db, t) =>
  db
    .select({ one: sql`1` })
    .from(t.subscriptions)
    .where(
      inWorkspace(
        t.subscriptions,
        eq(t.subscriptions.subscriberId, param(t.subscriptions.subscriberId, 'sessionId')),
        eq(t.subscriptions.sourceKind, 'issue'),
        eq(t.subscriptions.event, 'issue.mail'),
        eq(t.subscriptions.subscriberKind, 'session'),
        eq(t.subscriptions.sourceRef, param(t.subscriptions.sourceRef, 'issueId')),
        eq(t.subscriptions.enabled, true),
      ),
    ),
)

/**
 * Pending-for-ONE-READER predicate, over the `issueId` and `sessionId`
 * placeholders. A row still nags the session when it is non-terminal, the
 * session did not send it, and the session has no receipt or durable delivery
 * stamp for it. The last clause bounds history: a session is only responsible
 * for mail that arrived while it existed — EXCEPT a still-pending row, which
 * nobody has consumed, so it is exactly the held handoff a newly-arrived
 * session must be told about. A session row that is gone (tests, pre-substrate
 * ids) falls back to the message's own timestamp, i.e. counts.
 *
 * ONLY MAIL THE READER WOULD BE HANDED (POD-6368, POD-6296's rule): another
 * person's task mail is published on the task, not addressed to this reader,
 * so it is not on its pointer. A row counts when no human is behind it (system
 * mail, older rows), when the session's own human sent it, when it was handed
 * to this session, or when the session subscribed to the task's mail. A
 * session row that is gone falls back to the sender, i.e. counts.
 */
function pendingForSession(db: StoreDrizzle, t: StoreTables, handedToSession: boolean): SQL {
  return and(
    eq(t.messages.toKind, 'issue'),
    eq(t.messages.toId, param(t.messages.toId, 'issueId')),
    inArray(t.messages.deliveryStatus, [...MESSAGE_PENDING, 'confirmed']),
    or(
      isNull(t.messages.fromSession),
      ne(t.messages.fromSession, param(t.messages.fromSession, 'sessionId')),
    ),
    notExists(readBySession(db)),
    or(
      pending(t),
      isNull(t.messages.deliveredTo),
      ne(t.messages.deliveredTo, param(t.messages.deliveredTo, 'sessionId')),
    ),
    notOnItsWay(t, handedToSession),
    or(
      isNull(t.messages.onBehalfOf),
      eq(
        t.messages.onBehalfOf,
        sql`COALESCE((SELECT ${t.sessions.ownerUserId} FROM ${t.sessions} WHERE ${t.sessions.workspaceId} = ${WORKSPACE} AND ${t.sessions.id} = ${sql.placeholder('sessionId')}), ${sql.identifier('messages')}.${sql.identifier('on_behalf_of')})`,
      ),
      eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'sessionId')),
      exists(subscribedToIssueMail(db)),
    ),
    or(
      pending(t),
      gte(
        t.messages.createdAt,
        sql`COALESCE((SELECT ${t.sessions.createdAt} FROM ${t.sessions} WHERE ${t.sessions.workspaceId} = ${WORKSPACE} AND ${t.sessions.id} = ${sql.placeholder('sessionId')}), ${sql.identifier('messages')}.${sql.identifier('created_at')})`,
      ),
    ),
  ) as SQL
}

/** A pending slice by principal shape, or one reader's slice of an issue (`session`). */
// `session-blank` is a reader whose session id is the empty string: the fluent
// form dropped its "handed to another session" clause for a falsy id, so that
// call keeps its own statement.
type PendingSlice = AddressShape | 'session' | 'session-blank'

const isSessionSlice = (slice: PendingSlice): slice is 'session' | 'session-blank' =>
  slice === 'session' || slice === 'session-blank'

const sessionSlice = (sessionId: SessionId): 'session' | 'session-blank' =>
  sessionId ? 'session' : 'session-blank'

/**
 * Senders in order, with NULL first as SQLite sorts it ascending; written out
 * because Postgres puts NULL last.
 */
const SENDER_ORDER = (t: StoreTables) =>
  [
    asc(t.messages.fromKind),
    sql`${t.messages.fromIssue} ASC NULLS FIRST`,
    sql`${t.messages.fromSession} ASC NULLS FIRST`,
  ] as const

/** Count and group one queued slice in one statement for the inbox nag. */
const pendingSummaryOf = preparedFamily((db, t, slice: PendingSlice) =>
  db
    .select({
      fromKind: t.messages.fromKind,
      fromIssue: t.messages.fromIssue,
      fromSession: t.messages.fromSession,
      n: count(),
    })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        isSessionSlice(slice)
          ? pendingForSession(db, t, slice === 'session')
          : and(...addressedTo(t, slice), pending(t), notOnItsWay(t, false)),
      ),
    )
    .groupBy(t.messages.fromKind, t.messages.fromIssue, t.messages.fromSession)
    .orderBy(...SENDER_ORDER(t))
    .prepare(),
)

/** The DISTINCT sender projection both queued-sender readers share. */
const pendingSendersOf = preparedFamily((db, t, slice: PendingSlice) =>
  db
    .selectDistinct({
      fromKind: t.messages.fromKind,
      fromIssue: t.messages.fromIssue,
      fromSession: t.messages.fromSession,
    })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        isSessionSlice(slice)
          ? pendingForSession(db, t, slice === 'session')
          : and(...addressedTo(t, slice), pending(t)),
      ),
    )
    .orderBy(...SENDER_ORDER(t))
    .prepare(),
)

const pendingCountOf = preparedFamily((db, t, slice: PendingSlice) =>
  db
    .select({ n: count() })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        isSessionSlice(slice)
          ? pendingForSession(db, t, slice === 'session')
          : and(...addressedTo(t, slice), pending(t)),
      ),
    )
    .prepare(),
)

const insertRead = prepared((db, t) =>
  db
    .insert(t.messageReads)
    .values({
      workspaceId: WORKSPACE,
      messageId: sql.placeholder('messageId'),
      sessionId: sql.placeholder('sessionId'),
      readAt: sql.placeholder('readAt'),
    })
    // DO NOTHING, never DO UPDATE: the FIRST sighting is the one that happened.
    .onConflictDoNothing({
      target: [t.messageReads.workspaceId, t.messageReads.messageId, t.messageReads.sessionId],
    })
    .prepare(),
)

const existingIdsAmong = preparedFamily((db, t, size: number) =>
  db
    .select({ id: t.messages.id })
    .from(t.messages)
    .where(inWorkspace(t.messages, inListOf(t.messages.id, size, 'ids')))
    .prepare(),
)

const receiptsAmong = preparedFamily((db, t, size: number) =>
  db
    .select({ messageId: t.messageReads.messageId })
    .from(t.messageReads)
    .where(
      inWorkspace(
        t.messageReads,
        eq(t.messageReads.sessionId, param(t.messageReads.sessionId, 'sessionId')),
        inListOf(t.messageReads.messageId, size, 'ids'),
      ),
    )
    .prepare(),
)

const sentAmong = preparedFamily((db, t, size: number) =>
  db
    .select({ id: t.messages.id })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        eq(t.messages.fromSession, param(t.messages.fromSession, 'sessionId')),
        inListOf(t.messages.id, size, 'ids'),
      ),
    )
    .prepare(),
)

const communicatedSince = preparedFamily((db, t, shape: AddressShape) =>
  db
    .select({ hit: sql<number>`1` })
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        eq(t.messages.fromIssue, param(t.messages.fromIssue, 'fromIssue')),
        gte(t.messages.createdAt, param(t.messages.createdAt, 'sinceIso')),
        ...addressedTo(t, shape),
      ),
    )
    .limit(1)
    .prepare(),
)

/**
 * THE GUARD {@link moveStatus} ANDs INTO A MOVE, built where the move is
 * prepared [POD-6147]. `moveStatus` builds this same expression on every call
 * and hands it to `write`; a statement prepared once cannot take it there, so
 * the definition builds it from the same machine. Keep the two identical.
 */
/** One move's statement: the status it writes, the stamps that travel with it,
 *  and the conditions that narrow the row past its id and the guard. */
interface MoveSpec {
  readonly to: MessageDeliveryStatus
  readonly set?: (t: StoreTables) => MoveSet
  readonly where?: (t: StoreTables) => readonly SQL[]
}

/** Unaimed, or aimed at the `deliveredTo` placeholder's session. */
const unaimedOrAimedAt = (t: StoreTables): SQL =>
  or(
    isNull(t.messages.deliveredTo),
    eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'deliveredTo')),
  ) as SQL

/** Every move this repository makes, one prepared statement each. */
const MOVES = {
  dispatched: {
    to: 'dispatched',
    set: () => ({ injectedAt: sql.placeholder('at'), deliveredTo: sql.placeholder('deliveredTo') }),
    // The retract's ledger write can commit before its queue follow-up runs.
    // It must win a concurrent first hand-off while the server still owns input.
    where: (t: StoreTables) => [isNull(t.messages.retractRequestedAt)],
  },
  typed: {
    to: 'typed',
    set: (t: StoreTables) => ({
      deliveredTo: sql.placeholder('deliveredTo'),
      injectedAt: sql`COALESCE(${t.messages.injectedAt}, ${sql.placeholder('at')})`,
    }),
    where: (t: StoreTables) => [unaimedOrAimedAt(t)],
  },
  accepted: {
    to: 'accepted',
    set: (t: StoreTables) => ({
      deliveredTo: sql.placeholder('deliveredTo'),
      deliveryHeld: sql.placeholder('held'),
      injectedAt: sql`COALESCE(${t.messages.injectedAt}, ${sql.placeholder('at')})`,
    }),
    where: (t: StoreTables) => [unaimedOrAimedAt(t)],
  },
  unknown: {
    to: 'unknown',
    where: (t: StoreTables) => [
      eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'deliveredTo')),
      or(isNull(t.messages.deliveryHeld), ne(t.messages.deliveryHeld, 'durable')) as SQL,
    ],
  },
  abandoned: {
    to: 'failed',
    set: (t: StoreTables) => ({
      deadLetteredAt: sql.placeholder('at'),
      deliveryDeferredAt: sql.placeholder('at'),
      deliveryDeferredReason: sql.placeholder('reason'),
      deliveredTo: sql`COALESCE(${t.messages.deliveredTo}, ${sql.placeholder('deliveredTo')})`,
    }),
  },
  delivered: {
    to: 'confirmed',
    set: () => ({
      deliveredAt: sql.placeholder('deliveredAt'),
      deliveredTo: sql.placeholder('deliveredTo'),
    }),
  },
  cancelled: { to: 'cancelled' },
  cancelledFrom: {
    to: 'cancelled',
    where: (t: StoreTables) => [
      eq(t.messages.deliveryStatus, param(t.messages.deliveryStatus, 'onlyFrom')),
    ],
  },
  typing: { to: 'typing' },
  pulledByReader: {
    to: 'confirmed',
    set: (t: StoreTables) => ({
      deliveredAt: sql.placeholder('deliveredAt'),
      deliveredTo: sql`COALESCE(${t.messages.deliveredTo}, ${sql.placeholder('reader')})`,
    }),
    where: (t: StoreTables) => [
      or(
        isNull(t.messages.deliveredTo),
        eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'brandedReader')),
      ) as SQL,
    ],
  },
  pulledUnnamed: {
    to: 'confirmed',
    set: (t: StoreTables) => ({
      deliveredAt: sql.placeholder('deliveredAt'),
      deliveredTo: sql`COALESCE(${t.messages.deliveredTo}, ${sql.placeholder('reader')})`,
    }),
    where: (t: StoreTables) => [isNull(t.messages.deliveredTo)],
  },
  read: {
    to: 'confirmed',
    set: (t: StoreTables) => ({
      readAt: sql.placeholder('readAt'),
      deliveredTo: sql`COALESCE(${t.messages.deliveredTo}, ${sql.placeholder('deliveredTo')})`,
    }),
  },
  deadLetter: {
    to: 'failed',
    set: () => ({ deadLetteredAt: sql.placeholder('at') }),
  },
  deadLetterWithCause: {
    to: 'failed',
    set: () => ({
      deadLetteredAt: sql.placeholder('at'),
      deliveryDeferredAt: sql.placeholder('at'),
      deliveryDeferredReason: sql.placeholder('cause'),
    }),
  },
  expired: {
    to: 'expired',
    where: (t: StoreTables) => [
      eq(t.messages.createdAt, param(t.messages.createdAt, 'createdAt')),
      eq(t.messages.lifecycle, param(t.messages.lifecycle, 'lifecycle')),
      eq(t.messages.expiresAt, param(t.messages.expiresAt, 'expiresAt')),
    ],
  },
  expiredWithoutExpiry: {
    to: 'expired',
    where: (t: StoreTables) => [
      eq(t.messages.createdAt, param(t.messages.createdAt, 'createdAt')),
      eq(t.messages.lifecycle, param(t.messages.lifecycle, 'lifecycle')),
      // `IS`, NOT `=`: see {@link MessagesRepository.expireObserved}.
      isNull(t.messages.expiresAt),
    ],
  },
} as const satisfies Record<string, MoveSpec>

type MoveVariant = keyof typeof MOVES

/** A prepared status write: the moved rows come back, as `CommittedRows.write` needs. */
interface MoveWrite {
  all(values: Record<string, unknown>): Promise<(typeof messagesTable.$inferSelect)[]>
}

const statusOf = prepared((db, t) =>
  db
    .select({ status: t.messages.deliveryStatus })
    .from(t.messages)
    .where(inWorkspace(t.messages, eq(t.messages.id, param(t.messages.id, 'id'))))
    .prepare(),
)

const nameTranscriptItemOnce = prepared((db, t) =>
  captureWrite(
    db
      .update(t.messages)
      .set({
        transcriptItemId: sql.placeholder('transcriptItemId'),
        transcriptItemCursor: sql.placeholder('transcriptItemCursor'),
      })
      .where(
        inWorkspace(
          t.messages,
          eq(t.messages.id, param(t.messages.id, 'id')),
          isNull(t.messages.transcriptItemId),
          or(
            isNull(t.messages.deliveredTo),
            eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'deliveredTo')),
          ),
          notInArray(t.messages.deliveryStatus, ['failed', 'cancelled', 'expired']),
        ),
      )
      .returning(),
  ).prepare(),
)

const harnessRefOf = prepared((db, t) =>
  db
    .select({ harnessRefJson: t.messages.harnessRefJson })
    .from(t.messages)
    .where(inWorkspace(t.messages, eq(t.messages.id, param(t.messages.id, 'id'))))
    .prepare(),
)

/** Compare-and-set on the stored text; keyed by whether there is any (`null`).
 *  The JSON column is compared as text, which Postgres's `json` needs. */
const swapHarnessRef = preparedFamily((db, t, stored: 'null' | 'text') =>
  captureWrite(
    db
      .update(t.messages)
      .set({ harnessRefJson: sql.placeholder('harnessRefJson') })
      .where(
        inWorkspace(
          t.messages,
          eq(t.messages.id, param(t.messages.id, 'id')),
          stored === 'null'
            ? isNull(t.messages.harnessRefJson)
            : sql`CAST(${t.messages.harnessRefJson} AS TEXT) = ${sql.placeholder('stored')}`,
          or(
            isNull(t.messages.deliveredTo),
            eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'deliveredTo')),
          ),
          notInArray(t.messages.deliveryStatus, ['cancelled', 'expired']),
        ),
      )
      .returning(),
  ).prepare(),
)

const stampContext = prepared((db, t) =>
  captureWrite(
    db
      .update(t.messages)
      .set({
        context: sql.placeholder('context'),
        contextAt: sql.placeholder('at'),
        focusJson: null,
      })
      .where(
        inWorkspace(
          t.messages,
          eq(t.messages.id, param(t.messages.id, 'id')),
          isNull(t.messages.contextAt),
        ),
      )
      .returning(),
  ).prepare(),
)

const stampRetractRequest = prepared((db, t) =>
  captureWrite(
    db
      .update(t.messages)
      .set({
        retractRequestedAt: sql`COALESCE(${t.messages.retractRequestedAt}, ${sql.placeholder('at')})`,
      })
      .where(inWorkspace(t.messages, eq(t.messages.id, param(t.messages.id, 'id')), pending(t)))
      .returning(),
  ).prepare(),
)

const stampFirstRead = prepared((db, t) =>
  captureWrite(
    db
      .update(t.messages)
      .set({ readAt: sql.placeholder('readAt') })
      .where(
        inWorkspace(
          t.messages,
          eq(t.messages.id, param(t.messages.id, 'id')),
          isNull(t.messages.readAt),
        ),
      )
      .returning(),
  ).prepare(),
)

/**
 * Keyed by the session list's prepared size (0: no sessions) and whether an
 * ended issue is named (`|issue`). The sessions fill `sessions0`, `sessions1`,
 * ... in both IN lists.
 */
const openBoundTo = preparedFamily((db, t, key: `${number}${'' | '|issue'}`) => {
  const [sizeText, ended] = key.split('|')
  const size = Number(sizeText)
  const bound = [
    ...(size === 0
      ? []
      : [
          and(eq(t.messages.toKind, 'session'), inListOf(t.messages.toId, size, 'sessions')),
          and(
            inListOf(t.messages.deliveredTo, size, 'sessions'),
            inArray(t.messages.deliveryStatus, [...HANDED_ON]),
          ),
        ]),
    ...(ended === undefined
      ? []
      : [
          and(
            eq(t.messages.toKind, 'issue'),
            eq(t.messages.toId, param(t.messages.toId, 'endedIssueId')),
          ),
        ]),
  ]
  return db
    .select()
    .from(t.messages)
    .where(inWorkspace(t.messages, pending(t), or(...bound)))
    .orderBy(...DELIVERY_ORDER(t))
    .prepare()
})

const dismissNoticeOnce = prepared((db, t) =>
  captureWrite(
    db
      .update(t.messages)
      .set({ noticeDismissedAt: sql.placeholder('at') })
      .where(
        inWorkspace(
          t.messages,
          eq(t.messages.id, param(t.messages.id, 'id')),
          isNull(t.messages.noticeDismissedAt),
          inArray(t.messages.deliveryStatus, ['failed', 'expired', 'unknown']),
        ),
      )
      .returning(),
  ).prepare(),
)

/**
 * Every column of `messages` by its bare name, decoded as the column decodes:
 * what `select()` returns, for a FROM drizzle cannot express. Drizzle refuses a
 * table's own columns over a raw FROM, so each is a fragment mapped with its
 * column.
 */
const MESSAGE_COLUMNS = (t: StoreTables) =>
  Object.fromEntries(
    Object.entries(getColumns(t.messages)).map(([key, column]) => [
      key,
      sql`${sql.identifier(column.name)}`.mapWith(column),
    ]),
  ) as { [K in keyof MessageSelect]: SQL<MessageSelect[K]> }

/**
 * The chat feed's boot read, through the partial index idx_messages_open_chat
 * [POD-6173]. Two things kept it off that index. SQLite uses a partial index
 * only when the query states its WHERE terms with the same LITERALS, and
 * `eq(column, 'operator')` binds a parameter, a value the planner cannot see:
 * so the terms are written as the schema writes the index. And even then the
 * planner costs a walk of a partial index as a walk of the whole table, so it
 * seeks `to_kind = 'session'` instead, a large share of every message: so the
 * index is named with INDEXED BY, which also makes SQLite refuse to prepare the
 * statement if the query and the index ever stop matching. Ordered as the
 * index is, by `created_at` then rowid, so the walk needs no sort; the feed
 * keys the rows by id, so the order of rows tied on `created_at` does not
 * matter there. The query-plan audit asserts this plan.
 *
 * Postgres has no INDEXED BY and no rowid: it reads the same partial index from
 * the same literal terms, and the tie falls to the primary key.
 */
const openChat = prepared((db, t) => {
  const pg = dialectOf(db) === 'pg'
  return db
    .select(MESSAGE_COLUMNS(t))
    .from(pg ? t.messages : sql`${t.messages} INDEXED BY idx_messages_open_chat`)
    .where(
      inWorkspace(
        t.messages,
        sql`${t.messages.fromKind} = 'operator' AND ${t.messages.toKind} = 'session' AND ${t.messages.noticeDismissedAt} IS NULL AND ${t.messages.deliveryStatus} NOT IN ('confirmed', 'cancelled')`,
      ),
    )
    .orderBy(asc(t.messages.createdAt), pg ? asc(t.messages.id) : asc(sql`rowid`))
    .limit(sql.placeholder('limit'))
    .prepare()
})

/**
 * THE CONFIRMED HALF OF THE CHAT FEED'S WINDOW, AS A QUERY (POD-6763, design
 * POD-6253 §1): every live session's newest `perSession` confirmed operator
 * messages. A live session is not exited, not archived and not deleted
 * (`isLiveConversation` in `modules/message-feed`). The live ones are found
 * first (a read of `sessions`), then each one's messages through the
 * recipient index; the rank is a window function, which Postgres has too.
 * The start-up truth of the window; a write reads only the sessions it
 * touched ({@link confirmedChatTail}).
 */
/** `archived`'s false: the integer 0 on SQLite, the boolean on Postgres. */
const notArchived = (db: StoreDrizzle): SQL => (dialectOf(db) === 'pg' ? sql`false` : sql`0`)

const confirmedChatWindow = prepared((db, t) =>
  db
    .select(MESSAGE_COLUMNS(t))
    .from(
      sql`(SELECT m.*, row_number() OVER (PARTITION BY m.to_id ORDER BY m.created_at DESC, m.id DESC) AS window_rank
        FROM ${t.messages} m
        WHERE m.workspace_id = ${WORKSPACE} AND m.from_kind = 'operator' AND m.to_kind = 'session' AND m.delivery_status = 'confirmed'
          AND m.to_id IN (SELECT s.id FROM ${t.sessions} s
            WHERE s.workspace_id = ${WORKSPACE} AND s.status <> 'exited' AND s.archived = ${notArchived(db)} AND s.deleted_at IS NULL)) ranked`,
    )
    .where(sql`window_rank <= ${sql.placeholder('perSession')}`)
    .orderBy(asc(sql`created_at`), asc(sql`id`))
    .prepare(),
)

/** Most sessions one {@link confirmedChatTail} statement reads: one arm each,
 *  under SQLite's limit of 500 terms in one compound SELECT. */
const CHAT_TAIL_MAX_SESSIONS = 256

/**
 * THE CONFIRMED TAIL OF EACH NAMED SESSION, IN ONE STATEMENT (POD-6766): each
 * session's newest `perSession` confirmed operator messages, newest first.
 * The chat feed's window is a session's newest `CONFIRMED_PER_SESSION`
 * (`modules/message-feed`) of these while the session is a live conversation; the publisher reads it
 * inside each write, so it must not grow with a session's history. One arm
 * per session, each walking `idx_messages_recipient_time` newest first and
 * stopping at its LIMIT, joined by `UNION ALL` (the LIMIT sits in a subquery,
 * as in {@link waitingPages}). Keyed `live|<size>` (only sessions that are
 * live conversations: not exited, archived or deleted) or `any|<size>`.
 */
const confirmedChatTail = preparedFamily((db, t, key: string) => {
  const [liveness, sizeText] = key.split('|')
  const size = Number(sizeText)
  const arm = (i: number) => {
    const where: SQL[] = [
      eq(t.messages.toKind, 'session'),
      eq(t.messages.toId, param(t.messages.toId, `ids${i}`)),
      eq(t.messages.fromKind, 'operator'),
      eq(t.messages.deliveryStatus, 'confirmed'),
    ]
    if (liveness === 'live') {
      where.push(
        exists(
          db
            .select({ one: sql`1` })
            .from(t.sessions)
            .where(
              inWorkspace(
                t.sessions,
                eq(t.sessions.id, param(t.sessions.id, `ids${i}`)),
                ne(t.sessions.status, 'exited'),
                eq(t.sessions.archived, false),
                isNull(t.sessions.deletedAt),
              ),
            ),
        ),
      )
    }
    return db.select().from(
      db
        .select()
        .from(t.messages)
        .where(inWorkspace(t.messages, ...where))
        .orderBy(desc(t.messages.createdAt), desc(t.messages.id))
        .limit(sql.placeholder('perSession'))
        .as(`tail${i}`),
    )
  }
  let union = arm(0).$dynamic()
  for (let i = 1; i < size; i++) union = union.unionAll(arm(i)).$dynamic()
  return union.prepare()
})

const upsertWakeCooldown = prepared((db, t) =>
  db
    .insert(t.messageWakeCooldowns)
    .values({
      workspaceId: WORKSPACE,
      key: sql.placeholder('key'),
      attemptedAt: sql.placeholder('attemptedAt'),
    })
    .onConflictDoUpdate({
      target: [t.messageWakeCooldowns.workspaceId, t.messageWakeCooldowns.key],
      set: { attemptedAt: sql.placeholder('attemptedAt') },
    })
    .prepare(),
)

const wakeCooldownOf = prepared((db, t) =>
  db
    .select({ attemptedAt: t.messageWakeCooldowns.attemptedAt })
    .from(t.messageWakeCooldowns)
    .where(
      inWorkspace(
        t.messageWakeCooldowns,
        eq(t.messageWakeCooldowns.key, param(t.messageWakeCooldowns.key, 'key')),
      ),
    )
    .prepare(),
)

/** Keyed by the IN list's prepared size ({@link inListSize}); the keys are `keys0`, `keys1`, ... */
const wakeCooldownsOf = preparedFamily((db, t, size: number) =>
  db
    .select({ key: t.messageWakeCooldowns.key, attemptedAt: t.messageWakeCooldowns.attemptedAt })
    .from(t.messageWakeCooldowns)
    .where(inWorkspace(t.messageWakeCooldowns, inListOf(t.messageWakeCooldowns.key, size, 'keys')))
    .prepare(),
)

// ---- the message system's saved marks (POD-7911, design POD-7834 D1) ----------------------
// Each is ONE guarded statement that returns a row only to the caller whose write landed, the
// model being the notification-facts claim (`notification-facts.ts`). None of these tables is
// read by a record, so none is a capture form and none appends a change.

/**
 * THE WAKE COOLDOWN, CLAIMED (design D7): a key never woken is inserted; a key woken at or
 * before `cutoff` takes the new time; a key woken after it is left alone and returns nothing.
 */
const claimWakeCooldownRow = prepared((db, t) =>
  db
    .insert(t.messageWakeCooldowns)
    .values({
      workspaceId: WORKSPACE,
      key: sql.placeholder('key'),
      attemptedAt: sql.placeholder('attemptedAt'),
    })
    .onConflictDoUpdate({
      target: [t.messageWakeCooldowns.workspaceId, t.messageWakeCooldowns.key],
      set: { attemptedAt: sql`excluded.attempted_at` },
      // The guard is part of the one write statement, so concurrent wakes cannot both win.
      setWhere: lte(
        t.messageWakeCooldowns.attemptedAt,
        param(t.messageWakeCooldowns.attemptedAt, 'cutoff'),
      ),
    })
    .returning({ key: t.messageWakeCooldowns.key })
    .prepare(),
)

/**
 * ONE UNIT OF THE SPAWN BUDGET (design D8): the day's first unit inserts count 1; a later one
 * adds 1 only while the count is under the limit. Returns the new count, or nothing when the
 * day's budget is spent.
 */
const takeSpawnUnit = prepared((db, t) =>
  db
    .insert(t.messageSpawnBudgets)
    .values({
      workspaceId: WORKSPACE,
      issueKey: sql.placeholder('issueKey'),
      day: sql.placeholder('day'),
      count: 1,
    })
    .onConflictDoUpdate({
      target: [
        t.messageSpawnBudgets.workspaceId,
        t.messageSpawnBudgets.issueKey,
        t.messageSpawnBudgets.day,
      ],
      set: { count: sql`${t.messageSpawnBudgets.count} + 1` },
      setWhere: lt(t.messageSpawnBudgets.count, param(t.messageSpawnBudgets.count, 'limit')),
    })
    .returning({ count: t.messageSpawnBudgets.count })
    .prepare(),
)

/** A key's budget rows of days before `day`: spent, never read again. */
const deleteEarlierSpawnDays = prepared((db, t) =>
  db
    .delete(t.messageSpawnBudgets)
    .where(
      inWorkspace(
        t.messageSpawnBudgets,
        eq(t.messageSpawnBudgets.issueKey, param(t.messageSpawnBudgets.issueKey, 'issueKey')),
        lt(t.messageSpawnBudgets.day, param(t.messageSpawnBudgets.day, 'day')),
      ),
    )
    .prepare(),
)

const sessionHopIs = (t: StoreTables) =>
  eq(t.sessionMessageHops.sessionId, param(t.sessionMessageHops.sessionId, 'sessionId'))

/** The hop of the message that started a session's current turn (design D6). */
const upsertTurnHop = prepared((db, t) =>
  db
    .insert(t.sessionMessageHops)
    .values({
      workspaceId: WORKSPACE,
      sessionId: sql.placeholder('sessionId'),
      hop: sql.placeholder('hop'),
      setAt: sql.placeholder('setAt'),
    })
    .onConflictDoUpdate({
      target: [t.sessionMessageHops.workspaceId, t.sessionMessageHops.sessionId],
      set: { hop: sql`excluded.hop`, setAt: sql`excluded.set_at` },
    })
    .prepare(),
)

const turnHopOfSession = prepared((db, t) =>
  db
    .select({ hop: t.sessionMessageHops.hop })
    .from(t.sessionMessageHops)
    .where(inWorkspace(t.sessionMessageHops, sessionHopIs(t)))
    .prepare(),
)

const deleteTurnHop = prepared((db, t) =>
  db
    .delete(t.sessionMessageHops)
    .where(inWorkspace(t.sessionMessageHops, sessionHopIs(t)))
    .prepare(),
)

/**
 * Pending rows handed to the `sessionId` placeholder, a keyset page in delivery
 * order, read through `idx_messages_delivered_to_time` [POD-6174]. The unary
 * `+` keeps the status IN list out of index selection, as in
 * {@link confirmedInto}: the session's own rows are the walk, never the whole
 * pending queue ({@link statusOutOfIndexChoice}).
 */
const pendingDeliveredToPage = preparedFamily((db, t, from: 'start' | 'after') => {
  const where: SQL[] = [
    eq(t.messages.deliveredTo, param(t.messages.deliveredTo, 'sessionId')),
    sql`${statusOutOfIndexChoice(db, t)} in ${[...MESSAGE_PENDING]}`,
  ]
  if (from === 'after') where.push(afterCursor(t))
  return db
    .select()
    .from(t.messages)
    .where(inWorkspace(t.messages, ...where))
    .orderBy(...DELIVERY_ORDER(t))
    .limit(sql.placeholder('limit'))
    .prepare()
})

/**
 * One delegation's rows in one delivery status, a keyset page in delivery order (POD-9278), read
 * through `idx_messages_delivery_order`: the caller asks only for the statuses of a row on its
 * way to an agent, which few rows of a workspace are in at a time.
 */
const delegationInStatusPage = preparedFamily((db, t, from: 'start' | 'after') => {
  const where: SQL[] = [
    eq(t.messages.deliveryStatus, param(t.messages.deliveryStatus, 'status')),
    eq(t.messages.delegationRef, param(t.messages.delegationRef, 'delegationRef')),
  ]
  if (from === 'after') where.push(afterCursor(t))
  return db
    .select()
    .from(t.messages)
    .where(inWorkspace(t.messages, ...where))
    .orderBy(...DELIVERY_ORDER(t))
    .limit(sql.placeholder('limit'))
    .prepare()
})

const stampAckOnce = prepared((db, t) =>
  captureWrite(
    db
      .update(t.messages)
      .set({ ackedBy: sql.placeholder('ackedBy') })
      .where(
        inWorkspace(
          t.messages,
          eq(t.messages.id, param(t.messages.id, 'id')),
          isNull(t.messages.ackedBy),
        ),
      )
      .returning(),
  ).prepare(),
)

/** The shared "still owes a reply" predicate of the two ack readers, over the
 *  `sessionId` and `now` placeholders. */
const unackedRequest = (db: StoreDrizzle, t: StoreTables): SQL =>
  and(
    confirmedInto(db, t),
    isNull(t.messages.ackedBy),
    eq(t.messages.expectsResponse, true),
    or(isNull(t.messages.expiresAt), gt(t.messages.expiresAt, param(t.messages.expiresAt, 'now'))),
  ) as SQL

const deliveredUnacked = prepared((db, t) =>
  db
    .select()
    .from(t.messages)
    // The agent has it either way — pushed or pulled; both confirm.
    .where(inWorkspace(t.messages, unackedRequest(db, t)))
    .orderBy(...DELIVERY_ORDER(t))
    .prepare(),
)

const settleNotifiable = prepared((db, t) => {
  const notice = alias(t.messages, 'n')
  return db
    .select()
    .from(t.messages)
    .where(
      inWorkspace(
        t.messages,
        unackedRequest(db, t),
        notExists(
          db
            .select({ one: sql`1` })
            .from(notice)
            .where(
              and(
                sameWorkspace(notice, t.messages),
                eq(notice.kind, 'notification'),
                eq(notice.inReplyTo, t.messages.id),
              ),
            ),
        ),
      ),
    )
    .orderBy(...DELIVERY_ORDER(t))
    .prepare()
})

const stampRemindedOnce = prepared((db, t) =>
  captureWrite(
    db
      .update(t.messages)
      .set({ remindedAt: sql.placeholder('at') })
      .where(
        inWorkspace(
          t.messages,
          eq(t.messages.id, param(t.messages.id, 'id')),
          isNull(t.messages.remindedAt),
        ),
      )
      .returning(),
  ).prepare(),
)

export class MessagesRepository {
  readonly committed: CommittedRows<MessageQueueFact>

  /**
   * The capability is WIRING and is named here and nowhere else [spec rule 34].
   * This aggregate opens no span today, but both members are retained so adding
   * one later does not change constructor arity or the composition root.
   */
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  /** The chat feed's capture, run inside every write's transaction [POD-4764]. */
  private feedCapture: MessageFeedCapture | undefined
  private expiryScheduled: ((message: MessageRow) => Promise<void>) | undefined
  private deliveryJobs: MessageDeliveryJobs | undefined

  /** Rows without a device record still owe expiry, in their insert transaction. */
  setExpiryScheduled(schedule: (message: MessageRow) => Promise<void>): void {
    this.expiryScheduled = schedule
  }

  /**
   * THE DELIVERY JOB'S SCHEDULING (POD-7917), installed by the store, which knows
   * the database and the workspace. A new row with a target schedules its
   * target's job in its insert transaction (the safety net behind the send's own
   * attempt), and a trigger names the targets to try through
   * {@link scheduleDelivery}.
   */
  setDeliveryJobs(jobs: MessageDeliveryJobs): void {
    this.deliveryJobs = jobs
  }

  /** Schedule the delivery job of each target, in the caller's transaction when
   *  one is open: one statement, none for no target. */
  async scheduleDelivery(
    targets: readonly MessageDeliveryTarget[],
    due: MessageDeliveryDue,
  ): Promise<void> {
    if (targets.length === 0) return
    if (!this.deliveryJobs) throw new Error('the message store has no delivery job scheduling')
    await this.deliveryJobs.schedule(targets, due)
  }

  constructor(queries: WorkspaceQueries) {
    this.committed = new CommittedRows(queries.createOrJoinTransaction, 'messages')
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  /**
   * INSTALL THE FEED CAPTURE [POD-4764]. Every write below returns the rows it
   * touched, whole, and hands them to `capture` INSIDE the same transaction,
   * so "the row changed" and "the feed says so" commit or roll back together:
   * no status move can reach the table without reaching every device, and no
   * device can see a status the table never held. Composition installs it once;
   * the answer uninstalls it.
   */
  setFeedCapture(capture: MessageFeedCapture): () => void {
    this.feedCapture = capture
    return () => {
      if (this.feedCapture === capture) this.feedCapture = undefined
    }
  }

  /** The one write funnel: the committed-rows publication plus the feed capture. */
  private async write(
    _scope: WriteScope,
    query: () => Promise<MessageSelect[]>,
    operation: 'upsert' | 'delete',
  ): Promise<{ changes: number }> {
    // The change-log commit, when installed, is the write's transaction; the
    // committed-rows publication joins it (POD-6920).
    return await throughChangeLog(
      this.feedCapture,
      async () => await this.committed.write(query, operation),
    )
  }

  /**
   * A GETTER, NOT A FIELD [spec rule 34a]. A field assigned in the constructor
   * freezes `db` to the ROOT instance, and rule 35 routes transactions
   * ambiently — `db` has to resolve the ENCLOSING transaction on every access.
   * B1 changes this one line rather than 39 fields.
   */
  protected get db(): WorkspaceDb {
    return this.scope
  }

  /** Store a new message, ONCE PER ID (POD-4763). Every row starts `stored`:
   *  any later status is a move through {@link MessagesRepository.move}, never
   *  an insert.
   *
   *  The id is the sender's, and a sender that never heard back repeats its
   *  attempt under the same one. So an id that is already stored is not an
   *  error and not a second row: the insert does nothing and this answers
   *  `false`, in the same statement, so two attempts racing each other cannot
   *  both see "absent". The caller reads the stored row to answer the repeat. */
  async addMessage(scope: WriteScope, m: MessageRow): Promise<boolean> {
    if (m.deliveryStatus !== 'stored') {
      throw new Error(`message ${m.id} must be stored before it moves (got ${m.deliveryStatus})`)
    }
    // The operator's reads ask `to_id IS NULL` ({@link addressedTo}).
    if (m.toKind === 'operator' && m.toId !== null) {
      throw new Error(`message ${m.id} to the operator must carry no recipient id (got ${m.toId})`)
    }
    // The handle fills the workspace (POD-6959): a caller never names it.
    const values: Omit<typeof messagesTable.$inferInsert, 'workspaceId'> = {
      id: m.id,
      threadId: m.threadId,
      inReplyTo: m.inReplyTo,
      fromKind: m.fromKind,
      fromSession: m.fromSession,
      fromName: withoutNulOrNull(m.fromName ?? null),
      fromIssue: m.fromIssue,
      actorKind: m.attribution?.actor.kind ?? null,
      actorId:
        m.attribution?.actor.kind === 'user'
          ? m.attribution.actor.id
          : m.attribution?.actor.kind === 'agent'
            ? m.attribution.actor.id
            : m.attribution?.actor.kind === 'system'
              ? m.attribution.actor.job
              : null,
      onBehalfOf: m.attribution?.onBehalfOf ?? null,
      delegationRef: m.delegationRef ?? null,
      toKind: m.toKind,
      toId: m.toId,
      kind: m.kind,
      urgency: m.urgency,
      lifecycle: m.lifecycle,
      body: withoutNul(m.body),
      attachmentsJson: m.attachments?.length ? JSON.stringify(m.attachments) : null,
      expiresAt: m.expiresAt,
      createdAt: m.createdAt,
      deliveryStatus: 'stored',
      deliveredAt: m.deliveredAt,
      deliveredTo: m.deliveredTo,
      ackedBy: m.ackedBy,
      hop: m.hop,
      clampedFrom: m.clampedFrom,
      expectsResponse: m.expectsResponse,
      factKey: m.factKey ?? null,
      factTarget: m.factTarget ?? null,
      focusJson: m.focusJson ?? null,
    }
    const { changes } = await this.write(
      scope,
      async () => {
        // The target's delivery job (POD-7917): its row covers this send when it is due by the
        // safety net's deadline, and then the send schedules nothing (POD-7955's check).
        const target =
          this.deliveryJobs !== undefined && m.toKind !== 'operator' && m.toId
            ? { kind: m.toKind, id: m.toId }
            : undefined
        const inserted = await insertMessage(this.db, shapeOf(values)).all({
          ...values,
          expiryDeadline:
            this.expiryScheduled === undefined ? null : (messageExpiryDeadline(m) ?? null),
          deliveryKey: target === undefined ? null : `${target.kind}:${target.id}`,
          deliveryDelayMs: target === undefined ? null : DELIVERY_SAFETY_NET_DELAY_MS,
        })
        if (inserted[0]?.expiryNeeded) await this.expiryScheduled?.(m)
        if (target !== undefined && inserted[0]?.deliveryNeeded)
          await this.deliveryJobs?.inserted(target)
        return inserted.map(({ expiryNeeded: _, deliveryNeeded: __, ...row }) => row)
      },
      'upsert',
    )
    return changes > 0
  }

  /** Queued identities let apply distinguish mixed queued/delivered predicates
   * without a before-image SELECT. Still one statement, grouped by target. */
  async getMessage(id: string): Promise<MessageRow | null> {
    const r = await messageById(this.db).get({ id })
    return r ? mapMessage(r) : null
  }

  /** Whether this message caused the launch of the session it was handed to. */
  async wasSpawnedFor(messageId: string, sessionId: SessionId): Promise<boolean> {
    return (await spawnForMessage(this.db).get({ messageId, sessionId })) !== undefined
  }

  /** The rows with these ids, in one read; an id with no row is absent. The
   *  caller bounds how many it asks for. */
  async getMessages(ids: readonly string[]): Promise<MessageRow[]> {
    const unique = [...new Set(ids)]
    const rows: MessageRow[] = []
    // A session batch can name many confirmed windows at once. Bound each
    // statement's variables as the other id-set readers do.
    for (let at = 0; at < unique.length; at += 500) {
      const chunk = unique.slice(at, at + 500)
      const size = inListSize(chunk.length)
      rows.push(
        ...(await messagesWithIds(this.db, size).all(inListValues(chunk, size, 'ids'))).map(
          mapMessage,
        ),
      )
    }
    return rows
  }

  /** Saved attachment messages for a bounded transcript window, including
   * sessions whose confirmation records have left the live feed. */
  async getTranscriptAttachmentMessages(
    sessionId: SessionId,
    itemIds: readonly string[],
  ): Promise<MessageRow[]> {
    if (itemIds.length === 0) return []
    const unique = [...new Set(itemIds)]
    const size = inListSize(unique.length)
    return (
      await attachmentMessagesOfItems(this.db, size).all({
        sessionId,
        ...inListValues(unique, size, 'items'),
      })
    ).map(mapMessage)
  }

  /** All messages addressed to a principal, oldest first. */
  async listMessagesFor(to: MessagePrincipalRef, opts?: { limit?: number }): Promise<MessageRow[]> {
    return (
      await messagesAddressedTo(this.db, addressShape(to)).all({
        ...addressValues(to),
        limit: boundedLimit(opts?.limit, 200, 500),
      })
    ).map(mapMessage)
  }

  /** The delivery ledger for one issue or session (#237):
   *  every row the principal SENT or was ADDRESSED (issue box / session box /
   *  delivered-to), newest first — the "what happened to my message" view. */
  async listLedger(q: {
    issueId?: IssueId
    sessionId?: SessionId
    limit?: number
  }): Promise<MessageRow[]> {
    const shape: LedgerShape | undefined = q.issueId
      ? q.sessionId
        ? 'both'
        : 'issue'
      : q.sessionId
        ? 'session'
        : undefined
    if (shape === undefined) return []
    return (
      await ledger(this.db, shape).all({
        issueId: q.issueId,
        sessionId: q.sessionId,
        limit: boundedLimit(q.limit, 200, 500),
      })
    ).map(mapMessage)
  }

  /**
   * The current 1-based position of a queued message for one concrete session.
   * This is deliberately a read-time count, not a stored ordinal: earlier rows
   * leave the queue as soon as they are confirmed, so a receipt's enqueue-time
   * position is not an honest reload-time position.
   *
   * A row waits while it is `stored`: addressed directly to the session, or
   * aimed at it by `delivered_to`. A handed-on row has left this queue.
   * The SQL ordering is the same `(created_at, id)` ordering used by the ledger
   * and its high-water cursors.
   */
  async queuedPositionForSession(
    sessionId: SessionId,
    messageId: string,
  ): Promise<number | undefined> {
    const row = await queuedMessageKey(this.db).get({ sessionId, messageId })
    if (!row?.createdAt || !row.id) return undefined
    const ahead = await queuedAheadOf(this.db).get({
      sessionId,
      createdAt: row.createdAt,
      id: row.id,
    })
    return Number(ahead?.n ?? 0)
  }

  /**
   * Whether each target has a waiting (`stored`) row, in one statement per
   * {@link PENDING_PAGES_MAX_TARGETS} targets [POD-6219, POD-7917]: `result[i]`
   * answers `targets[i]`. A delivery trigger asks it before scheduling, so a
   * target with nothing waiting costs one covering-index seek and no write.
   */
  async waitingTargets(
    targets: readonly { kind: MessageToKind; id: string }[],
  ): Promise<boolean[]> {
    const hits = new Set<string>()
    const keyOf = (kind: string, id: string | null) => `${kind}\u0000${id ?? ''}`
    for (let start = 0; start < targets.length; start += PENDING_PAGES_MAX_TARGETS) {
      const chunk = targets.slice(start, start + PENDING_PAGES_MAX_TARGETS)
      const size = inListSize(chunk.length)
      const values: Record<string, unknown> = {}
      for (let i = 0; i < size; i++) {
        // Padding arms name no recipient, so their index seek finds nothing.
        values[`toKind${i}`] = chunk[i]?.kind ?? ''
        values[`toId${i}`] = chunk[i]?.id ?? ''
      }
      for (const row of await waitingTargetsAmong(this.db, size).all(values))
        hits.add(keyOf(row.toKind, row.toId))
    }
    return targets.map((to) => hits.has(keyOf(to.kind, to.id)))
  }

  /** Whether any row waits for a session, and for an issue: one statement (POD-7917). */
  async waitingAddressKinds(): Promise<{ session: boolean; issue: boolean }> {
    const row = await waitingAddressKinds(this.db).get()
    return { session: Boolean(row?.session), issue: Boolean(row?.issue) }
  }

  /**
   * One keyset page of waiting rows addressed to a session or an issue, in
   * delivery order, as addresses and cursors (POD-7917): the walk over every
   * target that has a waiting row. One statement.
   */
  async waitingAddressPage(opts: {
    after?: MessagePageCursor
    limit: number
  }): Promise<{ toKind: 'session' | 'issue'; toId: string; createdAt: string; id: string }[]> {
    const rows = await waitingAddressPage(this.db, opts.after ? 'after' : 'start').all({
      ...(opts.after ? afterCursorValues(opts.after) : {}),
      limit: boundedLimit(opts.limit, 500, 2000),
    })
    return rows.map((row) => ({
      toKind: row.toKind as 'session' | 'issue',
      toId: row.toId ?? '',
      createdAt: row.createdAt,
      id: row.id,
    }))
  }

  /**
   * SCHEDULE THE DELIVERY JOB OF EVERY TARGET WITH A WAITING ROW, DUE NOW (POD-7917,
   * design POD-7834 D9): the waiting rows in delivery order, a page at a time, and
   * each page's targets not seen on an earlier page in one schedule. At most two
   * statements a page. Answers `false` when `stop` ended the walk before its last
   * page (the caller runs it again), `true` when every page was scheduled.
   */
  async scheduleEveryWaitingTarget(
    opts: { pageSize?: number; stop?: () => boolean } = {},
  ): Promise<boolean> {
    const limit = opts.pageSize ?? WAITING_ADDRESS_PAGE
    const seen = new Set<string>()
    let after: MessagePageCursor | undefined
    for (;;) {
      const page = await this.waitingAddressPage({ ...(after ? { after } : {}), limit })
      const fresh: MessageDeliveryTarget[] = []
      for (const row of page) {
        const key = `${row.toKind}:${row.toId}`
        if (seen.has(key)) continue
        seen.add(key)
        fresh.push({ kind: row.toKind, id: row.toId })
      }
      await this.scheduleDelivery(fresh, { delayMs: 0 })
      const last = page.at(-1)
      if (page.length < limit || !last) return true
      if (opts.stop?.()) return false
      after = { createdAt: last.createdAt, id: last.id }
    }
  }

  /**
   * One bounded keyset page of waiting (`stored`) rows for EACH target, in one statement
   * per {@link PENDING_PAGES_MAX_TARGETS} targets [POD-6174]. `pages[i]` is
   * `targets[i]`'s pending rows after its cursor (from the start without
   * one), oldest first, at most `limit`. The targets must be distinct.
   */
  async waitingForPages(
    targets: readonly { to: { kind: MessageToKind; id: string }; after?: MessagePageCursor }[],
    limit?: number,
  ): Promise<MessageRow[][]> {
    const byTarget = new Map<string, MessageRow[]>()
    const keyOf = (kind: string, id: string | null) => `${kind}\u0000${id ?? ''}`
    for (let start = 0; start < targets.length; start += PENDING_PAGES_MAX_TARGETS) {
      const chunk = targets.slice(start, start + PENDING_PAGES_MAX_TARGETS)
      const size = inListSize(chunk.length)
      const values: Record<string, unknown> = { limit: boundedLimit(limit, 200, 500) }
      for (let i = 0; i < size; i++) {
        // Padding arms name no recipient, so their index seek finds nothing.
        const target = chunk[i]
        const after = target?.after ?? FROM_START
        values[`toKind${i}`] = target?.to.kind ?? ''
        values[`toId${i}`] = target?.to.id ?? ''
        values[`afterCreatedAt${i}`] = after.createdAt
        values[`afterId${i}`] = after.id
      }
      for (const row of await waitingPages(this.db, size).all(values)) {
        const message = mapMessage(row)
        const key = keyOf(message.toKind, message.toId)
        const page = byTarget.get(key)
        if (page) page.push(message)
        else byTarget.set(key, [message])
      }
    }
    // UNION ALL promises no output order across or within arms. Each arm's
    // LIMIT already chose its rows, so ordering one page here reads nothing more.
    return targets.map(({ to }) =>
      (byTarget.get(keyOf(to.kind, to.id)) ?? []).sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      ),
    )
  }

  /** Latest operator chat send still held for one session, by creation time.
   * Sends in the same clock tick are ordered by descending message id. */
  async latestPendingOperatorForSession(sessionId: SessionId): Promise<MessageRow | undefined> {
    const row = await latestPendingOperator(this.db).get({ sessionId })
    return row ? mapMessage(row) : undefined
  }

  /** The newest message handed to one session, whoever sent it and whatever became of it. */
  async newestHandedTo(sessionId: SessionId): Promise<MessageRow | undefined> {
    const row = await newestHandedTo(this.db).get({ sessionId })
    return row ? mapMessage(row) : undefined
  }

  /** Complete queued-sender projection for nag/inbox aggregates. */
  async listPendingSenders(to: MessagePrincipalRef): Promise<PendingMessageSender[]> {
    return await this.distinctSenders(addressShape(to), addressValues(to))
  }

  /** Count and group one queued slice in one statement for the inbox nag. */
  async pendingSummary(to: MessagePrincipalRef): Promise<PendingMessageSummary> {
    return await this.pendingSummaryOf(addressShape(to), addressValues(to))
  }

  async countPending(to: MessagePrincipalRef): Promise<number> {
    const row = await pendingCountOf(this.db, addressShape(to)).get(addressValues(to))
    return Number(row?.n ?? 0)
  }

  // ---- PER-READER state [POD-1379] ----
  // `delivery_status` is the DELIVERY ledger: one pipeline per message (stored →
  // handed on → confirmed, or another end), shared by every session on the issue.
  // It cannot answer "has THIS session seen it", and an issue mailbox is read by
  // every agent working the issue — so consuming it on one agent's read
  // destroyed the unread status for all of them. `message_reads` is the
  // per-reader ledger the nag counts instead; the delivery ledger is untouched.

  /** Record that `sessionId` has now seen `messageId` (idempotent). */
  async recordRead(messageId: string, sessionId: SessionId, readAt: string): Promise<void> {
    await insertRead(this.db).run({ messageId, sessionId, readAt })
  }

  /**
   * Which of `messageIds` exist on the substrate — the batched form of asking
   * {@link getMessage} whether a row has a twin (POD-3257).
   *
   * Chunked at 500 like the other id-set readers here: SQLITE_MAX_VARIABLE_NUMBER
   * is 999 on the builds this ships against, and an unread backlog is not bounded
   * by anything this method can see.
   *
   * Existence only. A caller that needs the ROW still wants `getMessage`; this is
   * for the predicate, which is where the one-query-per-row cost was.
   */
  async existingMessageIds(messageIds: string[]): Promise<Set<string>> {
    const unique = [...new Set(messageIds)]
    const out = new Set<string>()
    const CHUNK = 500
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK)
      const size = inListSize(chunk.length)
      for (const r of await existingIdsAmong(this.db, size).all(inListValues(chunk, size, 'ids'))) {
        out.add(r.id)
      }
    }
    return out
  }

  /** Which of `messageIds` this session has already seen. */
  async readReceipts(sessionId: SessionId, messageIds: string[]): Promise<Set<string>> {
    if (messageIds.length === 0) return new Set()
    const size = inListSize(messageIds.length)
    const rows = await receiptsAmong(this.db, size).all(
      inListValues(messageIds, size, 'ids', { sessionId }),
    )
    return new Set(rows.map((r) => r.messageId))
  }

  /** Which of `messageIds` this session SENT — never its own unread mail
   *  [POD-1379], the same notion of self delivery already applies. */
  async selfSentIds(sessionId: SessionId, messageIds: string[]): Promise<Set<string>> {
    if (messageIds.length === 0) return new Set()
    const size = inListSize(messageIds.length)
    const rows = await sentAmong(this.db, size).all(
      inListValues(messageIds, size, 'ids', { sessionId }),
    )
    return new Set(rows.map((r) => r.id))
  }

  /** Count and group one reader-scoped pending slice in one statement. */
  async pendingSummaryForSession(
    issueId: IssueId,
    sessionId: SessionId,
  ): Promise<PendingMessageSummary> {
    return await this.pendingSummaryOf(sessionSlice(sessionId), { issueId, sessionId })
  }

  private async pendingSummaryOf(
    slice: PendingSlice,
    values: Record<string, unknown>,
  ): Promise<PendingMessageSummary> {
    const rows = await pendingSummaryOf(this.db, slice).all(values)
    return {
      count: rows.reduce((total, row) => total + Number(row.n), 0),
      senders: rows.map((row) => ({
        fromKind: row.fromKind as MessageRow['fromKind'],
        fromIssue: row.fromIssue,
        fromSession: row.fromSession,
      })),
    }
  }

  /** The DISTINCT sender projection both queued-sender readers share. */
  private async distinctSenders(
    slice: PendingSlice,
    values: Record<string, unknown>,
  ): Promise<PendingMessageSender[]> {
    return (await pendingSendersOf(this.db, slice).all(values)).map((row) => ({
      fromKind: row.fromKind as MessageRow['fromKind'],
      fromIssue: row.fromIssue,
      fromSession: row.fromSession,
    }))
  }

  async countPendingForSession(issueId: IssueId, sessionId: SessionId): Promise<number> {
    const row = await pendingCountOf(this.db, sessionSlice(sessionId)).get({ issueId, sessionId })
    return Number(row?.n ?? 0)
  }

  async listPendingSendersForSession(
    issueId: IssueId,
    sessionId: SessionId,
  ): Promise<PendingMessageSender[]> {
    return await this.distinctSenders(sessionSlice(sessionId), { issueId, sessionId })
  }

  /** True if a message FROM `fromIssue` reached `to` at/after `sinceIso` — the
   *  steward's "already-communicated" arbiter check [POD-913, design §07b/§10]:
   *  before firing an automated fact to a target, has the producer already told
   *  it directly? Existence-only (any status), since even a still-queued row
   *  proves the producer already acted — the steward's notice would just be a
   *  duplicate waiting to happen. */
  async alreadyCommunicated(
    fromIssue: string,
    to: MessagePrincipalRef,
    sinceIso: string,
  ): Promise<boolean> {
    // EXTERNAL INPUT BRAND DECODE: the steward compatibility port supplies a
    // raw issue id; schema-branded from_issue makes this query narrow it here.
    const brandedFromIssue = asIssueId(fromIssue)
    const row = await communicatedSince(this.db, addressShape(to)).get({
      fromIssue: brandedFromIssue,
      sinceIso,
      ...addressValues(to),
    })
    return row !== undefined
  }

  /**
   * THE ONE STATUS WRITE [POD-4765]. Every change to `delivery_status` is this
   * guarded UPDATE: it applies only from a state {@link MessageDelivery} allows a
   * move from, and says what happened — applied, already there (a repeat:
   * nothing written, nothing to announce), or refused with where the row
   * actually is. `variant` names the {@link MOVES} entry whose stamps travel
   * with the move and whose conditions narrow the row further (which push a
   * report answers); `values` fills their placeholders.
   *
   * PREPARED ONCE PER (variant, to) [POD-6147]. The guard `moveStatus` builds
   * depends on `to` alone, so the statement built from the first call's guard is
   * the statement every later call with the same key would have built.
   */
  private async move(
    scope: WriteScope,
    id: string,
    to: MessageDeliveryStatus,
    opts: { variant?: MoveVariant; values?: Record<string, unknown> } = {},
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    const spec: MoveSpec = opts.variant ? MOVES[opts.variant] : { to }
    const key = `${opts.variant ?? 'plain'}|${to}`
    return await moveStatus({
      machine: MessageDelivery,
      column: storeTables(this.scope.drizzle).messages.deliveryStatus,
      to,
      write: async (guard) => {
        let statement = this.moveWrites.get(key)
        if (statement === undefined) {
          statement = prepared((db, t) =>
            captureWrite(
              db
                .update(t.messages)
                .set({ ...spec.set?.(t), deliveryStatus: to })
                .where(
                  inWorkspace(
                    t.messages,
                    eq(t.messages.id, param(t.messages.id, 'id')),
                    guard,
                    ...(spec.where?.(t) ?? []),
                  ),
                )
                .returning(),
            ).prepare(),
          )
          this.moveWrites.set(key, statement)
        }
        const write = statement
        return (
          await this.write(
            scope,
            async () => await write(this.db).all({ ...opts.values, id }),
            'upsert',
          )
        ).changes
      },
      read: async () => (await statusOf(this.db).get({ id }))?.status ?? null,
    })
  }

  /** {@link move} by its {@link MOVES} entry, which names the target status. */
  private async moveBy(
    scope: WriteScope,
    variant: MoveVariant,
    values: { id: string } & Record<string, unknown>,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await this.move(scope, values.id, MOVES[variant].to, { variant, values })
  }

  /** The prepared status writes, one per (variant, to); see {@link move}. */
  private readonly moveWrites = new Map<string, (db: WorkspaceDb) => MoveWrite>()

  /** stored → dispatched: handed to `deliveredTo`'s delivery path (its durable
   *  queue, or a direct push toward its machine) without claiming the agent has
   *  it [POD-834]. The server never pushes a dispatched row again; the daemon's
   *  settlement, a receipt, the transcript echo, a turn boundary or an inbox
   *  read moves it on. */
  async markDispatched(
    scope: WriteScope,
    id: string,
    deliveredTo: SessionId | null,
    at: string,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await this.moveBy(scope, 'dispatched', { id, at, deliveredTo })
  }

  /** → typed: its bytes crossed into `deliveredTo`'s CLI, which may still park
   *  them until the running turn ends (POD-1242). Only for the session it was
   *  handed to, or an unaimed row. */
  async markTyped(
    scope: WriteScope,
    id: string,
    deliveredTo: SessionId,
    at: string,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await this.moveBy(scope, 'typed', { id, deliveredTo, at })
  }

  /**
   * → accepted: the agent program in `deliveredTo` took it but it is not yet in
   * the program's history (POD-4885, POD-4819 §4), and `held` says how the
   * program holds it. Only for the session it was handed to, or an unaimed row.
   * A repeat finds the row there already and changes nothing, `held` included.
   */
  async markAccepted(
    scope: WriteScope,
    id: string,
    deliveredTo: SessionId,
    held: MessageHeld,
    at: string,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await this.moveBy(scope, 'accepted', { id, deliveredTo, held, at })
  }

  /**
   * → unknown: the row was handed to `deliveredTo` and nobody can say any more
   * whether it arrived — the forward timed out, or the machine reported that it
   * cannot prove the text landed (POD-4775). Never `failed`: the machine may
   * still type it, and a later report or the echo still moves it on. Guarded on
   * the push it answers.
   *
   * NEVER A MESSAGE THE PROGRAM HOLDS DURABLY (POD-4885, POD-4819 §3.5). It is
   * in the program's own queue, survives a restart and may still run; every
   * move to `unknown` is a time limit or an unproven write, and neither says
   * anything about that queue. The refusal is in the SQL, so no caller can
   * forget it.
   */
  async markUnknown(
    scope: WriteScope,
    id: string,
    deliveredTo: SessionId,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await this.moveBy(scope, 'unknown', { id, deliveredTo })
  }

  /**
   * → unknown, with the sender's notice saved in the same write (POD-9031): the row will never be
   * handed over again (its session's issue ended, or it expired) and typing may have started, so
   * nobody can say any more whether it arrived. The notice is added only when the row moved.
   */
  async markUnknownNoticed(
    scope: WriteScope,
    id: string,
    deliveredTo: SessionId,
    notice: MessageRow | null,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await this.failWith(
      scope,
      notice,
      async () => await this.markUnknown(scope, id, deliveredTo),
    )
  }

  /**
   * → failed, because a driver queue gave up: the session never went live
   * before its ready deadline (`never-live`), it was torn down with the turn
   * still undelivered (`teardown`), or a server-family driver took the turn off
   * its own queue and the send failed (`delivery-failed`) [POD-2132, POD-2202,
   * POD-2297]. After it the server never re-sends this row (`countPending` drops
   * it, the sweep skips it, a blocked `waitFor` gets its answer).
   *
   * The `delivery_deferred_*` stamps record WHEN the driver reported giving up and
   * WHICH report said so, next to `dead_lettered_at`.
   *
   * Abandonment reports are retryable and repeat across restarts; a repeat finds
   * the row already `failed` and changes nothing, which is how the caller emits
   * exactly one transition — and stores at most one `notice` — per turn.
   */
  async markDeliveryAbandoned(
    scope: WriteScope,
    id: string,
    deliveredTo: SessionId,
    at: string,
    reason: QueueDrainAbandonedReason,
    notice?: MessageRow | null,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await this.failWith(
      scope,
      notice,
      async () => await this.moveBy(scope, 'abandoned', { id, at, reason, deliveredTo }),
    )
  }

  /**
   * THE FAILURE AND ITS NOTICE ARE ONE WRITE (POD-4778). A message moves to
   * `failed` at most once, and the notice telling its sender is stored in the
   * same transaction, only when this call made the move. So a crash can never
   * leave a failure nobody was told about, and a repeated failure report can
   * never store a second notice. The notice is an ordinary `stored` message;
   * the delivery path takes it from there, across restarts, once per id.
   */
  private async failWith(
    scope: WriteScope,
    notice: MessageRow | null | undefined,
    fail: () => Promise<MoveOutcome<MessageDeliveryStatus>>,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await this.createOrJoinTransaction(async () => {
      const outcome = await fail()
      if (notice && moved(outcome)) await this.addMessage(scope, notice)
      return outcome
    })
  }

  /** → confirmed: the PUSH is CONFIRMED — the transcript echo, a clean turn
   *  boundary, the driver's acceptance or settlement, an ack [POD-834]. A
   *  duplicate or late confirmation is "already there" and changes nothing. */
  async markDelivered(
    scope: WriteScope,
    id: string,
    deliveredTo: string | null,
    deliveredAt: string,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    // EXTERNAL INPUT BRAND DECODE: transcript echo compatibility callers still
    // supply strings, so narrow once before writing the branded column.
    const brandedDeliveredTo = deliveredTo ? asSessionId(deliveredTo) : null
    const outcome = await this.moveBy(scope, 'delivered', {
      id,
      deliveredAt,
      deliveredTo: brandedDeliveredTo,
    })
    // The echo proves it is in THAT session's context [POD-1379] — receipt it,
    // or the per-reader nag keeps asking the session to read what it just saw.
    if (brandedDeliveredTo) await this.recordRead(id, brandedDeliveredTo, deliveredAt)
    return outcome
  }

  /**
   * NAME THE ENTRY THIS MESSAGE BECAME IN `deliveredTo`'S HISTORY [POD-4774].
   *
   * A stamp, not a move: `delivery_status` is untouched, so it lands whether
   * the naming arrives with the confirmation or after it (a hook proves the
   * send before the harness records it). Written once — the first naming wins
   * and a repeat changes nothing — and only for the push this report answers:
   * a row handed to another session is not named by this one's history, and
   * a message that ended without being typed — failed, cancelled, expired —
   * became no entry at all (POD-4840). Answers whether THIS call wrote it.
   */
  async nameTranscriptItem(
    scope: WriteScope,
    id: string,
    deliveredTo: SessionId,
    item: TranscriptItemRef,
  ): Promise<boolean> {
    const written = await this.write(
      scope,
      async () =>
        await nameTranscriptItemOnce(this.db).all({
          id,
          deliveredTo,
          transcriptItemId: item.id,
          transcriptItemCursor: item.cursor ?? null,
        }),
      'upsert',
    )
    return written.changes === 1
  }

  /**
   * KEEP THE AGENT PROGRAM'S OWN IDS FOR THIS MESSAGE [POD-4841].
   *
   * A stamp beside the status, like the entry above, and a list that only
   * grows: the ids already kept stay as they are and new ones are added once
   * each, in the order learned ({@link mergeHarnessRefs}). Only for the push
   * this report answers — never a row handed to another session — and never
   * for a message withdrawn or expired before anything typed it. A failed or
   * unknown message keeps them: finding it later is what they are for.
   * Compare-and-set on the stored text, so two reports never lose each
   * other's ids. Answers whether THIS call changed the list.
   */
  async recordHarnessRef(
    scope: WriteScope,
    id: string,
    deliveredTo: SessionId,
    harnessRef: HarnessRef,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await harnessRefOf(this.db).get({ id })
      if (!current) return false
      const known = storedHarnessRef(current.harnessRefJson)
      const merged = mergeHarnessRefs(known, harnessRef)
      if (!merged || merged.length === (known?.length ?? 0)) return false
      const stored = current.harnessRefJson ?? null
      const written = await this.write(
        scope,
        async () =>
          await swapHarnessRef(this.db, stored === null ? 'null' : 'text').all({
            id,
            stored,
            deliveredTo,
            harnessRefJson: JSON.stringify(merged),
          }),
        'upsert',
      )
      if (written.changes === 1) return true
      // Lost the race, or refused: a refusal reads the same row again and
      // refuses again; a lost race merges with what the winner wrote.
      const after = await harnessRefOf(this.db).get({ id })
      if ((after?.harnessRefJson ?? null) === stored) return false
    }
    return false
  }

  /** → cancelled: withdrawn before it was typed — the daemon holding it said
   *  so, or nothing past the server ever held it (POD-4776). */
  async markCancelled(
    scope: WriteScope,
    id: string,
    opts: { onlyFrom?: MessageDeliveryStatus } = {},
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await (opts.onlyFrom
      ? this.moveBy(scope, 'cancelledFrom', { id, onlyFrom: opts.onlyFrom })
      : this.moveBy(scope, 'cancelled', { id }))
  }

  /** → typing: the agent's machine said it has started typing it — today only
   *  in its answer to a retract that came too late (POD-4776). */
  async markTyping(scope: WriteScope, id: string): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await this.moveBy(scope, 'typing', { id })
  }

  /**
   * THE SENDER ASKED TO RETRACT IT [POD-4776]. A stamp, not a move: only the
   * daemon's answer (or the server being the only holder) moves the status to
   * `cancelled`. Stamped only while the message is still pending, and the first
   * request's time is kept. Answers whether the row carries a stamp now.
   */
  /**
   * STORE A MESSAGE'S CONTEXT, ONCE [POD-7777]: `context` (null = none) and the
   * time the providers ran, clearing the sender's focus, which was kept only
   * for them. Only while `context_at` is unset: of two attempts (two server
   * processes, a retry) the first write wins and this answers `false` to the
   * other, which reads the stored context back and types that.
   */
  async storeContext(
    scope: WriteScope,
    id: string,
    context: string | null,
    at: string,
  ): Promise<boolean> {
    const r = await this.write(
      scope,
      async () => await stampContext(this.db).all({ id, context, at }),
      'upsert',
    )
    return r.changes === 1
  }

  async requestRetract(scope: WriteScope, id: string, at: string): Promise<boolean> {
    const r = await this.write(
      scope,
      async () => await stampRetractRequest(this.db).all({ id, at }),
      'upsert',
    )
    return r.changes === 1
  }

  /** → confirmed via the PULL path (an issue-mailbox read/claim) [POD-1420].
   *  `delivered_to` is COALESCEd, never overwritten: the push target stays the
   *  answer to "where was this aimed".
   *
   *  A peer's pull never advances the ledger [POD-4680]: when the row was pushed
   *  to another session (`delivered_to` set, not the reader), the pull records
   *  only the READER's receipt. Confirm ONLY the push this reader answers:
   *  unpushed (name the reader) or pushed to this reader. */
  async markDeliveredByPull(
    scope: WriteScope,
    id: string,
    reader: string | null,
    deliveredAt: string,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    const brandedReader = reader ? asSessionId(reader) : null
    const outcome = await (brandedReader
      ? this.moveBy(scope, 'pulledByReader', { id, deliveredAt, reader, brandedReader })
      : this.moveBy(scope, 'pulledUnnamed', { id, deliveredAt, reader }))
    // The pull proves THIS reader has it, whoever the row was pushed to.
    // Recorded even when the guarded move declines (a peer's pull of a row
    // pushed to another session): the receipt is about THIS reader, not about
    // who moved the shared delivery ledger.
    if (brandedReader) await this.recordRead(id, brandedReader, deliveredAt)
    return outcome
  }

  /** The recipient opened its inbox and consumed it (the PULL path, [POD-834]).
   *  An unconfirmed row → confirmed with `read_at`; an already-confirmed row
   *  keeps its status and only gains `read_at` — a read is a stamp on a
   *  delivered message, not a state after it. `firstRead` says whether THIS call
   *  stamped the first read, which is what a caller announces. */
  async markRead(
    scope: WriteScope,
    id: string,
    deliveredTo: string | null,
    readAt: string,
  ): Promise<{ outcome: MoveOutcome<MessageDeliveryStatus>; firstRead: boolean }> {
    const outcome = await this.moveBy(scope, 'read', { id, readAt, deliveredTo })
    let firstRead = outcome.kind === 'applied'
    if (outcome.kind === 'already-there') {
      // A stamp, not a move: `delivery_status` is untouched. First read wins.
      const stamped = await this.write(
        scope,
        async () => await stampFirstRead(this.db).all({ id, readAt }),
        'upsert',
      )
      firstRead = stamped.changes === 1
    }
    // The PULL proves this reader has it [POD-1379]. Recorded even when the
    // guarded move lost (a peer consumed the shared row first): the receipt is
    // about THIS reader, not about who moved the shared delivery ledger.
    if (deliveredTo) await this.recordRead(id, asSessionId(deliveredTo), readAt)
    return { outcome, firstRead }
  }

  /** → failed: the target was gone before the message could land (issue
   *  closed/archived, session deleted with nowhere to re-route) [POD-834].
   *  Terminal; the sender is told once, by the `notice` stored with the move.
   *
   *  `cause` RECORDS WHY, FOR THE ROWS WHERE "GONE" IS NOT THE ANSWER [POD-2574].
   *  Without a cause a failure reads, downstream, as a vanished target — right
   *  for the callsites this was written for and wrong for a driver that refused
   *  the send. Passing a cause stamps the same two columns
   *  {@link markDeliveryAbandoned} uses. Without one they are LEFT ALONE rather
   *  than cleared. */
  async markDeadLetter(
    scope: WriteScope,
    id: string,
    at: string,
    cause?: MessageFailedCause,
    notice?: MessageRow | null,
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    return await this.failWith(
      scope,
      notice,
      async () =>
        await (cause
          ? this.moveBy(scope, 'deadLetterWithCause', { id, at, cause })
          : this.moveBy(scope, 'deadLetter', { id, at })),
    )
  }

  /**
   * EVERY OPEN MESSAGE BOUND TO WHAT IS BEING REMOVED, in delivery order
   * (POD-4816, POD-4817): addressed to one of these sessions, or handed on to
   * one of them, and, when their issue is deleted with them (`endedIssueId`),
   * addressed to that issue. A session going away strands the first two,
   * because its queue goes with it and nothing re-pushes a row that was handed
   * on. An issue-addressed row still `stored` is bound to its issue, not to a
   * session: it stays for whoever works the issue next, unless the issue is the
   * thing going away.
   */
  async listOpenBoundTo(
    sessionIds: readonly SessionId[],
    endedIssueId?: IssueId,
  ): Promise<MessageRow[]> {
    if (sessionIds.length === 0 && endedIssueId === undefined) return []
    const size = inListSize(sessionIds.length)
    const rows = await openBoundTo(
      this.db,
      endedIssueId === undefined ? `${size}` : `${size}|issue`,
    ).all(inListValues(sessionIds, size, 'sessions', { endedIssueId }))
    return rows.map(mapMessage)
  }

  /**
   * THE SENDER DISMISSED THE NOTICE of a chat message that will not arrive or
   * that nobody can vouch for [POD-4764]. A stamp, not a move: the delivery
   * status stays what happened; only the feed lets the message go. Only a
   * failed, expired or unknown row has a notice, and the first dismissal wins —
   * a repeat changes nothing. Who may dismiss is the caller's question (the
   * sender only). Answers whether THIS call wrote it.
   */
  async dismissNotice(scope: WriteScope, id: string, at: string): Promise<boolean> {
    const r = await this.write(
      scope,
      async () => await dismissNoticeOnce(this.db).all({ id, at }),
      'upsert',
    )
    return r.changes === 1
  }

  /**
   * The people's chat messages the feed carries as OPEN [POD-4764]: sent into a
   * session, not confirmed or cancelled, and not dismissed. Oldest first, and
   * read through `idx_messages_open_chat` so the confirmed history is never
   * touched. The feed's boot read.
   */
  async listOpenChat(limit = 2000): Promise<MessageRow[]> {
    return (await openChat(this.db).all({ limit: boundedLimit(limit, 2000, 10_000) })).map(
      mapMessage,
    )
  }

  /** The confirmed half of the chat feed's window ({@link confirmedChatWindow}):
   *  every live session's newest `perSession`. Oldest first. */
  async confirmedChatWindow(perSession: number): Promise<MessageRow[]> {
    return (await confirmedChatWindow(this.db).all({ perSession })).map(mapMessage)
  }

  /**
   * Each named session's newest `perSession` confirmed operator messages,
   * newest first within a session ({@link confirmedChatTail}). `live` keeps
   * only sessions that are live conversations; `any` reads every named one.
   */
  async confirmedChatTail(
    perSession: number,
    sessionIds: readonly string[],
    liveness: 'live' | 'any',
  ): Promise<MessageRow[]> {
    const unique = [...new Set(sessionIds)]
    const out: MessageRow[] = []
    const seen = new Set<string>()
    for (let at = 0; at < unique.length; at += CHAT_TAIL_MAX_SESSIONS) {
      const chunk = unique.slice(at, at + CHAT_TAIL_MAX_SESSIONS)
      // Keyed by the bucketed size; a padded arm repeats the last session, and
      // its rows are dropped below as the repeats they are.
      const size = inListSize(chunk.length)
      const values: Record<string, unknown> = { perSession }
      for (let i = 0; i < size; i++) values[`ids${i}`] = chunk[Math.min(i, chunk.length - 1)]
      const rows = await confirmedChatTail(this.db, `${liveness}|${size}`).all(values)
      for (const row of rows) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        out.push(mapMessage(row))
      }
    }
    return out
  }

  /** Persist a keyed wake attempt before its external side effect. */
  async recordWakeCooldown(key: string, attemptedAt: string): Promise<void> {
    await upsertWakeCooldown(this.db).run({ key, attemptedAt })
  }

  async getWakeCooldown(key: string): Promise<string | null> {
    const row = await wakeCooldownOf(this.db).get({ key })
    return row?.attemptedAt ?? null
  }

  /** The last wake attempt of each key, in one read; a key never woken is
   *  absent. The caller bounds how many it asks for [POD-6174]. */
  async getWakeCooldowns(keys: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    if (keys.length === 0) return out
    const unique = [...new Set(keys)]
    const size = inListSize(unique.length)
    for (const row of await wakeCooldownsOf(this.db, size).all(
      inListValues(unique, size, 'keys'),
    )) {
      out.set(row.key, row.attemptedAt)
    }
    return out
  }

  /**
   * CLAIM A WAKE (POD-7911, design POD-7834 D7): record `attemptedAt` for `key` only when the
   * key was never woken or its last wake was at or before `cutoff`. One statement; true for
   * the one caller whose wake was recorded, in any process.
   */
  async claimWakeCooldown(key: string, attemptedAt: string, cutoff: string): Promise<boolean> {
    const row = await claimWakeCooldownRow(this.db).get({ key, attemptedAt, cutoff })
    return row !== undefined
  }

  /**
   * TAKE ONE UNIT OF AN ISSUE'S SPAWN BUDGET (POD-7911, design POD-7834 D8) for the UTC day
   * `day` (`YYYY-MM-DD`): the new count, or null when the day's `limit` is spent. The unit is
   * one guarded upsert, so no two callers in any process overspend it. The key's rows of
   * earlier days go in the same transaction (a second statement).
   */
  async takeSpawnBudget(issueKey: string, day: string, limit: number): Promise<number | null> {
    if (limit <= 0) return null
    return await this.createOrJoinTransaction(async () => {
      await deleteEarlierSpawnDays(this.db).run({ issueKey, day })
      const row = await takeSpawnUnit(this.db).get({ issueKey, day, limit })
      return row === undefined ? null : Number(row.count)
    })
  }

  /** THE HOP OF `sessionId`'S CURRENT TURN (POD-7911, design POD-7834 D6), set or replaced. */
  async setTurnHop(sessionId: SessionId, hop: number, at: string): Promise<void> {
    await upsertTurnHop(this.db).run({ sessionId, hop, setAt: at })
  }

  /** The hop of `sessionId`'s current turn; undefined when no message started one. */
  async turnHopOf(sessionId: SessionId): Promise<number | undefined> {
    const row = await turnHopOfSession(this.db).get({ sessionId })
    return row === undefined ? undefined : Number(row.hop)
  }

  /** The turn ended (or the session went): its hop row goes. */
  async clearTurnHop(sessionId: SessionId): Promise<void> {
    await deleteTurnHop(this.db).run({ sessionId })
  }

  /** One keyset page of the pending rows handed to `sessionId` (its
   *  `delivered_to`), oldest first [POD-6174]. */
  async pendingDeliveredToPage(
    sessionId: SessionId,
    opts: { after?: MessagePageCursor; limit?: number } = {},
  ): Promise<MessageRow[]> {
    return (
      await pendingDeliveredToPage(this.db, opts.after ? 'after' : 'start').all({
        sessionId,
        ...(opts.after ? afterCursorValues(opts.after) : {}),
        limit: boundedLimit(opts.limit, 200, 500),
      })
    ).map(mapMessage)
  }

  /** One keyset page of the rows sent through `delegationRef` that are in `status` on their way
   *  to an agent, oldest first (POD-9278). */
  async sentByDelegationPage(
    delegationRef: string,
    status: 'dispatched' | 'reached-machine',
    opts: { after?: MessagePageCursor; limit?: number } = {},
  ): Promise<MessageRow[]> {
    return (
      await delegationInStatusPage(this.db, opts.after ? 'after' : 'start').all({
        delegationRef,
        status,
        ...(opts.after ? afterCursorValues(opts.after) : {}),
        limit: boundedLimit(opts.limit, 100, 500),
      })
    ).map(mapMessage)
  }

  /** Apply one observed expiry only if every observed durable fact is
   * still current. Server time eligibility is checked by MaintenanceService
   * immediately before this conditional write in the same transaction. */
  async expireObserved(
    scope: WriteScope,
    input: {
      id: string
      createdAt: string
      lifecycle: MessageRow['lifecycle']
      expiresAt: string | null
    },
  ): Promise<MoveOutcome<MessageDeliveryStatus>> {
    // Only a row the server still holds can expire: once handed on, the machine
    // may still type it, so a timer cannot say it will not arrive [POD-4765].
    const values = {
      id: input.id,
      createdAt: input.createdAt,
      lifecycle: input.lifecycle,
      expiresAt: input.expiresAt,
    }
    // `IS`, NOT `=`. SQL `=` never matches null, and most rows have no
    // expiry — emitting `=` here would silently stop expiring them while
    // the non-null case kept working. `isNull` is the `IS ?` null arm.
    return await this.moveBy(
      scope,
      input.expiresAt === null ? 'expiredWithoutExpiry' : 'expired',
      values,
    )
  }

  /** Stamp the ack message id onto the original (first ack wins). */
  async markAcked(scope: WriteScope, id: string, ackedBy: string): Promise<boolean> {
    const r = await this.write(
      scope,
      async () => await stampAckOnce(this.db).all({ id, ackedBy }),
      'upsert',
    )
    return r.changes === 1
  }

  /** Delivered-to-`sessionId`, unfulfilled, unexpired rows that REQUESTED a
   *  response [POD-835 §04b] — `expects_response = 1` is the sole gate (a
   *  `--expect-response` send or a `question`); an ordinary message owes no reply,
   *  so receipt alone never lands here. `acked_by IS NULL` is the unfulfilled test:
   *  it is stamped by any in-thread reply (semantic-reply-as-ack), not just a
   *  `kind:'ack'`. The stop-hook reminder and the steward's deterministic fallback
   *  both read this set (#237). */
  async listDeliveredUnacked(sessionId: SessionId, now: string): Promise<MessageRow[]> {
    return (await deliveredUnacked(this.db).all({ sessionId, now })).map(mapMessage)
  }

  /** The steward settle-fallback set (#468, [POD-835 §04b]): delivered,
   *  unfulfilled, unexpired rows for `sessionId` that (a) REQUESTED a response — `expects_response
   *  = 1`, the opt-in flag; an ordinary message (even next-turn) owes no reply and
   *  never nags, killing the 49% ack traffic — and (b) have not already produced a
   *  settle notice. `acked_by` is the fulfilment marker, stamped by ANY in-thread
   *  reply (semantic-reply-as-ack), so a thorough reply clears the nag; the false
   *  "finished without acking" notices are gone. The once-guard is structural: a
   *  settle notice is a `notification` row whose `in_reply_to` is the original, so
   *  "already notified" == such a row exists. No column needed; the notice itself is
   *  the marker. This is why the notice fires at most ONCE per requested response. */
  async listSettleNotifiable(sessionId: SessionId, now: string): Promise<MessageRow[]> {
    return (await settleNotifiable(this.db).all({ sessionId, now })).map(mapMessage)
  }

  /** Stamp the ONE stop-hook reminder (never repeats: guarded on NULL). */
  async markReminded(scope: WriteScope, id: string, at: string): Promise<boolean> {
    const r = await this.write(
      scope,
      async () => await stampRemindedOnce(this.db).all({ id, at }),
      'upsert',
    )
    return r.changes === 1
  }
}

/** `(created_at, id) > cursor` — the keyset step both forward pagers share,
 *  over the `afterCreatedAt` / `afterId` placeholders ({@link afterCursorValues}). */
function afterCursor(t: StoreTables): SQL {
  return or(
    gt(t.messages.createdAt, param(t.messages.createdAt, 'afterCreatedAt')),
    and(
      eq(t.messages.createdAt, param(t.messages.createdAt, 'afterCreatedAt')),
      gt(t.messages.id, param(t.messages.id, 'afterId')),
    ),
  ) as SQL
}

function afterCursorValues(cursor: MessagePageCursor): { afterCreatedAt: string; afterId: string } {
  return { afterCreatedAt: cursor.createdAt, afterId: cursor.id }
}
