/**
 * WHAT A PROCESS WITHOUT THE `machine` ROLE ANSWERS (POD-8102, POD-8187).
 *
 * A request bound to a workspace that needs that workspace's live part (its registry, a
 * resident session, a daemon link) throws {@link MachineRoleRequired}: through the live bridge
 * (`live/live-bridge.ts`) or through an OPEN port of an api service (`api-ports.ts`). The HTTP
 * app and the tRPC refusal middleware answer it `503 machine_role_required`.
 *
 * It lives outside `live/` because the api services throw it: nothing they reach may reach
 * `live/` (`scripts/api-boundary.ts`). Every throw is counted here, caught or not, so a throw
 * inside a fire-and-forget callback whose error is swallowed is still seen (design POD-8105,
 * 3.3 item 5); the live census (`live/live-census.ts`) reports the count.
 */
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'

const log = createLogger('server:machine-role-required')

/** How many {@link MachineRoleRequired} this process has thrown since it started. */
let thrown = 0

/** This process cannot answer from live state: it has no `machine` role, or the workspace is not live here. */
export class MachineRoleRequired extends Error {
  override readonly name = 'MachineRoleRequired'
  readonly code = 'machine_role_required'
  readonly status = 503
  /**
   * @param port The api service port that was called, as `service.port` (`api-ports.ts`);
   *   absent for a reach through the live bridge.
   */
  constructor(
    readonly workspaceId: WorkspaceId,
    readonly port?: string,
  ) {
    super(
      port === undefined
        ? `machine_role_required: workspace ${workspaceId} is not live in this process`
        : `machine_role_required: ${port} needs the machine process of workspace ${workspaceId}`,
    )
    thrown += 1
    // The port's name in the log: which open port a request met (POD-8187 acceptance 3).
    if (port !== undefined) log.info('an open port was called', { port, workspaceId })
  }
}

/** How many {@link MachineRoleRequired} this process has thrown since it started. */
export function machineRoleRequiredThrown(): number {
  return thrown
}
