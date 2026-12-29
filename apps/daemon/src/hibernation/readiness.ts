/**
 * READY TO PARK (POD-7681; ADR 15 D1). The decider checks the quiet window and resume reference.
 * Here the daemon checks its own state and evidence that nothing new has started:
 *
 * 1. The owner says idle with nothing left, or the decider admitted a long-quiet unknown.
 *    Only the backstop may take an idle agent with background work still running.
 * 2. A terminal session has an observation provider and a fenced turn. A subagent can leave
 *    the old observer's fence open or closing even after the owner saw the parent finish.
 *    At the backstop the owner's explicit waiting state supplies that proof of a turn end.
 * 3. The observer looked twice in a row with the same lease and transcript position (one
 *    signature), with no input, output, state change, rebind or new generation since the first
 *    look. A rebind, a new generation or a moved transcript changes the signature and starts over.
 * 4. No delivery is waiting to be typed or being typed: the rows the session's live delivery
 *    queue holds. The stored records (`delivery_records`) answer only for a session without a
 *    driver: a record outlives its queue when the server settles the message another way, and one
 *    such record would hold its session for ever (POD-9322).
 *
 * A SESSION BEHIND A PROTOCOL DRIVER (`claude-sdk`, `codex-app-server`, …) HAS NO OBSERVER, so no
 * checkpoint and no looks (POD-9322). Its driver reports the turn itself, so only 1 and 4 must
 * hold. What the driver knows of work beyond the turn
 * is asked at the park (`hibernation/index.ts`), because it takes a read. A `headless` session
 * holds no process between turns, so a park would free nothing: never ready.
 *
 * MEMORY. The looks: lost on a restart, after which the observer looks twice again before a park.
 */
import { harnessObservationProvider } from '@podium/harness'
import { type AgentState, type SessionId, stillAtWork } from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'
import { UNKNOWN_PHASE_MIN_QUIET_MS } from './decider'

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
  /** The local owner's latest state, shared with the decider. */
  readonly agentStateOf: (sessionId: SessionId) => AgentState | undefined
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
  ready(sessionIds: readonly SessionId[], backstop = false): Set<SessionId> {
    const out = new Set<SessionId>()
    if (sessionIds.length === 0) return out
    let inFlight: ReadonlySet<string> | undefined
    for (const sessionId of sessionIds) {
      const state = this.deps.agentStateOf(sessionId)
      if (!state || state.state === 'unknown') {
        // A state may have changed since candidate selection. Never admit a fresh gap.
        if (this.now() - this.deps.lastActivityAt(sessionId) < UNKNOWN_PHASE_MIN_QUIET_MS) continue
      } else if (state.state !== 'idle') continue
      const waiting = state !== undefined && stillAtWork(state)
      if (waiting && (!backstop || state.state !== 'idle')) continue
      if (!this.deps.protocolDriven?.(sessionId) && !this.observed(sessionId, waiting)) continue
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

  private observed(sessionId: SessionId, waiting: boolean): boolean {
    const agentKind = this.deps.agentKindOf(sessionId)
    if (!agentKind || !harnessObservationProvider(agentKind)) return false
    const checkpoint = this.deps.checkpointOf(sessionId)
    if (!checkpoint) return false
    const fence = checkpoint.terminalFence
    if (!waiting && (!fence || fence.closing)) return false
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
