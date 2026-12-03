import type { LogOrigin } from '@podium/commands'
import { createLogger } from '@podium/logger'
import type {
  AgentKind,
  AgentRuntimeState,
  ConversationSummaryWire,
  HarnessAgent,
  HostMetricsWire,
  IssueId,
  IssueProjection,
  MachineId,
  SessionId,
  ThreadId,
  TranscriptItem,
  UserId,
} from '@podium/model'
import type {
  AgentObservation,
  MachineConditionPayload,
  MetadataChange,
  SessionOpenUrlMessage,
  TopicPayload,
} from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { runAtRoot } from '../store/executor/context'
import { afterCommit } from '../store/executor/executor'
import { holdOperation } from '../store/executor/operation-scope'
import type { InboxPrincipalReference } from './sessions/inbox'
import type { HarnessErrorKind } from './superagent/harness-error'

const log = createLogger('server:bus')

/**
 * The typed in-process event map (architecture redesign, issue #13 Phase 2).
 *
 * Feature modules communicate through this bus when a call is a NOTIFICATION
 * (fire-and-forget, no return value); calls that need an answer stay direct
 * service-to-service calls on an acyclic dependency graph (see modules/index.ts).
 *
 * Rules:
 * - No wildcard/stringly events: every event name and payload is declared here.
 * - Emit AFTER the state change is applied (subscribers observe the new world).
 * - Subscriber errors are isolated per-listener (an observer must never take
 *   down the mutation path that emitted).
 */
export interface EventMap {
  /**
   * A human client authenticated (POST /auth/login, either delivery shape).
   * Emitted AFTER the session row is written, so a login that failed to persist
   * is never reported as one.
   */
  'auth.login': { userId: UserId; delivery: 'cookie' | 'native'; platform?: string }
  /** A session's agent runtime state changed (daemon agentState message). */
  'session.stateChanged': {
    sessionId: SessionId
    prev: AgentRuntimeState | undefined
    /** Owning human for per-user attention routing; absent events fail closed. */
    ownerUserId?: UserId
    next: AgentRuntimeState
    /** Present only for a v1 accepted causal live transition. */
    observation?: AgentObservation
  }
  /** A session was created by an operator/programmatic caller (createSession —
   *  the one funnel for fresh spawns; resumes and reattaches do not fire it). */
  'session.created': { sessionId: SessionId; agentKind: AgentKind; issueId?: IssueId }
  /** A session's process ended (agentExit / reattachFailed death). */
  'session.exited': { sessionId: SessionId; code: number }
  /**
   * A committed session write changed what its delivery routing reads — its
   * explicit issue or its cwd (POD-6160). `previous` is what the row said
   * before the write, so mail routing can requeue the issue the session
   * resolved to before without keeping a copy of every session's routing.
   */
  'session.routingChanged': {
    sessionId: SessionId
    previous: { issueId?: IssueId; cwd: string }
  }
  /**
   * A committed session write changed its status or its machine (POD-7681). Emitted where the
   * write returns, which may be inside an enclosing span: a listener that writes defers itself
   * with `afterCommit`.
   */
  'session.statusChanged': { sessionId: SessionId }
  /** The first device took the session or the last one let it go (POD-7681). */
  'session.heldChanged': { sessionId: SessionId }
  /** Durable queued input requested a best-effort asynchronous wake. */
  'session.wakeRequested': { sessionId: SessionId; principal: InboxPrincipalReference }
  /** System derived-field maintenance driven by committed/live session facts. */
  'issue.sessionDerived':
    | {
        kind: 'gitActivity'
        sessionId: SessionId
        eventId?: number
        commits?: string[]
        touched?: string[]
      }
    | {
        kind: 'activity' | 'attention' | 'turnEnd' | 'removedOrArchived'
        sessionId: SessionId
        eventId?: number
      }
    | {
        kind: 'adoptWorktree'
        issueId: IssueId
        machineId: MachineId
        message: Extract<DaemonMessage, { type: 'sessionCwd' }>
      }
  /** Oplog-replayed board/recency vertical slice; every input has a durable id. */
  'issue.runtimeDerived':
    | {
        kind: 'gitActivity'
        sessionId: SessionId
        eventId: number
        commits?: string[]
        touched?: string[]
      }
    | {
        kind: 'attention' | 'turnEnd'
        sessionId: SessionId
        eventId: number
      }
  /** A remote session asked its host to open a browser URL. */
  'session.openUrl': SessionOpenUrlMessage
  /**
   * An issue was created by the create funnel — NOT any later mutation. The
   * in-process twin of the `issue.created` row `crud.ts` already appends to the
   * durable event log, emitted from the same line, so the two can never disagree
   * about when an issue came into existence.
   */
  'issue.created': { issueId: IssueId; title: string; ownerUserId: UserId }
  /** One issue changed and was published (single-issue fast path, issue #22). */
  'issue.updated': { issue: IssueProjection }
  /**
   * A committed issue write changed the issue's worktree path (set, moved or
   * cleared) (POD-6160). Mail routing asks which sessions sit under the OLD
   * path as well as the new one: an unattached session under the old path was
   * this issue's member and now belongs to another issue or none.
   * A delete or restore counts as a move: a deleted issue has no worktree.
   * The issue service emits it after the outermost commit (POD-6158).
   */
  'issue.worktreeMoved': {
    issueId: IssueId
    previousWorktreePath: string | null
    worktreePath: string | null
  }
  /** An issue reached the closed stage. */
  'issue.closed': { issueId: IssueId }
  /** A closed issue was reopened. */
  'issue.reopened': { issueId: IssueId }
  /** New transcript items were applied to a session's live delta buffer. */
  'transcript.delta': { sessionId: SessionId; items: TranscriptItem[]; reset?: boolean }
  /** A machine's daemon socket attached. */
  'machine.connected': { machineId: MachineId }
  /** A live condition changed; the topic router publishes to its current holders. */
  'machine.conditionChanged': { machineId: MachineId; value: MachineConditionPayload }
  /** A demanded process sample changed; published through authenticated topic routing. */
  'machine.processesChanged': { id: string; value: TopicPayload<'machine.processes'> | undefined }
  /** A machine's daemon socket detached. */
  'machine.disconnected': { machineId: MachineId }
  /** Durable machine metadata changed; session machine-name projections recapture.
   * `inventory` distinguishes a fresh daemon report from rename/grant changes. */
  'machine.metadataChanged': { machineId: MachineId; inventory?: true }
  /** Host integration degradation, scoped from the authenticated daemon principal. */
  'machine.diagnostic': {
    machineId: MachineId
    code: string
    title: string
    body: string
    description?: string
    observedVersion?: string
  }
  /** A host reported a fresh metrics sample. */
  'host.metrics': { sample: HostMetricsWire }
  /** An agent needs attention (the attention-notice seam notify consumes). */
  'attention.raised': {
    sessionId: SessionId
    ownerUserId: UserId
    title: string
    body: string
  }
  /** Per-user Telegram delivery requested after notification policy decides to push. */
  'notification.telegramRequested': {
    ownerUserId: UserId
    text: string
    sessionId?: SessionId
  }
  /** Settings were replaced via setSettings (previous → next). */
  'settings.changed': {
    previous: import('@podium/runtime').PodiumSettings
    next: import('@podium/runtime').PodiumSettings
    /**
     * The member whose RESOLVED view `previous`/`next` are (POD-6291). A
     * personal leaf (notification routing, auto-continue) moved for this
     * member only, so a reaction to it reaches this member's sessions only.
     * Absent: an instance-wide change (a secret, the deployment tier).
     */
    member?: UserId
  }
  /**
   * THIS PROCESS wrote config.json (previous → next) — POD-3840.
   *
   * Bridged from `@podium/runtime`'s `onConfigChanged` seam, which is below this
   * bus and therefore cannot reach it; see `modules/settings/service.ts`. Scoped
   * to the LIVE config path: a transfer validates its candidate by saving to a
   * temporary file first, and that is not a change to this instance's config.
   *
   * A config another PROCESS wrote does not arrive here — nothing watches the
   * file. Readers stay fresh through `loadConfig`, which re-reads as soon as the
   * file's stat signature moves.
   */
  'config.changed': {
    previous: import('@podium/runtime').PodiumConfig
    next: import('@podium/runtime').PodiumConfig
  }
  /** Durable metadata oplog rows were appended (post-record, pre/post-fanout). */
  'oplog.appended': { changes: MetadataChange[] }
  /** The conversation index changed and was broadcast. */
  'conversations.changed': { conversations: ConversationSummaryWire[] }
  /** Durable refusal committed; sender notification is an asynchronous nudge. */
  /** The hub-reachability flag flipped (spec §2.3) — the conversation and issue
   *  mirrors rebroadcast their stale overlays on this. */
  'upstream.staleChanged': { stale: boolean }
  /** A superagent turn finished (success or failure) — the messaging bridge
   *  relays `output` to external chat channels. Fired for EVERY
   *  turn on the thread regardless of who dispatched it (web UI or a bridge). */
  'superagent.turnEnded': {
    /** Owner of the personal superagent thread; outbound reactions route by it. */
    ownerUserId?: UserId
    threadId: ThreadId
    podiumSessionId: SessionId
    ok: boolean
    /** Delivery could not be proven; this is not evidence of a failed send. */
    deliveryStatus?: 'unknown'
    output?: string
    error?: string
    /** Present when a failed turn was classified by the harness classifier. */
    harness?: HarnessAgent
    harnessErrorKind?: HarnessErrorKind
  }
  /**
   * A client crash was stored (modules/logs/service.ts).
   *
   * Carries the serialized error AS IT ARRIVED and deliberately NOT
   * `input.snapshot`: the snapshot is the client's whole log ring buffer, which
   * is what makes the durable crash event useful to support and exactly what a
   * subscriber that only needs the error has no business forwarding anywhere.
   */
  'client.crashed': { origin: LogOrigin; err: unknown; crashId?: string }
}

export type EventName = keyof EventMap
export type Listener<E extends EventName> = (payload: EventMap[E]) => unknown

/**
 * Minimal typed emitter over {@link EventMap}. Regular dispatch invokes every
 * listener synchronously and observes asynchronous rejection without blocking.
 * Settled dispatch awaits while preserving that isolation; durable dispatch
 * additionally reports failure to its caller.
 */
export class EventBus {
  private readonly listeners = new Map<EventName, Set<Listener<EventName>>>()

  on<E extends EventName>(event: E, listener: Listener<E>): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener as Listener<EventName>)
    return () => this.off(event, listener)
  }

  off<E extends EventName>(event: E, listener: Listener<E>): void {
    this.listeners.get(event)?.delete(listener as Listener<EventName>)
  }

  once<E extends EventName>(event: E, listener: Listener<E>): () => void {
    const dispose = this.on(event, (payload) => {
      dispose()
      return listener(payload)
    })
    return dispose
  }

  emit<E extends EventName>(event: E, payload: EventMap[E]): void {
    const set = this.listeners.get(event)
    if (!set) return
    const listeners = [...set]
    // OUTSIDE THE EMITTER'S SPAN [POD-3806]. A listener that opens its own store
    // transaction would otherwise JOIN the span the emitter has open, as a
    // savepoint: the emitter's next statement then addresses a frame with an open
    // child and is refused, and the listener's savepoint dies when the span
    // closes. That is the lock bug (POD-3802) reached through the bus, and it is
    // what broke `issue.sessionDerived` -> `primeOwnerMemo` in production.
    //
    // `afterCommit` is the whole rule: with a write span open the dispatch waits
    // for its COMMIT — which is also what the bus already promises subscribers
    // ("emit AFTER the state change is applied"), and it means a rollback
    // discards the announcement of a change that did not happen. With no span
    // open it runs now, synchronously, exactly as before.
    //
    // `runAtRoot` covers the scopes `afterCommit` treats as "no span" — a read
    // scope, and the post-commit drain itself — so a listener never inherits the
    // caller's scope on any path. Inside the drain it is already the root and
    // this is a no-op.
    afterCommit(() => {
      runAtRoot(() => {
        for (const listener of listeners) {
          try {
            const reaction = Promise.resolve(listener(payload)).catch((err) =>
              log.warn('event listener rejected', { err, event }),
            )
            // A reaction finishes handling the operation that emitted (POD-6189).
            holdOperation(reaction)
          } catch (err) {
            log.warn('event listener threw', { err, event })
          }
        }
      })
    }, `bus:${event}`)
  }

  /** Await every observer while preserving regular event isolation. Use this
   * when a producer must not outrun an async reaction, but the state change is
   * already durable and an observer cannot roll it back. */
  async emitSettled<E extends EventName>(event: E, payload: EventMap[E]): Promise<void> {
    const set = this.listeners.get(event)
    if (!set) return
    const pending: Promise<unknown>[] = []
    for (const listener of [...set]) {
      try {
        pending.push(Promise.resolve(listener(payload)))
      } catch (err) {
        pending.push(Promise.reject(err))
      }
    }
    for (const result of await Promise.allSettled(pending)) {
      if (result.status === 'rejected') {
        log.warn('settled event listener rejected', { err: result.reason, event })
      }
    }
  }

  /** Durable projector dispatch: await every sibling listener, then report the
   * first failure so the caller leaves its oplog cursor before the row. */
  async emitDurable<E extends EventName>(event: E, payload: EventMap[E]): Promise<void> {
    const set = this.listeners.get(event)
    if (!set) return
    const pending: Promise<unknown>[] = []
    for (const listener of [...set]) {
      try {
        pending.push(Promise.resolve(listener(payload)))
      } catch (err) {
        pending.push(Promise.reject(err))
      }
    }
    const settled = await Promise.allSettled(pending)
    let failure: unknown
    for (const result of settled) {
      if (result.status === 'rejected') {
        failure ??= result.reason
        const err = result.reason
        log.warn('durable event listener rejected', { err, event })
      }
    }
    if (failure) throw failure
  }

  listenerCount(event: EventName): number {
    return this.listeners.get(event)?.size ?? 0
  }

  removeAll(): void {
    this.listeners.clear()
  }
}
