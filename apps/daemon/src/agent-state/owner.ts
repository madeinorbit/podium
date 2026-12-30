/**
 * THE ONE OWNER OF A SESSION'S AGENT STATE ON THE DAEMON (POD-7682; ADR 15 D2, D3, D4, D6).
 *
 * Every driver publishes what its agent does as state change events (`runtimeEvent` with
 * `t: 'state'`): the driver-run agents directly, and the agents in a terminal through the
 * terminal driver, which folds what the observers (hooks, transcript, screen) hand it. Those
 * events end here. They are folded with the shared reducer into one `ObservedAgentState` per
 * session, which is stored in the daemon database together with the `AgentState` it means
 * (`agentStateFromRuntime`). A state worth telling the server goes through the session's send
 * gate (`send-gate.ts`) into its `sessionAgentState` report; a state that only observed the same
 * thing again is stored and never reported (POD-8052, `db/agent-state.ts`). State change events
 * themselves never leave the machine.
 *
 * - ORDER. A state event of an older observer generation, or one whose cursor is not after the
 *   last folded state event of its generation, is dropped: a replay cannot fold twice. The turn
 *   rules the server's event gate applied to state events are kept here, where the events are:
 *   a closed turn is not reopened by a late state, a state does not jump past a turn that never
 *   opened, and a state of an older turn is dropped. A new observer generation starts the turn
 *   bookkeeping from its own first event.
 * - VALUE. A state equal to the stored one stores and reports nothing. Every other state is
 *   stored, and the next event folds from it, so the reducer's confidence rule sees the exact last
 *   observation; whether it is also reported the gate and the store decide, the store against the
 *   state last reported.
 * - THE GATE (POD-9448) stands on the report path only: it holds an idle for a moment, waits for
 *   the content of a request and limits a session that never settles. `current`, `onChange` and
 *   the value `observe` returns are the state as stored, never the held one. {@link
 *   AgentStateOwner.end} releases what is held, so the last state is numbered before the session's
 *   end. A daemon that stopped while a state was held reports it at its next start.
 * - LISTENERS hear every stored state, reported or not, with its `replayed` mark: they are on
 *   this machine (a stop waiting for its turn to end, POD-7675; hibernation; the last-active time
 *   of a working agent, POD-8052), and a turn's end is always a reported change, so none waits
 *   for a report.
 * - CONTINUITY. After a daemon restart the fold continues from the stored state. When a
 *   session's process is replaced (a spawn of a session this daemon already holds state for),
 *   the working time total and the turn marker carry over, and the rest follows the reducer's
 *   rules for a rebuilt state (`carryAcrossRebuild`). With no stored state, the fold starts from
 *   the working time total the server sent in the spawn or reattach message.
 *
 * - AN AGENT THAT REPORTS ITSELF (POD-9458) reaches the owner through {@link
 *   AgentStateOwner.report}, as an `AgentState`. The first such state settles the session's
 *   source, in its row, until the next start of a process: from then on the runtime events go on
 *   being folded into the old form, for the daemon's own readers (delivery, hibernation, a stop
 *   waiting for its turn), and set no `AgentState` and no report any more.
 *
 * Nothing here waits for the server: the report waits in the database and is sent when it can.
 */
import { isDeepStrictEqual } from 'node:util'
import {
  type AgentStateEvent,
  carryAcrossRebuild,
  compareProviderCursor,
  initialAgentState,
  type ObservedAgentState,
  reduceAgentState,
} from '@podium/harness'
import { createLogger } from '@podium/logger'
import { type AgentState, agentStateFromRuntime, type SessionId } from '@podium/model'
import type { ProviderCursor } from '@podium/protocol'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import type { AgentStateStore } from '../db'
import { createSendGate } from './send-gate'

const log = createLogger('daemon:agent-state')

type StateEvent = Extract<RuntimeEvent, { t: 'state' }>

/** What the owner remembers per session between events. Rebuilt from events after a restart. */
interface SessionOrder {
  generation: number
  /** The cursor of the last folded state event of this generation. */
  stateCursor: ProviderCursor | undefined
  /** The turn the stream is in, as the server's gate tracked it. */
  turnEpoch: number
  closedTurnEpoch: number | null
}

export interface AgentStateOwnerDeps {
  /** Stores the state, and its machine report once the gate lets it through. */
  readonly store: AgentStateStore
  /** The gate of one session's reports. A test passes one that holds nothing. */
  readonly gate?: typeof createSendGate
  /** The stored state changed. */
  readonly onChanged?: AgentStateListener
  readonly now?: () => number
}

/**
 * Hears a stored state. `replayed` is true for a state that came only from history folded again
 * (a bootstrap, the snapshot of a reattached process): nothing new happened in it.
 */
export type AgentStateListener = (
  sessionId: SessionId,
  state: ObservedAgentState,
  replayed: boolean,
) => void

export interface AgentStateOwner {
  /**
   * Take one runtime event of a session. Every event moves the turn bookkeeping; a state event is
   * folded. Returns the new state when the stored state changed.
   */
  observe(sessionId: SessionId, event: RuntimeEvent): ObservedAgentState | undefined
  /** A spawn: the session's process is (re)started. */
  onSpawn(sessionId: SessionId, workingMsTotal: number | undefined): void
  /** A reattach: the same process, adopted again. */
  onReattach(sessionId: SessionId, workingMsTotal: number | undefined): void
  /**
   * A driver handle adopted or resumed by this daemon says what its agent is doing now: folded
   * as a snapshot, so the stored working time total carries on.
   */
  restore(sessionId: SessionId, state: ObservedAgentState): ObservedAgentState | undefined
  /**
   * What the agent itself says it does (POD-9458), with its turn times. Stored, and offered to the
   * gate when it changed. The old detection sets no state of this session after it.
   */
  report(sessionId: SessionId, state: AgentState): void
  /**
   * The stored state in its old form, as the observers see it, or `undefined`. A session that
   * reports itself has its turn under the agent's name for it (`turnStartedAt`): the server knows
   * no other, and a stop that names it must find it.
   */
  current(sessionId: SessionId): ObservedAgentState | undefined
  /**
   * The local agent state, including work left after the turn, before the report gate: whichever
   * source set it. For a session with none, `unknown` with the working time total its spawn or
   * reattach message brought, or `undefined` without that.
   */
  readAgent(sessionId: SessionId): AgentState | undefined
  /**
   * Whether the session's agent process has reported its own state. Of another one nobody knows
   * what it left running when its turn ended.
   */
  selfReported(sessionId: SessionId): boolean
  /**
   * The session's process ends: report the state the gate still holds, now. Call it before the
   * session's end is reported, or the server drops the state as one of a session that stopped.
   */
  end(sessionId: SessionId): void
  /**
   * Report the stored state again although it did not change. The server set its copy to
   * `unknown` for a start, and the process that ran before is still the one that runs.
   */
  restate(sessionId: SessionId): void
  /**
   * Hear every change of a stored state, in either form, after it is stored (a stop waiting for its turn to end
   * listens here, POD-7675). Returns the unsubscribe.
   */
  onChange(listener: AgentStateListener): () => void
}

const closesTurn = (event: RuntimeEvent): boolean =>
  event.t === 'turn' && (event.ev.ev === 'completed' || event.ev.ev === 'failed')

const startsTurn = (event: RuntimeEvent): boolean => event.t === 'turn' && event.ev.ev === 'started'

const isSnapshot = (event: StateEvent): boolean => event.change.kind === 'state_snapshot'

const snapshotPhase = (event: StateEvent): string | undefined =>
  event.change.kind === 'state_snapshot'
    ? (event.change.state as { phase?: string } | undefined)?.phase
    : undefined

/**
 * The turn rules the server's runtime event gate applied to state events (POD-4641, POD-4804),
 * moved here with the events. `undefined` admits the event; otherwise the reason it is dropped.
 */
function turnRefusal(order: SessionOrder, event: StateEvent): string | undefined {
  if (event.turnEpoch < order.turnEpoch) return 'turn-epoch-regressed'
  if (order.closedTurnEpoch !== null && event.turnEpoch <= order.closedTurnEpoch) {
    // A live snapshot that says a closed turn is still running (POD-4641).
    if (event.provenance === 'live' && snapshotPhase(event) === 'working')
      return 'terminal-epoch-closed'
    // Snapshots carry bookkeeping (subagents, attention, compaction) that may change after a
    // turn ends; the closing turn's own verdict may follow its close.
    const endsClosedTurn =
      event.turnEpoch === order.closedTurnEpoch &&
      (event.change.kind === 'turn_completed' || event.change.kind === 'turn_failed')
    if (!isSnapshot(event) && !endsClosedTurn) return 'terminal-epoch-closed'
  }
  if (event.turnEpoch > order.turnEpoch && !(event.provenance === 'bootstrap' && isSnapshot(event)))
    return 'turn-epoch-jump'
  return undefined
}

/**
 * The old form of a state the agent reported itself, for the report's field `runtime`. It goes
 * with that field (POD-9453). Made from the state and not taken from the old detection, which can
 * be behind it. Only what `AgentState` does not hold comes from there: the subagents.
 */
function oldFormOf(agent: AgentState, seen: ObservedAgentState): ObservedAgentState {
  const { nativeSubagentCount, nativeSubagents } = seen
  const base = {
    since: agent.since,
    nativeSubagentCount,
    ...(nativeSubagents && { nativeSubagents }),
    ...(agent.workingMsTotal !== undefined && { workingMsTotal: agent.workingMsTotal }),
    ...(agent.turnStartedAt !== undefined && { turnStartedAt: agent.turnStartedAt }),
    // Each request it reports is one of its own, never the same one read off the screen again.
    stateSource: 'hook' as const,
  }
  switch (agent.state) {
    case 'working':
    case 'unknown':
      return { ...base, phase: agent.state }
    case 'blocked': {
      const { kind, ...content } = agent.need ?? { kind: 'permission' as const }
      // The old form knows a plan as the permission its tool asks for, and a sign-in not at all.
      if (kind === 'plan') {
        const toolName = 'ExitPlanMode'
        return {
          ...base,
          phase: 'needs_user',
          need: { kind: 'permission', summary: toolName, ask: { toolName } },
        }
      }
      return {
        ...base,
        phase: 'needs_user',
        need: { ...content, kind: kind === 'auth' ? 'question' : kind },
      }
    }
    case 'idle': {
      const agents = agent.waitingOn?.agents ?? 0
      if (agents > 0) {
        const { nativeSubagents: _list, ...rest } = base
        const list = nativeSubagents?.length === agents ? { nativeSubagents } : {}
        return {
          ...rest,
          ...list,
          phase: 'working',
          nativeSubagentCount: agents,
          awaitingSubagents: true,
        }
      }
      return { ...base, phase: 'idle', ...(agent.outcome && { idle: { kind: agent.outcome } }) }
    }
    case 'error':
      return { ...base, phase: 'errored', ...(agent.error && { error: agent.error }) }
  }
}

export function createAgentStateOwner(deps: AgentStateOwnerDeps): AgentStateOwner {
  const now = deps.now ?? Date.now
  const orders = new Map<SessionId, SessionOrder>()
  /** Working time totals from spawn and reattach messages, for a session with no stored state. */
  const seeds = new Map<SessionId, number>()
  const listeners = new Set<AgentStateListener>()
  const createGate = deps.gate ?? createSendGate
  /** What each session's gate may still hold, and whether a live change is in it. */
  const sending = new Map<
    SessionId,
    { gate: ReturnType<typeof createSendGate>; runtime: ObservedAgentState; live: boolean }
  >()

  const report = (...args: Parameters<AgentStateStore['report']>): void => {
    try {
      deps.store.report(...args)
    } catch (error) {
      // The disk is full. The gate took the state for sent: start over with a new one, so the
      // next change is offered. The next daemon start reports what is still missing.
      sending.delete(args[0] as SessionId)
      log.error('agent state not reported', { sessionId: args[0], err: error })
    }
  }

  const offer = (
    sessionId: SessionId,
    agent: AgentState,
    runtime: ObservedAgentState,
    replayed: boolean,
  ): void => {
    let held = sending.get(sessionId)
    if (!held) {
      const opened = {
        gate: createGate({
          now,
          send: (state) => {
            const wasLive = opened.live
            opened.live = false
            report(sessionId, state, opened.runtime, { replayed: !wasLive })
          },
        }),
        runtime,
        live: false,
      }
      held = opened
      sending.set(sessionId, held)
    }
    held.runtime = runtime
    // Back at the state last reported, nothing live is left to tell.
    const known = isDeepStrictEqual(deps.store.reported(sessionId)?.state, agent)
    held.live = !known && (held.live || !replayed)
    held.gate.offer(agent)
  }

  const end = (sessionId: SessionId): void => {
    const held = sending.get(sessionId)
    if (!held) return
    sending.delete(sessionId)
    held.gate.close()
  }

  const tell: AgentStateListener = (sessionId, value, replayed) => {
    deps.onChanged?.(sessionId, value, replayed)
    for (const listener of listeners) {
      try {
        listener(sessionId, value, replayed)
      } catch (error) {
        log.error('an agent state listener threw', { sessionId, err: error })
      }
    }
  }

  const store = (
    sessionId: SessionId,
    next: ObservedAgentState,
    { replayed = false, starts = false } = {},
  ): ObservedAgentState | undefined => {
    // Stored as JSON: compare and keep what a read returns, so `undefined` fields cannot make
    // an equal state look changed.
    const value = JSON.parse(JSON.stringify(next)) as ObservedAgentState
    let agent: AgentState
    // A new process has not said anything yet.
    const selfReported = !starts && deps.store.selfReported(sessionId)
    try {
      // The state before this one says whether a turn finished: the stored one, also after a
      // daemon restart.
      const prev = deps.store.readAgent(sessionId)
      agent = selfReported && prev ? prev : agentStateFromRuntime(value, prev)
      deps.store.write(sessionId, value, agent, selfReported)
    } catch (error) {
      // Not stored (the disk is full; the report store logs the cause): the stored state stays
      // the last one written, and the next change folds from it. Nothing is reported that is
      // not stored. A stored state that is not reported is still a change here: it is what the
      // next event folds from, and the listeners hear it.
      log.error('agent state not stored', { sessionId, err: error })
      return undefined
    }
    if (!selfReported) offer(sessionId, agent, value, replayed)
    tell(sessionId, value, replayed)
    return value
  }

  const base = (sessionId: SessionId, at: string): ObservedAgentState => {
    const stored = deps.store.read(sessionId)
    if (stored) return stored
    return { ...initialAgentState(at), workingMsTotal: seeds.get(sessionId) ?? 0 }
  }

  /** Move the turn bookkeeping for any event of the stream, as the server's gate did. */
  const advance = (order: SessionOrder, event: RuntimeEvent): void => {
    order.turnEpoch =
      event.t === 'workspace' || event.t === 'open-url'
        ? Math.max(order.turnEpoch, event.turnEpoch)
        : event.turnEpoch
    if (closesTurn(event)) order.closedTurnEpoch = event.turnEpoch
  }

  // A state the last daemon stored and did not report: it was held by the gate when the daemon
  // stopped, or no build reported it in this form yet. The latter starts nothing on the server.
  for (const { sessionId, agent, runtime, selfReported, reported } of deps.store.unreported())
    report(sessionId, agent, selfReported ? oldFormOf(agent, runtime) : runtime, {
      replayed: !reported,
    })

  return {
    observe(sessionId, event) {
      let order = orders.get(sessionId)
      if (order && event.observerGeneration < order.generation) return undefined
      if (!order || event.observerGeneration > order.generation) {
        // A new observer generation starts its turn bookkeeping from its own first event.
        order = {
          generation: event.observerGeneration,
          stateCursor: undefined,
          turnEpoch: event.turnEpoch,
          closedTurnEpoch: null,
        }
        orders.set(sessionId, order)
      }
      if (event.t !== 'state') {
        // A delivery report is not on the activity timeline (POD-4796).
        if (event.t === 'delivery') return undefined
        const auxiliary = event.t === 'workspace' || event.t === 'open-url'
        // The bookkeeping follows only what the server's gate admits: a turn opens one step
        // ahead, an adoption re-seeds, and an older turn's event moves nothing.
        if (!auxiliary && event.turnEpoch < order.turnEpoch) return undefined
        if (!auxiliary && event.turnEpoch > order.turnEpoch) {
          const opens = event.turnEpoch === order.turnEpoch + 1 && startsTurn(event)
          const adopts = event.t === 'process' && event.ev.ev === 'adopted'
          if (!opens && !adopts) return undefined
        }
        advance(order, event)
        return undefined
      }
      if (
        order.stateCursor !== undefined &&
        compareProviderCursor(order.stateCursor, event.cursor) !== 'after'
      )
        return undefined
      const refusal = turnRefusal(order, event)
      if (refusal) {
        log.debug('state event dropped', { sessionId, reason: refusal, kind: event.change.kind })
        return undefined
      }
      order.stateCursor = event.cursor
      advance(order, event)
      const prev = base(sessionId, event.at)
      const next = reduceAgentState(prev, event.change as AgentStateEvent, event.at)
      if (next === prev) return undefined
      if (isDeepStrictEqual(JSON.parse(JSON.stringify(next)), prev)) return undefined
      // A bootstrap folds history again: the server stores the value and reacts to none of it.
      return store(sessionId, next, { replayed: event.provenance === 'bootstrap' })
    },
    onSpawn(sessionId, workingMsTotal) {
      orders.delete(sessionId)
      const stored = deps.store.read(sessionId)
      if (!stored) {
        if (workingMsTotal !== undefined) seeds.set(sessionId, workingMsTotal)
        return
      }
      // A new process for a session this daemon holds state for (a resume): the working time
      // total and the turn marker carry over; the rest is rebuilt.
      const at = new Date(now()).toISOString()
      const rebuilt = carryAcrossRebuild(initialAgentState(at), stored)
      if (
        isDeepStrictEqual(JSON.parse(JSON.stringify(rebuilt)), stored) &&
        !deps.store.selfReported(sessionId)
      )
        return
      store(sessionId, rebuilt, { starts: true })
    },
    onReattach(sessionId, workingMsTotal) {
      orders.delete(sessionId)
      if (workingMsTotal !== undefined && !deps.store.read(sessionId))
        seeds.set(sessionId, workingMsTotal)
    },
    restore(sessionId, state) {
      const prev = base(sessionId, state.since)
      const next = reduceAgentState(prev, { kind: 'state_snapshot', state }, state.since)
      if (isDeepStrictEqual(JSON.parse(JSON.stringify(next)), prev)) return undefined
      // The snapshot of a process that survived a reattach: nothing new happened in it.
      return store(sessionId, next, { replayed: true })
    },
    report(sessionId, state) {
      const agent = JSON.parse(JSON.stringify(state)) as AgentState
      const settled = deps.store.selfReported(sessionId)
      if (settled && isDeepStrictEqual(deps.store.readAgent(sessionId), agent)) return
      const seen = base(sessionId, agent.since)
      try {
        deps.store.write(sessionId, seen, agent, true)
      } catch (error) {
        log.error('agent state not stored', { sessionId, err: error })
        return
      }
      // Never history: a restarted daemon is told the present state again, and only one that
      // differs from the stored state gets here.
      offer(sessionId, agent, oldFormOf(agent, seen), false)
      // The old form did not change. Who reads the agent's own word asks `readAgent`.
      tell(sessionId, seen, false)
    },
    current(sessionId) {
      const seen = deps.store.read(sessionId)
      if (!seen || !deps.store.selfReported(sessionId)) return seen
      const turnStartedAt = deps.store.readAgent(sessionId)?.turnStartedAt
      return turnStartedAt === undefined ? seen : { ...seen, turnStartedAt }
    },
    selfReported: (sessionId) => deps.store.selfReported(sessionId),
    readAgent(sessionId) {
      const stored = deps.store.readAgent(sessionId)
      const workingMsTotal = seeds.get(sessionId)
      if (stored || workingMsTotal === undefined) return stored
      return { state: 'unknown', since: new Date(now()).toISOString(), workingMsTotal }
    },
    end,
    restate(sessionId) {
      end(sessionId)
      const runtime = deps.store.read(sessionId)
      const agent = deps.store.readAgent(sessionId)
      if (!runtime || !agent) return
      const old = deps.store.selfReported(sessionId) ? oldFormOf(agent, runtime) : runtime
      report(sessionId, agent, old, { replayed: true, again: true })
    },
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
