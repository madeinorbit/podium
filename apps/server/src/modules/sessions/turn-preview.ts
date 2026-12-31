/**
 * THE IN-PROGRESS HALF OF A TURN, FOLDED ONCE AND FANNED OUT COALESCED
 * (POD-2293).
 *
 * ---------------------------------------------------------------------------
 * WHY THE ACCUMULATOR IS HERE AND NOT IN THE DAEMON
 * ---------------------------------------------------------------------------
 *
 * The spec put it in the daemon, on the argument that the daemon is the first
 * hop owning per-session state. POD-2411 landed since, and it built the
 * daemon→server carriage this needs: `runtimeFineEvent`, unretained and
 * unacknowledged, already sent by all four translators and already received by
 * `SessionRuntimeGateway`, with the durable gate returning `fine-live-only` so a
 * fragment never touches the event log. Folding in the daemon would mean a
 * SECOND daemon→server plane carrying the same facts in a different shape, and a
 * second receiver beside the one that exists.
 *
 * So the daemon carries fragments and the server folds them. The costs that
 * argument turns on are unchanged: the per-token traffic that stays local is
 * daemon→server over a machine socket, and the fan-out that must be coalesced —
 * one frame per viewer per token — is exactly the hop this sits in front of.
 *
 * ---------------------------------------------------------------------------
 * THE THREE RULES
 * ---------------------------------------------------------------------------
 *
 *   1. THE COMPLETE ITEM ALWAYS WINS. A preview row is retired the moment a
 *      durable item carrying its stream identity arrives — never merged with it,
 *      never left beside it. That is the whole reason `streamItemIdOf` exists,
 *      and getting it wrong renders the reply twice.
 *   2. A FENCED EPOCH NEVER REOPENS. Absorb, stated for previews: a turn that
 *      ended takes its preview with it, and nothing for that epoch may recreate
 *      one. The drivers enforce this at the source too; this is the consumer
 *      half, because a preview that outlived its turn is a session that looks
 *      like it is still typing.
 *   3. THE PREVIEW IS NEVER THE RECORD. Every row here is superseded by
 *      something on the durable transcript plane. Dropping all of it costs
 *      liveness and nothing else, which is what lets this whole plane be
 *      lossy on purpose.
 */

import { streamItemIdOf } from '@podium/harness/store'
import { createLogger, describeError } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { TurnPreviewItem, TurnPreviewMessage } from '@podium/protocol'
import type { RuntimeEvent } from '@podium/protocol/daemon'

const log = createLogger('server:turn-preview')

/**
 * How often a session may emit a preview frame, at most.
 *
 * 100 ms is the rate the eye reads as continuous while costing two orders of
 * magnitude fewer frames than the token rate. The FIRST fragment after a quiet
 * period is sent immediately — a leading edge, so a reply starts appearing the
 * instant it starts, rather than a tenth of a second later — and everything
 * inside the window coalesces into one trailing frame.
 */
export const TURN_PREVIEW_INTERVAL_MS = 100

export interface TurnPreviewPorts {
  /** Fan one frame out to a session's transcript subscribers. */
  publish(sessionId: SessionId, frame: TurnPreviewMessage): void
  now(): number
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void
  intervalMs?: number
  /**
   * The session's durable turn record (POD-9051): which turn the gate last
   * opened and which it last closed. Read only for a snapshot of a turn this
   * process has not seen start — after a machine-role restart the turn's start
   * was committed by the process before, and nothing will admit it here.
   */
  readCheckpoint?(
    sessionId: SessionId,
  ): Promise<{ turnEpoch: number; closedTurnEpoch: number | null } | null | undefined>
}

/** A text the accumulator cannot show yet (POD-9051): its turn was not
 *  admitted when it came. Applied when the turn is, dropped when it ends. */
interface ParkedText {
  turnEpoch: number
  text: string
  seq: number
  /** A thought's mark (POD-9068): the row it makes is a thinking row. */
  thinking?: { startedAt: string }
}

type TextDelta = Extract<Extract<RuntimeEvent, { t: 'item' }>['item'], { kind: 'delta' }>

interface SessionPreview {
  /** The daemon process whose turns are counted here: another one may count from the start. */
  generation: number
  turnEpoch: number
  /** The newest epoch whose start the gate accepted (POD-6280), or -1. */
  admitted: number
  /** Cursor ordinal of the newest event folded in — the frame's `seq`. */
  seq: number
  /** Insertion order, so the preview renders the way the turn happened. */
  order: string[]
  rows: Map<string, TurnPreviewItem>
  /** Epochs whose terminal has arrived. A fragment for one of these is dropped
   *  rather than applied — rule 2. */
  fencedThrough: number
  /** Text for a turn not admitted yet, newest per item (POD-9051). Only one
   *  turn's: parking a newer turn's text drops an older one's. */
  parked: Map<string, ParkedText>
  /** Items whose complete form was seen, by epoch, until the epoch is fenced:
   *  a snapshot never brings one back — rule 1, stated for resends. */
  finished: Map<number, Set<string>>
  /** The newest epoch the session's checkpoint was read for, or -1: at most
   *  one read per session and turn. */
  checkpointReadFor: number
  dirty: boolean
  timer?: ReturnType<typeof setTimeout>
  lastSentAt: number
}

export class TurnPreviewAccumulator {
  private readonly sessions = new Map<SessionId, SessionPreview>()

  constructor(private readonly ports: TurnPreviewPorts) {}

  private get intervalMs(): number {
    return this.ports.intervalMs ?? TURN_PREVIEW_INTERVAL_MS
  }

  private setTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    return (this.ports.setTimer ?? ((f, m) => setTimeout(f, m)))(fn, ms)
  }

  private clearTimer(handle: ReturnType<typeof setTimeout>): void {
    ;(this.ports.clearTimer ?? ((h) => clearTimeout(h)))(handle)
  }

  /**
   * Fold one runtime event.
   *
   * Takes the WHOLE stream, coarse arms included, because two of the three
   * things it must react to are coarse: the complete item that retires a row,
   * and the turn terminal that clears the epoch. A fold that saw only the fine
   * plane would show previews that never went away.
   */
  record(sessionId: SessionId, event: RuntimeEvent): void | Promise<void> {
    const held = this.sessions.get(sessionId)
    if (held && event.observerGeneration > held.generation) this.forget(sessionId)
    const folded = this.fold(sessionId, event)
    const state = this.sessions.get(sessionId)
    if (state) state.generation = Math.max(state.generation, event.observerGeneration)
    return folded
  }

  private fold(sessionId: SessionId, event: RuntimeEvent): void | Promise<void> {
    if (event.t === 'turn') {
      if (event.ev.ev === 'completed' || event.ev.ev === 'failed') this.fence(sessionId, event)
      else if (event.ev.ev === 'started') this.admit(sessionId, event.turnEpoch)
      return
    }
    if (event.t !== 'item') return

    if (event.item.kind === 'complete') {
      const state = this.sessions.get(sessionId)
      if (!state) return
      const itemId = streamItemIdOf(event.item.item)
      this.noteFinished(state, event.turnEpoch, itemId)
      if (state.turnEpoch !== event.turnEpoch) return
      this.retire(state, itemId)
      this.schedule(sessionId, state, event.cursor.components.seq ?? state.seq)
      return
    }

    const seq = event.cursor.components.seq
    if (event.item.kind === 'delta') return this.text(sessionId, event.turnEpoch, event.item, seq)

    const state = this.open(sessionId, event.turnEpoch)
    if (!state) return
    const row: TurnPreviewItem = {
      kind: 'running',
      itemId: streamItemIdOf(event.item.item),
      item: event.item.item,
    }
    if (!state.rows.has(row.itemId)) state.order.push(row.itemId)
    state.rows.set(row.itemId, row)
    this.schedule(sessionId, state, seq ?? state.seq + 1)
  }

  /** The session is gone, rebound, or its daemon changed: no preview survives
   *  that, because the epoch numbering it was keyed on may not either. What
   *  viewers were shown goes too: the terminal keeps the last frame for late
   *  subscribers, and a fold that drops its rows silently would leave that
   *  frame standing for every later viewer (POD-6280). */
  forget(sessionId: SessionId): void {
    const state = this.sessions.get(sessionId)
    if (state?.timer !== undefined) this.clearTimer(state.timer)
    this.sessions.delete(sessionId)
    if (state && state.rows.size > 0) {
      this.ports.publish(sessionId, {
        ...this.frameOf(sessionId, { ...state, order: [], rows: new Map() }),
        done: true,
      })
    }
  }

  dispose(): void {
    for (const sessionId of [...this.sessions.keys()]) this.forget(sessionId)
  }

  // -- internals ------------------------------------------------------------

  /**
   * A TURN THE GATE ACCEPTED (POD-6280). Fragments bypass the durable gate, but
   * only its coarse events clear a preview. A fragment for a turn the gate
   * never opened would build a preview nothing could clear: the stream whose
   * gate rejected every coarse event left the reply on screen, grey, for every
   * viewer who opened the chat afterwards. So fragments fold only inside a turn
   * whose start came through the gate.
   */
  private admit(sessionId: SessionId, turnEpoch: number): void {
    const state = this.sessions.get(sessionId)
    if (!state) {
      this.sessions.set(sessionId, { ...blankState(), turnEpoch, admitted: turnEpoch })
      return
    }
    state.admitted = Math.max(state.admitted, turnEpoch)
    this.unpark(sessionId, state)
  }

  /**
   * ONE FRAGMENT OF TEXT (POD-9051). It changes the row only where it fits: a
   * snapshot (`offset: 0`) replaces the row, and any other fragment is
   * appended only when it starts exactly where the row's text ends. A fragment
   * that does not fit leaves the row as it is until a snapshot comes — the
   * fragments between were lost on a broken link, and splicing past them is
   * how a reply came to show with its middle missing.
   *
   * A fragment for a turn not admitted yet is PARKED, not dropped: fragments
   * skip the per-session queue, so after a reconnect the driver's resend can
   * arrive before the replayed outbox has brought the turn's start through the
   * gate. With no turn start seen in this process at all — after a machine-role
   * restart — nothing will bring one, so the checkpoint is read once and
   * admits the turn if it is open there.
   */
  private text(
    sessionId: SessionId,
    turnEpoch: number,
    delta: TextDelta,
    seq: number | undefined,
  ): void | Promise<void> {
    const existing = this.sessions.get(sessionId)
    if (existing && turnEpoch <= existing.fencedThrough) return
    if (existing?.finished.get(turnEpoch)?.has(delta.itemId)) return
    if (existing && turnEpoch === existing.admitted) {
      this.applyText(
        sessionId,
        existing,
        turnEpoch,
        delta.itemId,
        delta.offset,
        delta.textDelta,
        seq,
        delta.thinking,
      )
      return
    }
    if (existing && turnEpoch < existing.admitted) return
    const state = existing ?? blankState()
    if (!existing) this.sessions.set(sessionId, state)
    const parked = state.parked.get(delta.itemId)
    if (delta.offset === 0) {
      for (const [itemId, other] of state.parked) {
        if (other.turnEpoch < turnEpoch) state.parked.delete(itemId)
      }
      state.parked.set(delta.itemId, {
        turnEpoch,
        text: delta.textDelta,
        seq: seq ?? 0,
        ...(delta.thinking ? { thinking: delta.thinking } : {}),
      })
    } else if (parked?.turnEpoch === turnEpoch && parked.text.length === delta.offset) {
      parked.text += delta.textDelta
      parked.seq = seq ?? parked.seq
    } else return
    if (state.checkpointReadFor >= turnEpoch || !this.ports.readCheckpoint) return
    state.checkpointReadFor = turnEpoch
    return this.readCheckpoint(sessionId, state)
  }

  private async readCheckpoint(sessionId: SessionId, state: SessionPreview): Promise<void> {
    let checkpoint: Awaited<ReturnType<NonNullable<TurnPreviewPorts['readCheckpoint']>>>
    try {
      checkpoint = await this.ports.readCheckpoint?.(sessionId)
    } catch (err) {
      // Liveness only (rule 3): the text stays parked for a start that may
      // still come through the gate.
      log.warn('turn preview checkpoint read failed', { sessionId, err: describeError(err) })
      return
    }
    if (!checkpoint || this.sessions.get(sessionId) !== state) return
    const closed = checkpoint.closedTurnEpoch
    if (closed !== null && closed > state.fencedThrough) {
      state.fencedThrough = closed
      for (const [itemId, parked] of state.parked) {
        if (parked.turnEpoch <= closed) state.parked.delete(itemId)
      }
    }
    if (closed === null || closed < checkpoint.turnEpoch)
      this.admit(sessionId, checkpoint.turnEpoch)
  }

  /** Apply what was parked for the admitted turn; drop what can no longer be. */
  private unpark(sessionId: SessionId, state: SessionPreview): void {
    for (const [itemId, parked] of [...state.parked]) {
      if (parked.turnEpoch > state.admitted) continue
      state.parked.delete(itemId)
      if (parked.turnEpoch < state.admitted || parked.turnEpoch <= state.fencedThrough) continue
      if (state.finished.get(parked.turnEpoch)?.has(itemId)) continue
      this.applyText(
        sessionId,
        state,
        parked.turnEpoch,
        itemId,
        0,
        parked.text,
        parked.seq,
        parked.thinking,
      )
    }
  }

  private applyText(
    sessionId: SessionId,
    existing: SessionPreview,
    turnEpoch: number,
    itemId: string,
    offset: number,
    text: string,
    seq: number | undefined,
    thinking?: { startedAt: string },
  ): void {
    const held = existing.turnEpoch === turnEpoch ? existing.rows.get(itemId) : undefined
    if (offset !== 0) {
      if (!isTextRow(held) || held.text.length !== offset) return
    }
    const state = this.open(sessionId, turnEpoch)
    if (!state) return
    const before = state.rows.get(itemId)
    const whole = offset === 0 ? text : textOf(before) + text
    // A thought's row stays a thought: a fragment that fits it keeps its kind
    // and its start, and a snapshot carries its own mark (POD-9068). Thinking
    // is never drawn as answer text.
    const mark =
      thinking ?? (before?.kind === 'thinking' ? { startedAt: before.startedAt } : undefined)
    const row: TurnPreviewItem = mark
      ? { kind: 'thinking', itemId, text: whole, startedAt: mark.startedAt }
      : { kind: 'text', itemId, text: whole }
    if (!before) state.order.push(itemId)
    state.rows.set(itemId, row)
    this.schedule(sessionId, state, seq ?? state.seq + 1)
  }

  private noteFinished(state: SessionPreview, turnEpoch: number, itemId: string): void {
    if (turnEpoch <= state.fencedThrough) return
    const parked = state.parked.get(itemId)
    if (parked?.turnEpoch === turnEpoch) state.parked.delete(itemId)
    const finished = state.finished.get(turnEpoch) ?? new Set<string>()
    finished.add(itemId)
    state.finished.set(turnEpoch, finished)
  }

  private open(sessionId: SessionId, turnEpoch: number): SessionPreview | undefined {
    const existing = this.sessions.get(sessionId)
    if (!existing || turnEpoch !== existing.admitted) return undefined
    // RULE 2. A fragment for a fenced epoch, or for one older than the epoch
    // on screen, is a late arrival whose preview was already replaced.
    if (turnEpoch <= existing.fencedThrough) return undefined
    if (turnEpoch < existing.turnEpoch) return undefined
    if (turnEpoch > existing.turnEpoch) {
      existing.turnEpoch = turnEpoch
      existing.order = []
      existing.rows.clear()
    }
    return existing
  }

  private retire(state: SessionPreview, itemId: string): void {
    if (!state.rows.delete(itemId)) return
    state.order = state.order.filter((id) => id !== itemId)
  }

  /**
   * A turn ended. Clear its preview — and REMEMBER THAT IT ENDED even when there
   * was no preview to clear (POD-2701).
   *
   * The early return here used to be `if (!state) return`, on the reading that a
   * session with nothing on screen has nothing to fence. That treats ABSENCE as
   * nothing-to-do when absence is precisely the case that needed handling: the
   * fence is not only a clear, it is the record that says which epochs are over,
   * and `open()` refuses late fragments by reading it. With no state there was
   * no record, so a fragment arriving after the turn completed built a preview
   * from scratch for an epoch that had already finished — the durable reply
   * sitting complete in the transcript with the agent apparently typing beneath
   * it until the staleness timer gave up.
   *
   * Reaching it needs only a first fragment that was dropped or delayed, which
   * a live-only lossy plane is explicitly built to tolerate.
   *
   * SO A FENCE WITH NO PREVIEW STILL WRITES ITS RECORD, and the entry it leaves
   * is empty — no rows, no timer, and no published frame, because there is
   * nothing to tell a viewer to clear. It is bounded the same way every other
   * entry is: `forget()` drops it with the session.
   */
  private fence(sessionId: SessionId, event: RuntimeEvent): void {
    const state = this.sessions.get(sessionId)
    if (!state) {
      this.sessions.set(sessionId, {
        ...blankState(),
        turnEpoch: event.turnEpoch,
        seq: event.cursor.components.seq ?? 0,
        fencedThrough: event.turnEpoch,
      })
      return
    }
    // What was kept for this turn and the ones before it can never show again.
    for (const [itemId, parked] of state.parked) {
      if (parked.turnEpoch <= event.turnEpoch) state.parked.delete(itemId)
    }
    for (const epoch of state.finished.keys()) {
      if (epoch <= event.turnEpoch) state.finished.delete(epoch)
    }
    if (event.turnEpoch < state.turnEpoch) {
      state.fencedThrough = Math.max(state.fencedThrough, event.turnEpoch)
      return
    }
    state.fencedThrough = Math.max(state.fencedThrough, event.turnEpoch)
    state.order = []
    state.rows.clear()
    if (state.timer !== undefined) {
      this.clearTimer(state.timer)
      state.timer = undefined
    }
    state.dirty = false
    // THE TERMINAL FRAME IS SENT IMMEDIATELY, never coalesced. A preview that
    // lingers a tenth of a second past its turn is the one artefact a viewer
    // reads as a bug — the reply is complete above it and something is still
    // "typing" below.
    state.seq = Math.max(state.seq, event.cursor.components.seq ?? state.seq)
    state.lastSentAt = this.ports.now()
    this.ports.publish(sessionId, { ...this.frameOf(sessionId, state), done: true })
  }

  private frameOf(sessionId: SessionId, state: SessionPreview): TurnPreviewMessage {
    return {
      type: 'turnPreview',
      sessionId,
      turnEpoch: state.turnEpoch,
      seq: state.seq,
      items: state.order
        .map((id) => state.rows.get(id))
        .filter((row): row is TurnPreviewItem => row !== undefined),
    }
  }

  private schedule(sessionId: SessionId, state: SessionPreview, seq: number): void {
    state.seq = Math.max(state.seq, seq)
    state.dirty = true
    if (state.timer !== undefined) return
    const since = this.ports.now() - state.lastSentAt
    if (since >= this.intervalMs) {
      this.flush(sessionId, state)
      return
    }
    state.timer = this.setTimer(() => {
      const live = this.sessions.get(sessionId)
      if (!live) return
      live.timer = undefined
      if (live.dirty) this.flush(sessionId, live)
    }, this.intervalMs - since)
  }

  private flush(sessionId: SessionId, state: SessionPreview): void {
    state.dirty = false
    state.lastSentAt = this.ports.now()
    this.ports.publish(sessionId, this.frameOf(sessionId, state))
  }
}

/** A row of text being written: an answer's or a thought's (POD-9068). */
const isTextRow = (
  row: TurnPreviewItem | undefined,
): row is Extract<TurnPreviewItem, { kind: 'text' | 'thinking' }> =>
  row?.kind === 'text' || row?.kind === 'thinking'

const textOf = (row: TurnPreviewItem | undefined): string => (isTextRow(row) ? row.text : '')

/** A session the accumulator has seen nothing of: no turn admitted, none fenced. */
const blankState = (): SessionPreview => ({
  generation: -1,
  turnEpoch: -1,
  admitted: -1,
  seq: 0,
  order: [],
  rows: new Map(),
  fencedThrough: -1,
  parked: new Map(),
  finished: new Map(),
  checkpointReadFor: -1,
  dirty: false,
  lastSentAt: 0,
})
