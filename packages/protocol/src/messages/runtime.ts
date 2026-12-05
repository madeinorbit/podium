import { NativeBindingReceipt } from './native-binding'
import { SessionPostureSchema } from './posture'

export { NativeBindingReceipt } from './native-binding'

import {
  CONTEXT_MAX_ROWS,
  ContextCausalIdentity,
  ContextDetailResult,
  ContextReason,
  ContextSampleIdentity,
  ContextSummary,
  DriverFamilyWire,
  HarnessRef,
  NOT_IN_CONVERSATION_CAUSES,
  type NotInConversationCause,
  ResumeRef,
  SessionIdField,
  sameContextSample,
  TranscriptItem,
  TranscriptItemRef,
} from '@podium/model'
import { z } from 'zod'
import {
  InteractionAnswerOutcome,
  InteractionEvent,
  PendingInteraction,
} from './runtime-interactions'
import { ObservationInputOrigin, ObservationProvenance, ProviderCursor } from './runtime-state'
import { AccessField } from './session-access'

// The interaction contract is one vocabulary with this file; it lives in its own
// module only so the browser can take that half without the daemon plane
// (POD-2470). Re-exported so every daemon-plane consumer still sees one surface.
export * from './runtime-interactions'

/**
 * THE `runtime` MESSAGE FAMILY — the wire projection of the Agent Runtime
 * contract (POD-1761 W1; docs/2026-08-07-agent-runtime-architecture.html §3, §8).
 *
 * ---------------------------------------------------------------------------
 * WHAT IS HERE, AND WHAT IS DELIBERATELY NOT
 * ---------------------------------------------------------------------------
 *
 * Exactly three things cross the wire in W1: TURN RECEIPTS, the RUNTIME EVENT
 * envelope, and PENDING INTERACTIONS with their ask/answer commands. Those are
 * the shapes W2's interactions aggregate and W3's terminal driver need to speak,
 * and no more.
 *
 * NOT HERE, on purpose:
 *   - The driver TAXONOMY (`DriverFamily`, `DriverId`, the `*RuntimeSpec`
 *     shapes, `SelectionContext`). Those are defined once in `@podium/harness`,
 *     beside the manifest that declares them, and re-exported by
 *     `@podium/harness/driver`. Protocol sits BELOW harness and must not import
 *     it, so a copy here would be a third definition site reconciled by hope.
 *     Nothing on this wire needs them yet.
 *   - ATTACH NEGOTIATION. Its first consumer is W5, and a schema arm nothing can
 *     produce is a promise to a client that this build cannot keep.
 *   - `SessionBinding`, lease, health and usage — same rule: no producer, no
 *     consumer, no schema.
 *
 * WHY HERE AND NOT IN the driver tree: that tree is L2 and depends
 * on this one, and its consumers are restricted to the machine host. A server or
 * client that only needs to PARSE a runtime frame must be able to do so without
 * taking a host capability. `ProviderCursor` in this file's neighbour is the
 * standing precedent — the causal observation protocol already lives there.
 *
 * ---------------------------------------------------------------------------
 * TWELVE OF THE THIRTEEN FRAMES ARE ARMS OF `ControlMessage` / `DaemonMessage`
 * AS OF W3
 * ---------------------------------------------------------------------------
 *
 * [decided POD-2019, discharged POD-2021 — the argument is kept because the
 * classification below rests on it.]
 *
 * Those two unions are compile-TOTAL in three places at once: the plane
 * classification tables in `./message-class.ts`, the edge membership sets in
 * `../planes/port-rule.ts`, and every `createDispatcher` over them — including
 * the daemon's control registry, where a mapped type makes a union member
 * without a handler a compile error. W1 kept these frames OUT of the unions for
 * exactly that reason: folding them in would have forced stub handlers into the
 * daemon and a plane classification argued from nothing, in a work item whose
 * acceptance criterion was NO BEHAVIOR CHANGE ANYWHERE.
 *
 * W3 lands the producer (`apps/daemon/src/runtime`) and the consumer
 * (`apps/server/src/modules/sessions/runtime-gateway.ts`), so the classification
 * can now be argued rather than guessed:
 *
 *   - every `runtime*Request` and its `*Result` → `control.command`. They are
 *     correlated request/reply over a live path, exactly like `spawn`,
 *     `memoryBreakdownRequest` and every other session verb. A lost one is a
 *     failed RPC the caller already has to handle, not a durability hole.
 *   - `runtimeEvent` → `control.entity`. POD-2411 makes coarse events
 *     the sole board/recency input after readiness, so the daemon fsync-retains
 *     durable events until the server commits its oplog row and restart checkpoint,
 *     then acknowledges the delivery. Superseded coarse observations travel without
 *     a delivery id (see `isDurableRuntimeEvent`) but retain server projections.
 *     `runtimeFineEvent` is the separate
 *     `stream.live` token-delta frame and is never retained or persisted.
 *   - `runtimeInteractionAsked` stays OUT, and is the reason this section says
 *     twelve rather than thirteen. Its producer is W2's interactions aggregate,
 *     and W1's classification for it — durable-synced, because a blocking ask
 *     nobody recovers is the stuck session §4 exists to abolish — is a claim
 *     about a durable row that does not exist yet. Folding it in now would be
 *     the guessed classification this whole argument avoids.
 */

// ---------------------------------------------------------------------------
// Deliveries and proof
// ---------------------------------------------------------------------------

export const TurnDelivery = z.enum(['when-ready', 'queue', 'interrupt', 'steer', 'at-boundary'])
export type TurnDelivery = z.infer<typeof TurnDelivery>

/** What proved a send was accepted. The MECHANISM is declared so callers can
 *  stop caring which one it was — but a driver may not invent one it never
 *  claimed in its capabilities. */
export const SendProof = z.enum(['protocol-ack', 'sdk-callback', 'hook', 'transcript-echo'])
export type SendProof = z.infer<typeof SendProof>

// ---------------------------------------------------------------------------
// Refusals — synchronous and EXPECTED, not errors
// ---------------------------------------------------------------------------

export const RefusalReason = z.enum([
  'needs_user',
  'lease_held',
  'unsupported',
  'no_resume_ref',
  'session_ended',
  'not_running',
  'staging_failed',
  'busy',
  // APPENDED, and the position matters: the golden fixture samples enum member
  // `min(arm, len-1)` over arms 0..7, so a ninth member added at the END leaves
  // every existing sample byte-identical. See __fixtures__/sampler.ts.
  'no_archive_yet',
  // APPENDED for the same reason, and behind `no_archive_yet` for the same
  // arithmetic: a tenth member at the END leaves every existing golden sample
  // byte-identical. `configure()` with a value the harness cannot take
  // (POD-3081) — the field is real, the value is not.
  'invalid_value',
  // APPENDED, last for the same arithmetic. An interrupt named a turn
  // (POD-6397) and that turn had already ended: nothing was stopped, and the
  // turn running now, if any, was not touched.
  'turn_ended',
])
export type RefusalReason = z.infer<typeof RefusalReason>

export const DELIVERY_FAILURE_CAUSES = [
  'not-accepting-input',
  'unconfirmed',
  'rejected-by-agent',
  // A PROVEN "NO" FROM THE PROGRAM'S OWN EVIDENCE (POD-4887; POD-4819 §6.1 N2b,
  // N3, N4): typed, and not in the agent's conversation. See
  // `NOT_IN_CONVERSATION_CAUSES` for each, and CAP_DELIVERY_NOT_IN_CONVERSATION
  // for who may be told.
  ...NOT_IN_CONVERSATION_CAUSES,
] as const
export type DeliveryFailureCause = (typeof DELIVERY_FAILURE_CAUSES)[number]

export const Refusal = z.object({
  reason: RefusalReason,
  /** Harness detail for diagnostics. NEVER parsed for control flow — that is
   *  what the typed `reason` is for. */
  detail: z.string().optional(),
  /** Direct request-rejection evidence. A newer cause never costs the refusal. */
  cause: z.enum(DELIVERY_FAILURE_CAUSES).optional().catch(undefined),
})
export type Refusal = z.infer<typeof Refusal>

/**
 * WHY A RETRACT CAME TOO LATE (POD-4776). A retract wins only while the daemon
 * has not started typing the row; otherwise it answers with how far the row
 * got: `typing` (the keystrokes went out, the outcome is still coming),
 * `delivered` (the agent has it) or `failed` (it already settled as a failure,
 * which may itself mean "typed, not proven"). The row's own delivery outcome
 * still travels on its own path; this only tells the retract why it lost.
 */
export const RetractTooLate = z.enum(['typing', 'delivered', 'failed'])
export type RetractTooLate = z.infer<typeof RetractTooLate>

/** A retract's answer, by row id: withdrawn before typing, or refused. A
 *  refusal carrying `tooLate` is the daemon's word that the row got that far;
 *  one without it (an older daemon, no handle) says only that it was not
 *  withdrawn. */
export const DeliveryCancelResult = z.union([
  z.object({ ok: z.literal(true) }),
  Refusal.extend({ tooLate: RetractTooLate.optional() }),
])
export type DeliveryCancelResult = z.infer<typeof DeliveryCancelResult>

// ---------------------------------------------------------------------------
// The four send outcomes
// ---------------------------------------------------------------------------

/**
 * `send` resolves to exactly one of accepted / queued / refused / unverified.
 *
 * `unverified` is the two-generals gap made explicit instead of retried into a
 * lie: the keystrokes were delivered but acceptance could not be proven inside
 * the window. It is TERMINAL-FAMILY ONLY, which the conformance suite's
 * permitted-failures table enforces in both directions.
 *
 * `deliveredAs` appears on every non-refused arm because a driver that degraded
 * `steer` to `queue` must SAY SO — no silent substitution.
 */
/**
 * THE PROGRAM'S OWN IDS FOR A MESSAGE, ON THE WIRE (POD-4841). Optional, and
 * never able to cost the frame it rides on: a list this build cannot read is
 * dropped (`catch`) and the receipt or outcome beside it parses as before. An
 * older peer strips the field, for the rolling-upgrade reason `cause` gives.
 */
const HarnessRefWire = HarnessRef.optional().catch(undefined)

export const TurnReceipt = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('accepted'),
    turnEpoch: z.number().int().nonnegative(),
    deliveredAs: TurnDelivery,
    provenBy: SendProof,
    /** The agent's transcript entry that IS this send, when the driver could
     *  identify it (POD-4774). Absent means unidentified, never guessed. */
    transcriptItem: TranscriptItemRef.optional(),
    /** The program's own ids for this send, when it gave any (POD-4841). */
    harnessRef: HarnessRefWire,
    at: z.string().datetime(),
    /** Admission is held outside history. A newer hold never costs the receipt. */
    held: z.enum(['memory', 'durable']).optional().catch(undefined),
  }),
  z.object({
    outcome: z.literal('queued'),
    position: z.number().int().nonnegative(),
    deliveredAs: TurnDelivery,
    at: z.string().datetime(),
  }),
  z.object({ outcome: z.literal('refused'), refusal: Refusal }),
  z.object({
    outcome: z.literal('unverified'),
    deliveredAs: TurnDelivery,
    /** How long the driver already waited. A bare "we don't know" pushes the
     *  same guess onto every caller, which is what this outcome exists to stop. */
    verificationWindowMs: z.number().int().nonnegative(),
    at: z.string().datetime(),
  }),
])
export type TurnReceipt = z.infer<typeof TurnReceipt>

// ---------------------------------------------------------------------------
// Failure vocabulary
// ---------------------------------------------------------------------------

export const TurnFailureReason = z.enum([
  'rate-limit',
  'auth-expired',
  'context-overflow',
  'provider-error',
  'timeout',
  'interrupted',
])
export type TurnFailureReason = z.infer<typeof TurnFailureReason>

/** ONE ROUTING RULE keeps sessions unstuck: `needs-human` failures materialize
 *  as PendingInteractions (auth-expired → `login`, context-overflow →
 *  `recovery`). */
export const FailureDisposition = z.enum(['retryable', 'needs-human', 'fatal'])
export type FailureDisposition = z.infer<typeof FailureDisposition>

export const TurnEvent = z.discriminatedUnion('ev', [
  z.object({
    ev: z.literal('started'),
    turnEpoch: z.number().int().nonnegative(),
    origin: ObservationInputOrigin,
  }),
  z.object({
    ev: z.literal('completed'),
    turnEpoch: z.number().int().nonnegative(),
    verdict: z.enum(['done', 'question', 'approval', 'open_todos', 'interrupted']),
  }),
  z.object({
    ev: z.literal('failed'),
    turnEpoch: z.number().int().nonnegative(),
    reason: TurnFailureReason,
    disposition: FailureDisposition,
    detail: z.string().optional(),
  }),
])
export type TurnEvent = z.infer<typeof TurnEvent>

export const ExitClassification = z.enum(['clean', 'crashed', 'killed', 'oom'])
export type ExitClassification = z.infer<typeof ExitClassification>

/** Process failure is its OWN channel: a process tree dying is not a turn
 *  outcome. Transport failures are deliberately absent — a session may be alive
 *  and adoptable while the path to it is down, and conflating the two is how
 *  ghost sessions happen. */
export const ProcessEvent = z.discriminatedUnion('ev', [
  z.object({
    ev: z.literal('exited'),
    code: z.number().int().nullable(),
    signal: z.string().nullable(),
    classification: ExitClassification,
  }),
  z.object({ ev: z.literal('oomKilled'), scopeUnit: z.string().optional() }),
  z.object({ ev: z.literal('adopted'), bindingVersion: z.number().int().nonnegative() }),
])
export type ProcessEvent = z.infer<typeof ProcessEvent>

// ---------------------------------------------------------------------------
// The causal envelope and the event stream
// ---------------------------------------------------------------------------

/** Every read is causally enveloped. Reuses the neighbouring causal observation
 *  protocol rather than minting a second cursor vocabulary — only the cursor
 *  MATERIAL differs per family, and that difference is already inside
 *  `ProviderCursor`. */
export const CausalEnvelope = z.object({
  /** EVENT-time, never observe-time: observe-time stamping is what makes a
   *  reattach restamp every session to "now". */
  at: z.string().datetime(),
  provenance: ObservationProvenance,
  cursor: ProviderCursor,
  observerGeneration: ContextCausalIdentity.shape.observerGeneration,
  turnEpoch: ContextCausalIdentity.shape.turnEpoch,
})
export type CausalEnvelope = z.infer<typeof CausalEnvelope>

/** Additive, versioned context vocabulary for delivery wiring. Only negotiate
 * this capability when clear observations and snapshot replay are both wired.
 * An older peer's absent field means unavailable, never a measured zero.
 * New frames/event arms must be capability gated; don't send them to old peers.
 */
export const CAP_CONTEXT_OBSERVATION_V1 = 'context.observation.v1'
/** Explicit cheap summary / potentially token-counting breakdown reads, with
 * cancellation. Observation support alone does not promise these frames. */
export const CAP_CONTEXT_READ_V1 = 'context.read.v1'
function refineContextCausality(
  value: CausalEnvelope,
  context: ContextSummary,
  ctx: z.RefinementCtx,
): void {
  const revision =
    context.status === 'available'
      ? context.sample
      : context.status === 'pending' || context.status === 'unavailable'
        ? context.revision
        : undefined
  if (
    revision &&
    (revision.observerGeneration !== value.observerGeneration ||
      revision.turnEpoch !== value.turnEpoch)
  ) {
    ctx.addIssue({ code: 'custom', message: 'Context revision must match its causal envelope' })
  }
}
export const ContextObservation = CausalEnvelope.extend({ context: ContextSummary }).superRefine(
  (value, ctx) => refineContextCausality(value, value.context, ctx),
)
export type ContextObservation = z.infer<typeof ContextObservation>
/** Signal is local-only and is never serialized. Transport deadlines may be
 * shorter. Summary is explicit/coalesced and must not imply a full native read.
 */
export const ContextSummaryRequest = z.object({ timeoutMs: z.number().int().min(1).max(60_000) })
export const ContextDetailRequest = ContextSummaryRequest.extend({
  sample: ContextSampleIdentity,
  maxRows: z.number().int().min(1).max(CONTEXT_MAX_ROWS),
})
export type ContextDetailRequest = z.infer<typeof ContextDetailRequest>
export const ContextSummaryReadResult = z.union([
  z.object({ status: z.literal('observation'), observation: ContextObservation }),
  z.object({ status: z.enum(['cancelled', 'refused']), reason: ContextReason }),
])
export { ContextDetailResult }

/** One generic read; no native operation or payload crosses this boundary. */
export const ContextReadRequest = z.discriminatedUnion('intent', [
  ContextSummaryRequest.extend({ intent: z.literal('summary') }),
  ContextDetailRequest.extend({ intent: z.literal('breakdown') }),
])
export type ContextReadRequest = z.infer<typeof ContextReadRequest>
export const ContextReadResult = z.discriminatedUnion('intent', [
  z.object({ intent: z.literal('summary'), result: ContextSummaryReadResult }),
  z.object({ intent: z.literal('breakdown'), result: ContextDetailResult }),
])
export type ContextReadResult = z.infer<typeof ContextReadResult>
export const CONTEXT_READ_MAX_BYTES = 256 * 1024

/** Failure answers describe this request, never a replacement session fact. */
export function contextReadFailure(
  read: ContextReadRequest,
  status: 'cancelled' | 'refused' | 'superseded' | 'unavailable' | 'unsupported',
  code: string,
  message: string,
): ContextReadResult {
  const reason = { code, message }
  return read.intent === 'breakdown'
    ? { intent: 'breakdown', result: { version: 1, sample: read.sample, status, reason } }
    : { intent: 'summary', result: { status: status === 'cancelled' ? status : 'refused', reason } }
}

/** Admit normalized answers only. Native payload validation stays in adapters.
 * Check size before walking the schema; never truncate accounting into a lie. */
export function admitContextReadResult(
  read: ContextReadRequest,
  input: unknown,
): ContextReadResult {
  const refuse = () =>
    contextReadFailure(
      read,
      'refused',
      'invalid-response',
      'Context answer exceeds its bounds or does not match the request',
    )
  try {
    const json = JSON.stringify(input)
    if (json === undefined || json.length > CONTEXT_READ_MAX_BYTES) return refuse()
    let bytes = 0
    for (const char of json) {
      const cp = char.codePointAt(0) ?? 0
      bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
      if (bytes > CONTEXT_READ_MAX_BYTES) return refuse()
    }
    const parsed = ContextReadResult.safeParse(input)
    if (!parsed.success || parsed.data.intent !== read.intent) return refuse()
    const answer = parsed.data
    if (read.intent === 'breakdown' && answer.intent === 'breakdown') {
      if (!sameContextSample(read.sample, answer.result.sample))
        return contextReadFailure(
          read,
          'superseded',
          'superseded',
          'The requested context sample changed',
        )
      if (
        answer.result.status === 'available' &&
        (answer.result.composition?.rows.length ?? 0) > read.maxRows
      )
        return refuse()
    }
    return answer
  } catch {
    return refuse()
  }
}
export const SessionContextReadInput = z.object({
  sessionId: z.string().min(1).max(256).pipe(SessionIdField),
  read: ContextReadRequest,
})
export type SessionContextReadInput = z.infer<typeof SessionContextReadInput>

export const RuntimeContextReadRequestMessage = SessionContextReadInput.extend({
  type: z.literal('runtimeContextReadRequest'),
  requestId: z.string().min(1).max(256),
})
export type RuntimeContextReadRequestMessage = z.infer<typeof RuntimeContextReadRequestMessage>
export const RuntimeContextReadCancelMessage = z.object({
  type: z.literal('runtimeContextReadCancel'),
  requestId: z.string().min(1).max(256),
  sessionId: SessionContextReadInput.shape.sessionId,
})
export const RuntimeContextReadResultMessage = z.object({
  type: z.literal('runtimeContextReadResult'),
  requestId: z.string().min(1).max(256),
  sessionId: SessionContextReadInput.shape.sessionId,
  result: ContextReadResult,
})
export type RuntimeContextReadResultMessage = z.infer<typeof RuntimeContextReadResultMessage>

export const TranscriptItemDelta = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('complete'), item: TranscriptItem }),
  z.object({
    kind: z.literal('delta'),
    itemId: z.string().min(1),
    textDelta: z.string(),
  }),
  /** An item that EXISTS and is still running — a tool call between its start
   *  and its result. Live-only, like `delta`, and superseded by the `complete`
   *  that carries the same stream identity (POD-2293). */
  z.object({ kind: z.literal('partial'), item: TranscriptItem }),
])
export type TranscriptItemDelta = z.infer<typeof TranscriptItemDelta>

export const CwdChanged = z.object({
  ev: z.literal('cwd-changed'),
  cwd: z.string().min(1),
  // Full native worktree facts from the daemon's git classification (the only
  // side that can run git here). Mirrors SessionCwdMessage so the contract-only
  // projection can update the session row and adopt the issue worktree without
  // the legacy frame. All optional for rolling upgrades: absent means "cwd only",
  // which degrades to prior grouping without adoption.
  kind: z.enum(['main', 'worktree', 'none']).optional(),
  branch: z.string().optional(),
  repoRoot: z.string().optional(),
  explicit: z.boolean().optional(),
})
export const GitActivity = z.object({
  ev: z.literal('git-activity'),
  /** READONLY on the wire as well as in the contract: these are observations,
   *  and a consumer that mutates the list it was handed corrupts every other
   *  consumer of the same fanned-out frame. */
  commits: z.array(z.string()).readonly(),
  touchedFiles: z.array(z.string()).readonly(),
})

/**
 * ONE EVENT STREAM PER SESSION, every arm causally enveloped.
 *
 * The `state` arm carries the EXISTING normalized `AgentStateEvent` vocabulary
 * rather than a parallel one. It is typed here as an open record because that
 * vocabulary is defined in `packages/harness` (L2), which this package sits
 * below — the same directional constraint that put these schemas here in the
 * first place. the driver contract re-narrows it to `AgentStateEvent` at its
 * own boundary, where the import is legal.
 */
export const SessionMetadataChange = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('title'), source: z.enum(['osc', 'native']), title: z.string() }),
  z.object({
    kind: z.literal('model'),
    source: z.enum(['transcript', 'native']),
    model: z.string(),
    effort: z.string().optional(),
  }),
  z.object({ kind: z.literal('color'), source: z.literal('transcript'), color: z.string() }),
  z.object({ kind: z.literal('context'), source: z.literal('transcript'), percent: z.number() }),
  z.object({
    kind: z.literal('context-observation'),
    context: ContextSummary,
    /** The native observation envelope when the runtime stream cursor differs.
     * Omission means the event envelope itself is the observation source. */
    source: CausalEnvelope.optional(),
  }),
])
export type SessionMetadataChange = z.infer<typeof SessionMetadataChange>

function refineMetadataContext(
  value: CausalEnvelope & { change: SessionMetadataChange },
  ctx: z.RefinementCtx,
): void {
  if (value.change.kind !== 'context-observation') return
  const source = value.change.source ?? value
  if (source.observerGeneration !== value.observerGeneration) {
    ctx.addIssue({
      code: 'custom',
      path: ['change', 'source'],
      message: 'Context source must belong to the admitted observer generation',
    })
    return
  }
  refineContextCausality(source, value.change.context, ctx)
}

export const SessionMetadataObservation = z
  .intersection(
    CausalEnvelope,
    z.object({
      t: z.literal('metadata'),
      change: SessionMetadataChange,
    }),
  )
  .superRefine(refineMetadataContext)
export type SessionMetadataObservation = z.infer<typeof SessionMetadataObservation>

/** Retain native event time/cursor while a runtime stream advances separately. */
export function contextObservationFromMetadata(
  event: SessionMetadataObservation,
): ContextObservation | undefined {
  if (event.change.kind !== 'context-observation') return undefined
  const parsed = SessionMetadataObservation.safeParse(event)
  if (!parsed.success || parsed.data.change.kind !== 'context-observation') return undefined
  const source = parsed.data.change.source ?? parsed.data
  return {
    at: source.at,
    provenance: source.provenance,
    cursor: source.cursor,
    observerGeneration: source.observerGeneration,
    turnEpoch: source.turnEpoch,
    context: parsed.data.change.context,
  }
}

/**
 * WHY A `failed` DELIVERY FAILED, when the daemon can say (POD-4775).
 *
 *  - `not-accepting-input` the agent never took input, so nothing was typed.
 *  - `unconfirmed`         the text may have been typed and nothing proved it
 *                          landed. Not a failure at all to the server, which
 *                          records the message `unknown`: retyping it could
 *                          open a duplicate turn, and it may still arrive.
 *  - `rejected-by-agent`   the program refused our request explicitly and
 *                          recorded nothing (§6.1 N2).
 *  - `dropped-by-agent`, `not-recorded`, `agent-exited` (POD-4887): typed,
 *                          and proven NOT in the conversation by the program's
 *                          own evidence (§6.1 N2b, N3, N4). A real failure,
 *                          safe to resend. Only sent to a server that accepted
 *                          {@link CAP_DELIVERY_NOT_IN_CONVERSATION}.
 *
 * Carried as a plain optional string beside the outcome, never as a new
 * outcome arm: an older server strips a field it does not know and reads the
 * `failed` it always read, and a value a newer daemon adds reaches this server
 * as a string it ignores rather than a frame it rejects.
 */
/*
 * THE PROGRAM'S OWN IDS FOR THE ROW (POD-4841): `harnessRef` on the delivery
 * arm, on any outcome — the turn id of a steer that ended unconfirmed is what
 * a later look-up needs most. Each id is the program's for this message only.
 * A later outcome for the same row may carry more; the server keeps them all.
 */
/*
 * WHICH TRANSCRIPT ITEM A `delivered` ROW BECAME (POD-4774): `transcriptItem`
 * on the delivery arm, set only on `delivered` and only when the daemon paired
 * the typed text with the agent's own record of it. An optional object field,
 * never a new arm, for the rolling-upgrade reason `cause` gives below: an older
 * server strips it and settles the row as it always did.
 */
/*
 * THE PROGRAM TOOK THE ROW, NOT RECORDED YET (POD-4886; POD-4819 §4): outcome
 * `accepted` on the delivery arm, with `held` saying how the program holds it
 * (`memory` | `durable`). Not a settlement: `delivered` or `failed` follows.
 *
 * A NEW OUTCOME VALUE, SO IT IS NEGOTIATED. A server that does not know it
 * refuses the whole frame. So the daemon sends it only on a link whose server
 * accepted {@link CAP_DELIVERY_ACCEPTED} in the handshake, and on any other
 * link sends nothing for the hold — today's behaviour. `held` is a plain
 * optional string, like `cause`: a value a newer daemon adds reaches this
 * server as a string it ignores.
 *
 * AND IT IS LIVE-ONLY, never retained (`isDurableRuntimeEvent`). The daemon's
 * outbox journal is parsed at boot by whichever build runs next; an older
 * daemon, rolled back to, would refuse to start on a value it cannot read.
 * Losing one to a link drop costs a status, never a verdict: the row's
 * settlement is retained as ever, and the server moves forward only.
 */
/*
 * A PROVEN "NO" IS NEGOTIATED TOO (POD-4887). The cause is a plain string, so
 * any server parses the frame; but a server built before these causes reads
 * any cause it does not know as "never typed" and tells the sender so, which
 * claims more than the proof does. So the daemon sends them only on a link
 * whose server accepted this capability, and on any other link sends
 * `unconfirmed` instead — the message `unknown` there, today's handling.
 * Checked at every write, since a retained outcome may replay into another
 * link.
 */
/** Link capability (POD-4887): this server reads the causes in
 *  `NOT_IN_CONVERSATION_CAUSES` on a `failed` delivery outcome. */
export const CAP_DELIVERY_NOT_IN_CONVERSATION = 'delivery.not-in-conversation'

/** Link capability (POD-4886): this server reads the delivery outcome
 *  `accepted`. The daemon offers it; the server's acceptance licenses it. */
export const CAP_DELIVERY_ACCEPTED = 'delivery.accepted'

export const RuntimeEventBody = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('binding'),
    resume: ResumeRef,
    confidence: z.enum(['exact', 'heuristic']),
    bindingVersion: z.number().int().nonnegative(),
    ackRequested: z.boolean().optional(),
    receipt: NativeBindingReceipt.optional(),
  }),
  z.object({
    t: z.literal('delivery'),
    rowId: z.string().min(1),
    outcome: z.enum(['accepted', 'delivered', 'failed', 'dropped']),
    held: z.string().optional(),
    reason: z.string().optional(),
    cause: z.string().optional(),
    transcriptItem: TranscriptItemRef.optional(),
    harnessRef: HarnessRefWire,
  }),
  z.object({ t: z.literal('state'), change: z.record(z.string(), z.unknown()) }),
  z.object({ t: z.literal('item'), item: TranscriptItemDelta }),
  z.object({
    t: z.literal('transcript-reset'),
    items: z.array(TranscriptItem).readonly(),
    tail: z.string().optional(),
  }),
  z.object({ t: z.literal('interaction'), ev: InteractionEvent }),
  z.object({ t: z.literal('turn'), ev: TurnEvent }),
  z.object({ t: z.literal('process'), ev: ProcessEvent }),
  z.object({ t: z.literal('workspace'), ev: z.union([CwdChanged, GitActivity]) }),
  z.object({
    t: z.literal('open-url'),
    // Full native browser-open identity. A URL-only event cannot replace the
    // login callback protocol: requestId preserves dismissal/callback routing
    // and reconnect idempotence, callbackTarget preserves the loopback
    // paste-back capability, expiresAt preserves the user-visible expiry, and
    // intent preserves login-versus-link affordance. All but url/intent are
    // optional for rolling upgrades; absent degrades to a link-only offer with
    // no callback capability.
    ev: z.object({
      url: z.string(),
      intent: z.enum(['login', 'link']),
      requestId: z.string().min(1).optional(),
      callbackTarget: z
        .object({
          host: z.enum(['localhost', '127.0.0.1', '::1']),
          port: z.number().int().min(1).max(65_535),
          path: z.string().startsWith('/'),
        })
        .optional(),
      expiresAt: z.number().int().positive().optional(),
    }),
  }),
  z.object({ t: z.literal('metadata'), change: SessionMetadataChange }),
])
export type RuntimeEventBody = z.infer<typeof RuntimeEventBody>

export const RuntimeEvent = z
  .intersection(CausalEnvelope, RuntimeEventBody)
  .superRefine((value, ctx) => {
    if (value.t === 'metadata') refineMetadataContext(value, ctx)
  })
export type RuntimeEvent = z.infer<typeof RuntimeEvent>

/**
 * Daemon retention, independent of the server's coarse-event projection path.
 * State and cwd-changed workspace observations are superseded by later
 * observations: send them live, without a delivery id, fsync, retry or
 * acknowledgement. They can be lost across a link drop. Fine item fragments
 * remain live-only too.
 *
 * Git-activity is the workspace exception: commits are additive, not
 * superseded — a dropped git-activity is a lost commit attribution no later
 * observation repairs. It is retained like any other one-shot effect so late
 * Git results survive a link drop as well as a turn boundary. Cwd-changed
 * stays live-only: the next move supersedes it, and the snapshot/bootstrap
 * carries the current workdir for reconnect.
 *
 * Bootstrap overrides the coarse kind: the server needs it to admit a replacement
 * observer generation, so losing it can strand later durable events as well.
 *
 * Complete items remain durable: transcriptDelta is also lossy while offline,
 * and native history cannot reconstruct Podium-generated SDK interruption notes.
 * Turn starts admit the next epoch; turn failures drive attention. Neither is
 * replaced by a transcript mirror. Receipts, process boundaries, interactions
 * and open-url requests are likewise one-shot effects, not replaceable snapshots.
 * Metadata is retained too: the native sources emit on change, so a dropped
 * update is not guaranteed to be repeated while the connection remains open.
 */
export function isDurableRuntimeEvent(event: RuntimeEvent): boolean {
  if (isRuntimeFineEvent(event)) return false
  if (event.provenance === 'bootstrap') return true
  switch (event.t) {
    case 'state':
      return false
    case 'workspace':
      // Git-activity is additive (one lost event is one lost commit ledger);
      // cwd-changed is superseded (the next move replaces it).
      return event.ev.ev === 'git-activity'
    case 'delivery':
      // `accepted` is live-only: see CAP_DELIVERY_ACCEPTED. Every settlement
      // is retained until acknowledged.
      return event.outcome !== 'accepted'
    case 'metadata':
    case 'binding':
    case 'process':
    case 'interaction':
    case 'open-url':
    case 'item':
    case 'transcript-reset':
    case 'turn':
      return true
    default: {
      const unclassified: never = event
      throw new Error(`Unclassified runtime event: ${unclassified}`)
    }
  }
}

/**
 * The only payloads legal on the live-only fine plane.
 *
 * BOTH ARMS ARE LIVE-ONLY BY THE SAME ARGUMENT, which is why they share a plane
 * rather than each getting one. A `delta` is a fragment of an item still being
 * written; a `partial` is a whole item still being run — a tool call between its
 * start and its result. Neither is durable, neither is acknowledged, neither is
 * replayed on bootstrap, and each is retired by the `complete` carrying the same
 * stream identity. What the durable coarse stream commits is unchanged: complete
 * items only (POD-2293).
 */
export const RuntimeFineEvent = z.intersection(
  CausalEnvelope,
  z.object({
    t: z.literal('item'),
    item: z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('delta'),
        itemId: z.string().min(1),
        textDelta: z.string(),
      }),
      z.object({ kind: z.literal('partial'), item: TranscriptItem }),
    ]),
  }),
)
export type RuntimeFineEvent = z.infer<typeof RuntimeFineEvent>

/**
 * A file attached to a turn. `path` is where it was staged on the agent's
 * machine; a chat upload held on the server (POD-2148) has none until the
 * server stages it there at delivery, under its `id`. Optional and additive:
 * every stored or queued ref that predates it still parses.
 */
export const RuntimeAttachmentRef = z.object({
  id: z.string().min(1),
  path: z.string().min(1).optional(),
  filename: z.string().min(1),
  mediaType: z.string().min(1),
  kind: z.enum(['image', 'file']),
})
export type RuntimeAttachmentRef = z.infer<typeof RuntimeAttachmentRef>

/** A ref staged on the session's machine: what a daemon is handed and answers. */
export const StagedAttachmentRef = RuntimeAttachmentRef.required({ path: true })
export type StagedAttachmentRef = z.infer<typeof StagedAttachmentRef>

export const RuntimeAttachmentSource = z.object({
  dataBase64: z.string().max(10 * 1024 * 1024),
  filename: z.string().min(1),
  mediaType: z.string().min(1),
  /** The id to stage under (POD-2148): a chat upload keeps its own id, so a
   *  re-forward lands on the same path. Absent = the daemon mints one; a daemon
   *  that predates the field mints one too, which the server detects. */
  id: z.string().uuid().optional(),
})
export type RuntimeAttachmentSource = z.infer<typeof RuntimeAttachmentSource>

/**
 * WHICH PLANE AN EVENT BELONGS ON — asked in ONE place (POD-2293).
 *
 * Five call sites decide this: the three headless daemon translators, the
 * terminal driver's emitter, and the server's durable gate. They must agree
 * exactly, because a producer and the gate disagreeing is not a cosmetic drift
 * — an event the producer sends as durable and the gate treats as live-only is
 * retained and acknowledged forever by a daemon whose ack never comes, and one
 * sent as live-only but expected as durable silently leaves the restart head
 * behind. They were five copies of `item.kind === 'delta'` before the `partial`
 * arm existed; this is the predicate all five now read.
 */
export function isRuntimeFineEvent(event: RuntimeEvent): event is RuntimeFineEvent {
  return event.t === 'item' && event.item.kind !== 'complete'
}

// ---------------------------------------------------------------------------
// The frames
// ---------------------------------------------------------------------------
//
// Each carries a `requestId` where it is half of a correlated pair, matching
// every other session verb on the host edge. They are exported INDIVIDUALLY
// because `ControlMessage`/`DaemonMessage` are `z.discriminatedUnion`s over
// member schemas — a nested union cannot be an arm of one.

/** server → daemon: deliver one turn through the contract. */
export const RuntimeSendRequestMessage = z.object({
  type: z.literal('runtimeSendRequest'),
  rowId: z.string().min(1).optional(),
  deliveryRecovery: z.boolean().optional(),
  initialPrompt: z.boolean().optional(),
  requestId: z.string(),
  /**
   * Stable delivery identity, distinct from the one-shot RPC correlation id.
   *
   * `.min(1)` because the EMPTY STRING is not an identity (POD-2297 review, 5).
   * A driver that loses this turn reports it by id, and the abandonment frame
   * requires ids of `.min(1)` — so an empty one would be wire-legal on the way
   * in and unreportable on the way out, landing the turn in the log-only bucket
   * with no receipt correction. Nothing emits one today; this closes the door
   * rather than relying on that staying true.
   */
  turnId: z.string().min(1),
  sessionId: z.string().min(1).pipe(SessionIdField),
  text: z.string(),
  origin: ObservationInputOrigin,
  delivery: TurnDelivery,
  attachments: z.array(StagedAttachmentRef).optional(),
  // HEADLESS PER-TURN POLICY (POD-4386). All optional; absent means absent.
  // Carried so superagent/shipwright turns can migrate off the legacy headless
  // port onto the driver-contract WS relay without losing per-turn tool, MCP,
  // permission, conversation or durable-identity semantics.
  //
  // `allowedTools`, `permissionMode` and `structuredPermissions` are one
  // vendor's words for the launch terms that `posture` now states (POD-6858).
  // A server still sends them beside `posture`, and the headless digest is
  // still minted over them, because a daemon that predates posture reads them.
  // LEGACY(remove-after: 2027-02): pre-posture servers and daemons speak this; removing it drops them
  allowedTools: z.array(z.string()).optional(),
  // LEGACY(remove-after: 2027-02): pre-posture servers and daemons speak this; removing it drops them
  permissionMode: z.string().optional(),
  toolPolicy: z.literal('none').optional(),
  mcpConfig: z.string().optional(),
  resumeValue: z.string().optional(),
  sessionUuid: z.string().optional(),
  accountId: z.string().optional(),
  requestDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // LEGACY(remove-after: 2027-02): pre-posture servers and daemons speak this; removing it drops them
  structuredPermissions: z.literal(true).optional(),
  // HEADLESS PER-TURN PROMPT CHANNELS + BUDGET (this issue). All optional;
  // absent means absent. Appended at the END so existing golden samples stay
  // byte-identical.
  contextPrompt: z.string().optional(),
  systemPrompt: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  // Per-turn model/effort ride the contract as plain strings (mapped from
  // TurnInput.overrides on the way in, reconstructed as supported() on the
  // way out). Optional; absent means "session sticky".
  model: z.string().optional(),
  effort: z.string().optional(),
  /**
   * On a recovery (POD-4886; POD-4819 §9): the program holds this row durably,
   * as an earlier owner reported. The daemon types nothing and watches for its
   * record again. Appended at the END; an older daemon strips it and settles
   * the recovery as unconfirmed, as it always did.
   */
  held: z.literal('durable').optional(),
  /**
   * THE TURN'S CREDENTIAL (POD-6733; credential management §8): the access the
   * server resolved for the session's owner when the turn was sent. A
   * per-turn driver starts a process for every turn, and a session the daemon
   * re-adopted after a restart never gets its establish frame again, so a
   * headless turn carries it each time. A secret, so never part of
   * `requestDigest` (`accountId` names the login) and never logged. Absent:
   * the daemon applies the access it holds for the session, if any.
   */
  access: AccessField.optional(),
  /**
   * THE TURN'S LAUNCH TERMS, in Podium's words (POD-6858,
   * harness-session-posture.md §4.3): how far the agent goes without asking.
   * A turn's posture wins over its session's. Never part of `requestDigest`:
   * an older daemon strips it before it recomputes the digest, so the digest
   * stays over the legacy fields above. Appended at the END; an older daemon
   * strips it and reads `permissionMode` as before, and an older server sends
   * none, which the daemon derives from `permissionMode`.
   */
  posture: SessionPostureSchema.optional(),
  /**
   * On a recovery (POD-7957): the `database_id` of the daemon database the
   * server first handed this row to. A daemon whose database has that id and
   * no record of the row knows the row never reached it, and types it. Never
   * part of `requestDigest`. Appended at the END; an older daemon strips it and
   * settles the recovery as unconfirmed, as it always did.
   */
  deliveryJournal: z.string().min(1).optional(),
})
export type RuntimeSendRequestMessage = z.infer<typeof RuntimeSendRequestMessage>

/** A distinct command prevents old daemons from stripping recovery metadata
 * and treating a migration import as permission to type again. */
export const RuntimeDurableSendRequestMessage = RuntimeSendRequestMessage.extend({
  type: z.literal('runtimeDurableSendRequest'),
  rowId: z.string().min(1),
  deliveryRecovery: z.boolean(),
  initialPrompt: z.boolean(),
})
export type RuntimeDurableSendRequestMessage = z.infer<typeof RuntimeDurableSendRequestMessage>

export const RuntimeStageAttachmentRequestMessage = z.object({
  type: z.literal('runtimeStageAttachmentRequest'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  source: RuntimeAttachmentSource,
})
export type RuntimeStageAttachmentRequestMessage = z.infer<
  typeof RuntimeStageAttachmentRequestMessage
>

/**
 * server → daemon: pull a daemon-held delivery back before it is typed (`cancelRowId`), without
 * stopping any turn. Stopping a turn is the `session.interrupt` machine command (POD-7675); this
 * frame stays until sends are redesigned.
 */
export const RuntimeInterruptRequestMessage = z.object({
  type: z.literal('runtimeInterruptRequest'),
  cancelRowId: z.string().min(1),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
})
export type RuntimeInterruptRequestMessage = z.infer<typeof RuntimeInterruptRequestMessage>

/**
 * server → daemon: compact the session's context now (POD-7657), the way the
 * harness's own compaction command would. Answered by
 * {@link RuntimeLifecycleResultMessage}: accepted, or a typed refusal
 * (`unsupported` for a driver that cannot, `busy` while a turn runs). The
 * compaction itself is observed on the causal stream. Sent only to a daemon
 * that accepted {@link CAP_RUNTIME_COMPACT}.
 */
export const CAP_RUNTIME_COMPACT = 'runtime.compact.v1'
export const RuntimeCompactRequestMessage = z.object({
  type: z.literal('runtimeCompactRequest'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
})
export type RuntimeCompactRequestMessage = z.infer<typeof RuntimeCompactRequestMessage>

export const RuntimeAnswerRequestMessage = z.object({
  type: z.literal('runtimeAnswerRequest'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  interactionId: z.string().min(1),
  principal: z.object({ kind: z.enum(['user', 'agent', 'system']), ref: z.string() }).optional(),
  answer: z.record(z.string(), z.unknown()),
})
export type RuntimeAnswerRequestMessage = z.infer<typeof RuntimeAnswerRequestMessage>

export const RuntimeLifecycleRequestMessage = z.object({
  type: z.literal('runtimeLifecycleRequest'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  verb: z.enum(['stop', 'hibernate', 'kill']),
})
export type RuntimeLifecycleRequestMessage = z.infer<typeof RuntimeLifecycleRequestMessage>

/**
 * server → daemon: change a RUNNING session's sticky settings (POD-3081).
 *
 * ONE FIELD AT A TIME IS NOT REQUIRED, and every field is optional, because the
 * contract's `ConfigureRequest` is a PATCH: naming only `effort` must leave the
 * model alone. A frame that carried the whole policy would make "change the
 * effort" indistinguishable from "set the model to whatever the server last
 * believed it was", and the server's belief can be stale — the daemon is the
 * side that owns the live session.
 *
 * `permissionMode` rides the same frame as the other two even though no driver
 * on the product path accepts it today, because leaving it out would mean a new
 * frame the day one does — and grok's `session/set_mode` already implements it
 * behind the contract. The daemon forwards whatever it is given and the DRIVER
 * decides; a frame that filtered fields would be a second, staler copy of every
 * driver's capability declaration.
 */
export const RuntimeConfigureRequestMessage = z.object({
  type: z.literal('runtimeConfigureRequest'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  permissionMode: z.string().min(1).optional(),
})
export type RuntimeConfigureRequestMessage = z.infer<typeof RuntimeConfigureRequestMessage>

/**
 * ATTACH STILL HAS NO FRAME. SNAPSHOT NOW DOES (POD-2023, discharging the W5
 * precondition recorded above).
 *
 * ---------------------------------------------------------------------------
 * WHY THE PRECONDITION HAD TO BE DISCHARGED HERE
 * ---------------------------------------------------------------------------
 *
 * Snapshot remains the folded recovery/read primitive. Coarse delivery no
 * longer depends on snapshot reconstruction: the acknowledged daemon outbox
 * preserves individual turn/git/activity edges that a folded snapshot cannot.
 * A snapshot is still how a consumer obtains current state and an ordered
 * cursor when it has no prior head.
 *
 * ATTACH STAYS OUT for W1's original reason, unchanged: `attach()` is
 * implemented on the driver and exercised by the corpus, and nothing on the
 * server negotiates one. `AttachEndpoint` gets a schema in the item that gives
 * it a remote caller.
 */

/**
 * The live identity half of the identity triangle — WHO and WHERE the process
 * is. Re-added under the header's rule (no producer, no schema) because W5's
 * snapshot frame carries one and the daemon produces it.
 *
 * `process.key` is OPAQUE AND DRIVER-PRIVATE by contract: a podium-host label, a
 * scope unit name, a socket path. The wire carries it without interpreting it,
 * which is what lets one schema serve every family.
 */
export const SessionBinding = z.object({
  sessionId: z.string().min(1).pipe(SessionIdField),
  driver: z.string().min(1),
  family: DriverFamilyWire,
  harness: z.string().min(1),
  workdir: z.string(),
  /** NULLABLE, not optional: a harness that mints its resume ref lazily (Codex
   *  rollout files) genuinely has none yet, and `null` says so where an absent
   *  key would read as "not carried on this wire". */
  resume: ResumeRef.nullable(),
  principal: z.string().optional(),
  process: z.object({
    key: z.string().min(1),
    scopeUnit: z.string().optional(),
    pid: z.number().int().optional(),
  }),
  bindingVersion: z.number().int().nonnegative(),
})
export type SessionBinding = z.infer<typeof SessionBinding>

/**
 * OBSERVATION BOOTSTRAP: what the causal contract needs to resume WATCHING.
 *
 * Exactly one of these opens an event stream, and everything after it is a
 * cursor-fenced live delta. That is the property the whole `stream.live`
 * classification rests on, and this schema is what makes it invocable across the
 * wire.
 */
export const SessionSnapshot = z.object({
  binding: SessionBinding,
  /** The folded projection. An open record for the same directional reason
   *  `RuntimeEventBody.change` is: `AgentRuntimeState` is `@podium/model`'s and
   *  is re-narrowed at the driver contract boundary. */
  state: z.record(z.string(), z.unknown()),
  cursor: ProviderCursor,
  /** NON-NEGATIVE, matching the contract type exactly (POD-2023 review, 6a).
   *  It was `positive()`, which made the wire NARROWER than the type it
   *  projects — the one asymmetry the drift guard below would have caught, and
   *  did once it existed. */
  observerGeneration: z.number().int().nonnegative(),
  turnEpoch: z.number().int().nonnegative(),
  interactions: z.array(PendingInteraction).readonly(),
  title: z.string().optional(),
  metadata: z.array(SessionMetadataObservation).readonly().optional(),
  context: ContextObservation.optional(),
  at: z.string().datetime(),
})
export type SessionSnapshot = z.infer<typeof SessionSnapshot>

/** Live-handle history only. Offline/lake/predecessor-chain and handle-free
 * archive reads remain transcriptRead responsibilities. These cursors belong to
 * history, not the runtime event stream, and must not cross those boundaries.
 * Both directions exclude the anchor and return items in chronological order.
 * Without an anchor, before reads the newest window; after reads the oldest.
 * head/tail identify the first/last returned item; hasMore is directional.
 */
export const RuntimeHistoryRange = z.object({
  from: ProviderCursor.optional(),
  direction: z.enum(['before', 'after']).default('before'),
  limit: z.number().int().positive().max(10000),
})
export type RuntimeHistoryRange = z.infer<typeof RuntimeHistoryRange>
export const RuntimeHistoryPage = z.object({
  items: z.array(TranscriptItem).readonly(),
  head: ProviderCursor.optional(),
  tail: ProviderCursor.optional(),
  hasMore: z.boolean(),
})
export type RuntimeHistoryPage = z.infer<typeof RuntimeHistoryPage>
export const RuntimeHistoryRequestMessage = z.object({
  type: z.literal('runtimeHistoryRequest'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  range: RuntimeHistoryRange,
})
export type RuntimeHistoryRequestMessage = z.infer<typeof RuntimeHistoryRequestMessage>
export const RuntimeHistoryResultMessage = z.object({
  type: z.literal('runtimeHistoryResult'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  result: z.union([z.object({ page: RuntimeHistoryPage }), Refusal]),
})
export type RuntimeHistoryResultMessage = z.infer<typeof RuntimeHistoryResultMessage>

/** server → daemon: give me this session's observation bootstrap, so I can
 *  resume the stream from its cursor rather than from nothing. */
export const RuntimeSnapshotRequestMessage = z.object({
  type: z.literal('runtimeSnapshotRequest'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
})
export type RuntimeSnapshotRequestMessage = z.infer<typeof RuntimeSnapshotRequestMessage>

/** daemon → server: the bootstrap, or a typed refusal for a session that is not
 *  behind the contract. A refusal is an OUTCOME here exactly as it is on the
 *  lifecycle path — `not_running` is the honest answer, not an error. */
export const RuntimeSnapshotResultMessage = z.object({
  type: z.literal('runtimeSnapshotResult'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  result: z.union([z.object({ snapshot: SessionSnapshot }), Refusal]),
})
export type RuntimeSnapshotResultMessage = z.infer<typeof RuntimeSnapshotResultMessage>

/** server → daemon: the named abandonment report has reached its durable
 *  terminal-row consumer. A lost ack is harmless: the daemon replays the report,
 *  the consumer dedupes its turn ids, and the server acknowledges it again. */
export const RuntimeQueueDrainAbandonedAckMessage = z.object({
  type: z.literal('runtimeQueueDrainAbandonedAck'),
  reportId: z.string().min(1),
})
export type RuntimeQueueDrainAbandonedAckMessage = z.infer<
  typeof RuntimeQueueDrainAbandonedAckMessage
>

/** Server terminal receipt for one retained coarse-event delivery. Rejections are
 * terminal too: retrying a stale, malformed, or purged-session event cannot make
 * it admissible, so the daemon retires either outcome from its fsync outbox. */
export const RuntimeEventAckMessage = z.object({
  type: z.literal('runtimeEventAck'),
  deliveryId: z.string().min(1),
  outcome: z.enum(['committed', 'rejected']),
  rejectionReason: z.string().min(1).optional(),
})
export type RuntimeEventAckMessage = z.infer<typeof RuntimeEventAckMessage>

/** server → daemon: drive one session verb, or acknowledge one durable report. */
/**
 * The two watch levels, mirrored from the contract's `WatchLevel`.
 *
 * Restated as a zod enum rather than imported because this package sits BELOW
 * `@podium/harness/driver` — the same directional constraint that put the rest of
 * these schemas here. Two values, and the contract's own type is the authority
 * on what they mean.
 */
export const RuntimeWatchLevel = z.enum(['coarse', 'fine'])
export type RuntimeWatchLevel = z.infer<typeof RuntimeWatchLevel>

/**
 * server → daemon: the watch level this session's viewers are asking for.
 *
 * ---------------------------------------------------------------------------
 * A DESIRED STATE, NOT A VERB — AND UNCORRELATED ON PURPOSE (POD-2293)
 * ---------------------------------------------------------------------------
 *
 * It carries the LEVEL, not "acquire"/"release", so it is idempotent and
 * last-write-wins: a duplicate is a no-op and a dropped one is corrected by the
 * next. The alternative — a pair of acquire/release verbs — makes the daemon's
 * refcount a function of a delivery history, and a single lost frame leaves a
 * fine watch pinned on for the life of the session, streaming tokens to nobody.
 *
 * NO REPLY, because there is no answer worth correlating. A driver's fine watch
 * is best-effort by contract: codex must reconnect to get one and declines while
 * a turn is open, and the documented degradation is that the chat renders
 * complete items instead of fragments. A `*Result` would report "asked", which
 * the sender already knows, and could not report "live" without inventing a
 * readiness the contract does not expose. What the server observes instead is
 * frames arriving or not — which is the truth, and is what the preview plane is
 * built to tolerate either way.
 */
export const RuntimeWatchMessage = z.object({
  type: z.literal('runtimeWatch'),
  sessionId: z.string().min(1).pipe(SessionIdField),
  level: RuntimeWatchLevel,
})
export type RuntimeWatchMessage = z.infer<typeof RuntimeWatchMessage>

export const RuntimeCommandMessage = z.discriminatedUnion('type', [
  RuntimeStageAttachmentRequestMessage,
  RuntimeSendRequestMessage,
  RuntimeInterruptRequestMessage,
  RuntimeAnswerRequestMessage,
  RuntimeLifecycleRequestMessage,
  RuntimeSnapshotRequestMessage,
  RuntimeHistoryRequestMessage,
  RuntimeQueueDrainAbandonedAckMessage,
  RuntimeEventAckMessage,
  RuntimeWatchMessage,
  // APPENDED, and the position matters: the golden corpus samples union arms by
  // index, so a new arm at the END leaves every existing sample byte-identical
  // while one inserted mid-list re-indexes the ones after it.
  RuntimeConfigureRequestMessage,
  RuntimeDurableSendRequestMessage,
  RuntimeContextReadRequestMessage,
  RuntimeContextReadCancelMessage,
  RuntimeCompactRequestMessage,
])
export type RuntimeCommandMessage = z.infer<typeof RuntimeCommandMessage>

/**
 * daemon → server: the outcome of one `runtimeSendRequest`.
 *
 * THE OUTCOME IS NOT ALWAYS AN ANSWER, and the consumer of this frame is the
 * party that has to cope with that (POD-2297 review, E1). `unverified` — and an
 * RPC window that closes with no daemon reply at all — means UNKNOWN, not "did
 * not arrive": the server keeps its row queued and the next bind, reconnect or
 * enqueue re-sends it under the SAME `turnId`. THE WRITE PATH IS THEREFORE
 * AT-LEAST-ONCE, deliberately, because under a two-generals gap a duplicate
 * prompt is recoverable by a reader and a vanished one is not.
 *
 * WHAT THAT OBLIGES OF WHOEVER HANDLES THIS FRAME: be IDEMPOTENT UNDER REPEATS,
 * keyed on `turnId`. Idempotent, not necessarily deduplicating — a guarded
 * `delivery_status` move is already safe however often it is replayed,
 * and append-only observation events may legitimately fire once per receipt.
 * The same rule, stated the same way, governs `RuntimeQueueDrainAbandonedMessage`,
 * whose replay-until-acknowledged transport makes repeats routine rather than
 * exceptional. Neither rule reaches the duplicate the AGENT sees — two identical
 * user turns in its provider transcript carry provider ids and no `turnId`, so
 * no consumer here can pair them; that residual is POD-2497's.
 */
export const RuntimeSendResultMessage = z.object({
  type: z.literal('runtimeSendResult'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  receipt: TurnReceipt,
})
export type RuntimeSendResultMessage = z.infer<typeof RuntimeSendResultMessage>

export const RuntimeStageAttachmentResultMessage = z.object({
  type: z.literal('runtimeStageAttachmentResult'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  result: z.union([StagedAttachmentRef, Refusal]),
})
export type RuntimeStageAttachmentResultMessage = z.infer<
  typeof RuntimeStageAttachmentResultMessage
>

/**
 * WHY A DRIVER QUEUE GAVE UP ON TURNS IT HAD ALREADY ACCEPTED.
 *
 * Each arm is a DIFFERENT thing to tell the person holding the `queued` receipt,
 * which is why they are not collapsed into one "undelivered":
 *
 *  - `never-live`      the terminal drain reached its readiness deadline with the
 *                      session still not typeable (POD-2107, POD-2202).
 *  - `teardown`        the session stopped, was killed, hibernated, crashed or was
 *                      forgotten while turns were still parked in its queue. True
 *                      of every family; the server families reach it through their
 *                      own disposal paths (POD-2297).
 *  - `delivery-failed` a server-family driver took the turn off its queue and the
 *                      send itself threw — the link to the agent's own server was
 *                      gone or refused it (POD-2297). Distinct from `teardown`
 *                      because nobody tore anything down: the turn was attempted.
 *
 * WIDENING THIS ENUM IS A ROLLING-UPGRADE EVENT, AND THE COST IS NOT THE ONE AN
 * EARLIER DRAFT OF THIS COMMENT CLAIMED (POD-2297 review, 4). A NEW daemon
 * against an OLD server is the only arm that produces it, and it is NOT the same
 * shape as an offline server: offline, `scheduleQueueDrainRetry` returns early on
 * `state !== 'connected'` and nothing is re-sent at all. Connected-but-too-old,
 * the server drops the unparseable frame with a warn and NO ack, so the daemon
 * re-sends the ENTIRE pending outbox every 500ms forever — no backoff, no cap —
 * and every enqueue and every ack rewrites the whole JSON file with two fsyncs,
 * so the per-abandonment cost grows with the stuck set. Other frames are not
 * starved (replay interleaves on the same socket) and an unparseable frame does
 * not tear down the connection, so this cannot become a reconnect loop. Bounding
 * that outbox is POD-2499; it is not a reason to avoid a fourth arm, but it is
 * the real bill for one.
 */
export const QueueDrainAbandonedReason = z.enum(['never-live', 'teardown', 'delivery-failed'])
export type QueueDrainAbandonedReason = z.infer<typeof QueueDrainAbandonedReason>

/**
 * WHY THE SERVER RECORDS A MESSAGE `failed` ON A MACHINE'S WORD: a driver queue
 * gave up before typing it (above), or the agent program's own evidence
 * proved it is not in the conversation (POD-4887, `NOT_IN_CONVERSATION_CAUSES`).
 * Server-side only, stored as the row's `delivery_deferred_reason`; never a
 * value of the drain-abandoned frame above.
 */
export type MessageFailedCause = QueueDrainAbandonedReason | NotInConversationCause

/**
 * daemon → server: a driver queue gave up on turns it had accepted. No turn was
 * started, so this is a receipt correction, not a turn event — the daemon is
 * saying these turns were never delivered and will not be.
 *
 * THE FRAME is at-least-once, not fire-and-forget. Before the driver discards
 * these turns the daemon durably records this report, replays it while connected
 * and across daemon restarts, and retires it only after the server acknowledges
 * the durable correction. THE DELIVERY it reports on is not retried by anybody.
 * Consumers must therefore be IDEMPOTENT UNDER REPEATS, keyed on turn id, so
 * hearing a replay corrects the same receipt once — the same rule, in the same
 * words, as `RuntimeSendResultMessage`. Idempotent rather than deduplicating:
 * a guarded `delivery_status` move is already safe however often it is
 * replayed, and append-only observation events may legitimately fire once per
 * report.
 */
export const RuntimeQueueDrainAbandonedMessage = z.object({
  type: z.literal('runtimeQueueDrainAbandoned'),
  /** Present on daemons with the acknowledged outbox. Optional only so a newer
   *  server can still accept the pre-outbox frame during a rolling upgrade. */
  reportId: z.string().min(1).optional(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  turnIds: z.array(z.string().min(1)).min(1),
  reason: QueueDrainAbandonedReason,
})
export type RuntimeQueueDrainAbandonedMessage = z.infer<typeof RuntimeQueueDrainAbandonedMessage>

export const RuntimeLifecycleResultMessage = z.object({
  type: z.literal('runtimeLifecycleResult'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  /** A refusal is an OUTCOME, not an error: `hibernate` without a resume ref
   *  is expected and the caller handles it. */
  // Optional for older peers: ok alone acknowledges the verb, not process death.
  // `tooLate` answers a `cancelRowId` request only (POD-4776); older servers strip it.
  result: z.union([
    z.object({ ok: z.literal(true), retirement: z.literal('confirmed').optional() }),
    Refusal.extend({ tooLate: RetractTooLate.optional() }),
  ]),
})
export type RuntimeLifecycleResultMessage = z.infer<typeof RuntimeLifecycleResultMessage>

/**
 * daemon → server: the outcome of one {@link RuntimeConfigureRequestMessage}.
 *
 * ITS OWN FRAME RATHER THAN A REUSE OF THE LIFECYCLE RESULT, which is what
 * `runtimeInterruptRequest` does. The lifecycle result is right for interrupt
 * because both frames answer the same tiny question — accepted, or refused — and
 * correlating on `requestId` is enough. This one carries `effective`, which no
 * lifecycle verb has: the server has to tell a person whether the model they
 * picked is in force NOW or from their next message, and it cannot know that
 * without the driver's answer. Folding a second shape into the lifecycle result
 * would make every existing reader parse a field that means nothing for stop or
 * hibernate.
 *
 * A refusal is an OUTCOME, not an error. `unsupported` is a terminal session
 * saying its model is an argv fact; `invalid_value` is a real control given a
 * value this harness cannot take. A caller retries exactly one of them, which is
 * the whole reason the reason is typed.
 */
export const RuntimeConfigureResultMessage = z.object({
  type: z.literal('runtimeConfigureResult'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  result: z.union([
    z.object({
      ok: z.literal(true),
      /** WHEN it bites, straight from the driver's capability. The three headless
       *  drivers carry the policy on their next request and say `next-turn`;
       *  grok's `session/set_mode` returns having already done it. */
      effective: z.enum(['immediate', 'next-turn']),
    }),
    Refusal,
  ]),
})
export type RuntimeConfigureResultMessage = z.infer<typeof RuntimeConfigureResultMessage>

export const RuntimeAnswerResultMessage = z.object({
  type: z.literal('runtimeAnswerResult'),
  requestId: z.string(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  outcome: InteractionAnswerOutcome,
})
export type RuntimeAnswerResultMessage = z.infer<typeof RuntimeAnswerResultMessage>

/**
 * daemon → server: the ask that opens an interaction's durable life.
 *
 * STILL DECLARED-ONLY after W3, and deliberately so. Its producer is the
 * interactions backbone (W2), and the classification W1 argued for it —
 * durable-synced, because "a blocking ask nobody recovers is exactly the stuck
 * session §4 exists to abolish" — is a claim about a durable aggregate that does
 * not exist yet. W3 folded the frames it PRODUCES into the peer unions and left
 * this one out rather than give it a plane class with no writer behind it.
 */
export const RuntimeInteractionAskedMessage = z.object({
  type: z.literal('runtimeInteractionAsked'),
  sessionId: z.string().min(1).pipe(SessionIdField),
  interaction: PendingInteraction,
})
export type RuntimeInteractionAskedMessage = z.infer<typeof RuntimeInteractionAskedMessage>

/** daemon → server: one coarse event. Durable kinds carry a delivery id and are
 * retained until acknowledged. Superseded observations omit it: the server still
 * records/projects the event, but sends no ack. Also accepts older unacknowledged
 * senders during a rolling upgrade. See `isDurableRuntimeEvent`. */
export const RuntimeEventMessage = z.object({
  type: z.literal('runtimeEvent'),
  deliveryId: z.string().min(1).optional(),
  sessionId: z.string().min(1).pipe(SessionIdField),
  event: RuntimeEvent,
})
export type RuntimeEventMessage = z.infer<typeof RuntimeEventMessage>

/** daemon → server: token-level viewer delta; never retained or acknowledged. */
export const RuntimeFineEventMessage = z.object({
  type: z.literal('runtimeFineEvent'),
  sessionId: z.string().min(1).pipe(SessionIdField),
  event: RuntimeFineEvent,
})
export type RuntimeFineEventMessage = z.infer<typeof RuntimeFineEventMessage>

/** daemon → server: receipts, results, and the causal event stream. */
export const RuntimeDaemonMessage = z.discriminatedUnion('type', [
  RuntimeStageAttachmentResultMessage,
  RuntimeSendResultMessage,
  RuntimeQueueDrainAbandonedMessage,
  RuntimeLifecycleResultMessage,
  RuntimeAnswerResultMessage,
  RuntimeInteractionAskedMessage,
  RuntimeSnapshotResultMessage,
  RuntimeHistoryResultMessage,
  RuntimeEventMessage,
  RuntimeFineEventMessage,
  // APPENDED for the same reason as the command union's last arm: the golden
  // corpus samples by index, so the end is the one position that costs nothing.
  RuntimeConfigureResultMessage,
  RuntimeContextReadResultMessage,
])
export type RuntimeDaemonMessage = z.infer<typeof RuntimeDaemonMessage>

export const RuntimeMessage = z.union([RuntimeCommandMessage, RuntimeDaemonMessage])
export type RuntimeMessage = z.infer<typeof RuntimeMessage>

/**
 * Every frame name this family owns. W2/W3 read it when folding these into the
 * peer unions, so the fold cannot miss one.
 *
 * TWO assertions, because `satisfies` alone only gives one of them.
 * `satisfies readonly RuntimeMessage['type'][]` proves every name listed is a
 * VALID frame; it says nothing about whether the list is COMPLETE, so a frame
 * added to the union above and forgotten here would compile — and the comment
 * promising "the fold cannot miss one" would be false. `Unlisted` below closes
 * that: it resolves to `never` only when the union is fully covered, and the
 * `extends never` check fails to compile otherwise.
 */
export const RUNTIME_FRAME_TYPES = [
  'runtimeStageAttachmentRequest',
  'runtimeSendRequest',
  'runtimeDurableSendRequest',
  'runtimeInterruptRequest',
  'runtimeAnswerRequest',
  'runtimeLifecycleRequest',
  'runtimeConfigureRequest',
  'runtimeSnapshotRequest',
  'runtimeHistoryRequest',
  'runtimeQueueDrainAbandonedAck',
  'runtimeEventAck',
  'runtimeWatch',
  'runtimeStageAttachmentResult',
  'runtimeSendResult',
  'runtimeQueueDrainAbandoned',
  'runtimeLifecycleResult',
  'runtimeConfigureResult',
  'runtimeAnswerResult',
  'runtimeInteractionAsked',
  'runtimeSnapshotResult',
  'runtimeHistoryResult',
  'runtimeEvent',
  'runtimeFineEvent',
  'runtimeContextReadRequest',
  'runtimeContextReadCancel',
  'runtimeContextReadResult',
  'runtimeCompactRequest',
] as const satisfies readonly RuntimeMessage['type'][]

/** Frames in the union that {@link RUNTIME_FRAME_TYPES} forgot. `never` when the
 *  list is complete — which is what the check below requires. */
type Unlisted = Exclude<RuntimeMessage['type'], (typeof RUNTIME_FRAME_TYPES)[number]>
const _runtimeFrameListIsComplete: Unlisted extends never ? true : never = true
void _runtimeFrameListIsComplete
