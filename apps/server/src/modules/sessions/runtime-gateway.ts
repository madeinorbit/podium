import type { MachineId, MutationId, SessionId } from '@podium/model'
import type { ObservationInputOrigin } from '@podium/protocol'
import {
  isRuntimeFineEvent,
  type Refusal,
  type RuntimeAttachmentRef,
  type RuntimeEvent,
} from '@podium/protocol/daemon'
import type { LedgerWriter } from '@podium/sync'
import type { ChatItemPosition } from '../../store/chat-items'
import type { InboxPrincipalReference, QueuedDelivery } from './inbox'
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

export interface SessionRuntimeGatewayPorts {
  /** The one durable coarse-event application gate. */
  events: Pick<RuntimeEventGate, 'record' | 'ready' | 'recent' | 'replayBoardProjection'> &
    Partial<Pick<RuntimeEventGate, 'recordBatch'>>
}

export type RuntimeEventListener = (sessionId: SessionId, event: RuntimeEvent) => Promise<void>
/**
 * One session's accepted events of one ingress slice, in order (POD-7429), and beside each the
 * positions its finished items took in the session's item store (POD-9053; `undefined` for an
 * event that carries none).
 */
export type RuntimeEventBatchListener = (
  sessionId: SessionId,
  events: readonly RuntimeEvent[],
  positions: readonly (readonly ChatItemPosition[] | undefined)[],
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
    const published: RuntimeEvent[] = []
    const positions: (readonly ChatItemPosition[] | undefined)[] = []
    for (const [index, event] of events.entries()) {
      const result = results[index]
      const storedItem =
        result?.kind === 'item-stored' &&
        result.publish &&
        result.chatItems.some(
          (position) => position.change === 'new' || position.change === 'changed',
        )
      if (result?.kind !== 'accepted' && result?.kind !== 'fine-live-only' && !storedItem) continue
      published.push(event)
      positions.push(
        result.kind === 'accepted' || result.kind === 'item-stored' ? result.chatItems : undefined,
      )
    }
    if (published.length === 0) return results
    for (const listener of [...this.listeners]) {
      if ('batch' in listener) await listener.batch(sessionId, published, positions)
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
