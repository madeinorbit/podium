import '../checkouts/query'
import '../files/asset-query'
import '../inference/codex-query'
/**
 * THE MACHINE QUERY SERVICE OF A PROCESS THAT HOLDS NO DAEMON LINK (POD-8030; design POD-8009
 * section 6): the background worker, and a worker's job of a workspace this process did not
 * load. Every `ask` takes the relay: the machine's row of `machine_links` names the link holder,
 * and the query is passed to it over the pipe. The job's reading, logic and writing stay here;
 * only the question to the machine leaves the process. Jobs ask as server code, so no member is
 * checked here (a member's ask is `forbidden`).
 */
import type { SessionStore } from '../../store'
import type { LinkHolderPipe, RelayHandler } from './pipe'
import { MachineQueryService } from './service'

export function machineQueriesWithoutLinks(
  store: SessionStore,
  relay:
    | {
        readonly holder: string
        readonly pipe: Pick<LinkHolderPipe, 'call' | 'privateTo'>
        /** This process's own link-holder answer, with the `machine` role (POD-8190). */
        readonly here?: RelayHandler | undefined
      }
    | undefined,
): MachineQueryService {
  return new MachineQueryService({
    link: () => undefined,
    linkSupports: () => false,
    send: () => false,
    links: store.machineLinks,
    // A kind's preparation fills its server-owned fields from this store, here as anywhere.
    store,
    relay:
      relay === undefined
        ? undefined
        : {
            holder: relay.holder,
            workspaceId: store.workspaceId,
            pipe: relay.pipe,
            ...(relay.here === undefined ? {} : { here: relay.here }),
          },
    secretLinkUnsafe: async () => 'This server process holds no link to the machine.',
  })
}
