/**
 * THE SERVER'S HALF OF THE AGENT RUNTIME CONTRACT (POD-1761 W3; spec §9 phase 2).
 *
 * ---------------------------------------------------------------------------
 * WHY THE DELIVERY MODES SPLIT ACROSS THE WIRE
 * ---------------------------------------------------------------------------
 *
 * `send()` is one verb with four deliveries, and exactly one of them is already
 * complete on this side of the socket. `queue` means DURABLE: the FIFO is a
 * server DB table, so a queued turn survives a daemon restart, a machine going
 * offline and a session being parked — none of which a machine-local queue could
 * promise. Forwarding it would move the promise to the one place that cannot
 * keep it.
 *
 * So this gateway answers `queued(position)` from the durable queue itself and
 * never forwards, while `when-ready` and `interrupt` go to the driver, which runs
 * the injection state machine and answers with a receipt it can actually prove.
 * `steer` is the interesting one: the terminal family has no native steer, so it
 * degrades to `queue` — and the receipt reports `deliveredAs: 'queue'` rather
 * than quietly pretending the steer happened. That downgrade is decided HERE
 * because the queue that receives it is here.
 *
 * ---------------------------------------------------------------------------
 * WHAT W3 DELIBERATELY DOES NOT DO
 * ---------------------------------------------------------------------------
 *
 * It does not migrate a single caller. The ~29 send sites — messages, steward,
 * superagent, automations, revival — keep using `SessionInbox` exactly as they
 * do today; W4 moves them, cluster by cluster, behind the same flag. This module
 * is the destination that has to exist first, and its acceptance criterion is
 * that nothing routes through it yet and everything still works.
 */

import type { MachineId, MutationId, SessionId } from '@podium/model'
import type {
  AccessField,
  InteractionAnswerOutcome,
  ObservationInputOrigin,
  SessionPosture,
} from '@podium/protocol'
import {
  type DeliveryCancelResult,
  isRuntimeFineEvent,
  type Refusal,
  type RuntimeAttachmentRef,
  type RuntimeEvent,
  type StagedAttachmentRef,
  type TurnDelivery,
  type TurnReceipt,
} from '@podium/protocol/daemon'
import type { LedgerWriter } from '@podium/sync'
import { MachineCommandRefusedError } from '../machine-commands'
import type { InboxPrincipalReference, QueuedDelivery } from './inbox'
import type { CreateInterruptCommandInput } from './interrupt-command'
import {
  isBatchableRuntimeEvent,
  type RuntimeEventGate,
  type RuntimeEventGateResult,
} from './runtime-event-gate'

/** A session write's writer (the same shape as `SessionWriter`), named here
 *  without importing the lifecycle's types (POD-6602). */
type SessionWriter = Pick<LedgerWriter, 'commit'>

/**
 * The durable FIFO, as this gateway needs it.
 *
 * `position` is 1-BASED and it is the queue's real depth, not a counter this
 * module keeps: the conformance corpus reads a position as a promise about
 * ordering, and a number that drifted from the table would be a promise nothing
 * kept.
 */
export interface RuntimeDurableQueuePort {
  enqueue(input: {
    /** Whose write the queued turn is (POD-6602). */
    writer: SessionWriter
    sessionId: SessionId
    text: string
    origin: ObservationInputOrigin
    /**
     * WHO THE QUEUED TURN BELONGS TO.
     *
     * `SessionInbox.drain` re-authorizes with this immediately before the bytes
     * cross to the daemon — its own comment calls that call site "the security
     * boundary … Nothing accepted at enqueue is trusted now", because a row can
     * sit in the queue across a revocation, an ownership change or a session
     * moving machines. A queue that forgot its sender can only be drained as
     * whatever the default is, which grants every deferred turn privileges its
     * sender never had.
     */
    principal: InboxPrincipalReference
    /**
     * IDEMPOTENCY, CARRIED (POD-1761 W4).
     *
     * The durable row's primary key. Steward nudges and automation runs key it
     * to a fact/run id precisely so a crash-retry or a second poll re-enqueues
     * NOTHING — `queueText` recognises the id as already applied. Dropping it on
     * the way through would turn every retry into a duplicate turn.
     */
    mutationId?: MutationId
    /**
     * WHICH LEDGER ROW THIS TURN IS (POD-1761 W4).
     *
     * The messages module correlates the queued row back to its message by this
     * id: it is how a drain confirms the right row (`onQueuedInputApplied`), how
     * a cancellation finds the still-pending turns to delete
     * (`cancelQueuedMessage`), and how the sweep knows not to re-push something
     * already sitting in the queue (`hasQueuedMessage`). A queued turn that
     * forgot it would be undeliverable-to-the-ledger, uncancellable, and
     * re-pushed by the next sweep.
     */
    sourceMessageId?: string
    /** How the daemon types the row; absent = `when-ready` (POD-4795). */
    delivery?: QueuedDelivery
    /** Staged file refs stored on the row and typed with it. */
    attachments?: readonly RuntimeAttachmentRef[]
  }): Promise<
    { ok: true; position: number } | { ok: false; reason: Refusal['reason']; detail?: string }
  >
}

/**
 * WHAT A CONFIGURE ANSWERS (POD-3081): the change was made and here is when it
 * bites, or here is the typed reason it was not.
 *
 * `effective` is not optional on the grant arm. A caller that gets `{ok:true}`
 * has to render something to a person, and "switched" over a turn still
 * answering on the old model is exactly the silent misreport this axis exists to
 * stop — so the shape does not let a producer omit the half that decides the
 * wording.
 */
export type ConfigureOutcome = { ok: true; effective: 'immediate' | 'next-turn' } | Refusal

/** The four verbs that reach a machine. Structurally satisfied by
 *  `DaemonRpcService`; named here so this module depends on what it uses.
 *  `attach` and `snapshot` are contract verbs the DRIVER implements and no
 *  frame carries yet — see `packages/protocol/src/messages/runtime.ts`. */
export interface RuntimeDaemonRpcPort {
  runtimeSend(
    input: {
      sessionId: SessionId
      rowId?: string
      deliveryRecovery?: boolean
      /** On a recovery: the program holds the row durably (POD-4886). */
      held?: 'durable'
      /** On a recovery: the daemon database the row was first handed to (POD-7957). */
      deliveryJournal?: string
      initialPrompt?: boolean
      turnId?: string
      text: string
      origin: ObservationInputOrigin
      delivery: TurnDelivery
      attachments?: readonly StagedAttachmentRef[]
      /** The turn's launch terms in Podium's words (POD-6858). */
      posture?: SessionPosture
      // LEGACY(remove-after: 2027-02): pre-posture daemons read this; removing it drops them
      allowedTools?: string[]
      // LEGACY(remove-after: 2027-02): pre-posture daemons read this; removing it drops them
      permissionMode?: string
      toolPolicy?: 'none'
      mcpConfig?: string
      resumeValue?: string
      sessionUuid?: string
      accountId?: string
      requestDigest?: string
      contextPrompt?: string
      systemPrompt?: string
      timeoutMs?: number
      model?: string
      effort?: string
    },
    machineId: MachineId,
  ): Promise<TurnReceipt>
  runtimeStageAttachment(
    input: {
      sessionId: SessionId
      source: { bytes: Uint8Array; filename: string; mediaType: string; id?: string }
    },
    machineId: MachineId,
  ): Promise<{ result: StagedAttachmentRef | Refusal }>
  /** Pull a daemon-held delivery back; stopping a turn is a machine command (POD-7675). */
  runtimeInterrupt(
    sessionId: SessionId,
    machineId: MachineId,
    cancelRowId: string,
  ): Promise<{ result: { ok: true } | Refusal }>
  runtimeAnswer(
    input: {
      sessionId: SessionId
      interactionId: string
      principal?: { kind: 'user' | 'agent' | 'system'; ref: string }
      answer: Record<string, unknown>
    },
    machineId: MachineId,
  ): Promise<InteractionAnswerOutcome>
  runtimeLifecycle(
    input: { sessionId: SessionId; verb: 'stop' | 'hibernate' | 'kill' },
    machineId: MachineId,
  ): Promise<{ result: { ok: true } | Refusal }>
  runtimeConfigure(
    input: { sessionId: SessionId; model?: string; effort?: string; permissionMode?: string },
    machineId: MachineId,
  ): Promise<{ result: ConfigureOutcome }>
  runtimeCompact(
    sessionId: SessionId,
    machineId: MachineId,
  ): Promise<{ result: { ok: true } | Refusal }>
}

export interface SessionRuntimeGatewayPorts {
  rpc: RuntimeDaemonRpcPort
  queue: RuntimeDurableQueuePort
  /** The principal a send that named none is queued as. Supplied by the
   *  composition root rather than defaulted here, so "who does an unattributed
   *  turn act as" is answered in one visible place. */
  systemPrincipal(): InboxPrincipalReference
  /** Which machine holds this session, or undefined when nothing does. */
  machineOf(sessionId: SessionId): MachineId | undefined
  /** Create a `session.interrupt` machine command (POD-7675); returns its id. */
  createInterruptCommand?(input: CreateInterruptCommandInput): Promise<{ readonly id: string }>
  now(): number
  /** The one durable coarse-event application gate. */
  events: Pick<RuntimeEventGate, 'record' | 'ready' | 'recent' | 'replayBoardProjection'> &
    Partial<Pick<RuntimeEventGate, 'recordBatch'>>
}

export type RuntimeEventListener = (sessionId: SessionId, event: RuntimeEvent) => Promise<void>
/** One session's accepted events of one ingress slice, in order (POD-7429). */
export type RuntimeEventBatchListener = (
  sessionId: SessionId,
  events: readonly RuntimeEvent[],
) => Promise<void>

/** Most complete items one session commits in one ingress transaction. */
const INGRESS_SLICE_ITEMS = 32

interface PendingRuntimeEvent {
  event: RuntimeEvent
  resolve: (result: RuntimeEventGateResult) => void
  reject: (error: unknown) => void
}

/**
 * Fine delivery is WIRED as of POD-2293, and the two halves are named because a
 * receiver alone was the state this constant existed to refuse to overstate.
 *
 * `activation: 'subscriber-driven'` is the whole policy: a session asks its
 * daemon for a fine watch while at least one client holds a transcript
 * subscription on it, and drops back to coarse (after a debounce) when the last
 * one leaves. `plane: 'turn-preview'` is what a consumer actually reads —
 * fragments are folded server-side and published as coalesced snapshots, so
 * nothing downstream subscribes to raw token deltas.
 *
 * What it still does NOT promise is that a fine watch is LIVE. Codex must
 * reconnect to reach the level and declines while a turn is open; the documented
 * degradation is a chat that renders complete items. That is a property of the
 * driver contract, not of this activation, and no field here can assert it.
 */
export const RUNTIME_FINE_WATCH_AVAILABILITY = {
  kind: 'wired',
  since: 'POD-2293',
  activation: 'subscriber-driven',
  plane: 'turn-preview',
} as const
export type RuntimeFineWatchAvailability = typeof RUNTIME_FINE_WATCH_AVAILABILITY

export class SessionRuntimeGateway {
  /** Registration order is delivery order; a batch listener takes a slice at once. */
  private readonly listeners = new Set<
    { each: RuntimeEventListener } | { batch: RuntimeEventBatchListener }
  >()
  /** Pending work only; a session leaves this map as soon as its queue drains. */
  private readonly inbound = new Map<SessionId, PendingRuntimeEvent[]>()
  /** Ingress work since the event loop last ran a timer: one budget shared by
   *  every session (POD-7429). A slice ends at a pacing yield, or when a timer
   *  runs on its own because ingress went quiet (POD-7892). */
  private sliceItems = 0
  private sliceStarted = 0
  private sliceId = 0
  private sliceYield: Promise<void> | undefined

  constructor(private readonly ports: SessionRuntimeGatewayPorts) {}

  /**
   * Deliver one turn through the contract.
   *
   * Every path returns one of the four outcomes. A session on no machine is
   * `not_running` — which is what it is, and is the answer that lets a caller
   * branch instead of retrying into a socket that is not there.
   */
  async send(input: {
    sessionId: SessionId
    rowId?: string
    deliveryRecovery?: boolean
    /** On a recovery: the program holds the row durably (POD-4886). */
    held?: 'durable'
    /** On a recovery: the daemon database the row was first handed to (POD-7957). */
    deliveryJournal?: string
    initialPrompt?: boolean
    turnId?: string
    text: string
    origin: ObservationInputOrigin
    delivery: TurnDelivery
    attachments?: readonly StagedAttachmentRef[]
    /** The turn's launch terms in Podium's words (POD-6858). */
    posture?: SessionPosture
    // LEGACY(remove-after: 2027-02): pre-posture daemons read this; removing it drops them
    allowedTools?: string[]
    // LEGACY(remove-after: 2027-02): pre-posture daemons read this; removing it drops them
    permissionMode?: string
    toolPolicy?: 'none'
    mcpConfig?: string
    resumeValue?: string
    sessionUuid?: string
    accountId?: string
    requestDigest?: string
    contextPrompt?: string
    systemPrompt?: string
    timeoutMs?: number
    model?: string
    effort?: string
    /** A headless turn's credential (POD-6733, credential management §8): direct sends only. */
    access?: AccessField
    /**
     * The party this send acts for.
     *
     * THE SERVER'S OWN PRINCIPAL TYPE, not the contract's reduced
     * `ActingPrincipal`, and deliberately so: this value's destination is the
     * durable queue row, which carries an attribution and a delegation
     * REFERENCE that `authorizeAtDrain` resolves against the live world. Passing
     * the contract's two-field shape here would mean reconstructing that
     * reference on the way back out, and a reconstructed delegation is exactly
     * the kind of guess an authorization boundary must not make.
     *
     * OPTIONAL ONLY AS A MIGRATION AFFORDANCE. Every caller W4 moves onto
     * receipts passes it; the fallback below is the composition root's system
     * default and is the weakness this field exists to close.
     */
    principal?: InboxPrincipalReference
    /** The sender's writer, for a turn queued here (see the queue branch). */
    writer?: SessionWriter
  }): Promise<TurnReceipt> {
    // A TURN THAT IS NOT A ROW YET becomes one here. A row the durable queue
    // is forwarding already is one (it carries its `rowId`), whatever its mode:
    // it goes to its machine, or a `steer` row would be queued again as a new
    // row and forwarded back here without end (POD-5855).
    if (input.rowId === undefined && (input.delivery === 'queue' || input.delivery === 'steer')) {
      // A turn that is not a row yet is its sender's write (POD-6602). The
      // durable queue's own forwards always carry their row, so none reach here.
      if (input.writer === undefined) {
        throw new Error("runtime gateway: a turn queued here needs its sender's writer")
      }
      const queued = await this.ports.queue.enqueue({
        writer: input.writer,
        sessionId: input.sessionId,
        text: input.text,
        origin: input.origin,
        // The mode the caller named, never one inferred from who is typing.
        delivery: input.delivery === 'steer' ? 'steer' : 'when-ready',
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        // NEVER A LOCAL DEFAULT. When a caller did not name itself the
        // composition root's own system principal is used — declared there,
        // where a reader can see what "system" means and W4 can watch it stop
        // being reached.
        principal: input.principal ?? this.ports.systemPrincipal(),
      })
      if (!queued.ok) {
        return {
          outcome: 'refused',
          refusal: {
            reason: queued.reason,
            ...(queued.detail === undefined ? {} : { detail: queued.detail }),
          },
        }
      }
      return {
        outcome: 'queued',
        position: queued.position,
        // THE DOWNGRADE, REPORTED. A caller that asked to steer learns it did not
        // steer — which is the difference between a degraded delivery and a lie.
        deliveredAs: 'queue',
        at: new Date(this.ports.now()).toISOString(),
      }
    }
    const machineId = this.ports.machineOf(input.sessionId)
    if (!machineId) {
      return { outcome: 'refused', refusal: { reason: 'not_running', detail: 'no machine' } }
    }
    return await this.ports.rpc.runtimeSend(input, machineId)
  }

  async stageAttachment(input: {
    sessionId: SessionId
    source: { bytes: Uint8Array; filename: string; mediaType: string; id?: string }
  }): Promise<StagedAttachmentRef | Refusal> {
    const machineId = this.ports.machineOf(input.sessionId)
    if (!machineId) return { reason: 'not_running', detail: 'no machine' }
    return (await this.ports.rpc.runtimeStageAttachment(input, machineId)).result
  }

  /**
   * STOP THE TURN: create the `session.interrupt` machine command (POD-7675). `ok` says the
   * command exists, nothing more; the daemon judges, stops, waits and reports the one result,
   * which ends the command (`commandId`).
   */
  async interrupt(
    sessionId: SessionId,
    opts: Omit<CreateInterruptCommandInput, 'sessionId' | 'machineId'> = {},
  ): Promise<{ ok: true; commandId: string } | Refusal> {
    const machineId = this.ports.machineOf(sessionId)
    if (!machineId) return { reason: 'not_running', detail: 'no machine' }
    const create = this.ports.createInterruptCommand
    if (!create) return { reason: 'not_running', detail: 'this server cannot stop turns' }
    try {
      const command = await create({ ...opts, sessionId, machineId })
      return { ok: true, commandId: command.id }
    } catch (error) {
      if (error instanceof MachineCommandRefusedError) {
        return { reason: 'not_running', detail: error.message }
      }
      throw error
    }
  }

  async cancelDelivery(sessionId: SessionId, rowId: string): Promise<DeliveryCancelResult> {
    const machineId = this.ports.machineOf(sessionId)
    if (!machineId) return { reason: 'not_running' }
    return (await this.ports.rpc.runtimeInterrupt(sessionId, machineId, rowId)).result
  }

  async answer(input: {
    sessionId: SessionId
    interactionId: string
    principal?: { kind: 'user' | 'agent' | 'system'; ref: string }
    answer: Record<string, unknown>
  }): Promise<InteractionAnswerOutcome> {
    const machineId = this.ports.machineOf(input.sessionId)
    if (!machineId) return { ok: false, reason: 'unknown-interaction' }
    return await this.ports.rpc.runtimeAnswer(input, machineId)
  }

  /**
   * CHANGE A RUNNING SESSION'S STICKY MODEL / EFFORT (POD-3081).
   *
   * `effective` travels back with the grant rather than being inferred here. The
   * server cannot know it: `next-turn` versus `immediate` is a fact about the
   * driver holding the session, and this class is two hops away from it. The
   * caller needs it to tell a person whether the model they just picked is
   * answering now or from their next message — and inventing an answer to that
   * is the "requested, not yet observed" lie in a new place.
   */
  async configure(input: {
    sessionId: SessionId
    model?: string
    effort?: string
    permissionMode?: string
  }): Promise<ConfigureOutcome> {
    const machineId = this.ports.machineOf(input.sessionId)
    if (!machineId) return { reason: 'not_running', detail: 'no machine' }
    return (await this.ports.rpc.runtimeConfigure(input, machineId)).result
  }

  /** Compact the session's context now (POD-7657). */
  async compact(sessionId: SessionId): Promise<{ ok: true } | Refusal> {
    const machineId = this.ports.machineOf(sessionId)
    if (!machineId) return { reason: 'not_running', detail: 'no machine' }
    return (await this.ports.rpc.runtimeCompact(sessionId, machineId)).result
  }

  async lifecycle(
    sessionId: SessionId,
    verb: 'stop' | 'hibernate' | 'kill',
  ): Promise<{ ok: true } | Refusal> {
    const machineId = this.ports.machineOf(sessionId)
    if (!machineId) return { reason: 'not_running', detail: 'no machine' }
    return (await this.ports.rpc.runtimeLifecycle({ sessionId, verb }, machineId)).result
  }

  // -- the inbound stream ---------------------------------------------------

  /** The daemon's `runtimeEvent` frames, already ownership-checked by the
   *  session lifecycle that routes them here. */
  async record(
    _machineId: MachineId,
    msg: { sessionId: SessionId; event: RuntimeEvent },
  ): Promise<RuntimeEventGateResult> {
    if (isRuntimeFineEvent(msg.event)) {
      const [result] = await this.recordAndPublish(msg.sessionId, [msg.event])
      return result!
    }
    // A yield must not let a later frame read the checkpoint or fold a reset
    // ahead of earlier work. Keep the durable gate AND its transcript listeners
    // in the same session's FIFO; a failed commit still rejects its own caller.
    return await new Promise<RuntimeEventGateResult>((resolve, reject) => {
      const queue = this.inbound.get(msg.sessionId)
      const pending = { event: msg.event, resolve, reject }
      if (queue) {
        queue.push(pending)
        return
      }
      this.inbound.set(msg.sessionId, [pending])
      void this.drain(msg.sessionId)
    })
  }

  /**
   * One session's FIFO. Frames that arrived while the previous slice committed
   * wait here, so under a replay burst the next slice finds a run of complete
   * items and commits and folds them together (POD-7429); a quiet session still
   * takes its frames one at a time.
   */
  private async drain(sessionId: SessionId): Promise<void> {
    const queue = this.inbound.get(sessionId)
    if (!queue) return
    while (queue.length > 0) {
      await this.paceIngress()
      let size = 1
      if (this.ports.events.recordBatch && isBatchableRuntimeEvent(queue[0]!.event)) {
        while (
          size < queue.length &&
          size < INGRESS_SLICE_ITEMS &&
          isBatchableRuntimeEvent(queue[size]!.event)
        )
          size++
      }
      const slice = queue.splice(0, size)
      this.chargeIngress(slice.length)
      try {
        const results = await this.recordAndPublish(
          sessionId,
          slice.map((pending) => pending.event),
        )
        for (const [index, pending] of slice.entries()) pending.resolve(results[index]!)
      } catch (error) {
        if (slice.length === 1) {
          slice[0]!.reject(error)
          continue
        }
        // One bad event must not fail its neighbours: retry each alone, in order.
        for (const pending of slice) {
          try {
            const [result] = await this.recordAndPublish(sessionId, [pending.event])
            pending.resolve(result!)
          } catch (single) {
            pending.reject(single)
          }
        }
      }
    }
    this.inbound.delete(sessionId)
  }

  private sliceItemsCharged(): boolean {
    return (
      this.sliceItems >= INGRESS_SLICE_ITEMS ||
      (this.sliceItems > 0 && performance.now() - this.sliceStarted >= 8)
    )
  }

  private async paceIngress(): Promise<void> {
    // SQLite awaits can resolve entirely as microtasks. Share one budget and
    // one actual timer yield across sessions, including their post-commit folds.
    if (!this.sliceYield && this.sliceItemsCharged()) {
      this.sliceYield = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
        this.endSlice()
        this.sliceYield = undefined
      })
    }
    if (this.sliceYield) await this.sliceYield
  }

  private chargeIngress(items: number): void {
    if (this.sliceItems === 0) {
      this.sliceStarted = performance.now()
      // A slice measures how long ingress holds the event loop, not wall time.
      // Once a timer gets to run, the loop has turned and the budget is fresh;
      // without this, quiet time counted and every event after more than 8 ms
      // of quiet waited for a timer of its own (POD-7892). A burst that holds
      // the loop keeps this timer from running, so its budget still runs out.
      const id = this.sliceId
      setTimeout(() => {
        if (this.sliceId === id) this.endSlice()
      }, 0)
    }
    this.sliceItems += items
  }

  private endSlice(): void {
    this.sliceItems = 0
    this.sliceId++
  }

  private async recordAndPublish(
    sessionId: SessionId,
    events: readonly RuntimeEvent[],
  ): Promise<RuntimeEventGateResult[]> {
    const results: RuntimeEventGateResult[] =
      events.length > 1 && this.ports.events.recordBatch
        ? await this.ports.events.recordBatch(sessionId, events)
        : [await this.ports.events.record(sessionId, events[0]!)]
    const published = events.filter((_event, index) => {
      const kind = results[index]?.kind
      return kind === 'accepted' || kind === 'fine-live-only'
    })
    if (published.length === 0) return results
    for (const listener of [...this.listeners]) {
      if ('batch' in listener) await listener.batch(sessionId, published)
      else for (const event of published) await listener.each(sessionId, event)
    }
    return results
  }

  /** Subscribe to events that already reached the server, coarse and fine
   * alike. Subscribing does not itself activate a driver's fine watch — that is
   * driven by transcript subscriptions (see {@link fineWatchAvailability}), so a
   * listener registered here sees fragments only for sessions somebody is
   * watching. Returns an unsubscribe. */
  onEvent(listener: RuntimeEventListener): () => void {
    const entry = { each: listener }
    this.listeners.add(entry)
    return () => {
      this.listeners.delete(entry)
    }
  }

  /** {@link onEvent} for a consumer that folds a slice at once: the events of
   *  one session committed together arrive in one call, in order (POD-7429). */
  onEvents(listener: RuntimeEventBatchListener): () => void {
    const entry = { batch: listener }
    this.listeners.add(entry)
    return () => {
      this.listeners.delete(entry)
    }
  }

  /** What this build does about fine watches — see the constant. */
  fineWatchAvailability(): RuntimeFineWatchAvailability {
    return RUNTIME_FINE_WATCH_AVAILABILITY
  }

  /** True only after this session has a committed coarse-event restart head. */
  ready(sessionId: SessionId): boolean {
    return this.ports.events.ready(sessionId)
  }

  /** Replay committed board inputs after a server crash or interrupted fan-out. */
  async replayBoardProjection(): Promise<void> {
    return await this.ports.events.replayBoardProjection()
  }

  /** Durable coarse events for diagnostics, newest last. */
  async recentEvents(sessionId: SessionId): Promise<readonly RuntimeEvent[]> {
    return await this.ports.events.recent(sessionId)
  }
}
