/**
 * THE DAEMON'S HALF OF AN OBSERVATION, FOR SERVER TESTS (POD-7682, POD-7757). A daemon runs the
 * acceptance check itself and tells the server only the result: the agent state the session's
 * driver folded (`sessionAgentState`) and, when the lease's identity changed, the identity
 * (`sessionObserverIdentity`). The server keeps no copy of the checkpoint. A server test that
 * used to route an `agentObservation` routes what the daemon would send for it instead, in the
 * daemon's order.
 */
import { acceptAgentObservation } from '@podium/harness/metadata'
import type { MachineId, SessionId } from '@podium/model'
import type { AgentObservation, SessionObservationCheckpointV1 } from '@podium/protocol'
import type { MachineReportKindName } from '@podium/protocol/daemon'

/** Hands the server one machine report, as the daemon would (POD-7725). */
type Report = (machineId: MachineId, kind: MachineReportKindName, body: unknown) => Promise<unknown>

export interface DaemonObserver {
  /**
   * Accept `observation` as the daemon would, against the checkpoint this observer accepted
   * last, and route its reports. A rejected observation sends nothing. Returns the verdict.
   */
  observe(observation: AgentObservation): Promise<ReturnType<typeof acceptAgentObservation>>
  /** The checkpoint accepted last, or `null`. */
  checkpoint(): SessionObservationCheckpointV1 | null
  /** Start a new observer generation (a reattach), keeping the checkpoint. */
  advance(generation: number, bindingVersion?: number, providerSessionId?: string | null): void
}

export function daemonObserver(
  report: Report,
  machineId: MachineId,
  lease: {
    sessionId: SessionId
    provider: AgentObservation['provider']
    providerSessionId: string | null
    bindingVersion: number
    observerGeneration: number
    checkpoint?: SessionObservationCheckpointV1 | null
  },
): DaemonObserver {
  let checkpoint = lease.checkpoint ?? null
  let current = { ...lease }
  /** The identity reported last: the daemon reports it again only when it changes. */
  let reported: string | undefined
  return {
    async observe(observation) {
      const outcome = acceptAgentObservation(
        checkpoint,
        {
          provider: current.provider,
          providerSessionId: current.providerSessionId,
          bindingVersion: current.bindingVersion,
          observationGeneration: current.observerGeneration,
        },
        observation,
        observation.receivedAt,
      )
      if (outcome.kind === 'rejected') return outcome
      checkpoint = outcome.checkpoint
      // The driver folds the observation first; its state report leaves before the identity's.
      await report(machineId, 'sessionAgentState', {
        sessionId: lease.sessionId,
        state: observation.state,
        // As the daemon's owner marks a value folded from a bootstrap.
        ...(observation.provenance === 'bootstrap' ? { replayed: true } : {}),
      })
      const identity = {
        sessionId: lease.sessionId,
        provider: current.provider,
        providerSessionId: current.providerSessionId ?? outcome.checkpoint.providerSessionId,
        bindingVersion: current.bindingVersion,
        observerGeneration: current.observerGeneration,
      }
      const key = JSON.stringify(identity)
      if (key !== reported) {
        reported = key
        await report(machineId, 'sessionObserverIdentity', identity)
      }
      return outcome
    },
    checkpoint: () => checkpoint,
    advance(generation, bindingVersion = current.bindingVersion, providerSessionId) {
      current = {
        ...current,
        observerGeneration: generation,
        bindingVersion,
        ...(providerSessionId !== undefined ? { providerSessionId } : {}),
      }
    },
  }
}
