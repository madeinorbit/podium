import { createLogger } from '@podium/logger'
import { ServiceAssignment } from '@podium/runtime/lifecycle-channel'
import { SUPERVISOR_SERVICE_ASSIGNMENT_ENV } from '@podium/runtime/machine-supervisor'
import { requestParentTopology, signalParentTopology } from '@podium/runtime/parent-control'

const log = createLogger('daemon:transfer-lifecycle')

export interface TargetLifecycleDeps {
  requestTopology?: typeof requestParentTopology
}

export interface TargetRetirementDeps extends TargetLifecycleDeps {
  signalTopology?: typeof signalParentTopology
  /** Injected by tests; production uses a short response-flush delay. */
  schedule?: (callback: () => void | Promise<void>, delayMs: number) => void
  flushDelayMs?: number
  /** Whether this machine runs agents; production reads what its supervisor told this daemon. */
  agentExecution?: () => boolean
}

/** What the supervisor told this daemon at spawn; unreadable means it runs agents, as a daemon does. */
function assignedAgentExecution(): boolean {
  const raw = process.env[SUPERVISOR_SERVICE_ASSIGNMENT_ENV]
  if (!raw) return true
  try {
    const parsed = ServiceAssignment.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data.agentExecution : true
  } catch {
    return true
  }
}

/**
 * Start and prove the new server role without relinquishing the target daemon process. The caller
 * still needs this daemon to send the promotion result and to answer an idempotent retry if that
 * result is lost.
 */
export async function restartAsServer(
  _input: { transferId: string },
  deps: TargetLifecycleDeps = {},
): Promise<void> {
  const reconcile = deps.requestTopology ?? requestParentTopology
  await reconcile({ children: ['server', 'daemon'], health: 'server' })
  // Deliberately retain this daemon after local serving proof. A timer cannot prove that the
  // promote reply reached the source; retaining the control channel makes a lost reply retryable.
  // Promotion disarms managed resurrection, and an explicit post-ack seam retires this process.
}

/**
 * Context callback for the promoted-proof acknowledgement handler. Only that explicit ack may
 * schedule daemon retirement. The short delay is not a delivery guess: acknowledgement already
 * happened, and the delay exists solely to let its response bytes leave this process before the
 * detached retirement worker stops it.
 *
 * Retiring THIS daemon (the one the move ran through, still on the source's authority) is not
 * retiring agent execution: a machine that runs agents gets a fresh daemon on its own, new
 * server, so it comes back online without a restart.
 */
export function retireTargetDaemonAfterAcknowledgement(deps: TargetRetirementDeps = {}): void {
  const signal = deps.signalTopology ?? signalParentTopology
  const schedule = deps.schedule ?? ((callback, delayMs) => void setTimeout(callback, delayMs))
  schedule(async () => {
    const posted = await signal(
      (deps.agentExecution ?? assignedAgentExecution)()
        ? { children: ['server', 'daemon'], restartDaemon: true, health: 'none' }
        : { children: ['server'], health: 'none' },
    )
    if (!posted.ok) log.error('target daemon remains live', { reason: posted.reason })
  }, deps.flushDelayMs ?? 50)
}
