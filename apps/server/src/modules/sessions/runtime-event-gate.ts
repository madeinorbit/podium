import {
  compareAcrossDaemons,
  compareProviderCursor,
  leavesFileNotYetWritten,
  matchesRelocatedConversation,
} from '@podium/harness/metadata'
import { createLogger, describeError } from '@podium/logger'
import type { SessionId, TranscriptItem } from '@podium/model'
import type { InteractionEvent } from '@podium/protocol'
import { isRuntimeFineEvent, type RuntimeEvent, type TurnEvent } from '@podium/protocol/daemon'
import type { ChatItemPosition, ChatItemsRepository } from '../../store/chat-items'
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
  | {
      kind: 'accepted'
      eventId: number
      /**
       * Where the event's finished conversation items stand in the session's item store
       * (POD-9053), one for a complete item; absent for an event that carries none.
       */
      chatItems?: readonly ChatItemPosition[]
    }
  | { kind: 'duplicate' }
  | {
      kind: 'rejected'
      reason:
        | 'unknown-session'
        | 'session-not-running'
        | 'invalid-event-time'
        | 'stale-observer-generation'
        | 'state-owned-by-daemon'
        | 'cursor-not-after-checkpoint'
        | 'unproven-segment-rotation'
        | 'turn-epoch-mismatch'
        | 'turn-epoch-regressed'
        | 'turn-epoch-jump'
        | 'terminal-epoch-closed'
    }
  | { kind: 'fine-live-only' }
  /**
   * A complete item whose cursor does not advance the session's checkpoint (POD-9053): from an
   * older observer generation, from before the checkpoint inside the same generation because a
   * later item arrived first, or from a position no link proves (POD-9567). Stored in the session's item store, insert-only (an older process
   * never overwrites what a newer one stored), and nothing else: no event row and no checkpoint
   * move. `publish` is true for the current generation's missed item, whose store position the
   * transcript followers must receive; an older generation's item is stored apart only.
   * Acknowledged as committed, as an accepted event is.
   */
  | { kind: 'item-stored'; chatItems: readonly ChatItemPosition[]; publish: boolean }
  /** A delivery report, applied to its message by row id (POD-4796). It is
   *  not part of the activity stream: no event row, no checkpoint move. */
  | { kind: 'delivery-applied' }

export interface RuntimeEventSessionProjection {
  readonly sessionId: SessionId
  readonly status: SessionDurableState['status']
  /** A kernel OOM kill the machine's supervisor observed in this session's
   *  scope (POD-2413). Explains an exit; never causes one. */
  recordOomKill(at: string, draft: SessionDurableState): void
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
  /**
   * THE CONVERSATION ITEM STORE (POD-9053): every finished item an admitted event carries is
   * appended in the same commit as its event row and the checkpoint, so the acknowledgement the
   * daemon gets after that commit means the item is stored.
   */
  chatItems?: Pick<ChatItemsRepository, 'append'>
  events: Pick<
    EventsRepository,
    | 'appendEvent'
    | 'listRuntimeEvents'
    | 'listRuntimeEventsAfter'
    | 'runtimeEventCheckpoint'
    | 'saveRuntimeEventCheckpoint'
    | 'runtimeEventProjectionCursor'
    | 'saveRuntimeEventProjectionCursor'
  >
  /** A later launch may have superseded the move without emitting an event. */
  relocationGeneration?(sessionId: SessionId): Promise<number | undefined>
  /** For moves committed before the checkpoint carried their authorization. */
  priorHandoff?(
    sessionId: SessionId,
    updatedAt: string,
  ): Promise<RuntimeEventCheckpoint['relocation']>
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
  /**
   * A commit of `write` on the session's write turn that writes no session row (POD-7678): the
   * event rows and the checkpoint of events that change no session field. A runtime event moves
   * the activity reading (`session.activity`), never the record's last-active time (POD-8055).
   */
  append(sessionId: SessionId, write: () => Promise<void>): Promise<void>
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

/**
 * THE SESSION'S OWN PLACEHOLDER HANDS OVER TO ITS PROVIDER (POD-9169, POD-9065).
 *
 * A terminal driver stamps the events it sends before its observer binds with
 * `driver:<sessionId>`, a segment that is not a provider position at all: there
 * is no provider ordering in it for a successor to inherit or to contradict. The
 * driver links the provider segment that follows it, but a checkpoint left on the
 * placeholder by an older daemon, or one whose linking event stayed on the
 * machine, otherwise rejected every later event of the session for its whole
 * life, including turns, transcript items and questions. Leaving it for
 * a provider segment is therefore admitted unproven. Only this session's own
 * placeholder, and only towards a provider segment: provider-to-provider
 * rotations still need their link.
 *
 * So is a session's first position in a file that did not exist yet (POD-9567): 0.4.0 left the
 * checkpoint there for the session's whole life, and the next daemon names the real file.
 */
function leavesOwnPlaceholder(
  sessionId: SessionId,
  current: { segmentId: string },
  next: { segmentId: string },
): boolean {
  return (
    (current.segmentId === `driver:${sessionId}` && !next.segmentId.startsWith('driver:')) ||
    leavesFileNotYetWritten(current, next)
  )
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
 * WHAT ONE SESSION-LEDGER TRANSACTION MAY CARRY SEVERAL OF (POD-7429).
 *
 * A complete transcript item changes no turn, state, ask or fence: its only
 * durable effects are its event row and the restart head (it moves the activity reading, not
 * the record's last-active time, POD-8055).
 * A run of them from one session (a turn-end reconcile, a catch-up) commits as
 * one transaction, so change capture rebuilds the session record once per batch
 * instead of once per item. Every other arm keeps its own transaction.
 */
export function isBatchableRuntimeEvent(event: RuntimeEvent): boolean {
  return event.t === 'item' && event.item.kind === 'complete'
}

/**
 * A FINISHED CONVERSATION ITEM IS NEVER LOST TO A TURN RULE (POD-9053).
 *
 * The turn rules (`turn-epoch-regressed`, `terminal-epoch-closed`, `turn-epoch-jump`, a stale
 * observer generation) order a session's turn lifecycle. A complete item is not on
 * that lifecycle: it is the record the agent already wrote, and a rejected event is
 * acknowledged and deleted from the daemon's outbox. So a complete item passes those rules: it
 * stores its item and moves the cursor, and the checkpoint's turn epoch and generation take the
 * larger of the two (an item never moves either back). Ordering by cursor still decides a
 * duplicate, and the bootstrap rule still applies. An item whose position proves nothing (another
 * file, or an earlier place in it) is stored too, and moves nothing (POD-9567). (Until POD-9053
 * only the closing turn's own last items were admitted in its closed epoch, POD-4641.)
 */
function isCompleteItem(event: RuntimeEvent): boolean {
  return event.t === 'item' && event.item.kind === 'complete'
}

/** The finished items an event carries, and whether stored keys are left as they are. */
function finishedItemsOf(
  event: RuntimeEvent,
): { items: readonly TranscriptItem[]; insertOnly: boolean } | undefined {
  if (event.t === 'item' && event.item.kind === 'complete')
    return { items: [event.item.item], insertOnly: false }
  return undefined
}

/**
 * The checkpoint whose turn count an admitted event goes on from, or null when its own count
 * starts here (POD-9567).
 *
 * The count of turns belongs to one daemon process. A process that stored its checkpoint goes on
 * from it; one that had none to go on from (an update from 0.4.0, or an agent whose turns only
 * the process itself counts) starts again below the server's number. Its generation already says
 * that it is the newer one, so its count is taken as it is, and the old closed turn says nothing
 * about it. A turn that starts under a number that was closed is such a count too: a process that
 * kept its count never starts a closed turn again. On another machine (a relocation) the count is
 * always the new observer's.
 */
function turnsBefore(
  current: RuntimeEventCheckpoint | null | undefined,
  event: RuntimeEvent,
): RuntimeEventCheckpoint | null {
  if (!current || current.relocation) return null
  if (event.observerGeneration <= current.observerGeneration) return current
  const startsAgain =
    event.turnEpoch < current.turnEpoch ||
    (startsTurn(event) &&
      current.closedTurnEpoch !== null &&
      event.turnEpoch <= current.closedTurnEpoch)
  return startsAgain ? null : current
}

/**
 * The checkpoint an admitted complete item leaves (POD-9053): its cursor and generation (an
 * item of an older generation is never admitted: {@link RuntimeEventGate} stores it apart), and
 * a turn epoch that never moves back.
 */
function itemCheckpoint(
  sessionId: SessionId,
  current: RuntimeEventCheckpoint | null | undefined,
  event: RuntimeEvent,
  updatedAt: string,
): RuntimeEventCheckpoint {
  return {
    sessionId,
    observerGeneration: event.observerGeneration,
    cursor: event.cursor,
    turnEpoch: Math.max(current?.turnEpoch ?? 0, event.turnEpoch),
    closedTurnEpoch: current?.closedTurnEpoch ?? null,
    updatedAt,
  }
}

function turnEpochMatches(event: RuntimeEvent): boolean {
  return event.t !== 'turn' || event.ev.turnEpoch === event.turnEpoch
}

/**
 * The single durable application gate for the coarse Agent Runtime stream.
 *
 * Ingress orders/deduplicates, then commits the event-log row and restart head in one
 * session-ledger transaction; it writes the session row only for a field the event changes
 * (an `oomKilled` stop reason), never for recency (POD-7678). The board is a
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
   * events before it leave; the commit writes their rows and the last head once,
   * and no session row (POD-7678). A failed commit rejects every event in it, and none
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
    const current = await this.admissionHead(sessionId, events[0]!)
    const results: RuntimeEventGateResult[] = []
    const admitted: { index: number; event: RuntimeEvent }[] = []
    /** Complete items behind the head: stored insert-only, in the same commit. */
    const older: { index: number; event: RuntimeEvent; publish: boolean }[] = []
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
      if (head) {
        const decision = this.decide(sessionId, head, event)
        if (decision.kind === 'rejected') {
          results[index] = decision
          continue
        }
        if (decision.kind === 'store-only') {
          older.push({ index, event, publish: decision.publish })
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
      head = itemCheckpoint(
        sessionId,
        turnsBefore(head, event),
        event,
        new Date(this.ports.now()).toISOString(),
      )
    }
    if (admitted.length > 0 || older.length > 0) {
      const last = head
      let positions: readonly (readonly ChatItemPosition[] | undefined)[] = []
      // No session field changes with a run of events: no session row is written (POD-7678).
      const commit = async (): Promise<number[]> => {
        const ids: number[] = []
        await this.ports.append(sessionId, async () => {
          for (const { event } of admitted) {
            ids.push(
              await this.ports.events.appendEvent({
                ts: event.at,
                kind: RUNTIME_EVENT_LOG_KIND,
                subject: sessionId,
                payload: event,
              }),
            )
          }
          // Every item of the run in ONE append: its statements do not grow with the run.
          positions = await this.storeItems(sessionId, [
            ...admitted.map(({ event }) => ({ event, insertOnly: false })),
            ...older.map(({ event }) => ({ event, insertOnly: true })),
          ])
          if (last && admitted.length > 0) await this.ports.events.saveRuntimeEventCheckpoint(last)
        })
        return ids
      }
      // Only an admitted event holds the runtime; older items are rows alone (POD-6713).
      const ids =
        admitted.length > 0
          ? await this.withSession(sessionId, async (resident) =>
              resident ? await commit() : undefined,
            )
          : await commit()
      for (const [n, { index }] of admitted.entries()) {
        const eventId = ids?.[n]
        const chatItems = positions[n]
        results[index] =
          eventId === undefined
            ? { kind: 'rejected', reason: 'unknown-session' }
            : { kind: 'accepted', eventId, ...(chatItems ? { chatItems } : {}) }
      }
      for (const [n, { index, publish }] of older.entries()) {
        const chatItems = positions[admitted.length + n] ?? []
        const stored = chatItems.some(
          (position) => position.change === 'new' || position.change === 'changed',
        )
        results[index] =
          ids === undefined
            ? { kind: 'rejected', reason: 'unknown-session' }
            : stored
              ? { kind: 'item-stored', chatItems, publish }
              : { kind: 'duplicate' }
      }
      if (ids && admitted.length > 0) this.readySessions.add(sessionId)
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

  private async admissionHead(
    sessionId: SessionId,
    event: RuntimeEvent,
  ): Promise<(RuntimeEventCheckpoint & { minimumGeneration?: number }) | null> {
    const current = await this.ports.events.runtimeEventCheckpoint(sessionId)
    if (!current) return null
    this.readySessions.add(sessionId)
    let relocation = current.relocation
    // An old server acknowledged (and dropped) every event after a move. Its
    // most recent committed handoff still proves a single change of file.
    if (
      !relocation &&
      event.observerGeneration > current.observerGeneration &&
      (event.turnEpoch < current.turnEpoch ||
        (compareProviderCursor(current.cursor, event.cursor) === 'incomparable' &&
          !leavesOwnPlaceholder(sessionId, current.cursor, event.cursor)))
    ) {
      relocation = await this.ports.priorHandoff?.(sessionId, current.updatedAt)
    }
    if (!relocation) return current
    const minimumGeneration = await this.ports.relocationGeneration?.(sessionId)
    return { ...current, relocation, minimumGeneration }
  }

  private async recordUnlogged(
    sessionId: SessionId,
    event: RuntimeEvent,
  ): Promise<RuntimeEventGateResult> {
    if (isRuntimeFineEvent(event)) return { kind: 'fine-live-only' }
    // A session's agent state is the daemon's (POD-7682): it reports the whole value as
    // `sessionAgentState`, and its state change events never leave the machine. One that
    // arrives is not stored.
    if (event.t === 'state') return { kind: 'rejected', reason: 'state-owned-by-daemon' }
    const session = this.ports.session(sessionId) ?? (await this.ports.readSession?.(sessionId))
    if (!session) return { kind: 'rejected', reason: 'unknown-session' }
    if (event.t === 'delivery') return await this.applyDelivery(sessionId, event)
    if (!Number.isFinite(Date.parse(event.at))) {
      return { kind: 'rejected', reason: 'invalid-event-time' }
    }
    if (!turnEpochMatches(event)) {
      return { kind: 'rejected', reason: 'turn-epoch-mismatch' }
    }

    const current = await this.admissionHead(sessionId, event)
    if (current) {
      const decision = this.decide(sessionId, current, event)
      if (decision.kind === 'rejected') return decision
      if (decision.kind === 'store-only')
        return await this.storeOlderItem(sessionId, event, decision.publish)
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
      const updatedAt = new Date(this.ports.now()).toISOString()
      // The first event of a relocated session also consumes the proof.
      const prior = turnsBefore(current, event)
      const next: RuntimeEventCheckpoint = isCompleteItem(event)
        ? itemCheckpoint(sessionId, prior, event, updatedAt)
        : {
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
                ? Math.max(prior?.turnEpoch ?? 0, event.turnEpoch)
                : event.turnEpoch,
            closedTurnEpoch: closesTurn(event) ? event.turnEpoch : (prior?.closedTurnEpoch ?? null),
            updatedAt,
          }
      let eventId = 0
      let chatItems: readonly ChatItemPosition[] | undefined
      const appendEvent = async (): Promise<void> => {
        eventId = await this.ports.events.appendEvent({
          ts: event.at,
          kind: RUNTIME_EVENT_LOG_KIND,
          subject: sessionId,
          payload: event,
        })
        ;[chatItems] = await this.storeItems(sessionId, [{ event, insertOnly: false }])
        await this.ports.events.saveRuntimeEventCheckpoint(next)
      }
      // The server stamps no time on a runtime event (POD-7678): only an OOM kill changes the
      // session row, and only it writes one.
      if (event.t === 'process' && event.ev.ev === 'oomKilled') {
        const at = event.at
        // THE SESSION WRITE LANDS ON THE DRAFT THIS COMMIT PERSISTS [POD-3330]: assigned onto
        // the live session, a durable failure would leave it standing and a concurrent writer
        // could pick it up and commit it.
        await this.ports.write(
          sessionId,
          (draft) => {
            /**
             * THE ONE RUNTIME EVENT THAT CHANGES THE ROW'S STOP REASON (POD-2413).
             *
             * Recorded here rather than in the board projection because it is not a
             * board effect and must not wait on the oplog drain: an exit frame can
             * be milliseconds behind the kill, and a session that has already been
             * stamped `exited` gets its cause corrected by this call. Persisted
             * with the event in the same session-ledger write.
             */
            session.recordOomKill(at, draft)
          },
          appendEvent,
        )
      } else await this.ports.append(sessionId, appendEvent)
      this.readySessions.add(sessionId)
      if (
        !current ||
        current.observerGeneration !== next.observerGeneration ||
        event.t === 'binding'
      )
        this.ports.contextAdmissionTransition?.(sessionId, event)
      await this.scheduleBoardProjection()
      return { kind: 'accepted', eventId, ...(chatItems ? { chatItems } : {}) }
    })
  }

  /**
   * Append the finished items of events to the session's item store (POD-9053), in the
   * caller's commit, all of them in ONE append. Answers each event's positions, in order:
   * `undefined` for an event that carries no item. An older generation's items (`insertOnly`)
   * leave a stored key untouched.
   */
  private async storeItems(
    sessionId: SessionId,
    events: readonly { event: RuntimeEvent; insertOnly: boolean }[],
  ): Promise<(readonly ChatItemPosition[] | undefined)[]> {
    const store = this.ports.chatItems
    const carried = events.map(({ event, insertOnly }) => {
      const finished = finishedItemsOf(event)
      return finished && { ...finished, insertOnly: finished.insertOnly || insertOnly }
    })
    if (!store || carried.every((entry) => entry === undefined)) return events.map(() => undefined)
    const items = carried.flatMap((entry) => entry?.items ?? [])
    const insertOnly = carried.flatMap((entry) =>
      entry ? entry.items.map(() => entry.insertOnly) : [],
    )
    const positions = await store.append(sessionId, items, { insertOnly })
    let at = 0
    return carried.map((entry) => {
      if (!entry) return undefined
      const own = positions.slice(at, at + entry.items.length)
      at += entry.items.length
      return own
    })
  }

  /** See the `item-stored` result: the item alone, insert-only, in a commit of its own. */
  private async storeOlderItem(
    sessionId: SessionId,
    event: RuntimeEvent,
    publish: boolean,
  ): Promise<RuntimeEventGateResult> {
    // Rows only, on the session's write turn: a parked session is not restored for it (POD-6713).
    let positions: readonly (readonly ChatItemPosition[] | undefined)[] = []
    await this.ports.append(sessionId, async () => {
      positions = await this.storeItems(sessionId, [{ event, insertOnly: true }])
    })
    const chatItems = positions[0] ?? []
    // Already stored (a replay): no store position changed, so this is a plain duplicate.
    if (!chatItems.some((position) => position.change === 'new' || position.change === 'changed'))
      return { kind: 'duplicate' }
    return { kind: 'item-stored', chatItems, publish }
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
    sessionId: SessionId,
    current: RuntimeEventCheckpoint & { minimumGeneration?: number },
    event: RuntimeEvent,
  ):
    | { kind: 'accept' }
    | { kind: 'store-only'; publish: boolean }
    | { kind: 'duplicate'; rebaseGeneration: boolean }
    | Extract<RuntimeEventGateResult, { kind: 'rejected' }> {
    // The source is retired. Even a replayed item may not claim the move.
    // The target may have restarted before it sent anything, so generations
    // can skip here just as they can on ordinary adoption.
    if (current.relocation) {
      if (
        event.observerGeneration <= current.observerGeneration ||
        event.observerGeneration < (current.minimumGeneration ?? 0)
      )
        return { kind: 'rejected', reason: 'stale-observer-generation' }
      return matchesRelocatedConversation(
        sessionId,
        current.cursor.segmentId,
        current.relocation,
        event,
      )
        ? { kind: 'accept' }
        : { kind: 'rejected', reason: 'unproven-segment-rotation' }
    }

    // A complete item passes every turn rule (POD-9053, `isCompleteItem`).
    const item = isCompleteItem(event)
    if (event.observerGeneration < current.observerGeneration) {
      // Another process's position: its cursor says nothing against this one. The item is
      // stored, insert-only, and nothing else moves (the `item-stored` result). Without an
      // item store there is nothing to keep it in.
      if (item && this.ports.chatItems) return { kind: 'store-only', publish: false }
      return { kind: 'rejected', reason: 'stale-observer-generation' }
    }

    // ANY NEWER GENERATION REPLACES THE CHECKPOINT'S (POD-9264). The daemon that holds the
    // session counts it on by itself at each restart, and the server when it orders a run, so
    // several may pass without one accepted event between them. A gap is no lost edge.
    const replacing = event.observerGeneration > current.observerGeneration

    // THE FIRST EVENT OF A NEWER GENERATION RE-SEEDS THE CHECKPOINT, whatever its arm (POD-7682:
    // no bootstrap state snapshot opens it any more, the daemon owns the state). The generation
    // says which process speaks. Of the position only what the agent wrote is compared: the new
    // process may count its events, hooks and turns from the start again (POD-9567, see
    // `compareAcrossDaemons` and `turnsBefore`).
    if (replacing) {
      const position = compareAcrossDaemons(current.cursor, event.cursor)
      if (position === 'goes-on' || leavesOwnPlaceholder(sessionId, current.cursor, event.cursor))
        return { kind: 'accept' }
      if (item && this.ports.chatItems) return { kind: 'store-only', publish: true }
      return {
        kind: 'rejected',
        reason:
          position === 'went-back' ? 'cursor-not-after-checkpoint' : 'unproven-segment-rotation',
      }
    }

    const order = compareProviderCursor(current.cursor, event.cursor)
    if (
      order === 'incomparable' &&
      !leavesOwnPlaceholder(sessionId, current.cursor, event.cursor)
    ) {
      if (item && this.ports.chatItems) return { kind: 'store-only', publish: true }
      return { kind: 'rejected', reason: 'unproven-segment-rotation' }
    }
    if (order === 'same_or_before') {
      // A complete item behind the checkpoint may still be one the store never took: a later
      // item in the same segment can be accepted while an earlier one is lost and replayed from
      // the outbox afterwards. Store it insert-only rather than dropping it as a duplicate; the
      // store still answers `same` for an item it already holds, so a replay publishes nothing.
      if (item && this.ports.chatItems) return { kind: 'store-only', publish: true }
      return { kind: 'duplicate', rebaseGeneration: replacing }
    }
    if (
      !replacing &&
      event.provenance === 'bootstrap' &&
      event.t !== 'metadata' &&
      !(current.turnEpoch === 0 && event.turnEpoch === 0)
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
      if (event.t !== 'workspace' && event.t !== 'open-url' && !item) {
        return { kind: 'rejected', reason: 'turn-epoch-regressed' }
      }
    }
    // Process lifecycles are independent of the last turn. A child can die after
    // its final turn has closed, and that exit must remain an admissible causal
    // event rather than being mistaken for a late turn update. Workspace and
    // browser auxiliaries join that set for the same reason: a commit observed
    // after completion is still that session's commit. So is the end of a request:
    // Claude also asks in a run it starts itself, which is no turn (POD-9465).
    if (current.closedTurnEpoch !== null && event.turnEpoch <= current.closedTurnEpoch) {
      if (
        event.t !== 'process' &&
        event.t !== 'binding' &&
        event.t !== 'metadata' &&
        event.t !== 'workspace' &&
        event.t !== 'open-url' &&
        !(event.t === 'interaction' && event.ev.ev !== 'asked') &&
        !item
      ) {
        return { kind: 'rejected', reason: 'terminal-epoch-closed' }
      }
    }
    if (event.turnEpoch > current.turnEpoch && !announcesAdoption(event)) {
      if (
        event.t !== 'workspace' &&
        event.t !== 'open-url' &&
        !item &&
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
    // Browser opens are durable projections, not live-only turn effects: they
    // must survive server restart via the oplog cursor, and the gateway dedupes
    // by requestId, so replay is safe. The session's folder is not on this
    // stream: it is the daemon's `sessionCwd` report (POD-8004).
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
  }
}
