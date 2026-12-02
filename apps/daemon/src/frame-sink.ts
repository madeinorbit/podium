/**
 * THE DAEMON'S OUTBOUND FRAME SINK (POD-2489).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS A NAMED FUNCTION RATHER THAN A CLOSURE INSIDE THE BOOTSTRAP
 * ---------------------------------------------------------------------------
 *
 * Every frame this daemon sends passes two observation taps on its way out, and
 * both of them are load-bearing: the machine runtime's `observe` is how the
 * terminal driver sees the session it drives, and `nativeClientStateObserved` is
 * how a refused Native attach learns the session became attachable again. Both
 * used to live in an anonymous closure built inside `createDaemonHostRuntime`,
 * reachable only by booting the daemon — so POD-2489's adversarial review could
 * delete the second tap outright and watch every shipped gate stay green. A tap
 * whose absence nothing notices is not wired, it is coincidence.
 *
 * So the sink is a function with ports and a test of its own. The ports are
 * THUNKS, not values, because the bootstrap builds this before the two things it
 * reads: the runtime and the context both close their wiring cycle later, and
 * reading them PER FRAME is what lets the sink exist first. Hoisting either read
 * out of the returned function would leave it `undefined` for the process's whole
 * life and silently kill the tap — the exact failure this file was extracted to
 * make testable, so `frame-sink.test.ts` pins the per-frame read directly.
 *
 * Both ports may answer `undefined` during that window, and the sink stays open
 * across it: a frame is never held back because an observer is not up yet. That
 * is a statement about ABSENT observers, not about failing ones — a tap that
 * throws propagates, and the frame does not reach `upstream`. No tap on this path
 * can throw today, and pretending otherwise by swallowing would hide a real
 * defect rather than tolerate a missing one.
 */

import { isProofOnlyItem, type SessionId } from '@podium/model'
import type { DaemonMessage } from '@podium/protocol/daemon'
import type { AgentStateOwner } from './agent-state'
import type { DaemonContext } from './control/context'
import { nativeClientInteractionAnswered, nativeClientStateObserved } from './control/session'
import type { HeldSessions } from './held-sessions'

export interface FrameSinkPorts {
  /** The transport. Driver-owned identity inputs are replaced by contract events. */
  upstream(message: DaemonMessage): void
  /** The machine runtime's observation tap, once it is built. */
  runtime(): { observe(message: DaemonMessage): boolean | void } | undefined
  /** The daemon context, once the bootstrap has one. */
  context(): DaemonContext | undefined
  /** The one owner of each session's agent state (POD-7682), once it exists. */
  agentState(): AgentStateOwner | undefined
  /** The sessions this daemon holds (POD-7684), once they exist. */
  held?(): HeldSessions | undefined
}

export function createFrameSink(ports: FrameSinkPorts): (message: DaemonMessage) => void {
  const generations = new Map<SessionId, number>()
  return (message: DaemonMessage): void => {
    const currentGeneration =
      'sessionId' in message ? generations.get(message.sessionId) : undefined
    const staleRuntimeEvent =
      message.type === 'runtimeEvent' &&
      currentGeneration !== undefined &&
      message.event.observerGeneration < currentGeneration
    if (
      message.type === 'runtimeEvent' &&
      Number.isSafeInteger(message.event.observerGeneration) &&
      !staleRuntimeEvent
    ) {
      generations.set(message.sessionId, message.event.observerGeneration)
    }
    /**
     * THE ONE TYPE THE DRIVER TAP MUST SKIP. The driver emits `runtimeEvent`
     * frames THROUGH this sink, so observing them here would feed the driver its
     * own output. `runtimeFineEvent` is the same stream at token granularity.
     */
    // THE HELD SESSION'S FACTS (POD-7684): the applied size and the conversation's reference,
    // before the driver tap may keep a resume reference to itself.
    ports.held?.()?.observe(message)
    if (message.type !== 'runtimeEvent' && message.type !== 'runtimeFineEvent') {
      // A registered terminal publishes native discovery through its durable
      // contract stream. The binding store still retains its independent receipt.
      if (ports.runtime()?.observe(message) === true && message.type === 'sessionResumeRef') return
    }
    /**
     * THE AGENT STATE STAYS ON THE MACHINE (POD-7682). Every runtime event passes the one owner
     * of the session's agent state, which keeps its turn bookkeeping; a state change event is
     * folded there, stored with its `sessionAgentState` report, and goes no further: it is
     * neither stored in the outbox nor sent. The owner drops stale generations and replayed
     * cursors, so they cannot re-arm a native attachment refused by newer state.
     */
    if (message.type === 'runtimeEvent') {
      const state = ports.agentState()?.observe(message.sessionId, message.event)
      if (state) {
        const ctx = ports.context()
        if (ctx) {
          // The turn a turn-scoped interrupt is checked against (POD-6397).
          const entry = ctx.sessions.get(message.sessionId)
          if (entry) entry.turnState = state
          nativeClientStateObserved(ctx, message.sessionId, state)
        }
      }
      if (message.event.t === 'state') return
    }
    /**
     * AND THE OTHER HALF OF THAT RE-ARM: AN ASK THAT WAS JUST ANSWERED.
     *
     * Opening the native TUI to answer a prompt is refused with `needs_user`, and
     * no state frame ever announces the answer — codex folds the phase in
     * `closeAsk()` without emitting a state event, and its driver turns only the
     * `asked` interaction into a frame (POD-2494). The causal stream, though,
     * carries the `answered` event itself, and it comes through this same sink.
     * So the fact is here; it just is not in the frame the other tap reads.
     *
     * This is NOT the recursion the skip above guards against: that rule exists
     * because the driver's `observe` feeds the driver, and nothing under this tap
     * emits a frame.
     */
    if (
      message.type === 'runtimeEvent' &&
      message.event.t === 'interaction' &&
      !staleRuntimeEvent
    ) {
      if (message.event.ev.ev === 'answered') {
        const ctx = ports.context()
        if (ctx) nativeClientInteractionAnswered(ctx, message.sessionId)
      }
    }
    /**
     * A HELD SESSION'S BIND AND END (POD-7684), after every tap has seen the frame. A bind marks
     * the held row running and states the observer generation the daemon uses; the end of a held
     * session is replaced by its durable `sessionEnded` report, which the held sessions send.
     */
    const held = ports.held?.()
    const kept = held ? held.intercept(message) : message
    if (!kept) return
    const outbound = withoutProofOnlyItems(kept)
    if (outbound) ports.upstream(outbound)
  }
}

/**
 * PROOF-ONLY TRANSCRIPT ITEMS STAY ON THE MACHINE (POD-4905). A `queued` item
 * is Claude's queue record, read by the terminal driver as a held receipt
 * through the tap above, and a `dropped` one its record of a drop (POD-4887).
 * Neither is part of the conversation, so no delta the server keeps or shows
 * carries it. A delta that held nothing else is not sent
 * at all, unless it is a reset: a reset says the store was replaced.
 */
function withoutProofOnlyItems(message: DaemonMessage): DaemonMessage | undefined {
  if (message.type !== 'transcriptDelta' || !message.items.some(isProofOnlyItem)) return message
  const items = message.items.filter((item) => !isProofOnlyItem(item))
  if (items.length === 0 && !message.reset) return undefined
  const tail = items.at(-1)?.cursor
  const { tail: _stripped, ...rest } = message
  return { ...rest, items, ...(tail ? { tail } : {}) }
}
