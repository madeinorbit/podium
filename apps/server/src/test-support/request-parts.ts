/**
 * THE REQUEST'S PARTS OF A TEST'S REGISTRY (POD-8190). A request context holds no registry: the
 * edge binds the request to a data composition (`Context.workspace`), and a machine query goes
 * to the process that holds the machine (`Context.machineQueries`). A test that built a registry
 * hands its request the data the registry was composed on, and asks machines through the
 * registry's own service, as the link holder answers them.
 */
import type { SessionRegistry } from '../live/relay'
import type { Context } from '../trpc'

export function requestPartsOf(
  registry: SessionRegistry,
): Pick<Context, 'workspace' | 'machineQueries'> {
  return {
    workspace: {
      id: registry.workspaceId,
      store: registry.sessionStore,
      services: registry.services,
      capabilities: registry.capabilities,
      ...(registry.memberCredentials ? { credentials: registry.memberCredentials } : {}),
    },
    machineQueries: () => registry.live.machineQueries,
  }
}

/**
 * The self-hosted update rollout of a test's registry (`Context.updateRollout`), as the self-hosted
 * process's start hands it to its requests (`installation.ts`).
 */
export function selfHostedRolloutOf(registry: SessionRegistry): Pick<Context, 'updateRollout'> {
  return {
    updateRollout: {
      updates: registry.live.updates,
      operations: registry.live.operations,
      machines: registry.live.machines,
    },
  }
}
