/**
 * THE API SERVICES OF A BACKGROUND WORKER'S WORKSPACES (POD-8471).
 *
 * A job that acts as a request of its workspace would (deliver mail: a queued row and its
 * `session.deliver`, a parked session's `session.run`, a spawn's launch record) gets that
 * workspace's api services (`ctx.services`). A server process hands its data composition's
 * (`workspace-composition.ts`); the background worker child has no data host, so it builds the
 * same set here with `composeApiServices`, on the ledger composition its job store already holds
 * (`recordWritingStores`). Database writes, machine commands and machine queries only: it holds
 * no session object, no terminal and no daemon link, and a machine query relays to the link
 * holder through the worker's pipe.
 *
 * Built on a workspace's first ask, kept by workspace id while the worker holds its store, and
 * dropped with it (`forget`). Jobs read memberships for sole-owner decisions but serve no
 * sign-ins, transcript lake reads or sign-in notices. A plugin's
 * `onWorkspace` hooks are opened on it, as a data composition opens them in any process.
 *
 * One per worker process: process-level state, listed in `process-state.ts`.
 */
import type { BlobStorage } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { ApiServiceParts, ApiServices } from './api-services'
import type { BackgroundWorkerWorkspaces } from './background-worker'
import { DataEvents } from './data-events'
import { workerMemberships } from './identity/server-identity'
import { composedLedgerOf } from './ledger-composition'
import type { LogIngestService } from './modules/logs/service'
import { workspaceLimitsOf } from './plan-limits'
import { openPluginHooks } from './plugin-workspace-hooks'
import type { PodiumPlugin } from './plugins'
import type { ServerCapabilities } from './server-mode'
import type { SessionStore } from './store'

const log = createLogger('server:worker-services')

/** One workspace's services, and what ends them when the worker drops the workspace. */
export interface WorkspaceServices {
  readonly services: ApiServices
  close(): void
}

/** How one workspace's services are built, over that workspace's job store. */
export type ComposeWorkspaceServices = (
  workspaceId: WorkspaceId,
  store: SessionStore,
) => Promise<WorkspaceServices>

export interface WorkerServices {
  /** `workspaceId`'s api services, built over `store` (that workspace's job store) once. */
  of(workspaceId: WorkspaceId, store: SessionStore): Promise<ApiServices>
  /** Drop `workspaceId`'s services: its job store left the worker. */
  forget(workspaceId: WorkspaceId): void
  /** How many workspaces have services kept. */
  readonly size: number
  /** Drop every workspace's services. */
  close(): Promise<void>
}

/** The worker's services, kept by workspace id, built with `compose`. */
export function createWorkerServices(compose: ComposeWorkspaceServices): WorkerServices {
  const kept = new Map<WorkspaceId, Promise<WorkspaceServices>>()
  const end = (entry: Promise<WorkspaceServices>): Promise<void> =>
    entry.then(
      (built) => built.close(),
      () => undefined,
    )
  return {
    async of(workspaceId, store) {
      let entry = kept.get(workspaceId)
      if (entry === undefined) {
        const building = compose(workspaceId, store)
        entry = building
        kept.set(workspaceId, building)
        // A failed build is no answer: the next ask builds again.
        building.catch((err: unknown) => {
          if (kept.get(workspaceId) === building) kept.delete(workspaceId)
          log.warn("a workspace's api services could not be built", { workspaceId, err })
        })
      }
      return (await entry).services
    },
    forget(workspaceId) {
      const entry = kept.get(workspaceId)
      if (entry === undefined) return
      kept.delete(workspaceId)
      void end(entry)
    },
    get size() {
      return kept.size
    },
    async close() {
      const entries = [...kept.values()]
      kept.clear()
      await Promise.all(entries.map(end))
    },
  }
}

/**
 * Build a workspace's api services as the data composition builds them (`composeData`), on the
 * ledger composition of its job store, with the worker's process parts.
 */
export function composeWorkerServices(parts: {
  readonly files: BlobStorage
  readonly workspaces?: BackgroundWorkerWorkspaces
  readonly capabilities: ServerCapabilities
  readonly machineQueryPipe: ApiServiceParts['machineQueryPipe']
  /** The process's client log ingestion: one per process, opened on first use. */
  readonly logIngest: () => LogIngestService
  readonly plugins?: readonly PodiumPlugin[]
  readonly now?: () => number
}): ComposeWorkspaceServices {
  const now = parts.now ?? Date.now
  return async (workspaceId, store) => {
    const ledger = composedLedgerOf(store)
    if (!ledger) throw new Error(`workspace ${workspaceId} has no ledger composition here`)
    // Loaded with the first ask: a worker whose jobs ask none never loads the api layer.
    const [{ composeApiServices }, { workspaceFeedPosition }] = await Promise.all([
      import('./api-services'),
      import('./workspace-composition'),
    ])
    const events = new DataEvents()
    store.users.setMemberships(workerMemberships(store, parts.workspaces?.identity(workspaceId)))
    const services = await composeApiServices({
      store,
      ledger,
      serving: workspaceFeedPosition(store, ledger.ledger.authority, now),
      now,
      servesHub: false,
      events,
      files: parts.files.forWorkspace(workspaceId),
      capabilities: parts.capabilities,
      workspaceLimits: workspaceLimitsOf(parts.plugins, workspaceId),
      logIngest: parts.logIngest(),
      ...(parts.machineQueryPipe ? { machineQueryPipe: parts.machineQueryPipe } : {}),
      hostMachine: store.hostMachine,
      installationId: async () => (await store.secrets.installationIdentity()).installationId,
    })
    let endPlugins: () => void
    try {
      endPlugins = openPluginHooks(parts.plugins, workspaceId, (plugin) =>
        plugin.onWorkspace?.({ id: workspaceId, services, events }),
      )
    } catch (error) {
      events.close()
      throw error
    }
    return {
      services,
      close: () => {
        endPlugins()
        events.close()
      },
    }
  }
}
