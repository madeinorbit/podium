/**
 * THE SOCKET WORKSPACE BINDING FOR TESTS (POD-7558). `attachWebSockets` requires
 * `bindWorkspace`: every upgrade is bound to one workspace, and a daemon's
 * relayed commands are stamped with it. These are the two bindings a test
 * means.
 */

import type { WorkspaceId } from '@podium/model'
import { WorkspaceSockets } from '../gateway/workspace-sockets'
import type { SocketHosts, WsWorkspaceBinding } from '../live/gateway/ws-server'
import type { LiveComposition } from '../live/live-composition'
import type { DataComposition } from '../workspace-composition'
import { HostRefusal, type WorkspaceHold } from '../workspace-host'

/** Every upgrade bound to the registry's own workspace, as the edge binds it. */
export const bindToRegistry =
  (registry: { readonly sessionStore: { readonly workspaceId: WorkspaceId } }) =>
  async (): Promise<WsWorkspaceBinding> => ({ workspaceId: registry.sessionStore.workspaceId })

/** For a handler that is never asked to upgrade (timers, frame parsing). */
export const noUpgradeExpected = async (): Promise<WsWorkspaceBinding> => {
  throw new Error('this test does not upgrade a socket')
}

/**
 * ONE REGISTRY AS THE PROCESS'S TWO HOSTS (POD-8102), for a socket test built on a registry of
 * its own: the registry's workspace is the only one they serve, held for the test's whole life.
 * A hold of another workspace is refused `workspace_not_served`, as the hosts refuse one that
 * does not exist. `now` is the sockets' clock: give the one the socket plane is given, so a
 * check's due time and the time it was stamped are read on the same clock.
 */
export function registryHosts(
  registry: { readonly sessionStore: { readonly workspaceId: WorkspaceId } },
  now?: () => number,
): SocketHosts {
  const id = registry.sessionStore.workspaceId
  const data = { id, store: registry.sessionStore } as unknown as DataComposition
  const live = {
    id,
    data,
    registry,
    sockets: new WorkspaceSockets(now),
  } as unknown as LiveComposition
  const hold =
    <C>(workspace: C) =>
    async (asked: WorkspaceId): Promise<WorkspaceHold<C>> => {
      if (asked !== id) throw new HostRefusal('workspace_not_served', asked)
      return { workspace, release: () => {} }
    }
  return {
    data: { acquire: hold(data) },
    live: {
      acquire: hold(live),
      loaded: (asked) => (asked === id ? live : undefined),
      loadedIds: () => [id],
      permanent: () => false,
    },
  }
}
