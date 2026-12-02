/**
 * THE DAEMON'S HALF OF AN OBSERVATION, FOR SERVER TESTS (POD-7682). Since POD-7682 a daemon runs
 * the acceptance check itself and tells the server only the result: the agent state the
 * session's driver folded (`sessionAgentState`) and, for the server's terminal proof, the
 * checkpoint it accepted (`sessionObservationCheckpoint`). A server test that used to route an
 * `agentObservation` routes what the daemon would send for it instead, in the daemon's order.
 */
import { acceptAgentObservation } from '@podium/harness/metadata'
import type { MachineId, SessionId } from '@podium/model'
import type { AgentObservation, SessionObservationCheckpointV1 } from '@podium/protocol'

type Route = (machineId: MachineId, message: never) => Promise<unknown>

export interface DaemonObserver {
  /**
   * Accept `observation` as the daemon would, against the checkpoint this observer accepted
   * last, and route its reports. A rejected observation sends nothing. Returns the verdict.
   */
  observe(observation: AgentObservation): Promise<ReturnType<typeof acceptAgentObservation>>
  /** The checkpoint accepted last, or `null`. */
  checkpoint(): SessionObservationCheckpointV1 | null
  /**
   * A replacement observer replayed the stored checkpoint exactly under its own generation: the
   * check refuses it as a duplicate, and the daemon reports the checkpoint again as
   * `checkpoint_replayed`, which renews the server's terminal candidate.
   */
  replayCheckpoint(): Promise<void>
  /** Start a new observer generation (a reattach), keeping the checkpoint. */
  advance(generation: number, bindingVersion?: number, providerSessionId?: string | null): void
}

export function daemonObserver(
  route: Route,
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
  let delivery = 0
  const next = (kind: string) => `${kind}-${lease.sessionId}-${++delivery}`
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
      if (outcome.kind === 'rejected') {
        // As the daemon does: a bootstrap that replays the fenced checkpoint exactly is refused
        // as a duplicate but proves the fence survived, so it is reported as replayed.
        const held = checkpoint
        if (
          held?.terminalFence &&
          observation.provenance === 'bootstrap' &&
          observation.transitionId === held.lastTransitionId &&
          JSON.stringify(observation.providerCursor) === JSON.stringify(held.providerCursor) &&
          JSON.stringify(observation.state) === JSON.stringify(held.turnState)
        ) {
          await route(machineId, {
            type: 'sessionObservationCheckpoint',
            deliveryId: next('checkpoint'),
            sessionId: lease.sessionId,
            provider: current.provider,
            providerSessionId: current.providerSessionId ?? held.providerSessionId,
            bindingVersion: current.bindingVersion,
            observerGeneration: current.observerGeneration,
            checkpoint: held,
            outcome: 'checkpoint_replayed',
          } as never)
        }
        return outcome
      }
      checkpoint = outcome.checkpoint
      // The driver folds the observation first; its state report leaves before the checkpoint's.
      await route(machineId, {
        type: 'sessionAgentState',
        deliveryId: next('state'),
        sessionId: lease.sessionId,
        state: observation.state,
        // As the daemon's owner marks a value folded from a bootstrap.
        ...(observation.provenance === 'bootstrap' ? { replayed: true } : {}),
      } as never)
      await route(machineId, {
        type: 'sessionObservationCheckpoint',
        deliveryId: next('checkpoint'),
        sessionId: lease.sessionId,
        provider: current.provider,
        providerSessionId: current.providerSessionId ?? outcome.checkpoint.providerSessionId,
        bindingVersion: current.bindingVersion,
        observerGeneration: current.observerGeneration,
        checkpoint: outcome.checkpoint,
        outcome: outcome.kind,
      } as never)
      return outcome
    },
    async replayCheckpoint() {
      if (!checkpoint) throw new Error('no checkpoint to replay')
      await route(machineId, {
        type: 'sessionObservationCheckpoint',
        deliveryId: next('checkpoint'),
        sessionId: lease.sessionId,
        provider: current.provider,
        providerSessionId: current.providerSessionId ?? checkpoint.providerSessionId,
        bindingVersion: current.bindingVersion,
        observerGeneration: current.observerGeneration,
        checkpoint,
        outcome: 'checkpoint_replayed',
      } as never)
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
