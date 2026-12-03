/**
 * THE OBSERVER IDENTITY (POD-1396; POD-7757).
 *
 * The server hands each observed session's process an observer identity before its control
 * message is sent: the lease row of `session_observation_checkpoints` (provider, provider session
 * id, binding version, observation generation). It says which provider conversation and which
 * process generation the server accepts messages for: the exit fence, a provider rebound, the
 * runtime binding and context checks and the snapshot after a bind read it.
 *
 * This module only fences: it allocates the next generation in the database, there is no
 * in-memory copy [POD-6159]. Whether an agent may be parked is the daemon's decision (POD-7681);
 * the server keeps no proof of it and no copy of the daemon's checkpoint (POD-7757). The
 * provider session id the daemon learns after the start arrives as its `sessionObserverIdentity`
 * report.
 */

import type { SessionId } from '@podium/model'
import { harnessObservationProvider } from '../../harness-manifest'
import type { ObservationCheckpointsRepository } from '../../store/observation-checkpoints'
import type { ObservationLeaseRecord } from '../../store/types'
import type { Session } from './session'

/**
 * Only the lease operations this module needs, so it cannot reach the rest of the store through
 * a passed-in handle. DERIVED from the repository with `Pick`, so the seam keeps its signatures.
 */
export type ObserverIdentityCheckpoints = Pick<
  ObservationCheckpointsRepository,
  'advanceGeneration' | 'advanceGenerations'
>

export interface ObserverIdentityPorts {
  checkpoints: ObserverIdentityCheckpoints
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
}
