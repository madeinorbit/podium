/**
 * A JOB'S MACHINE QUERIES (POD-8030, POD-8103): the service a job asks a machine through. In a
 * process that has the job's workspace live, its live composition's service, which holds this
 * process's daemon links; otherwise one that holds none and relays every query to the link
 * holder, made once per workspace over that workspace's own store and kept by workspace id.
 *
 * One per job-running process (`server.ts`, `background-worker.ts`): process-level state, listed
 * in `process-state.ts`. Keyed by the workspace id the job runs in, so a job of B never asks
 * through a service built on A's store; `forget` drops a workspace's service when its data
 * composition leaves the process.
 */
import type { WorkspaceId } from '@podium/model'
import type { SessionStore } from '../../store'
import type { MachineQueryService } from './service'

export interface JobMachineQueries {
  /** The service a job of `workspaceId`, running on `store` (that workspace's), asks through. */
  of(workspaceId: WorkspaceId, store: SessionStore): MachineQueryService
  /** Drop the kept service of `workspaceId`. */
  forget(workspaceId: WorkspaceId): void
  /** How many workspaces have a kept service (the 300-cycle test reads it). */
  readonly size: number
}

export function createJobMachineQueries(options: {
  /** The live composition's service, when the workspace is live in this process. */
  readonly live?: (workspaceId: WorkspaceId) => MachineQueryService | undefined
  /** A service with no links over one workspace's store. */
  readonly withoutLinks: (store: SessionStore) => MachineQueryService
}): JobMachineQueries {
  const services = new Map<WorkspaceId, MachineQueryService>()
  return {
    of(workspaceId, store) {
      const live = options.live?.(workspaceId)
      if (live) return live
      let service = services.get(workspaceId)
      if (service === undefined) {
        service = options.withoutLinks(store)
        services.set(workspaceId, service)
      }
      return service
    },
    forget(workspaceId) {
      services.delete(workspaceId)
    },
    get size() {
      return services.size
    },
  }
}
