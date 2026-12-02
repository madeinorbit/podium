/**
 * THE POST-CUTOVER ENTITY WIRE (POD-308, wire version 2).
 *
 * ---------------------------------------------------------------------------
 * WHY A NEW FRAME FAMILY RATHER THAN A WIDER `metadataDelta`
 * ---------------------------------------------------------------------------
 *
 * `metadataDelta` (v1) carried `{ seq, changes, fromExclusive? }`; nothing produced
 * it after POD-308, and POD-7288 removed it from the wire. Three of its properties make it unable to express the scoped feed, and the
 * third is the one that decides:
 *
 *  1. no feed identity — a bare integer cursor, which ADR 2 D1 calls meaningless;
 *  2. no retention floor, so D7 rung 2 cannot fire without a round trip;
 *  3. **the covered range is OPTIONAL** (`fromExclusive?`).
 *
 * (3) is the protocol break POD-351 named and POD-1077 repeated: a filtered
 * payload without a watermark leaves every suppressed row as a permanent
 * invisible gap that heal-loops forever. An optional field cannot be the
 * mechanism, because the failure mode IS someone omitting it — and the omission
 * is silent, well-formed, and byte-identical to a legitimate unfiltered frame.
 *
 * So on this wire the certified range is not a companion field, an accompanying
 * frame, or a capability. It is `fromSeq` + `seq` + `minAvailableSeq`, REQUIRED,
 * in the SAME object as `changes` — a frame that certifies nothing does not
 * parse. A watermark is that frame with `changes: []`, which is why there is no
 * watermark message type here: there is nothing separate to forget to send.
 *
 * ---------------------------------------------------------------------------
 * BOOTSTRAP IS A FEED FEATURE
 * ---------------------------------------------------------------------------
 *
 * `feedBootstrap` is the same change vocabulary at a definite `(feedId, epoch,
 * seq)`, chunked (ADR 2 D6 / Amendment 1 D15) — positive state only. It is NOT
 * the v1 full-list snapshot under a new name: it carries the cursor triple it
 * was read at, so the delta that follows it is contiguous BY CONSTRUCTION rather
 * than by the server sending the two close together. The v1 snapshot pipeline
 * this replaces had no cursor in the message at all, which is why it needed a
 * separate `sync.changesSince` round trip to become positionable.
 *
 * ---------------------------------------------------------------------------
 * THE ID KEY IS `entityId`, AND THAT RENAME IS THE ADAPTER'S JOB
 * ---------------------------------------------------------------------------
 *
 * The kernel spells the target `entityId`; the v1 wire spelled it `id`.
 * `packages/model/src/fields/change.ts` names POD-308 as the owner of
 * reconciling them and warns that shipping the rename from a field-schema
 * refactor is invisible until an un-rebuilt client drops every row. So v2 takes
 * the kernel's spelling — `ChangeTargetFields`, composed, not restated — and the
 * rename lives in exactly one place: the legacy v1 edge adapter, which expires.
 * The rename is deleted when the adapter is.
 */

import {
  AgentProfileWire,
  AutomationRunWire,
  AutomationWire,
  ChangeCursorSeqField,
  ChangeProvenanceFields,
  ConversationRecordWire,
  EffectRecordWire,
  IssueDepProjection,
  IssueGitStateProjection,
  IssueUserStateWire,
  MachineProjection,
  RepoProjection,
  SessionMeta,
  SessionUserStateWire,
  SlimIssueProjection,
  SubscriptionWire,
  WorkflowBindingWire,
  WorkflowRevisionWire,
  WorkflowRunRecord,
  WorkflowWire,
} from '@podium/model'
import { ShipLaneProjection, ShipOrderProjection } from '@podium/model/shipping-projection'
import { z } from 'zod'
import { FeedEpochField, ScopedChangeOp } from '../planes/scoped-feed'
import { changeRowArm } from './change-row'

/**
 * ONE arm of the v2 change union.
 *
 * Composed from the SHARED field instances — `ChangeSeqField`,
 * `ChangeEntityIdField` and `ScopedChangeOp` are the model's and the port's own
 * schemas, not copies. `feed.test.ts` asserts that per ARM rather than for arm
 * 0: POD-305 measured that a restated schema is byte-identical on the wire and
 * therefore passes every golden fixture, and that pinning the first arm passes
 * while a sixth kind arrives by copy-paste.
 *
 * `value` is present iff `op === 'upsert'` — a cross-field rule zod cannot
 * express inside a discriminated-union arm. It is NOT left to producers here
 * (that is how v1 stated it): {@link validateFeedDelta} enforces it on the frame,
 * where the range rules are enforced too.
 *
 * PROVENANCE (ADR 2 D8, POD-6274). `originId`, `causationId` and `mutationId` —
 * the model's {@link ChangeProvenanceFields} instances — follow `value`, so the
 * pinned `seq, entity, entityId, op, value` prefix is unchanged and a row
 * without provenance encodes byte-identically to before. They are what lets a
 * client recognise its own command coming back in a frame. v2 only: the v1
 * `messages/sync.ts` row is left as it is, and an older v2 reader drops the
 * keys because no arm is `.strict()`.
 */
const feedChangeArm = <E extends z.ZodTypeAny, V extends z.ZodTypeAny>(entity: E, value: V) =>
  changeRowArm('entityId', entity, ScopedChangeOp, value).extend(ChangeProvenanceFields.shape)

export const FeedChange = z.discriminatedUnion('entity', [
  feedChangeArm(z.literal('session'), SessionMeta),
  feedChangeArm(z.literal('issueProjection'), SlimIssueProjection),
  feedChangeArm(z.literal('issueDep'), IssueDepProjection),
  feedChangeArm(z.literal('repo'), RepoProjection),
  feedChangeArm(z.literal('shipOrder'), ShipOrderProjection),
  feedChangeArm(z.literal('shipLane'), ShipLaneProjection),
  feedChangeArm(z.literal('conversation'), ConversationRecordWire),
  feedChangeArm(z.literal('automation'), AutomationWire),
  feedChangeArm(z.literal('automationRun'), AutomationRunWire),
  feedChangeArm(z.literal('issueUserState'), IssueUserStateWire),
  feedChangeArm(z.literal('sessionUserState'), SessionUserStateWire),
  feedChangeArm(z.literal('machine'), MachineProjection),
  feedChangeArm(z.literal('issueGitState'), IssueGitStateProjection),
  feedChangeArm(z.literal('effect'), EffectRecordWire),
  feedChangeArm(z.literal('agentProfile'), AgentProfileWire),
  feedChangeArm(z.literal('workflow'), WorkflowWire),
  feedChangeArm(z.literal('workflowRevision'), WorkflowRevisionWire),
  feedChangeArm(z.literal('workflowBinding'), WorkflowBindingWire),
  feedChangeArm(z.literal('workflowRun'), WorkflowRunRecord),
  feedChangeArm(z.literal('subscription'), SubscriptionWire),
])
export type FeedChange = z.infer<typeof FeedChange>

/**
 * The entity kinds THIS BUILD'S union can actually parse, read off the arms
 * themselves.
 *
 * DERIVED, NEVER RESTATED — and POD-1610 is the receipt. The catch-all below
 * used to exclude `MetadataEntityKind.options`, a DIFFERENT list maintained in a
 * different file, on the assumption the two stay equal. They do not: v1's kind
 * enum carries `userLayout` and `userReadPosition`, which have no arm here. A row
 * of such a kind fails the strict union (no arm) AND the catch-all (the kind is
 * "known"), so the WHOLE FRAME fails to parse — a blank app, one console line.
 *
 * The same drift is what a stale bundle IS: a build whose arm list has fallen
 * behind the server's. Keyed off `FeedChange.options`, "a kind this build cannot
 * parse" is answered by the thing that does the parsing, so the answer cannot be
 * wrong — in this build or in a build three deploys behind.
 */
export const FEED_ENTITY_KINDS: readonly string[] = FeedChange.options.map(
  (arm) => (arm.shape.entity as z.ZodLiteral<string>).value,
)

/** Opaque versions of the published record kinds, compared by equality. */
export const SyncKindTokens = z.record(z.string().min(1), z.string().min(1))
export type SyncKindTokens = Readonly<z.infer<typeof SyncKindTokens>>

/** The catch-all arm — a kind THIS build does not know, from a newer server.
 *  Kinds this build CAN parse are excluded, so a known-kind row with an invalid
 *  value still fails parse (quarantine → the frame keeps its other rows and the
 *  client says so) instead of sneaking through untyped. Same forward-compat
 *  contract as v1's `UnknownMetadataChange`, same reason. */
export const UnknownFeedChange = feedChangeArm(
  z.string().refine((e) => !FEED_ENTITY_KINDS.includes(e), {
    message: 'entity kinds with an arm must parse through the strict FeedChange union',
  }),
  z.unknown(),
)
export type UnknownFeedChange = z.infer<typeof UnknownFeedChange>

export const FeedChangeLenient = z.union([FeedChange, UnknownFeedChange])
export type FeedChangeLenient = FeedChange | UnknownFeedChange

/** Narrow a leniently parsed row to the known union. Off the ARMS, for the
 *  reason {@link FEED_ENTITY_KINDS} states: keyed off v1's kind enum this
 *  answered `true` for `userLayout`, a kind with no arm — so a consumer would
 *  have read an untyped payload as a typed one. */
export function isKnownFeedChange(change: FeedChangeLenient): change is FeedChange {
  return FEED_ENTITY_KINDS.includes(change.entity)
}

/**
 * The certified-range fields, declared ONCE and spread into every frame that
 * carries rows.
 *
 * A frame family where each member restated these would let one member drift to
 * `fromSeq?` in a refactor, and nothing downstream would notice until a
 * principal's suppressed rows went missing in production. Spreading one shape is
 * what makes "the watermark travels with the payload" a property of the type
 * rather than of five copies staying in agreement.
 */
export const CertifiedRangeFields = {
  feedId: z.string().min(1),
  epoch: FeedEpochField,
  /** Exclusive lower bound of the range this frame certifies. */
  fromSeq: ChangeCursorSeqField,
  /** Inclusive upper bound — the frame's stamp. */
  seq: ChangeCursorSeqField,
  /** ADR 2 D5's retention floor. Required; 0 means "nothing pruned". */
  minAvailableSeq: ChangeCursorSeqField,
} as const

/**
 * THE entity frame of wire v2.
 *
 *   "I have evaluated every global seq in `(fromSeq, seq]` against your
 *    principal, and `changes` contains exactly those you may see."
 *
 * `changes: []` over a non-empty range is a WATERMARK — the normal path under
 * private-by-default, and the reason there is no separate watermark type.
 */
export const FeedDeltaMessage = z.object({
  type: z.literal('feedDelta'),
  ...CertifiedRangeFields,
  changes: z.array(FeedChange),
  /**
   * The principal's access moved in this range (POD-6947): a grant given or
   * taken that names them. The replica applies the rows as usual; the client
   * asks again for every live topic it was refused, and the server decides.
   */
  access: z.literal(true).optional(),
})
export type FeedDeltaMessage = z.infer<typeof FeedDeltaMessage>

/** {@link FeedDeltaMessage} as CONSUMERS parse it (kind-tolerant). */
export const FeedDeltaMessageLenient = z.object({
  type: z.literal('feedDelta'),
  ...CertifiedRangeFields,
  changes: z.array(FeedChangeLenient),
  access: z.literal(true).optional(),
})
export type FeedDeltaMessageLenient = z.infer<typeof FeedDeltaMessageLenient>

/**
 * One chunk of a bootstrap read at a definite `(feedId, epoch, seq)`.
 *
 * `fromSeq` is 0 on every chunk and is NOT dropped from the shape: a bootstrap
 * certifies `(0, seq]` — everything up to the snapshot point — which is the same
 * claim a delta makes, and spelling it the same way is what lets a replica hold
 * one acceptance rule instead of two.
 */
export const FeedBootstrapMessage = z.object({
  type: z.literal('feedBootstrap'),
  ...CertifiedRangeFields,
  /** Positive state only: `upsert` rows. A `remove`/`evict` here is malformed. */
  changes: z.array(FeedChange),
  /** False on every chunk but the last. A replica installs on `last`. */
  last: z.boolean(),
  /** The whole world's row count. Optional, and absent means UNKNOWN, never
   *  zero: a load streamed from the model tables in one pass (POD-6770) knows
   *  its count only at the end, and stamps it on the last chunk alone. */
  totalRows: z.number().int().nonnegative().optional(),
  /** Per-entity row counts for the same world — the `issue`/`session`/…
   *  denominators. Same optionality rule as `totalRows`. */
  countsByEntity: z.record(z.string(), z.number().int().nonnegative()).optional(),
})
export type FeedBootstrapMessage = z.infer<typeof FeedBootstrapMessage>

export const FeedBootstrapMessageLenient = z.object({
  type: z.literal('feedBootstrap'),
  ...CertifiedRangeFields,
  changes: z.array(FeedChangeLenient),
  last: z.boolean(),
  totalRows: z.number().int().nonnegative().optional(),
  countsByEntity: z.record(z.string(), z.number().int().nonnegative()).optional(),
})
export type FeedBootstrapMessageLenient = z.infer<typeof FeedBootstrapMessageLenient>

/**
 * ADR 2 Amendment 1 D14.4 — "your rights changed; re-bootstrap scoped".
 *
 * A DISTINCT message type from {@link FeedResyncRequiredMessage} on purpose:
 * collapsing them makes an authz event look like a performance event, and a
 * re-bootstrap storm after a policy change would be misdiagnosed as backpressure.
 */
export const FeedRescopeMessage = z.object({
  type: z.literal('feedRescope'),
  feedId: z.string().min(1),
  epoch: FeedEpochField,
  /** The seq the rights change occupies in the global log (D14.3). */
  seq: ChangeCursorSeqField,
  cause: z.literal('rights-changed'),
  reason: z.string().optional(),
})
export type FeedRescopeMessage = z.infer<typeof FeedRescopeMessage>

/** ADR 2 D9 — the authority shed load. Also rung 2, different cause. */
export const FeedResyncRequiredMessage = z.object({
  type: z.literal('feedResyncRequired'),
  feedId: z.string().min(1),
  epoch: FeedEpochField,
  cause: z.literal('authority-shed-load'),
  reason: z.string().optional(),
})
export type FeedResyncRequiredMessage = z.infer<typeof FeedResyncRequiredMessage>

/** The cursor a reconnecting replica presents in `hello` so the server can pick
 *  a rung: resume with deltas, or re-bootstrap. Feed identity is part of it —
 *  a bare seq from a foreign feed or a rolled epoch is unresumable, and saying
 *  so needs all three fields. */
export const FeedCursorField = z.object({
  feedId: z.string().min(1),
  epoch: FeedEpochField,
  seq: ChangeCursorSeqField,
})
export type FeedCursorField = z.infer<typeof FeedCursorField>

/**
 * THE ANSWER TO A CURSOR — "resumed; no world follows" (POD-2061).
 *
 * Until this frame existed, every admitted connection was served one
 * `feedBootstrap`, and the client's consumer could therefore treat "the socket
 * opened" as "a world is coming". A `hello` carrying {@link FeedCursorField}
 * makes that promise CONDITIONAL, and a conditional promise nobody states is a
 * client waiting on a world that is never sent.
 *
 * So the two outcomes are both explicit ON THE WIRE, and they are distinguishable
 * by TYPE rather than by a flag: a granted cursor produces this frame and no
 * bootstrap; a refused one produces the ordinary `feedBootstrap` stream and no
 * frame of this type. There is deliberately no `feedResume{ accepted: false }` —
 * a refusal that a client could mishandle by ignoring one boolean is the shape
 * ADR 2 D2 keeps paying for; here, ignoring this frame entirely still leaves a
 * client that heals correctly, because the frame carries no state it needs.
 *
 * `seq` is the position the publisher was connected AT — the client's own cursor
 * when it is granted, echoed back so the grant can be checked rather than
 * assumed. The rows in `(seq, head]` are NOT streamed: they are the client
 * heal's (`/sync/delta`), which is the division of labour this frame
 * exists to make legible. Identity travels with it for the reason every other
 * frame carries it (ADR 2 D1): a position without a feed is meaningless, and one
 * against a rolled epoch is worse, because it looks resumable.
 */
export const FeedResumeMessage = z.object({
  type: z.literal('feedResume'),
  feedId: z.string().min(1),
  epoch: FeedEpochField,
  seq: ChangeCursorSeqField,
})
export type FeedResumeMessage = z.infer<typeof FeedResumeMessage>

/**
 * One row of a v2 change list — frames and the catch-up reply alike.
 *
 * An ALIAS of {@link FeedChangeLenient} rather than a fresh object type, and the
 * alias earns its name: it is what a consumer writes when it means "a change row,
 * whatever kind it turns out to be", and having a name is what stops the next
 * mapper from writing the five keys out again. A strict row is a member of this
 * union, so a producer-typed row is assignable without a cast.
 */
export type FeedChangeRow = FeedChangeLenient

export type FeedServerMessage =
  | FeedDeltaMessage
  | FeedBootstrapMessage
  | FeedRescopeMessage
  | FeedResyncRequiredMessage
  | FeedResumeMessage

export const FEED_MESSAGE_TYPES = [
  'feedDelta',
  'feedBootstrap',
  'feedRescope',
  'feedResyncRequired',
  'feedResume',
] as const

// ---------------------------------------------------------------------------
// Frame-level validation — the rules a shape cannot state
// ---------------------------------------------------------------------------

export type FeedFrameViolation =
  | 'range-inverted'
  | 'floor-above-range'
  | 'row-outside-range'
  | 'rows-unordered'
  | 'upsert-without-value'
  | 'delete-with-value'
  | 'bootstrap-not-positive'

/**
 * Validate a delta or bootstrap frame against the claim it makes.
 *
 * Every rule here is one a shape-only check would pass and a replica would then
 * act on:
 *
 *  - a row outside `(fromSeq, seq]` is a row the frame did not certify, so
 *    applying it advances a cursor over ground nobody evaluated;
 *  - rows whose numbers DECREASE break the replica's single-pass apply (rows
 *    may share a number: every row of a start-up load carries the head's);
 *  - an `upsert` with no value installs `undefined` as an entity;
 *  - a `remove`/`evict` WITH a value is a producer that thinks a deletion
 *    carries state — the ADR 2 D5 confusion this wire exists to prevent;
 *  - a bootstrap chunk carrying anything but `upsert` contradicts D5's safety
 *    proof that a snapshot is positive state.
 *
 * Returns the violations, empty when the frame is honest. Callers on the
 * PRODUCING side assert emptiness; consumers treat non-empty as rung 3
 * (malformed frame → re-bootstrap), never as "drop the bad rows".
 */
export function validateFeedFrame(frame: {
  fromSeq: number
  seq: number
  minAvailableSeq: number
  /** Derived from the arm shape, not restated: a second declaration of what a
   *  change row is would be invisible to every golden fixture. */
  changes: readonly Omit<UnknownFeedChange, 'entity' | 'entityId'>[]
  last?: boolean
}): FeedFrameViolation[] {
  const violations: FeedFrameViolation[] = []
  const isBootstrap = frame.last !== undefined
  if (frame.seq < frame.fromSeq) violations.push('range-inverted')
  // The floor may sit anywhere at or below the frame's stamp: a frame certifying
  // ground the log has since pruned below is exactly what tells a replica to
  // re-bootstrap. A floor ABOVE the stamp is incoherent — the authority claims to
  // have evaluated seqs it also claims not to retain.
  if (frame.minAvailableSeq > frame.seq && frame.seq !== 0) violations.push('floor-above-range')
  let previous = frame.fromSeq
  for (const change of frame.changes) {
    if (change.seq <= frame.fromSeq || change.seq > frame.seq) {
      if (!violations.includes('row-outside-range')) violations.push('row-outside-range')
    }
    // NON-DECREASING, not strictly increasing (wire version 5, POD-6770): rows
    // may share a number. A start-up load is built from the model tables, whose
    // records have no change number of their own, so every row carries the head
    // number the load is stamped with; the replica's own rule (`validateFrame`)
    // has always allowed a shared number. Rows an edge re-admits or evicts share
    // the seq of the change that moved them too (ADR 2 Amendment 1 D14.3): a
    // strict rule refused every frame that carried them, so a catch-up across one
    // machine report stopped sync and a live one forced a re-bootstrap (POD-6834).
    if (change.seq < previous && !violations.includes('rows-unordered')) {
      violations.push('rows-unordered')
    }
    previous = Math.max(previous, change.seq)
    if (change.op === 'upsert') {
      if (change.value === undefined && !violations.includes('upsert-without-value')) {
        violations.push('upsert-without-value')
      }
    } else {
      if (change.value !== undefined && !violations.includes('delete-with-value')) {
        violations.push('delete-with-value')
      }
      if (isBootstrap && !violations.includes('bootstrap-not-positive')) {
        violations.push('bootstrap-not-positive')
      }
    }
  }
  return violations
}

/** True when this frame certifies a range but shows no rows in it — the
 *  watermark case. An EMPTY range (`fromSeq === seq`) is not a watermark: it
 *  certifies nothing and moves no cursor. */
export function isFeedWatermark(frame: {
  fromSeq: number
  seq: number
  changes: readonly unknown[]
}): boolean {
  return frame.changes.length === 0 && frame.seq > frame.fromSeq
}

/**
 * The replica acceptance rule (ADR 2 Amendment 1 D13), stated once.
 *
 * Strictly stronger than v1's "the first change's seq must be cursor + 1": an
 * explicit lower bound also catches a frame that vanished between two accepted
 * ones, which the v1 rule could not see because a frame carrying no rows had
 * nothing to compare.
 */
export function feedFrameAcceptsAt(
  cursor: { feedId: string; epoch: string; seq: number },
  frame: { feedId: string; epoch: string; fromSeq: number },
): boolean {
  return (
    cursor.feedId === frame.feedId && cursor.epoch === frame.epoch && cursor.seq === frame.fromSeq
  )
}
