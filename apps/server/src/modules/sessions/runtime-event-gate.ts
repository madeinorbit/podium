import { type AgentStateEvent, compareProviderCursor } from '@podium/harness/metadata'
import { createLogger, describeError } from '@podium/logger'
import type { AgentRuntimeState, SessionId } from '@podium/model'
import type { InteractionEvent } from '@podium/protocol'
import { isRuntimeFineEvent, type RuntimeEvent, type TurnEvent } from '@podium/protocol/daemon'
import {
  type EventsRepository,
  RUNTIME_EVENT_LOG_KIND,
  type RuntimeEventCheckpoint,
  type RuntimeEventLogRecord,
} from '../../store/events'
import { holdOperation, withOwnOperation } from '../../store/executor/operation-scope'
import { isDeterministicProjectionFailure, type ParkedRuntimeEvent } from './projection-failure'
import type { SessionDurableState } from './session'

const log = createLogger('server:runtime-event-gate')
const BOARD_PROJECTOR = 'runtime.board.v1'
/** Records per list call, and the most the projection runs ahead of its durable cursor. */
export const PROJECTION_BATCH = 128

/**
 * A BACKLOG MUST NOT HOLD THE SERVER (POD-7763). The SQLite store answers
 * synchronously, so a drain of records without I/O effects never leaves the
 * microtask queue: on an agent VM 20k records held the event loop for 2.8 s in
 * one piece, and the 680k rows the 2026-11-30 stall left behind would have
 * frozen every socket for minutes. The drain hands the loop back after every
 * batch (~20 ms of plain records) and whenever this much work ran without a
 * break, which bounds a batch of records with synchronous effects too.
 */
const DRAIN_SLICE_MS = 25

/** Let timers and I/O run; returns when the next slice starts. */
async function yieldToEventLoop(): Promise<number> {
  await new Promise<void>((resolve) => setImmediate(resolve))
  return performance.now()
}

/** Where the board projection stands: the durable cursor, and how far its effects resolved. */
interface ProjectionProgress {
  saved: number
  projected: number
  /** Records projected since the cursor was last written. */
  unsaved: number
  /** One of those records called a port. */
  effectUnsaved: boolean
}

/**
 * The gate's ports with every call counted (POD-6216).
 *
 * Whether a record HAD a board effect is read off the calls its projection
 * made, never off a list of event kinds: a new effect goes through a port, so
 * it is counted without anyone remembering to. An optional port that is absent
 * is never called, and counts as no effect.
 */
function countingPorts(ports: RuntimeEventGatePorts, onCall: () => void): RuntimeEventGatePorts {
  return new Proxy(ports, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        onCall()
        return Reflect.apply(value, target, args)
      }
    },
  })
}

export type RuntimeEventGateResult =
  | { kind: 'accepted'; eventId: number }
  | { kind: 'duplicate' }
  | {
      kind: 'rejected'
      reason:
        | 'unknown-session'
        | 'session-not-running'
        | 'invalid-event-time'
        | 'stale-observer-generation'
        | 'observer-generation-jump'
        | 'replacement-requires-bootstrap'
        | 'cursor-not-after-checkpoint'
        | 'unproven-segment-rotation'
        | 'turn-epoch-mismatch'
        | 'turn-epoch-regressed'
        | 'turn-epoch-jump'
        | 'terminal-epoch-closed'
    }
  | { kind: 'fine-live-only' }
  /** A delivery report, applied to its message by row id (POD-4796). It is
   *  not part of the activity stream: no event row, no checkpoint move. */
  | { kind: 'delivery-applied' }

export interface RuntimeEventSessionProjection {
  readonly sessionId: SessionId
  readonly status: SessionDurableState['status']
  recordRuntimeActivity(at: string, draft: SessionDurableState): boolean
  /** A kernel OOM kill the machine's supervisor observed in this session's
   *  scope (POD-2413). Explains an exit; never causes one. */
  recordOomKill(at: string, draft: SessionDurableState): void
}

/** The state transition made by an accepted causal state event. The mutation
 * happens inside the session-ledger transaction; publication happens only
 * after that transaction commits. */
export interface RuntimeStateProjection {
  prev: AgentRuntimeState | undefined
  next: AgentRuntimeState
}

export interface RuntimeEventGatePorts {
  /** Only an admitted lifecycle transition can retire live context authority. */
  contextAdmissionTransition?(sessionId: SessionId, event: RuntimeEvent): void
  metadata?(sessionId: SessionId, event: Extract<RuntimeEvent, { t: 'metadata' }>): Promise<void>
  binding?(sessionId: SessionId, event: Extract<RuntimeEvent, { t: 'binding' }>): Promise<void>
  /**
   * A DELIVERY REPORT IS A FACT ABOUT ONE MESSAGE, NOT ACTIVITY (POD-4796).
   *
   * Applied by row id, forward-only, and required to be safe to repeat: the
   * daemon resends a report from its fsynced outbox until it is acknowledged,
   * and the acknowledgement is sent only after this resolves. A report naming
   * a row this session no longer holds is a no-op.
   */
  delivery(sessionId: SessionId, event: Extract<RuntimeEvent, { t: 'delivery' }>): Promise<void>
  events: Pick<
    EventsRepository,
    | 'appendEvent'
    | 'announceEvent'
    | 'listRuntimeEvents'
    | 'listRuntimeEventsAfter'
    | 'runtimeEventCheckpoint'
    | 'saveRuntimeEventCheckpoint'
    | 'runtimeEventProjectionCursor'
    | 'saveRuntimeEventProjectionCursor'
  >
  session(sessionId: SessionId): RuntimeEventSessionProjection | undefined
  /** Admission reads the row without restoring a parked runtime (POD-6713). */
  readSession?(
    sessionId: SessionId,
  ): Promise<Pick<RuntimeEventSessionProjection, 'status'> | undefined>
  /** Hold a runtime only for an admitted write or a pending projection effect. */
  withSession?<T>(
    sessionId: SessionId,
    fn: (session: RuntimeEventSessionProjection | undefined) => Promise<T>,
  ): Promise<T>
  persist(sessionId: SessionId, additionalWrite: () => void | Promise<void>): Promise<void>
  /** {@link persist} with the session's own durable write applied to the draft
   *  the commit persists [POD-3330]. The transaction body is handed that same
   *  draft, because the state projection inside it writes the session too — and
   *  a write that landed on the live object there would not reach the row. */
  write(
    sessionId: SessionId,
    mutate: (draft: SessionDurableState) => void,
    additionalWrite: (draft: SessionDurableState) => void | Promise<void>,
  ): Promise<void>
  /** Apply the normalized state event atomically with its runtime-event row. */
  state?(input: {
    sessionId: SessionId
    change: AgentStateEvent
    at: string
    /** The draft this event's session write persists [POD-3330]. */
    draft: SessionDurableState
  }): RuntimeStateProjection | undefined
  /** Publish the committed state to the same consumers as the compatibility
   * agentState frame. This is deliberately downstream of {@link state}. */
  stateChanged?(input: RuntimeStateProjection & { sessionId: SessionId }): Promise<void>
  /**
   * COARSE TURN BOUNDARIES, for the failure→interaction gate (POD-2414).
   *
   * A separate port from {@link board} rather than another arm of it, because
   * the two answer different questions: the board is a RECENCY projection and
   * this one decides whether a human has to be told a session stopped. Folding
   * them would make every future board consumer a consumer of failure semantics.
   *
   * Awaited on the same terms as the board effect — the durable event-id cursor
   * advances only after it resolves — so a crash between commit and projection
   * re-delivers rather than loses the failure. The consumer is therefore
   * required to be safe to repeat, which the aggregate's fingerprint dedupe and
   * no-op close already are.
   */
  turn?(input: {
    sessionId: SessionId
    ev: TurnEvent
    /** EVENT time, not observe time — the ask is stamped when the turn failed. */
    at: string
  }): Promise<void>
  /**
   * THE DRIVER'S OWN INTERACTION RESOLUTIONS (POD-2414).
   *
   * A protocol-sourced ask is opened by `runtimeInteractionAsked` and, until
   * this port existed, was closed by NOTHING — the compatibility frame carries
   * only the `asked` arm, so an ask a person answered in the harness's own TUI
   * stayed open in the aggregate forever. The coarse stream carries all three
   * arms, so the driver that raised the ask is also what retires it.
   *
   * Awaited on the same terms as {@link turn}.
   */
  interaction?(input: { sessionId: SessionId; ev: InteractionEvent }): Promise<void>
  /**
   * Contract-only workspace moves (cwd-changed). The legacy sessionCwd frame
   * owns this for non-contract sessions; for contract sessions this port is
   * the single projection that updates the row and adopts the issue worktree.
   * Projected through the durable oplog drain like {@link board}, so a crash
   * between commit and fan-out re-delivers rather than loses the move. The
   * consumer must be safe to repeat (row update asks "did this actually
   * change?" before writing; adoption is guarded on worktreePath null).
   */
  workspace?(input: {
    sessionId: SessionId
    eventId: number
    cwd: string
    kind?: 'main' | 'worktree' | 'none'
    branch?: string
    repoRoot?: string
    explicit?: boolean
  }): Promise<void>
  /**
   * Contract-only browser opens. The daemon's BrowserOpenManager still owns
   * the pending capability and executes the loopback callback; this port is
   * how the server's gateway learns the request without the legacy
   * sessionOpenUrl frame. Durable through the oplog drain; the gateway
   * dedupes by sessionId:requestId, so replay is safe. A URL-only event
   * degrades to a link offer with no callback capability — it never mints
   * one.
   */
  openUrl?(input: {
    sessionId: SessionId
    eventId: number
    url: string
    intent: 'login' | 'link'
    requestId?: string
    callbackTarget?: { host: 'localhost' | '127.0.0.1' | '::1'; port: number; path: string }
    expiresAt?: number
  }): Promise<void>
  /**
   * A RECORD THE BOARD PROJECTION SET ASIDE (POD-7763): its projection was
   * refused in a way no retry changes (`./projection-failure`), so the cursor
   * moves past it instead of stalling every later record and the retention
   * fence behind it. The record is logged in full; this port keeps the durable,
   * operator-visible account of it, and is awaited before the cursor moves: a
   * failure here pauses the drain, and the record is set aside again on replay,
   * so the consumer must be safe to repeat.
   */
  projectionParked?(record: ParkedRuntimeEvent): Promise<void>
  board(
    event:
      | { kind: 'attention' | 'turnEnd'; sessionId: SessionId; eventId: number }
      | {
          kind: 'gitActivity'
          sessionId: SessionId
          eventId: number
          commits?: string[]
          touched?: string[]
        },
  ): Promise<void>
  now(): number
}

function closesTurn(event: RuntimeEvent): boolean {
  return event.t === 'turn' && (event.ev.ev === 'completed' || event.ev.ev === 'failed')
}

function startsTurn(event: RuntimeEvent): boolean {
  return event.t === 'turn' && event.ev.ev === 'started'
}

/**
 * A NEW OBSERVER PROCESS ANNOUNCING ITSELF (POD-4360).
 *
 * The daemon adopts a surviving session after its own process restarted, and
 * says so with a live `process/adopted`. That process's turn epoch comes from
 * the durable observation checkpoint, so it can be far ahead of THIS
 * checkpoint when the previous process's stream was dropped mid-way — which is
 * exactly what a daemon restart used to do to it. Read as an ordinary event,
 * the adoption is an epoch jump, and the strict no-gap rule below rejected it
 * AND every later event forever: the session's runtime stream went dark with
 * nothing logged, delivery outcomes never reached the inbox, and every server
 * restart re-typed the same queued rows into the agent.
 *
 * An adoption is the one place a gap is not a lost edge but a new process's
 * starting position, so it re-seeds the epoch instead of being fenced by it.
 * The cursor-order and generation rules still apply to it unchanged: a stale
 * replay of an old adoption is still `same_or_before`, never a re-seed.
 */
function announcesAdoption(event: RuntimeEvent): boolean {
  return event.t === 'process' && event.ev.ev === 'adopted' && event.provenance === 'live'
}

/**
 * THE CLOSING TURN'S OWN LAST WORD (POD-4641).
 *
 * `turn/completed` closes the epoch, and a driver says what the turn left
 * behind right after it, in that same epoch: opencode, codex and grok-acp emit
 * the verdict first and then the state it folds (`turn_completed` /
 * `turn_failed`), and the terminal driver reconciles the turn's final
 * transcript items once it has seen the turn end. Rejecting those as late work
 * threw away the one state that says the agent stopped: the session read
 * Working forever, and the acceptance run's opencode session did exactly that
 * after its first answer.
 *
 * Only the CLOSED epoch itself, and only arms that cannot reopen it: a
 * verdict state lands idle or errored, and a complete item is the record the
 * turn already produced. `activity`, `prompt_submitted` and every other arm
 * stay fenced, and an older epoch never gets here (`turn-epoch-regressed`).
 */
function endsClosedTurn(event: RuntimeEvent): boolean {
  if (event.t === 'state') {
    return event.change.kind === 'turn_completed' || event.change.kind === 'turn_failed'
  }
  return event.t === 'item' && event.item.kind === 'complete'
}

/**
 * A LIVE SNAPSHOT THAT SAYS A CLOSED TURN IS STILL RUNNING (POD-4641).
 *
 * Snapshots are exempt from the closed-epoch fence because they carry
 * bookkeeping — subagent counts, attention, compaction — that can change after
 * a turn ends. `working` is not bookkeeping: it is a turn in progress, and a
 * new turn opens a new epoch with its own `turn/started`. A terminal driver's
 * screen poll published `working` a minute after grok's turn closed, still in
 * that epoch; it was accepted and the session stayed Working with no turn open
 * to ever end it. A bootstrap snapshot is a state restore, not an observation,
 * and keeps its exemption.
 */
function reopensClosedTurn(event: RuntimeEvent): boolean {
  return (
    event.t === 'state' &&
    event.provenance === 'live' &&
    event.change.kind === 'state_snapshot' &&
    (event.change.state as { phase?: string } | undefined)?.phase === 'working'
  )
}

/**
 * WHAT ONE SESSION-LEDGER TRANSACTION MAY CARRY SEVERAL OF (POD-7429).
 *
 * A complete transcript item changes no turn, state, ask or fence: its only
 * durable effects are its event row, the restart head and the session's recency.
 * A run of them from one session (a turn-end reconcile, a catch-up) commits as
 * one transaction, so change capture rebuilds the session record once per batch
 * instead of once per item. Every other arm keeps its own transaction.
 */
export function isBatchableRuntimeEvent(event: RuntimeEvent): boolean {
  return event.t === 'item' && event.item.kind === 'complete'
}

function turnEpochMatches(event: RuntimeEvent): boolean {
  return event.t !== 'turn' || event.ev.turnEpoch === event.turnEpoch
}

/**
 * The single durable application gate for the coarse Agent Runtime stream.
 *
 * Ingress orders/deduplicates, then commits the event-log row, restart head and
 * session-recency projection in one session-ledger transaction. The board is a
 * separate oplog projector: it advances its own durable event-id cursor only
 * after a safe-repeat application, so a crash after ingress but before fan-out
 * is recovered by {@link replayBoardProjection} at boot or the next delivery.
 */
export class RuntimeEventGate {
  constructor(private readonly ports: RuntimeEventGatePorts) {}
  private readonly readySessions = new Set<SessionId>()
  private projectionDrain: Promise<void> | undefined
  private projectionRequested = false
  /** Read from the durable cursor by the first drain run, then carried forward. */
  private projection: ProjectionProgress | undefined

  /** Rejections per (session, reason) since boot — the throttle for the warning
   *  below. A rejected stream is silent by construction (the daemon acks and
   *  moves on), so the FIRST rejection is the only chance to see it. */
  private readonly rejections = new Map<string, number>()

  async record(sessionId: SessionId, event: RuntimeEvent): Promise<RuntimeEventGateResult> {
    const result = await this.recordUnlogged(sessionId, event)
    // Live only: a same-generation bootstrap replay is rejected by design on
    // every adoption and would say nothing.
    if (result.kind === 'rejected' && event.provenance === 'live') {
      this.noteRejection(sessionId, event, result.reason)
    }
    return result
  }

  /**
   * Record a run of {@link isBatchableRuntimeEvent} events of one session, in
   * order, as {@link record} would one at a time, with the admitted ones in ONE
   * commit (POD-7429). Each event is decided against the restart head the
   * events before it leave; the commit writes their rows, the last head and the
   * session's recency once. A failed commit rejects every event in it, and none
   * is acknowledged, exactly as a failed single commit is.
   *
   * An event the batch cannot decide alone (another arm, a duplicate that
   * rebases the generation) ends the batch: it and every later event go
   * through {@link record} after the batch has committed.
   */
  async recordBatch(
    sessionId: SessionId,
    events: readonly RuntimeEvent[],
  ): Promise<RuntimeEventGateResult[]> {
    if (events.length <= 1) {
      const results: RuntimeEventGateResult[] = []
      for (const event of events) results.push(await this.record(sessionId, event))
      return results
    }
    const results = await this.recordBatchUnlogged(sessionId, events)
    for (const [index, result] of results.entries()) {
      const event = events[index]!
      if (result.kind === 'rejected' && event.provenance === 'live') {
        this.noteRejection(sessionId, event, result.reason)
      }
    }
    return results
  }

  private async recordBatchUnlogged(
    sessionId: SessionId,
    events: readonly RuntimeEvent[],
  ): Promise<RuntimeEventGateResult[]> {
    const session = this.ports.session(sessionId) ?? (await this.ports.readSession?.(sessionId))
    if (!session) return events.map(() => ({ kind: 'rejected', reason: 'unknown-session' }))
    const current = await this.ports.events.runtimeEventCheckpoint(sessionId)
    if (current) this.readySessions.add(sessionId)
    const results: RuntimeEventGateResult[] = []
    const admitted: { index: number; event: RuntimeEvent }[] = []
    let head = current
    let cut = events.length
    for (const [index, event] of events.entries()) {
      if (!isBatchableRuntimeEvent(event)) {
        cut = index
        break
      }
      if (!Number.isFinite(Date.parse(event.at))) {
        results[index] = { kind: 'rejected', reason: 'invalid-event-time' }
        continue
      }
      if (!head && event.provenance !== 'bootstrap' && event.observerGeneration !== 1) {
        results[index] = { kind: 'rejected', reason: 'replacement-requires-bootstrap' }
        continue
      }
      if (head) {
        const decision = this.decide(head, event)
        if (decision.kind === 'rejected') {
          results[index] = decision
          continue
        }
        if (decision.kind === 'duplicate') {
          if (decision.rebaseGeneration) {
            cut = index
            break
          }
          results[index] = { kind: 'duplicate' }
          continue
        }
      }
      admitted.push({ index, event })
      // The head the next event is decided against: what record() would have
      // committed for this one. An item never opens or closes a turn.
      head = {
        sessionId,
        observerGeneration: event.observerGeneration,
        cursor: event.cursor,
        turnEpoch: event.turnEpoch,
        closedTurnEpoch: head?.closedTurnEpoch ?? null,
        updatedAt: new Date(this.ports.now()).toISOString(),
      }
    }
    if (admitted.length > 0) {
      const last = head!
      const ids = await this.withSession(sessionId, async (resident) => {
        if (!resident) return undefined
        const ids: number[] = []
        await this.ports.write(
          sessionId,
          (draft) => {
            for (const { event } of admitted) resident.recordRuntimeActivity(event.at, draft)
          },
          async (draft) => {
            for (const { event } of admitted) {
              ids.push(
                await this.ports.events.appendEvent(
                  {
                    ts: event.at,
                    kind: RUNTIME_EVENT_LOG_KIND,
                    subject: sessionId,
                    payload: event,
                  },
                  { announce: false },
                ),
              )
            }
            await this.ports.events.saveRuntimeEventCheckpoint({
              ...last,
              turnState: draft.agentState ?? current?.turnState ?? null,
            })
          },
        )
        return ids
      })
      for (const [n, { index }] of admitted.entries()) {
        const eventId = ids?.[n]
        results[index] =
          eventId === undefined
            ? { kind: 'rejected', reason: 'unknown-session' }
            : { kind: 'accepted', eventId }
      }
      if (ids) {
        this.readySessions.add(sessionId)
        for (const id of ids) await this.ports.events.announceEvent(id)
      }
    }
    if (results.slice(0, cut).some((result) => result.kind !== 'rejected')) {
      await this.scheduleBoardProjection()
    }
    for (let index = cut; index < events.length; index++) {
      results[index] = await this.recordUnlogged(sessionId, events[index]!)
    }
    return results
  }

  /**
   * SAY IT ONCE, THEN EVERY HUNDREDTH TIME (POD-4360). A session whose every
   * event is rejected stays visibly broken in the log without flooding it: the
   * coordinator this was found on had its whole runtime stream rejected for
   * seven hours — thousands of frames — with not one line saying so.
   */
  private noteRejection(sessionId: SessionId, event: RuntimeEvent, reason: string): void {
    const key = `${sessionId}:${reason}`
    const count = (this.rejections.get(key) ?? 0) + 1
    this.rejections.set(key, count)
    if (count !== 1 && count % 100 !== 0) return
    log.warn('runtime event rejected', {
      sessionId,
      reason,
      count,
      kind: event.t,
      provenance: event.provenance,
      observerGeneration: event.observerGeneration,
      turnEpoch: event.turnEpoch,
    })
  }

  private async recordUnlogged(
    sessionId: SessionId,
    event: RuntimeEvent,
  ): Promise<RuntimeEventGateResult> {
    if (isRuntimeFineEvent(event)) return { kind: 'fine-live-only' }
    const session = this.ports.session(sessionId) ?? (await this.ports.readSession?.(sessionId))
    if (!session) return { kind: 'rejected', reason: 'unknown-session' }
    if (event.t === 'delivery') return await this.applyDelivery(sessionId, event)
    // A delayed provider completion or reattach snapshot describes the old
    // turn, not a new finish of a parked process. Keep transcript, delivery and
    // process evidence admissible; only state must belong to a running session.
    if (event.t === 'state' && (session.status === 'hibernated' || session.status === 'exited')) {
      return { kind: 'rejected', reason: 'session-not-running' }
    }
    if (!Number.isFinite(Date.parse(event.at))) {
      return { kind: 'rejected', reason: 'invalid-event-time' }
    }
    if (!turnEpochMatches(event)) {
      return { kind: 'rejected', reason: 'turn-epoch-mismatch' }
    }

    const current = await this.ports.events.runtimeEventCheckpoint(sessionId)
    if (current) this.readySessions.add(sessionId)
    // A brand-new generation-one stream can have an empty bootstrap snapshot.
    // Its first event is live; replacement generations still need bootstrap.
    if (!current && event.provenance !== 'bootstrap' && event.observerGeneration !== 1) {
      return { kind: 'rejected', reason: 'replacement-requires-bootstrap' }
    }
    if (current) {
      const decision = this.decide(current, event)
      if (decision.kind === 'rejected') return decision
      if (decision.kind === 'duplicate') {
        if (decision.rebaseGeneration) {
          await this.withSession(sessionId, async () => {
            await this.ports.persist(sessionId, async () => {
              await this.ports.events.saveRuntimeEventCheckpoint({
                ...current,
                observerGeneration: event.observerGeneration,
                updatedAt: new Date(this.ports.now()).toISOString(),
              })
            })
          })
          this.ports.contextAdmissionTransition?.(sessionId, event)
        }
        await this.scheduleBoardProjection()
        return { kind: 'duplicate' }
      }
    }

    return await this.withSession<RuntimeEventGateResult>(sessionId, async (session) => {
      if (!session) return { kind: 'rejected', reason: 'unknown-session' }
      const next: RuntimeEventCheckpoint = {
        sessionId,
        observerGeneration: event.observerGeneration,
        cursor: event.cursor,
        // Auxiliary workspace/browser events carry the session's identity, not a
        // turn's: their epoch is ordering only. Never regress the checkpoint's
        // turnEpoch on a late auxiliary (origin epoch < current after the next
        // turn started) — that would relabel old work as current and move the
        // fence other arms read. Take the max so late results admit without
        // moving the turn lifecycle at all.
        turnEpoch:
          event.t === 'workspace' || event.t === 'open-url'
            ? Math.max(current?.turnEpoch ?? 0, event.turnEpoch)
            : event.turnEpoch,
        closedTurnEpoch: closesTurn(event) ? event.turnEpoch : (current?.closedTurnEpoch ?? null),
        updatedAt: new Date(this.ports.now()).toISOString(),
      }
      let eventId = 0
      let stateProjection: RuntimeStateProjection | undefined
      let stoppedBeforeWrite = false
      // BOTH SESSION WRITES LAND ON THE DRAFT THIS COMMIT PERSISTS [POD-3330].
      // They used to be assigned onto the live session in the two statements
      // above this one, where a durable failure left them standing and a
      // concurrent writer could pick them up and commit them.
      await this.ports.write(
        sessionId,
        (draft) => {
          // Check again on the committed draft: checkpoint reads above yield,
          // and an explicit stop can park the session while admission is pending.
          stoppedBeforeWrite =
            event.t === 'state' && (draft.status === 'hibernated' || draft.status === 'exited')
          if (stoppedBeforeWrite) return
          if (event.t !== 'metadata' && event.t !== 'transcript-reset')
            session.recordRuntimeActivity(event.at, draft)
          /**
           * THE ONE RUNTIME EVENT THAT CHANGES THE ROW'S STOP REASON (POD-2413).
           *
           * Recorded here rather than in the board projection because it is not a
           * board effect and must not wait on the oplog drain: an exit frame can
           * be milliseconds behind the kill, and a session that has already been
           * stamped `exited` gets its cause corrected by this call. Persisted
           * with the event in the same session-ledger write.
           */
          if (event.t === 'process' && event.ev.ev === 'oomKilled')
            session.recordOomKill(event.at, draft)
        },
        async (draft) => {
          if (stoppedBeforeWrite) return
          if (event.t === 'state') {
            stateProjection = this.ports.state?.({
              sessionId,
              change: event.change as AgentStateEvent,
              at: event.at,
              draft,
            })
          }
          eventId = await this.ports.events.appendEvent(
            {
              ts: event.at,
              kind: RUNTIME_EVENT_LOG_KIND,
              subject: sessionId,
              payload: event,
            },
            { announce: false },
          )
          // The session's turn state rides on the checkpoint row, in this same
          // transaction (POD-6160 D2h): what a parked or restarted session shows.
          await this.ports.events.saveRuntimeEventCheckpoint({
            ...next,
            turnState: draft.agentState ?? current?.turnState ?? null,
          })
        },
      )
      if (stoppedBeforeWrite) return { kind: 'rejected', reason: 'session-not-running' }
      this.readySessions.add(sessionId)
      if (
        !current ||
        current.observerGeneration !== event.observerGeneration ||
        event.t === 'binding'
      )
        this.ports.contextAdmissionTransition?.(sessionId, event)
      await this.ports.events.announceEvent(eventId)
      if (stateProjection) {
        await this.ports.stateChanged?.({ sessionId, ...stateProjection })
      }
      await this.scheduleBoardProjection()
      return { kind: 'accepted', eventId }
    })
  }

  private async withSession<T>(
    sessionId: SessionId,
    fn: (session: RuntimeEventSessionProjection | undefined) => Promise<T>,
  ): Promise<T> {
    return this.ports.withSession
      ? await this.ports.withSession(sessionId, fn)
      : await fn(this.ports.session(sessionId))
  }

  /**
   * DELIVERY REPORTS BYPASS EVERY ACTIVITY FENCE (POD-4796, design doc §4 rule 4).
   *
   * The observer-generation, cursor and turn-epoch rules order an agent's
   * activity timeline. A delivery report is not on that timeline: it says what
   * became of one message, keyed by its row id, and the inbox applies it
   * forward-only. After a link cut or a daemon restart the daemon replays the
   * reports its outbox still holds under the generation and cursor they were
   * minted with, and the fences rejected them — `stale-observer-generation`,
   * `duplicate`, `turn-epoch-jump` — and the daemon retired each rejection as
   * handled, so messages the agent HAD received ended failed or stuck
   * dispatched. Ownership is the only check that applies, and the caller made
   * it (the session exists and the reporting machine owns it).
   *
   * Nothing is appended to the event log, the checkpoint does not move and the
   * session's recency is untouched. Durability is the daemon's outbox: a
   * failure here throws, no acknowledgement goes back, and the report is
   * resent.
   */
  private async applyDelivery(
    sessionId: SessionId,
    event: Extract<RuntimeEvent, { t: 'delivery' }>,
  ): Promise<RuntimeEventGateResult> {
    await this.ports.delivery(sessionId, event)
    log.debug('delivery report applied', {
      sessionId,
      rowId: event.rowId,
      outcome: event.outcome,
      provenance: event.provenance,
      observerGeneration: event.observerGeneration,
    })
    return { kind: 'delivery-applied' }
  }

  async hydrateReady(sessionIds: Iterable<SessionId>): Promise<void> {
    const resolved = await Promise.all(
      [...sessionIds].map(async (sessionId) => ({
        sessionId,
        ready: (await this.ports.events.runtimeEventCheckpoint(sessionId)) !== null,
      })),
    )
    for (const item of resolved) {
      if (item.ready) this.readySessions.add(item.sessionId)
    }
  }

  ready(sessionId: SessionId): boolean {
    return this.readySessions.has(sessionId)
  }

  async recent(sessionId: SessionId): Promise<readonly RuntimeEvent[]> {
    return await this.ports.events.listRuntimeEvents(sessionId)
  }

  /** Drain committed coarse events through the board's durable oplog cursor.
   * Concurrent deliveries share one drain, and the cursor moves only after the
   * complete asynchronous board effect resolves. */
  async replayBoardProjection(): Promise<void> {
    this.projectionRequested = true
    if (this.projectionDrain) return this.projectionDrain
    const drain = this.runBoardProjection()
    this.projectionDrain = drain
    return drain
  }

  private async runBoardProjection(): Promise<void> {
    try {
      // ONE CURSOR READ PER GATE, AND A CURSOR WRITE ONLY WHEN IT MATTERS
      // (POD-6216). This gate is the cursor's only writer, so its position is
      // read once and carried forward. The write used to follow every record:
      // one write transaction per runtime event, even when the record had no
      // board effect.
      this.projection ??= await this.readBoardProjection()
      const progress = this.projection
      do {
        try {
          do {
            this.projectionRequested = false
            await this.drainBoardProjection(progress)
          } while (this.projectionRequested)
        } finally {
          // Through the last record whose board effect resolved, also when a
          // later one failed: that record is replayed next time, the earlier
          // ones are not. Records that called no port wait for the batch
          // write, so a restart projects at most PROJECTION_BATCH - 1 of them
          // again (doing nothing) and the retention fence lags by as many rows.
          if (progress.effectUnsaved) await this.saveBoardProjection(progress)
        }
        // The write yielded. A delivery that landed meanwhile joined THIS run
        // (`projectionDrain` is still set), so this run must drain it.
      } while (this.projectionRequested)
    } finally {
      // Clear before this runner resolves: a later microtask must start a new
      // drain rather than observe a completed promise during teardown.
      this.projectionDrain = undefined
    }
  }

  private async readBoardProjection(): Promise<ProjectionProgress> {
    const head = await this.ports.events.runtimeEventProjectionCursor(BOARD_PROJECTOR)
    return { saved: head, projected: head, unsaved: 0, effectUnsaved: false }
  }

  private async scheduleBoardProjection(): Promise<void> {
    const projection = this.replayBoardProjection().catch((err) => {
      // A transient failure: the record after `projectedThrough` is replayed
      // with the next drain. Deterministic ones are set aside in the drain.
      log.warn('runtime board projection paused before cursor advance', {
        err,
        projectedThrough: this.projection?.projected,
      })
    })
    holdOperation(projection)
  }

  private async drainBoardProjection(progress: ProjectionProgress): Promise<void> {
    let slice = performance.now()
    for (;;) {
      const batch = await this.ports.events.listRuntimeEventsAfter(
        progress.projected,
        PROJECTION_BATCH,
      )
      for (const record of batch) {
        // One record is one operation of its own (POD-6189): its span, owner
        // check and publication read a row once. Never the operation of the
        // frame that started the drain: the drain also serves other frames.
        let affected = false
        const ports = countingPorts(this.ports, () => {
          affected = true
        })
        try {
          await withOwnOperation(async () => await this.projectBoard(record, ports))
        } catch (err) {
          // A transient failure pauses here and the record is replayed. One no
          // replay can change is set aside, and the cursor moves past it now.
          if (!isDeterministicProjectionFailure(err)) throw err
          await withOwnOperation(async () => await this.parkBoardRecord(record, err))
          affected = true
        }
        progress.projected = record.id
        if (affected) progress.effectUnsaved = true
        // A long backlog, or a stream of records without effects, still moves
        // the cursor (and with it the retention fence) once per batch.
        if (++progress.unsaved >= PROJECTION_BATCH) await this.saveBoardProjection(progress)
        if (performance.now() - slice >= DRAIN_SLICE_MS) slice = await yieldToEventLoop()
      }
      // A short batch reached the end of the log. A delivery committed after
      // the list call asks for another drain (`projectionRequested`), so the
      // empty list call that used to end every drain proves nothing more.
      if (batch.length < PROJECTION_BATCH) return
      slice = await yieldToEventLoop()
    }
  }

  private async parkBoardRecord(record: RuntimeEventLogRecord, err: unknown): Promise<void> {
    const event = record.event
    // The arm's own event name, where it has one: `interaction` + `asked`.
    const sub = (event as { ev?: { ev?: unknown } }).ev?.ev
    const parked: ParkedRuntimeEvent = {
      projector: BOARD_PROJECTOR,
      eventId: record.id,
      sessionId: record.sessionId,
      eventKind: typeof sub === 'string' ? `${event.t}.${sub}` : event.t,
      at: event.at,
      error: describeError(err),
    }
    // THE WHOLE RECORD, in the log: retention prunes the event row itself once
    // the cursor has passed it.
    log.error('runtime board projection set aside a record it cannot project', {
      ...parked,
      event,
    })
    await this.ports.projectionParked?.(parked)
  }

  private async saveBoardProjection(progress: ProjectionProgress): Promise<void> {
    if (progress.projected === progress.saved) return
    await this.ports.events.saveRuntimeEventProjectionCursor(
      BOARD_PROJECTOR,
      progress.projected,
      new Date(this.ports.now()).toISOString(),
    )
    progress.saved = progress.projected
    progress.unsaved = 0
    progress.effectUnsaved = false
  }

  private decide(
    current: RuntimeEventCheckpoint,
    event: RuntimeEvent,
  ):
    | { kind: 'accept' }
    | { kind: 'duplicate'; rebaseGeneration: boolean }
    | Extract<RuntimeEventGateResult, { kind: 'rejected' }> {
    if (event.observerGeneration < current.observerGeneration) {
      return { kind: 'rejected', reason: 'stale-observer-generation' }
    }

    const replacing = event.observerGeneration > current.observerGeneration
    if (replacing) {
      if (event.observerGeneration !== current.observerGeneration + 1) {
        return { kind: 'rejected', reason: 'observer-generation-jump' }
      }
      if (event.provenance !== 'bootstrap') {
        return { kind: 'rejected', reason: 'replacement-requires-bootstrap' }
      }
    }

    // A full bootstrap in the immediately succeeding lease is a state restore,
    // not replayed activity. Its daemon-local sequence may restart at one.
    const restoringState =
      replacing &&
      event.provenance === 'bootstrap' &&
      event.t === 'state' &&
      event.change.kind === 'state_snapshot'
    if (restoringState) {
      const { seq: _oldSequence, ...before } = current.cursor.components
      const { seq: _newSequence, ...after } = event.cursor.components
      if (
        compareProviderCursor(
          { ...current.cursor, components: before },
          { ...event.cursor, components: after },
        ) === 'incomparable'
      )
        return { kind: 'rejected', reason: 'unproven-segment-rotation' }
      // Only the driver's sequence restarts. Provider evidence cannot go backwards
      // inside the same file/segment under a fresh observer lease.
      if (
        current.cursor.segmentId === event.cursor.segmentId &&
        Object.entries(before).some(([key, value]) => (after[key] ?? 0) < value)
      ) {
        return { kind: 'rejected', reason: 'cursor-not-after-checkpoint' }
      }
      if (event.turnEpoch < current.turnEpoch)
        return { kind: 'rejected', reason: 'turn-epoch-regressed' }
      return { kind: 'accept' }
    }

    const order = compareProviderCursor(current.cursor, event.cursor)
    if (order === 'incomparable') {
      return { kind: 'rejected', reason: 'unproven-segment-rotation' }
    }
    if (order === 'same_or_before') {
      return { kind: 'duplicate', rebaseGeneration: replacing }
    }
    if (
      !replacing &&
      event.provenance === 'bootstrap' &&
      !(event.t === 'state' && event.change.kind === 'state_snapshot') &&
      event.t !== 'metadata' &&
      !(current.turnEpoch === 0 && event.turnEpoch === 0) &&
      !(event.t === 'state' && event.change.kind === 'state_snapshot') &&
      event.t !== 'transcript-reset'
    ) {
      return { kind: 'rejected', reason: 'cursor-not-after-checkpoint' }
    }

    if (event.turnEpoch < current.turnEpoch) {
      // LIFECYCLE-INDEPENDENT WORKSPACE ADMISSION (POD-4308 C17).
      //
      // Workspace moves, git-activity and browser opens are auxiliary: they
      // carry the session's identity, not a turn's. A slow post-tool git
      // result can resolve after its turn completed, after the next turn
      // started, or after the cwd moved — and must still attribute exactly
      // once to the session's issue without reopening the turn, resurrecting
      // Working, or counting as next-turn work. The board attributes by
      // session/issue, never by epoch, so the epoch here is ordering only.
      // Exempting these arms from turn-epoch fences is what lets late results
      // survive while turn finality stays intact for every other arm.
      if (event.t !== 'workspace' && event.t !== 'open-url') {
        return { kind: 'rejected', reason: 'turn-epoch-regressed' }
      }
    }
    // Process lifecycles are independent of the last turn. A child can die after
    // its final turn has closed, and that exit must remain an admissible causal
    // event rather than being mistaken for a late turn update. Workspace and
    // browser auxiliaries join that set for the same reason: a commit observed
    // after completion is still that session's commit.
    if (current.closedTurnEpoch !== null && event.turnEpoch <= current.closedTurnEpoch) {
      if (reopensClosedTurn(event)) return { kind: 'rejected', reason: 'terminal-epoch-closed' }
      if (
        event.t !== 'process' &&
        event.t !== 'binding' &&
        event.t !== 'metadata' &&
        !(event.t === 'state' && event.change.kind === 'state_snapshot') &&
        event.t !== 'transcript-reset' &&
        event.t !== 'workspace' &&
        event.t !== 'open-url' &&
        !(event.turnEpoch === current.closedTurnEpoch && endsClosedTurn(event))
      ) {
        return { kind: 'rejected', reason: 'terminal-epoch-closed' }
      }
    }
    if (event.turnEpoch > current.turnEpoch && !announcesAdoption(event)) {
      if (
        event.t !== 'workspace' &&
        event.t !== 'open-url' &&
        !(
          event.provenance === 'bootstrap' &&
          event.t === 'state' &&
          event.change.kind === 'state_snapshot'
        ) &&
        (event.turnEpoch !== current.turnEpoch + 1 || !startsTurn(event))
      ) {
        return { kind: 'rejected', reason: 'turn-epoch-jump' }
      }
    }
    return { kind: 'accept' }
  }

  /** `ports` counts its calls: see {@link countingPorts}. */
  private async projectBoard(
    record: RuntimeEventLogRecord,
    ports: RuntimeEventGatePorts,
  ): Promise<void> {
    // These projections use the mutable session. Replayed activity with no
    // session effect, duplicates and rejections never restore it (POD-6713).
    const event = record.event
    const needsSession =
      (event.t === 'metadata' && ports.metadata) ||
      (event.t === 'binding' && ports.binding) ||
      event.t === 'delivery' ||
      (event.t === 'workspace' && event.ev.ev === 'cwd-changed' && ports.workspace) ||
      (event.t === 'open-url' && ports.openUrl) ||
      (event.t === 'turn' && event.ev.ev === 'started' && ports.turn)
    if (needsSession && ports.withSession) {
      await ports.withSession(
        record.sessionId,
        async () => await this.projectResidentBoard(record, ports),
      )
    } else {
      await this.projectResidentBoard(record, ports)
    }
  }

  private async projectResidentBoard(
    record: RuntimeEventLogRecord,
    ports: RuntimeEventGatePorts,
  ): Promise<void> {
    const { event, id: eventId, sessionId } = record
    if (event.t === 'metadata') await ports.metadata?.(sessionId, event)
    if (event.t === 'binding') await ports.binding?.(sessionId, event)
    // Rows committed before POD-4796 took delivery reports off this log; a
    // report the previous build logged but never projected still settles.
    if (event.t === 'delivery') await ports.delivery(sessionId, event)
    if (event.t === 'workspace' && event.ev.ev === 'git-activity') {
      await ports.board({
        kind: 'gitActivity',
        sessionId,
        eventId,
        commits: [...event.ev.commits],
        touched: [...event.ev.touchedFiles],
      })
    }
    // Workspace moves and browser opens are durable projections, not live-only
    // turn effects: they must survive server restart via the oplog cursor, and
    // the consumers dedupe (cwd asks "did this actually change?", gateway by
    // requestId), so replay is safe. Provenance is not checked here — a
    // bootstrap cwd still corrects the row after a replacement generation.
    if (event.t === 'workspace' && event.ev.ev === 'cwd-changed') {
      await ports.workspace?.({
        sessionId,
        eventId,
        cwd: event.ev.cwd,
        ...(event.ev.kind ? { kind: event.ev.kind } : {}),
        ...(event.ev.branch ? { branch: event.ev.branch } : {}),
        ...(event.ev.repoRoot ? { repoRoot: event.ev.repoRoot } : {}),
        ...(event.ev.explicit ? { explicit: true } : {}),
      })
    }
    if (event.t === 'open-url') {
      await ports.openUrl?.({
        sessionId,
        eventId,
        url: event.ev.url,
        intent: event.ev.intent,
        ...(event.ev.requestId ? { requestId: event.ev.requestId } : {}),
        ...(event.ev.callbackTarget ? { callbackTarget: event.ev.callbackTarget } : {}),
        ...(event.ev.expiresAt !== undefined ? { expiresAt: event.ev.expiresAt } : {}),
      })
    }
    if (event.provenance !== 'live') return
    if (event.t === 'turn') {
      await ports.turn?.({ sessionId, ev: event.ev, at: event.at })
    }
    if (event.t === 'interaction') {
      await ports.interaction?.({ sessionId, ev: event.ev })
    }
    if (closesTurn(event)) await ports.board({ kind: 'turnEnd', sessionId, eventId })
    if (
      event.t === 'state' &&
      (event.change.kind === 'needs_user' ||
        (event.change.kind === 'state_snapshot' &&
          (event.change.state as { phase?: string } | undefined)?.phase === 'needs_user'))
    ) {
      await ports.board({ kind: 'attention', sessionId, eventId })
    }
  }
}
