/**
 * TERMINAL OBSERVATION PROOF (POD-1396, from POD-1385's god-object audit).
 *
 * One question, asked in one place: *is there a valid, unconsumed proof that
 * this session has genuinely finished its turn and nothing is still in flight?*
 * Hibernation and the host reaper both hang off the answer, and getting it
 * wrong parks a session that is still working.
 *
 * WHY THIS IS A REAL SEAM AND NOT A LINE-COUNT CUT. The boundary was already
 * implied by the code before this module existed: `SessionLifecycle` passed
 * `terminalCandidateFacts` into `SessionDaemonLifecycle` as an explicit PORT,
 * which is a module handing a neighbour one coherent capability by name. The
 * five methods here were the only readers of that capability, they share their
 * own inputs, and nothing else in `lifecycle.ts` reads them. This module is
 * that port, given a home.
 *
 * WHAT IT WRITES AND WHAT IT ONLY READS. Fencing allocates a lease in the
 * database, and the proof reads leases back from the database; there is no
 * in-memory copy of them [POD-6159]. Everything else — sessions, drain state,
 * auto-continue — arrives through narrow ports and is READ ONLY. This module
 * writes nothing except a fenced lease.
 *
 * THE ORDER MATTERS AND IS NOT AN ACCIDENT. `facts()` gathers; `consumable()`
 * judges the gathered facts; `hasValidProof()` requires BOTH that the durable
 * proof matches the facts byte-for-byte AND that those facts are consumable.
 * Splitting gather from judge is what lets the daemon lifecycle record a
 * candidate at observation time and the hibernate path re-derive it later and
 * compare — if the session did anything in between, the JSON differs and the
 * proof is refused.
 */

import type { SessionId } from '@podium/model'
import { isSpawnedBy } from '@podium/model'
import { harnessObservationProvider } from '../../harness-manifest'
import type { ObservationCheckpointsRepository } from '../../store/observation-checkpoints'
import type {
  ObservationLeaseRecord,
  TerminalCandidateFacts,
  TerminalCandidateRecord,
} from '../../store/types'
import type { Session, SessionDurableFields } from './session'

/**
 * Only the checkpoint operations this module needs, so it cannot reach the rest
 * of the store through a passed-in handle.
 *
 * DERIVED from the repository with `Pick` rather than hand-written. A restated
 * interface is a second copy of a signature that no compiler keeps in step: the
 * first draft of this file declared `get` as returning `| undefined` when the
 * repository returns `| null`, which type-checked against a hand-rolled shape
 * and would have compiled a subtly different contract into the seam.
 */
export type ObserverIdentityCheckpoints = Pick<
  ObservationCheckpointsRepository,
  | 'get'
  | 'getTerminalCandidate'
  | 'advanceGeneration'
  | 'advanceGenerations'
  | 'leasesOf'
  | 'terminalCandidatesOf'
>

/** One message still addressed to a session at proof time. */
export interface ProofMessage {
  id: string
  deliveryStatus: string
  deliveredAt: string | null
  injectedAt?: string | null
  ackedBy: string | null
}

/** What `facts` reads from the database besides the lease: the same two reads,
 *  for one session or a whole set (POD-7036). */
interface ProofReads {
  pending: readonly ProofMessage[]
  queuedInputCount: number
}

export interface ObserverIdentityPorts {
  now(): number
  checkpoints: ObserverIdentityCheckpoints
  /** The live session map, read-only: the child-session scan needs every session. */
  sessions(): Iterable<Session>
  session(sessionId: SessionId): Session | undefined
  /** Messages still addressed to this session at proof time. */
  pendingForProof(sessionId: SessionId, atIso: string): Promise<ProofMessage[]>
  /** {@link pendingForProof} for a set of sessions, in one read (POD-7036). */
  pendingForProofMany(
    sessionIds: readonly SessionId[],
    atIso: string,
  ): Promise<ReadonlyMap<SessionId, readonly ProofMessage[]>>
  /** How many rows the session's durable input queue holds. */
  queuedInputCount(sessionId: SessionId): Promise<number>
  /** {@link queuedInputCount} for a set of sessions, in one read; absent = 0. */
  queuedInputCounts(sessionIds: readonly SessionId[]): Promise<ReadonlyMap<SessionId, number>>
  /** Whether the inbox is mid-drain for this session. */
  isDraining(sessionId: SessionId): boolean
  /** Whether the auto-continue controller is holding this session. */
  autoContinueActive(sessionId: SessionId): boolean
}

export class SessionObserverIdentity {
  constructor(private readonly ports: ObserverIdentityPorts) {}

  /**
   * Allocate and durably store the observer lease before its control message is
   * sent. Shells and non-causal adapters intentionally have no lease.
   */
  async fence(session: Session): Promise<ObservationLeaseRecord | undefined> {
    const provider = harnessObservationProvider(session.agentKind)
    if (!provider) return undefined
    return await this.ports.checkpoints.advanceGeneration(
      session.sessionId,
      provider,
      session.resume?.value ?? null,
    )
  }

  /**
   * {@link fence} for a set of sessions, in one transaction (POD-7574): a daemon
   * attach fences every survivor it probes. A session whose harness has no
   * observation provider is absent, as `fence` returns nothing for it. One whose
   * lease another provider holds, where `fence` throws, is listed in `failed`.
   */
  async fenceMany(sessions: readonly Session[]): Promise<{
    leases: ReadonlyMap<SessionId, ObservationLeaseRecord>
    failed: ReadonlySet<SessionId>
  }> {
    const entries = sessions.flatMap((session) => {
      const provider = harnessObservationProvider(session.agentKind)
      return provider
        ? [
            {
              sessionId: session.sessionId,
              provider,
              providerSessionId: session.resume?.value ?? null,
            },
          ]
        : []
    })
    const leases = await this.ports.checkpoints.advanceGenerations(entries)
    const failed = new Set(
      entries.filter((entry) => !leases.has(entry.sessionId)).map((entry) => entry.sessionId),
    )
    return { leases, failed }
  }

  /**
   * Gather the facts that constitute a terminal proof, or null when the session
   * is not in a terminal-candidate state at all.
   *
   * Every list is SORTED before it is returned. That is load-bearing rather than
   * tidy: `hasValidProof` compares this structure to a durably stored one with
   * `JSON.stringify`, so a set that came back in a different order would read as
   * a different proof and silently refuse a legitimate hibernate.
   */
  /**
   * `d` is the durable source the SUBJECT session's own fields are read from
   * [POD-3330], defaulting to the live object. A caller that is recording a
   * candidate as part of a write passes that write's DRAFT, because the facts
   * have to describe the session the row is about to describe — `lastActiveAt`
   * in particular moves in the same breath as the checkpoint this is derived
   * from, and a candidate recorded against the pre-write value is one the
   * hibernate path's byte-for-byte re-derivation would refuse.
   *
   * Child sessions are read live and deliberately: they are OTHER sessions, and
   * no draft of this write says anything about them.
   */
  async facts(
    session: Session,
    lease: ObservationLeaseRecord,
    checkpoint = lease.checkpoint,
    d: SessionDurableFields = session,
  ): Promise<TerminalCandidateFacts | null> {
    if (!terminalCheckpoint(checkpoint)) return null
    const reads: ProofReads = {
      pending: await this.ports.pendingForProof(
        session.sessionId,
        new Date(this.ports.now()).toISOString(),
      ),
      queuedInputCount: await this.ports.queuedInputCount(session.sessionId),
    }
    return this.factsFrom(session, lease, checkpoint, d, reads)
  }

  /** The facts of {@link facts}, from reads already made. */
  private factsFrom(
    session: Session,
    lease: ObservationLeaseRecord,
    checkpoint: ObservationLeaseRecord['checkpoint'],
    d: SessionDurableFields,
    reads: ProofReads,
  ): TerminalCandidateFacts | null {
    if (!terminalCheckpoint(checkpoint)) return null
    const fence = checkpoint.terminalFence
    const addressedMessages = reads.pending
      .map((message) => ({
        id: message.id,
        deliveryStatus: message.deliveryStatus,
        deliveredAt: message.deliveredAt,
        injectedAt: message.injectedAt ?? null,
        ackedBy: message.ackedBy,
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
    const activeChildren = [...this.ports.sessions()]
      .filter(
        (child) =>
          isSpawnedBy(child.spawnedBy, { kind: 'session', id: session.sessionId }) &&
          (child.status === 'starting' || child.status === 'live'),
      )
      .map((child) => ({
        sessionId: child.sessionId,
        status: child.status,
        activityCount: child.terminal.activityCount,
      }))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    const activeWork = {
      nativeSubagentCount: checkpoint.turnState.nativeSubagentCount,
      nativeSubagentIds: (checkpoint.turnState.nativeSubagents ?? [])
        .map((child) => child.id)
        .sort(),
      awaitingSubagents: checkpoint.turnState.awaitingSubagents === true,
      childSessions: activeChildren,
      queueDrainActive: this.ports.isDraining(session.sessionId),
    }
    return {
      schemaVersion: 1,
      sessionId: session.sessionId,
      terminalTransitionId: fence.transitionId,
      terminalTurnEpoch: fence.turnEpoch,
      provider: lease.provider,
      providerSessionId: lease.providerSessionId,
      bindingVersion: lease.bindingVersion,
      observerGeneration: lease.observationGeneration,
      providerCursor: checkpoint.providerCursor ?? fence.providerCursor,
      lastLiveReceiptAt: checkpoint.lastLiveReceiptAt,
      lastTransitionId: checkpoint.lastTransitionId,
      lastActiveAt: d.lastActiveAt,
      lastInputAtMs: session.terminal.lastInputAtMs,
      lastOutputAtMs: session.terminal.lastOutputAtMs,
      lastResumedAtMs: session.terminal.lastResumedAtMs,
      inputCount: session.terminal.inputCount,
      outputCount: session.terminal.outputCount,
      activityCount: session.terminal.activityCount,
      queuedInputCount: reads.queuedInputCount,
      pendingMessages: addressedMessages,
      autoContinueActive: this.ports.autoContinueActive(session.sessionId),
      activeWork,
      resumable: d.resume !== undefined,
      machineId: d.machineId,
    }
  }

  /**
   * Whether gathered facts describe a session that may actually be parked.
   *
   * Every gate here names work that would be LOST or corrupted by killing the
   * process. A composer draft and a posted offer are durable rows that outlive
   * hibernation, so neither appears — see {@link TerminalCandidateFacts}.
   */
  consumable(facts: TerminalCandidateFacts): boolean {
    return this.consumableReason(facts) === null
  }

  /** The FIRST unmet consumability gate, for diagnostics. Null when consumable. */
  private consumableReason(facts: TerminalCandidateFacts): TerminalProofBlocker | null {
    if (!facts.resumable) return 'not_resumable'
    if (facts.queuedInputCount !== 0) return 'queued_input'
    if (facts.pendingMessages.length !== 0) return 'pending_messages'
    if (facts.autoContinueActive) return 'auto_continue_active'
    const active = facts.activeWork
    if (
      active.nativeSubagentCount !== 0 ||
      active.nativeSubagentIds.length !== 0 ||
      active.awaitingSubagents
    )
      return 'native_subagents'
    if (active.childSessions.length !== 0) return 'child_sessions'
    if (active.queueDrainActive) return 'queue_drain_active'
    return null
  }

  async hasValidProof(sessionId: SessionId): Promise<boolean> {
    return (await this.proofStatus(sessionId)).reason === 'ok'
  }

  /**
   * The one place that says WHY a session is not currently reapable. Callers
   * that only need the verdict use {@link hasValidProof}; the reaper and its
   * diagnostics use the reason, because "no proof" and "proof spent by a
   * previous hibernation" are different failures with different remedies.
   */
  async proofStatus(sessionId: SessionId): Promise<TerminalProofStatus> {
    const session = this.ports.session(sessionId)
    if (!session) return { reason: 'unknown_session' }
    if (session.status !== 'live') return { reason: 'not_running' }
    const lease = await this.ports.checkpoints.get(sessionId)
    if (!lease) return { reason: 'no_lease' }
    const fence = lease.checkpoint?.terminalFence
    if (!fence || fence.closing) return { reason: 'no_terminal_fence' }
    const facts = await this.facts(session, lease)
    if (!facts) return { reason: 'not_terminal' }
    const proof = await this.ports.checkpoints.getTerminalCandidate(sessionId)
    return this.judge(facts, proof)
  }

  /**
   * {@link proofStatus} and {@link proofMissing} for a set of sessions, with one
   * read per table for the whole set (POD-7036): the leases, the candidates,
   * the pending messages and the queue counts. The host sample asks this of
   * every idle candidate on a machine every few seconds, and asked one session
   * at a time it was the audit's `pendingForSessionProof` burst (finding 6).
   * Each answer is the one the single-session calls give for the same rows;
   * only the reads are shared. Like them it is a selection, not an
   * authorization: the hibernate it leads to re-derives the facts live and
   * compares them inside its write (`hibernateSession`).
   */
  async proofStatuses(
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, TerminalProofStatus & { missing: boolean }>> {
    const out = new Map<SessionId, TerminalProofStatus & { missing: boolean }>()
    const ids = [...new Set(sessionIds)]
    if (ids.length === 0) return out
    const [leases, candidates] = await Promise.all([
      this.ports.checkpoints.leasesOf(ids),
      this.ports.checkpoints.terminalCandidatesOf(ids),
    ])
    // The two reads `facts` makes, only for the sessions that reach it.
    const reaching = ids.filter((id) => {
      const session = this.ports.session(id)
      return session?.status === 'live' && terminalCheckpoint(leases.get(id)?.checkpoint)
    })
    const [pending, queued] =
      reaching.length === 0
        ? [new Map<SessionId, readonly ProofMessage[]>(), new Map<SessionId, number>()]
        : await Promise.all([
            this.ports.pendingForProofMany(reaching, new Date(this.ports.now()).toISOString()),
            this.ports.queuedInputCounts(reaching),
          ])
    for (const id of ids) {
      const lease = leases.get(id)
      const proof = candidates.get(id) ?? null
      const missing = lease?.checkpoint?.terminalFence == null || proof === null
      out.set(id, { ...this.statusFrom(id, lease, proof, pending, queued), missing })
    }
    return out
  }

  private statusFrom(
    sessionId: SessionId,
    lease: ObservationLeaseRecord | undefined,
    proof: TerminalCandidateRecord | null,
    pending: ReadonlyMap<SessionId, readonly ProofMessage[]>,
    queued: ReadonlyMap<SessionId, number>,
  ): TerminalProofStatus {
    const session = this.ports.session(sessionId)
    if (!session) return { reason: 'unknown_session' }
    if (session.status !== 'live') return { reason: 'not_running' }
    if (!lease) return { reason: 'no_lease' }
    const fence = lease.checkpoint?.terminalFence
    if (!fence || fence.closing) return { reason: 'no_terminal_fence' }
    const facts = this.factsFrom(session, lease, lease.checkpoint, session, {
      pending: pending.get(sessionId) ?? [],
      queuedInputCount: queued.get(sessionId) ?? 0,
    })
    if (!facts) return { reason: 'not_terminal' }
    return this.judge(facts, proof)
  }

  /** The verdict on gathered facts against the stored proof. */
  private judge(
    facts: TerminalCandidateFacts,
    proof: TerminalCandidateRecord | null,
  ): TerminalProofStatus {
    if (!proof) return { reason: 'proof_missing' }
    if (proof.consumedAt) return { reason: 'proof_consumed' }
    if (JSON.stringify(proof.facts) !== JSON.stringify(facts)) {
      // A stale generation is a REATTACHMENT artefact that the observer
      // handshake can repair on its own; any other divergence means the
      // session actually did something since the proof was taken.
      return {
        reason:
          proof.facts.observerGeneration !== facts.observerGeneration
            ? 'proof_stale_generation'
            : 'proof_facts_changed',
      }
    }
    if (!proof.confirmedAt) return { reason: 'proof_unconfirmed' }
    const blocker = this.consumableReason(facts)
    return blocker ? { reason: 'active_work', blocker } : { reason: 'ok' }
  }

  async proofMissing(sessionId: SessionId): Promise<boolean> {
    const lease = await this.ports.checkpoints.get(sessionId)
    return (
      lease?.checkpoint?.terminalFence == null ||
      (await this.ports.checkpoints.getTerminalCandidate(sessionId)) == null
    )
  }
}

/** A checkpoint at a terminal edge: a fence that is not closing, in a terminal phase. */
function terminalCheckpoint(
  checkpoint: ObservationLeaseRecord['checkpoint'] | undefined,
): checkpoint is NonNullable<ObservationLeaseRecord['checkpoint']> & {
  terminalFence: NonNullable<NonNullable<ObservationLeaseRecord['checkpoint']>['terminalFence']>
} {
  const fence = checkpoint?.terminalFence
  if (!checkpoint || !fence || fence.closing) return false
  return ['idle', 'errored', 'ended'].includes(checkpoint.turnState.phase)
}

/** Why a terminal proof is not currently usable. `ok` means it is. */
export type TerminalProofReason =
  | 'ok'
  | 'unknown_session'
  | 'not_running'
  | 'no_lease'
  | 'no_terminal_fence'
  | 'not_terminal'
  | 'proof_missing'
  | 'proof_consumed'
  | 'proof_stale_generation'
  | 'proof_facts_changed'
  | 'proof_unconfirmed'
  | 'active_work'

/** Which consumability gate is holding a terminal session open. */
export type TerminalProofBlocker =
  | 'not_resumable'
  | 'queued_input'
  | 'pending_messages'
  | 'auto_continue_active'
  | 'native_subagents'
  | 'child_sessions'
  | 'queue_drain_active'

export interface TerminalProofStatus {
  reason: TerminalProofReason
  /** Set only when `reason` is `active_work`. */
  blocker?: TerminalProofBlocker
}
