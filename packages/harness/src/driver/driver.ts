// Part of the Agent Runtime contract (POD-1761 W1). See ./host.js for the
// surface's five governing rules and the core-vs-extended tier boundary.

import type { AgentRuntimeState, ResumeRef, TranscriptItem } from '@podium/model'
import type { RuntimeHistoryPage, RuntimeHistoryRange } from '@podium/protocol/daemon'
import type { AttachEndpoint, AttachRequest, SessionLease } from './attach.js'
import type { SessionArchive, SessionBinding, SessionSnapshot } from './binding.js'
import type { BoundaryContextOperation } from './boundary-context.js'
import type {
  ConfigureRequest,
  DriverCapabilities,
  SessionHealth,
  UsageSnapshot,
} from './capabilities.js'
import type { ContextReader } from './context.js'
import type { TurnEvent } from './errors.js'
import type { EventStreamStart, RuntimeEvent, WatchLevel } from './events.js'
import type { DriverFamily, DriverId } from './families.js'
import type { InteractionAnswerOutcome, PendingInteraction } from './interactions.js'
import type { OneShotOptions, ProcedureOptions } from './procedures.js'
import type { ReadOnOutcome, ReadOnStart } from './read-on.js'
import type { SessionSpec } from './session-spec.js'
import type {
  AnswerOptions,
  AttachmentSource,
  AttachmentStageResult,
  DeliveryCancelResult,
  Refusal,
  SendOptions,
  TurnInput,
  TurnReceipt,
} from './turns.js'

// ---------------------------------------------------------------------------
// The session handle
// ---------------------------------------------------------------------------

/**
 * ONE LIVE SESSION, whatever drives it.
 *
 * Every verb here is either a WRITE that returns a receipt or a typed refusal
 * (rule 3), or a READ that is causally enveloped (rule 4). Nothing on this
 * interface exposes a control mechanism: there is no `pty`, no `socket`, no `hooks`.
 * Harness instrumentation is a declared creation requirement with a per-session
 * destination in SessionSpec; drivers install it before launching the harness.
 */
export interface AgentSessionHandle {
  readonly binding: SessionBinding

  // ---- Lifecycle (CORE) ----
  /** Graceful shutdown; the survival table is unchanged from today. */
  stop(): Promise<void>
  /** REFUSES without a resume ref — hibernating a session we cannot bring back
   *  is data loss wearing a lifecycle verb's name.
   *  This is an execution primitive, not automatic-parking authorization.
   *  The host owns quiet policy, causal proof and transactional consumption
   *  (docs/architecture/automatic-parking-proof.md); idle/health/resume alone
   *  cannot authorize an automatic call. */
  hibernate(): Promise<Refusal | { ok: true }>
  kill(): Promise<void>
  /** daemon-internal (POD-3990): no server-side frame, called only by
   *  apps/daemon/src/runtime/machine-runtime.ts adoption/list
   *  (`handle.health().alive`). */
  health(): Promise<SessionHealth>

  // ---- Identity (CORE) ----
  snapshot(): Promise<SessionSnapshot>
  /** daemon-internal (POD-3990): no server-side frame, no prod caller today;
   *  the implementations serve the claude-sdk archive path (native store). */
  export(): Promise<SessionArchive>

  /** Provider-facing hidden context boundary. Absent means unsupported; never
   * emulate it with send(). Drivers own startup/resume and compaction rearming. */
  readonly boundaryContext?: BoundaryContextOperation
  /** Absent only when capabilities.context explicitly declines. Summary is
   * coarse and cheap; detail is bounded, cancellable and names its sample. */
  readonly context?: ContextReader

  // ---- Turns and control (CORE) ----
  send(input: TurnInput, options: SendOptions): Promise<TurnReceipt>
  /** Retract a daemon-held row before it is typed, without interrupting any
   *  turn; see {@link DeliveryCancelResult}. */
  cancelDelivery?(rowId: string): Promise<DeliveryCancelResult>
  /**
   * THE ROWS THIS SESSION'S DELIVERY QUEUE HOLDS NOW (POD-9031): waiting, being typed, or typed
   * and held by the program without a record yet. The server asks (`session.custody`) and hands
   * a row it gave the machine and this answer lacks over again, as a recovery. Set by the
   * delivery queue only.
   */
  heldDeliveries?(): string[]
  /**
   * A row the server released (POD-9031: its issue ended, or it expired): taken out of the queue
   * without a delivery event, `typing` when typing already began. Set by the delivery queue only.
   */
  releaseDelivery?(rowId: string): 'released' | 'typing'
  /**
   * WATCH AGAIN FOR A MESSAGE THE PROGRAM HOLDS DURABLY (POD-4886; POD-4819 §9).
   *
   * After a daemon restart the server forwards such a row again with
   * `held: 'durable'`. Nothing is typed: the driver re-checks the program's
   * durable pending queue and its history for the message, matching by id,
   * and calls `onTranscriptItem` once, when the record lands. It never gives
   * up on a timer; `signal` aborts at teardown. Absent means the driver cannot
   * watch again, and the message stays `accepted`, open. Called by the
   * delivery queue only.
   */
  watchHeld?(input: TurnInput, watch: Pick<SendOptions, 'onTranscriptItem' | 'signal'>): void
  stageAttachment(source: AttachmentSource): Promise<AttachmentStageResult>
  /** REQUESTS a fence. The fence is emitted only on provider confirmation and is
   *  never manufactured — so this returns nothing to await. Watch the stream. */
  interrupt(): Promise<void>
  answer(
    interactionId: string,
    answer: unknown,
    options?: AnswerOptions,
  ): Promise<InteractionAnswerOutcome>

  // ---- Interactions (CORE) ----
  /** daemon-internal (POD-3990): no server-side frame, no prod caller today. */
  interactions(): Promise<readonly PendingInteraction[]>

  // ---- Observation (CORE) ----
  events(after: EventStreamStart): AsyncIterable<RuntimeEvent>
  /** Refcounted: the level is the MAX of what current watchers asked for.
   *  Returns a release function so a viewer disconnecting cannot leak a fine
   *  watch — an always-on token stream with nobody reading it is the exact cost
   *  the two levels exist to avoid. */
  watch(level: WatchLevel): Promise<() => void>
  /**
   * SEND THE TEXT STILL BEING WRITTEN AGAIN (POD-9051): one snapshot fragment
   * (`offset: 0`, the whole text so far) per open item of the open turn, on the
   * event stream, while a fine watch is held. The daemon calls it after a link
   * comes back and after it takes a fine watch, because fragments are live-only
   * and the ones sent before either moment never reached the viewer. Absent on
   * a driver that streams no text.
   */
  resendInProgress?(): void
  /**
   * READ ON FROM WHERE THE MACHINE STOPPED (POD-9055): read the native source on from `start`
   * and put the finished items found there on the event stream as live items, holding the live
   * finished items that arrive meanwhile until the read is done (`read-on.ts`). The daemon calls
   * it once when it starts or adopts the session. Its holding starts before the call's first
   * await. A second call while one runs answers the running one. Absent on a driver that cannot:
   * items the harness writes while no daemon watches it are then lost ("outbox only").
   */
  readOn?(start: ReadOnStart): Promise<ReadOnOutcome>
  /** Poll-free projection. `since` is EVENT-time, never observe-time. */
  state(): Promise<AgentRuntimeState>
  /**
   * WORK THAT GOES ON AFTER A TURN ENDED (POD-9322): a background command or subagent, or a run
   * the program started itself, which {@link state} calls idle. Automatic parking asks before it
   * ends the process. `undefined` when the driver could not find out; absent on a driver that
   * cannot tell.
   */
  workBeyondTurn?(): Promise<boolean | undefined>

  // ---- Transcript (CORE) ----
  readonly transcript: {
    /** Live handle only; archive/lake reads are outside this contract. History
     * cursors are opaque and distinct from observation cursors.
     * Identity contract: id is stable across re-reads of the same content and never
     * derived from item text; use the harness UUID/provider identity first, otherwise
     * record position plus item slot; cursor is an opaque position anchor consumers
     * never decode. See TranscriptItem for the free-form session namespace rule. */
    history(
      range: Omit<RuntimeHistoryRange, 'direction'> & {
        direction?: RuntimeHistoryRange['direction']
      },
    ): Promise<RuntimeHistoryPage>
  }

  // ---- Attach and lease (CORE) ----
  /** daemon-internal (POD-3990): no server-side frame, called only by
   *  apps/daemon/src/control/session.ts native-view path. */
  attach(req: AttachRequest): Promise<AttachEndpoint | Refusal>
  /** daemon-internal (POD-3990): no server-side frame, called only by
   *  apps/daemon/src/control/session.ts native-view path (release; acquire
   *  via attach). Covers acquire/release/state. */
  readonly lease: {
    acquire(holder: string, kind: SessionLease['kind']): Promise<SessionLease | Refusal>
    release(holder: string): Promise<void>
    state(): Promise<SessionLease | null>
  }

  // ---- EXTENDED ----
  configure(request: ConfigureRequest): Promise<Refusal | { ok: true }>
  /**
   * COMPACT THE CONTEXT NOW (POD-7657), the way the harness's own compaction
   * command does. Resolves once the harness accepted the request; the
   * compaction itself arrives on the event stream. Refuses `busy` while a turn
   * runs. Absent means the driver cannot; see {@link compactSupported}.
   */
  compact?(): Promise<Refusal | { ok: true }>
  /** daemon-internal (POD-3990): no server-side frame, no prod caller today. */
  usage(): Promise<UsageSnapshot | Refusal>
}

// ---------------------------------------------------------------------------
// The driver
// ---------------------------------------------------------------------------

/**
 * ONE OBJECT PER (harness × mechanism). The three constructors are the only ways
 * a handle comes into existence, and `adopt()` is FIRST-CLASS among them: the
 * supervisor restarting must find surviving session processes, rebind by exact
 * identity, emit one bootstrap snapshot and continue. That makes reattach the
 * same verb for every family instead of a PTY special case.
 */
export interface RuntimeDriver {
  readonly id: DriverId
  readonly harness: string
  readonly family: DriverFamily
  capabilities(): DriverCapabilities
  create(spec: SessionSpec): Promise<AgentSessionHandle>
  resume(ref: ResumeRef, spec: SessionSpec): Promise<AgentSessionHandle>
  /** Rebind a SURVIVING process tree after a supervisor restart. Must match on
   *  exact process identity — a prefix or heuristic match here adopts the wrong
   *  process, which is worse than not adopting at all. */
  adopt(binding: SessionBinding): Promise<AgentSessionHandle>
  /** A driver MAY override a procedure when the harness has a native or atomic
   *  form. Absent = the generic composition in ./procedures.ts is used. */
  readonly procedures?: Partial<DriverProcedureOverrides>
}

/**
 * THE PROCEDURES LAYER — pure composition above drivers, below features.
 *
 * The rule for where an operation lives: PRIMITIVE if it needs driver-private
 * access or varies per harness in SEMANTICS; PROCEDURE if it is pure composition
 * whose variance is only mechanism or timing. Generic by default, declared
 * override when a harness needs one — the same house pattern as the manifests,
 * so peculiarities stay inside the driver that owns them.
 *
 * Note what is NOT here: interrupt-and-send. It is so common it folded into the
 * surface as `send({ delivery: 'interrupt' })` instead, implemented natively per
 * driver.
 */
export interface DriverProcedureOverrides {
  /** send + await the matching turn-completed. */
  askAndAwait(
    handle: AgentSessionHandle,
    input: TurnInput,
    options?: ProcedureOptions,
  ): Promise<TurnEvent>
  /** ephemeral create → send → await → kill. Drivers with a native one-shot form
   *  (`claude -p`, `codex exec --ephemeral`) override this rather than paying for
   *  a full session. */
  oneShot(
    spec: SessionSpec,
    prompt: string,
    options?: OneShotOptions,
  ): Promise<readonly TranscriptItem[]>
}
