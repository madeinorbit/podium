/**
 * READY TO PARK (POD-7681; ADR 15 D1). The daemon's own answer to "has this agent finished its
 * turn, with nothing still in flight?", which the server's terminal proof answered for its sweep.
 * Every one of these must hold:
 *
 * 1. The harness has an observation provider (a shell or an unobserved harness is never ready).
 * 2. The stored checkpoint has a terminal fence that is not closing, in phase idle, errored or
 *    ended.
 * 3. The observer looked twice in a row with the same lease and transcript position (one
 *    signature), with no input, output, state change, rebind or new generation since the first
 *    look. A rebind, a new generation or a moved transcript changes the signature and starts over.
 * 4. No native subagent runs and the turn does not wait for one.
 * 5. No delivery is waiting to be typed or being typed: the rows the session's live delivery
 *    queue holds. The stored records (`delivery_records`) answer only for a session without a
 *    driver: a record outlives its queue when the server settles the message another way, and one
 *    such record would hold its session for ever (POD-9322).
 *
 * A SESSION BEHIND A PROTOCOL DRIVER (`claude-sdk`, `codex-app-server`, …) HAS NO OBSERVER, so no
 * checkpoint and no looks (POD-9322). Its driver reports the turn itself: the agent state must be
 * idle or ended with no subagents, and 5 must hold. What the driver knows of work beyond the turn
 * is asked at the park (`hibernation/index.ts`), because it takes a read. A `headless` session
 * holds no process between turns, so a park would free nothing: never ready.
 *
 * MEMORY. The looks: lost on a restart, after which the observer looks twice again before a park.
 */
import { harnessObservationProvider } from '@podium/harness'
import type { AgentRuntimeState, SessionId } from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'

interface Looks {
  signature: string
  firstLookAt: number
  count: number
}

export interface ParkReadinessDeps {
  /** The session's harness, or undefined for a session the daemon does not hold. */
  readonly agentKindOf: (sessionId: SessionId) => string | undefined
  /** The stored checkpoint of the session's observer, or null/undefined. */
  readonly checkpointOf: (sessionId: SessionId) => SessionObservationCheckpointV1 | null | undefined
  /** The session runs behind a protocol driver that keeps a process: no observer watches it. */
  readonly protocolDriven?: (sessionId: SessionId) => boolean
  /** The state the session's driver reported last. Read for a protocol-driven session. */
  readonly agentStateOf?: (sessionId: SessionId) => AgentRuntimeState | undefined
  /** The rows the session's live delivery queue holds; undefined when it has no driver here. */
  readonly heldDeliveries?: (sessionId: SessionId) => readonly string[] | undefined
  /** The sessions with a stored delivery that has no outcome. */
  readonly deliveriesInFlight: () => ReadonlySet<string>
  /** The latest input, output, start or state change of the session. */
  readonly lastActivityAt: (sessionId: SessionId) => number
  readonly now?: () => number
}

export class ParkReadiness {
  private readonly looks = new Map<SessionId, Looks>()
  private readonly now: () => number

  constructor(private readonly deps: ParkReadinessDeps) {
    this.now = deps.now ?? Date.now
  }

  /** The observer looked: `signature` names the lease and the transcript position it saw. */
  look(sessionId: SessionId, signature: string): void {
    const now = this.now()
    const prior = this.looks.get(sessionId)
    if (
      prior &&
      prior.signature === signature &&
      this.deps.lastActivityAt(sessionId) < prior.firstLookAt
    ) {
      prior.count += 1
      return
    }
    this.looks.set(sessionId, { signature, firstLookAt: now, count: 1 })
  }

  /** The sessions among these that are ready to park now. */
  ready(sessionIds: readonly SessionId[]): Set<SessionId> {
    const out = new Set<SessionId>()
    if (sessionIds.length === 0) return out
    let inFlight: ReadonlySet<string> | undefined
    for (const sessionId of sessionIds) {
      const idle = this.deps.protocolDriven?.(sessionId)
        ? this.reportedIdle(sessionId)
        : this.observedIdle(sessionId)
      if (!idle) continue
      const held = this.deps.heldDeliveries?.(sessionId)
      if (held) {
        if (held.length > 0) continue
      } else {
        inFlight ??= this.deps.deliveriesInFlight()
        if (inFlight.has(sessionId)) continue
      }
      out.add(sessionId)
    }
    return out
  }

  private reportedIdle(sessionId: SessionId): boolean {
    const state = this.deps.agentStateOf?.(sessionId)
    if (!state || (state.phase !== 'idle' && state.phase !== 'ended')) return false
    return (
      state.nativeSubagentCount === 0 &&
      (state.nativeSubagents ?? []).length === 0 &&
      state.awaitingSubagents !== true
    )
  }

  private observedIdle(sessionId: SessionId): boolean {
    const agentKind = this.deps.agentKindOf(sessionId)
    if (!agentKind || !harnessObservationProvider(agentKind)) return false
    const checkpoint = this.deps.checkpointOf(sessionId)
    const fence = checkpoint?.terminalFence
    if (!checkpoint || !fence || fence.closing) return false
    const turn = checkpoint.turnState
    if (!['idle', 'errored', 'ended'].includes(turn.phase)) return false
    if (turn.nativeSubagentCount !== 0) return false
    if ((turn.nativeSubagents ?? []).length !== 0) return false
    if (turn.awaitingSubagents === true) return false
    const looks = this.looks.get(sessionId)
    if (!looks || looks.count < 2) return false
    return this.deps.lastActivityAt(sessionId) < looks.firstLookAt
  }

  forget(sessionId: SessionId): void {
    this.looks.delete(sessionId)
  }

  /** Keep only these sessions' looks. */
  retain(sessionIds: ReadonlySet<string>): void {
    for (const id of this.looks.keys()) if (!sessionIds.has(id)) this.looks.delete(id)
  }
}
