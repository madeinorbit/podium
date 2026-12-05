// Part of the Agent Runtime contract (POD-1761 W1). See ./host.js for the
// surface's five governing rules and the core-vs-extended tier boundary.

import type {
  HarnessRef,
  NotInConversationCause,
  SessionId,
  TranscriptItemRef,
} from '@podium/model'
import type { ObservationInputOrigin, SessionPosture } from '@podium/protocol'
import type { DeliveryFailureCause, RetractTooLate } from '@podium/protocol/daemon'
import type { Declared } from '../manifest.js'

// ---------------------------------------------------------------------------
// Turns and control — the one write path (spec §3)
// ---------------------------------------------------------------------------

/** How a send should reach the agent. `steer` appends into an OPEN turn where
 *  the harness supports it (Codex `turn/steer`); embedded and terminal degrade
 *  to `queue` and the receipt REPORTS the downgrade. */
/** `at-boundary` delivers context at the next idle boundary (the current one
 * if already idle), opening a continuation turn without interrupting or steering.
 * It is process-local, preserves queue order, and respects interactions and leases.
 * Unlike steer, it MUST be refused as unsupported when absent from send.native;
 * it must never silently degrade to an ordinary send. It does not veto a provider
 * completion or reopen a fenced epoch: continuation opens a new epoch. */
export type TurnDelivery = 'when-ready' | 'queue' | 'interrupt' | 'steer' | 'at-boundary'

/**
 * The launch terms a pre-posture server states in one vendor's words
 * (`--allowedTools` rules, a Claude permission-mode word, the SDK permission
 * channel). Carried only so the headless digest recomputes over the facts
 * the server minted it on. Nothing launches from them.
 */
// LEGACY(remove-after: 2027-02): the digest pre-posture servers mint covers these; removing it refuses their turns
export interface LegacyTurnTerms {
  allowedTools?: string[]
  permissionMode?: string
  structuredPermissions?: true
}

/** Who is writing. Chat, mail, steward, superagent and auto-continue all become
 *  callers of one verb with different origins — this replaces `typeText` /
 *  `queueText` / `sendTextWhenReady` / `interruptText`. */
export type InputOrigin = ObservationInputOrigin

export interface TurnInput {
  /** Durable inbox row; asks the owning daemon to deliver asynchronously. */
  rowId?: string
  /** An earlier owner reserved this row; consult the daemon typing journal. */
  deliveryRecovery?: boolean
  /**
   * WHICH JOURNAL THE ROW WAS FIRST HANDED TO (POD-7957): the `database_id`
   * of the daemon database behind the machine link when the server first
   * reserved the row, carried on a recovery. A journal with this id and no
   * record of the row proves the row never reached a daemon: the frame was
   * lost on the way, so it is typed like a fresh row. Absent, or another
   * journal's id, a missing record stays ambiguous.
   */
  deliveryJournal?: string
  /**
   * THE PROGRAM HOLDS THIS ROW DURABLY (POD-4886; POD-4819 §9): the server's
   * record of an earlier owner's `accepted` receipt with `held: 'durable'`,
   * carried on a recovery. The program keeps it across its own restart and may
   * still run it, so the new owner types nothing and watches for its record
   * again ({@link AgentSessionHandle.watchHeld}) instead of giving it up as
   * unconfirmed.
   */
  held?: 'durable'
  /** Creation prompts retain at-most-once submission across ambiguous receipts. */
  initialPrompt?: boolean
  /**
   * HEADLESS PER-TURN POLICY (POD-4386).
   *
   * The legacy headless port carried these per turn (HeadlessTurnRequestMessage:
   * toolPolicy, mcpConfig, resumeValue, sessionUuid, accountId,
   * requestDigest; and the launch terms, now {@link TurnInput.posture}). The contract carried none of them,
   * so superagent/shipwright could not migrate. They are OPTIONAL and
   * ABSENT-MEANS-ABSENT: a driver that does not implement a field refuses
   * `unsupported` rather than silently dropping it, and a turn that names no
   * field behaves exactly as before.
   *
   * `accountId`/`requestDigest` are the durable identity: the exact
   * native-login fingerprint and the SHA-256 of the canonical immutable facts.
   * See `canonicalHeadlessContractFacts` / `verifyHeadlessDigest` in
   * `./headless-turn.ts`. Drivers verify both before dispatch and refuse on
   * mismatch (the headless family's runtime, ./families/headless/runtime.ts).
   */
  /**
   * THIS TURN'S LAUNCH TERMS (POD-6858, harness-session-posture.md §4.3), in
   * Podium's words. Wins over the session's posture; absent means the
   * session's. The driver's posture section turns it into the harness's own
   * flags, so nothing here names a harness mode.
   */
  posture?: SessionPosture
  /**
   * THE OLD FRAME'S VENDOR-WORDED TERMS, as the digest facts only. A server
   * mints `requestDigest` over these and still sends them for daemons that
   * predate posture; the driver recomputes the digest over them and launches
   * from {@link TurnInput.posture}, never from these.
   */
  // LEGACY(remove-after: 2027-02): the digest pre-posture servers mint covers these; removing it refuses their turns
  legacyTerms?: LegacyTurnTerms
  /** Requests the adapter's tested all-tools-off mode for THIS TURN ONLY. */
  toolPolicy?: 'none'
  /** MCP config JSON ({ mcpServers: … }) for THIS TURN ONLY. */
  mcpConfig?: string
  /** Harness session id to resume; absent = first turn (mint a new session). */
  resumeValue?: string
  /** Claude only: mint the first-turn session with this UUID. */
  sessionUuid?: string
  /** Exact native-login fingerprint selected by the server. */
  accountId?: string
  /** SHA-256 of the canonical immutable turn facts. */
  requestDigest?: string
  /**
   * The managed account's credential env for THIS TURN ONLY (POD-6733),
   * resolved by the server for the session's owner. Read by the headless
   * family, whose turn is its own process; it is the turn child's explicitly
   * selected env, so it survives the inherited-credential strip. A secret:
   * never in `requestDigest` (`accountId` names its account).
   */
  env?: Record<string, string>
  /**
   * HEADLESS PER-TURN PROMPT CHANNELS (this issue).
   *
   * The legacy headless port carried `prompt` (human text), `contextPrompt`
   * (machine-authored seed/delta/focus) and `systemPrompt` (orchestrator
   * identity + output contract) as three separate channels so harnesses with
   * a native hidden instruction channel need not fold machine context into
   * the visible user message. The contract carried only `text`, so callers
   * could not migrate without collapsing the channels. All OPTIONAL and
   * ABSENT-MEANS-ABSENT.
   */
  /** Machine-authored seed/delta/focus context for THIS TURN ONLY. */
  contextPrompt?: string
  /** Orchestrator identity + output contract for THIS TURN ONLY. */
  systemPrompt?: string
  /**
   * Harness kill budget for THIS TURN ONLY (ms).
   *
   * Distinct from `ProcedureOptions.timeoutMs`, which bounds the caller's
   * WAIT: this bounds the harness child itself, exactly as the legacy
   * `HeadlessTurnRequestMessage.timeoutMs` did. Absent = no deadline.
   */
  timeoutMs?: number
  /**
   * Stable identity supplied by the caller when a later delivery outcome has
   * to reconcile durable state outside the driver. Drivers must carry it
   * through any local queue unchanged.
   *
   * OPTIONAL, AND ABSENT MEANS ABSENT. No driver mints a fallback — terminal
   * takes `options.id` as given and the server families carry `input.id`
   * through untouched — so a turn can reach a driver queue with no identity at
   * all, and the machinery downstream is built for that: an abandonment report
   * carries such a turn anyway, and the daemon logs it as `unattributed`
   * rather than inventing an id the server would fail to find a row for.
   * A turn with no id is therefore never SILENTLY lost, but it is also never
   * receipt-corrected.
   *
   * The at-least-once discussion below applies to calls WITHOUT rowId.
   * Durable row admissions reserve custody before dispatch and recover an
   * unconfirmed earlier attempt as a visible failure instead of retyping it.
   *
   * THE WRITE PATH IS AT-LEAST-ONCE, AND THIS ID IS WHAT MAKES THAT SURVIVABLE
   * (POD-2297). A send whose outcome is UNKNOWN — an `unverified` receipt, an
   * RPC window that closed with no daemon reply — leaves the caller's durable
   * row queued, and the next bind, reconnect or enqueue re-sends it under this
   * same id. So a turn that WAS delivered but could not be proven is delivered
   * TWICE. That is the deliberate direction: under a two-generals gap a
   * duplicate prompt is something a reader can recover from and a vanished one
   * is not.
   *
   * TWO DIFFERENT DUPLICATES HIDE UNDER THAT SENTENCE, and only one of them is
   * anybody's to dedupe (POD-2297 review, E2):
   *
   *  - THE OUTCOME duplicate — the same delivery outcome observed twice, e.g.
   *    an abandonment report replayed until acknowledged. It CARRIES this id,
   *    so it is dedupable, and handlers of those outcomes must be IDEMPOTENT
   *    UNDER REPEATS. Idempotent, not necessarily deduplicating: the server's
   *    status writes are guarded moves on `delivery_status` and are therefore safe
   *    however often they are replayed, while append-only observation events
   *    (`reconcileReceipt`'s per-receipt transitions) legitimately emit once
   *    per occurrence and are exempt.
   *  - THE PROMPT duplicate — the agent seeing the same words twice in its own
   *    provider transcript, which is the visible harm the paragraph above
   *    describes. Those turns carry PROVIDER ids and no `turnId`, so nothing
   *    downstream can pair them and no consumer-side fix exists. That residual
   *    belongs to POD-2497, and closing it for good needs a durable
   *    idempotency key on the server's inbox drain, not driver-local memory.
   *
   * No driver may claim exactly-once on the strength of this id: driver-local
   * memory dies with the process, so dedupe there narrows the window and never
   * closes it.
   */
  id?: string
  text: string
  /** Refs minted by `stageAttachment` — already landed on the session's machine
   *  in the form the harness accepts. */
  attachments?: readonly AttachmentRef[]
  /** Applies to THIS TURN ONLY. Session-sticky changes go through `configure()`;
   *  the split is a spec rule, not a convention. */
  overrides?: Declared<{ model?: string; effort?: string }>
}

export type AttachmentKind = 'image' | 'file'

export interface AttachmentSource {
  bytes: Uint8Array
  filename: string
  mediaType: string
  /** Stage under this id (a UUID) rather than a fresh one, so staging the same
   *  upload again lands on the same path (POD-2148). */
  id?: string
}

export interface AttachmentRef {
  id: string
  /** Where it landed on the session's machine. */
  path: string
  filename: string
  mediaType: string
  kind: AttachmentKind
}

/**
 * THE IMAGES A MODEL CAN BE SHOWN AS PIXELS (POD-6093): the raster formats
 * every provider API this runtime drives accepts. `image/*` is not the test —
 * an SVG, HEIC or TIFF in a typed image part fails the provider call, and on
 * opencode a part the provider refuses stays in the session's history and
 * fails every later turn too. Anything outside this set is a FILE, and rides
 * as a path the agent opens with its own tools.
 */
const PIXEL_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

/** The kind a staged attachment of this media type is. */
export function attachmentKindFor(mediaType: string): AttachmentKind {
  const essence = mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return PIXEL_IMAGE_MEDIA_TYPES.has(essence) ? 'image' : 'file'
}

/**
 * A turn's attachments split by how a typed-part driver carries them: the
 * images it can put in front of the model as pixels, and everything else, which
 * rides as path-text. The media type is read again rather than trusting `kind`
 * alone, so a ref staged under a looser rule still never reaches a typed image
 * part the provider would refuse.
 */
export function splitAttachments(attachments: readonly AttachmentRef[] | undefined): {
  images: AttachmentRef[]
  files: AttachmentRef[]
} {
  const images: AttachmentRef[] = []
  const files: AttachmentRef[] = []
  for (const attachment of attachments ?? []) {
    const pixels =
      attachment.kind === 'image' && attachmentKindFor(attachment.mediaType) === 'image'
    ;(pixels ? images : files).push(attachment)
  }
  return { images, files }
}

/**
 * THE PATH-TEXT FORM, the one every harness can read: each attachment's path
 * on its own line, ahead of the text. It is what the terminal driver types and
 * what the web composer produced before staging existed
 * (`paths.join('\n') + '\n' + text`); the agent opens the files with its own
 * tools.
 */
export function textWithAttachmentPaths(
  text: string,
  attachments: readonly AttachmentRef[],
): string {
  return [...attachments.map((attachment) => attachment.path), text].filter(Boolean).join('\n')
}

export type AttachmentStageResult = AttachmentRef | Refusal
export type AttachmentStager = (input: {
  sessionId: SessionId
  source: AttachmentSource
}) => Promise<AttachmentRef>

/**
 * WHO IS ACTING — carried through queueing so a deferred turn can still be
 * authorized as its real sender (POD-1761 W3 review, F3).
 *
 * OPAQUE ON PURPOSE. The contract does not parse `ref` and does not know what a
 * principal MEANS: authorization lives on the server, whose own principal record
 * is richer than anything a driver should see (attribution, delegation chain,
 * on-behalf-of). What the contract guarantees is only that the value the caller
 * handed to `send()` is the value that reaches the point where the decision is
 * made — because the alternative, which W3 shipped and its review caught, is a
 * queue that re-authorizes every deferred turn as a system default and thereby
 * grants it privileges its sender never had.
 *
 * `kind` is here and not opaque because a receipt and an interaction answer both
 * need to say what KIND of party acted without decoding a ref they cannot parse.
 */
export interface ActingPrincipal {
  readonly kind: 'user' | 'agent' | 'system'
  /** An id in the composer's own namespace. Compared, logged and carried —
   *  never interpreted. */
  readonly ref: string
}

export interface SendOptions {
  /** Daemon-local journal fence. Call synchronously immediately before the
   * first message byte/request; a failure must prevent the write. */
  onTypingStarted?: () => void
  /** Driver-local attempt: refuse busy/lease races instead of nesting queues. */
  deliveryAttempt?: boolean
  signal?: AbortSignal
  /**
   * THE ENTRY, WHEN IT IS LEARNED AFTER THE RECEIPT (POD-4774).
   *
   * A protocol ack can come back before the harness has recorded the prompt
   * (codex's `turn/start`, opencode's 204). A driver that pairs the record
   * later calls this at most once, for an `accepted` receipt that did not
   * carry `transcriptItem`. The delivery queue turns it into a second
   * `delivered` outcome naming the entry. `harnessRef` is any id of the
   * program's own the record carried for this message (POD-4841), added to
   * those the receipt named. Daemon-local; never crosses the wire.
   */
  onTranscriptItem?: (item: TranscriptItemRef, harnessRef?: HarnessRef) => void
  /**
   * A MESSAGE THE PROGRAM WILL NOT RECORD ANY MORE (POD-4849, POD-4887).
   *
   * Called at most once, never together with `onTranscriptItem` or
   * `onLateProof`. Without `proof`: only after an `accepted` receipt with
   * `held: 'memory'`, when what held it ended first — the turn closed, or the
   * session did. That proves no "no" (the program may have shown it to the
   * model before a crash), so the delivery queue settles the row as
   * unconfirmed, never as failed.
   *
   * With `proof` (POD-4819 §6.1 N2b, N3, N4): the program's OWN evidence says
   * the message is not in its conversation — it recorded dropping it, it says
   * no turn is open and its history lacks our id, or its process exited and
   * its history, read to the end after the exit, lacks it. Never from a
   * timer, a hook, a screen or an agent-state reading. It may come before
   * the receipt returns, after an `accepted` receipt with `held: 'memory'`,
   * or after an `unverified` one (a late "no"); the delivery queue settles
   * the row `failed` with that cause, safe to resend. The delivery queue
   * ignores both forms for a durable hold (POD-4886). Daemon-local; never
   * crosses the wire.
   */
  onUnrecorded?: (reason: string, proof?: NotInConversationCause) => void
  /**
   * LATE PROOF OF AN `unverified` SEND (POD-4840).
   *
   * A driver that could not prove the send inside its window may keep
   * watching, bounded, and call this at most once when the harness's own
   * record of the prompt lands after all, naming the entry when it can. The
   * delivery queue moves the row's `failed`/`unconfirmed` outcome forward to
   * `delivered`. Never called for any other receipt. Daemon-local; never
   * crosses the wire.
   */
  onLateProof?: (proof: {
    readonly transcriptItem?: TranscriptItemRef
    /** The program's own ids the late record carried (POD-4841). */
    readonly harnessRef?: HarnessRef
  }) => void
  origin: InputOrigin
  delivery: TurnDelivery
  /**
   * The party this send is on behalf of.
   *
   * OPTIONAL AT THE TYPE LEVEL, and that is a migration affordance rather than a
   * blessing: a `queue` whose principal is absent is authorized as whatever the
   * composer's default is, which is exactly the weakness this field exists to
   * close. Every caller W4 migrates must pass it.
   */
  principal?: ActingPrincipal
}

/** Options for `answer()`. Same acting principal as a send, for the same reason:
 *  an answer typed into a native menu is an ACTION, and the event it produces
 *  claims who took it. */
export interface AnswerOptions {
  principal?: ActingPrincipal
}

/**
 * WHY A SEND CAN BE REFUSED. A refusal is SYNCHRONOUS and EXPECTED — a typed
 * reply to a verb, not an error. The caller handles it; nothing is "wrong".
 */
export type RefusalReason =
  /** An open interaction blocks the write until it is answered. */
  | 'needs_user'
  /** A human holds the control lease in take-over mode. Headless drivers queue
   *  rather than interleave — exactly what `queueText` does today. */
  | 'lease_held'
  /** `Declared<T>` says this driver does not implement the verb. */
  | 'unsupported'
  /** `hibernate()` without a resume ref: hibernating would lose the session. */
  | 'no_resume_ref'
  /** The session reached a terminal lifecycle phase. */
  | 'session_ended'
  /** No live process. `adopt()` or `resume()` first. */
  | 'not_running'
  /** The driver supports staging, but the machine could not persist the bytes. */
  | 'staging_failed'
  /** A turn is open and the requested delivery cannot join it. */
  | 'busy'
  /**
   * THE VERB IS IMPLEMENTED AND ITS PRECONDITION IS NOT MET YET (POD-2703).
   *
   * `export()` against a harness that has not written its session store — the
   * driver reads the harness's own files, and a session that has not spoken has
   * none. The SAME session answers after a turn.
   *
   * NOT `unsupported`, and the difference is the only thing either reason is
   * for: a caller retries this one and never that one. Typing a not-yet as
   * permanent is worse than leaving it untyped, because the caller now trusts a
   * wrong answer and stops retrying something that would have succeeded.
   */
  | 'no_archive_yet'
  /**
   * THE VERB IS IMPLEMENTED, THE FIELD IS DECLARED, AND THE VALUE IS NOT ONE
   * THE HARNESS CAN TAKE (POD-3081).
   *
   * `configure({ effort: 'ludicrous' })` on codex, or a bare `gpt-5` where
   * opencode's protocol requires `provider/model`. It is deliberately NOT
   * `unsupported`: that reason says the DRIVER cannot do this at all and a
   * caller who reads it correctly stops offering the control. This one says the
   * control is real and this particular value is not, which is a message a user
   * can act on by picking another value.
   *
   * A driver must reject rather than pass a bad value through. The failure it
   * prevents is silent and durable: an unusable model name accepted here becomes
   * the session's sticky policy, and every subsequent turn fails at the provider
   * with an error that names the model but not who set it.
   */
  | 'invalid_value'
  /**
   * A STOP NAMED A TURN THAT IS ALREADY OVER (POD-6397). The daemon owns the
   * turn marker, and answers this instead of stopping whatever turn runs now:
   * a late or replayed interrupt never reaches the next turn.
   */
  | 'turn_ended'

export interface Refusal {
  reason: RefusalReason
  /** Direct evidence from the program's explicit rejection of our request. */
  cause?: DeliveryFailureCause
  /** Harness-specific detail, preserved for diagnostics. Never parsed for
   *  control flow — that is what `reason` is for. */
  detail?: string
}

/**
 * A RETRACT'S ANSWER, BY ROW ID (POD-4776). `ok` only while the row has not
 * started typing: the delivery queue then drops it and it is never typed. Once
 * typing has started nothing is withdrawn — the row runs to its own outcome —
 * and the refusal says how far it got in `tooLate`.
 */
export type DeliveryCancelResult = { ok: true } | (Refusal & { tooLate?: RetractTooLate })

/**
 * THE FOUR OUTCOMES. `send` resolves to exactly one of these — the spec's
 * central honesty commitment.
 *
 * `unverified` IS THE TWO-GENERALS GAP MADE EXPLICIT instead of retried into a
 * lie. The keystrokes were delivered but acceptance could not be proven inside
 * the verification window. Callers decide what to do (retry, surface, wait for
 * the transcript echo) WITH THE TRUTH IN HAND. Terminal drivers and the measured
 * OpenCode v1 storage gap permit it; the conformance entitlement pins that scope.
 */
export type TurnReceipt =
  | {
      outcome: 'accepted'
      /** The turn that opened. Callers correlate subsequent events by it. */
      turnEpoch: number
      /** The delivery ACTUALLY used. Differs from the requested one when a
       *  driver degraded `steer` → `queue`; never a silent substitution. */
      deliveredAs: TurnDelivery
      /** What proved acceptance. For server/embedded this is the protocol ack;
       *  for terminal it is a causal hook where one exists (Claude's
       *  `UserPromptSubmit`) and submit-verification otherwise. */
      provenBy: SendProof
      /**
       * THE AGENT'S TRANSCRIPT ENTRY THAT IS THIS SEND (POD-4774), so every
       * consumer matches the message to its history by id, never by text.
       * Set only where the driver can name the item: the transcript echo that
       * proved the send, or, after a hook proof, the echo that followed it
       * inside a bounded wait. Absent means the item was not identified — a
       * harness with no echo correlation, or an echo that never matched — and
       * is never filled in by guessing.
       */
      transcriptItem?: TranscriptItemRef
      /**
       * THE PROGRAM'S OWN IDS FOR THIS SEND (POD-4841), as far as its answer
       * named them: the turn it opened, the id it keeps the message under.
       * Only ids the program gave for THIS message — a driver that cannot tell
       * whether an id is this message's or another's leaves it out. A lookup
       * key, never a proof: `provenBy` and `held` say what the receipt proves.
       */
      harnessRef?: HarnessRef
      /**
       * THE PROGRAM TOOK IT BUT HAS NOT RECORDED IT (POD-4819 §4, POD-4849).
       * `memory`: it holds the message in memory and can still drop it — a
       * Codex steer, recorded only at Codex's next model call and lost when
       * the turn is stopped before it. `durable` (POD-4886): it keeps the
       * message across its own restart and may run it later on its own — an
       * OpenCode v2 admission. Not delivered: for a send with an id the driver
       * follows with `onTranscriptItem` once recorded; for `memory` also
       * `onUnrecorded` once it will not be. A durable hold has no such end: no
       * timer, closed turn or ended session settles it, only the record.
       * Absent on a receipt that carries `transcriptItem`.
       */
      held?: 'memory' | 'durable'
      at: string
    }
  | {
      outcome: 'queued'
      /** Durable position in the queue. */
      position: number
      deliveredAs: TurnDelivery
      at: string
    }
  | { outcome: 'refused'; refusal: Refusal }
  | {
      outcome: 'unverified'
      deliveredAs: TurnDelivery
      /** How long the driver waited for proof before saying so. */
      verificationWindowMs: number
      at: string
    }

/** What proved a send was accepted — the declared mechanism behind rule 2's
 *  family-invariant guarantee. */
export type SendProof =
  /** A protocol acknowledgement (Codex `turn/started`, opencode's message ack,
   *  Claude's `command_lifecycle` for the user line's uuid). */
  | 'protocol-ack'
  /** An SDK callback returned. */
  | 'sdk-callback'
  /** A causal hook fired — Claude's `UserPromptSubmit`, the same signal the
   *  reattachment design anchors turn epochs to. */
  | 'hook'
  /** The submitted text appeared in the transcript within the window. */
  | 'transcript-echo'
