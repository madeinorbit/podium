/**
 * THE BACKGROUND WORKER'S JOB STORES OVER A TEST'S OWN STORES (POD-8296): each composed as the
 * worker composes it (`recordWritingStores`: the change capture attached, the ledger composed),
 * and never released from the database: the test goes on using its store objects and closes
 * them itself. A run's hold drops its job store at once when it ends.
 */
import type { WorkspaceId } from '@podium/model'
import { type LedgerCompositionOptions, recordWritingStores } from '../ledger-composition'
import { heldJobStores, type JobStoreHold } from '../modules/jobs/runner'
import type { SessionStore, StoreDatabase } from '../store'

export interface TestRecordWritingStores {
  /** `workspaceId`'s store, composed and held until {@link close}. */
  store(workspaceId: WorkspaceId): Promise<SessionStore>
  /** A job runner's `workspaceStore`: each run holds its workspace's store for its time. */
  readonly workspaceStore: (workspaceId: WorkspaceId) => Promise<JobStoreHold>
  /** Raise every composition's access-move mark; the stores stay open. */
  close(): Promise<void>
  /** The host of the job stores: what it has loaded. */
  readonly host: ReturnType<typeof recordWritingStores>
}

export function testRecordWritingStores(
  database: Pick<StoreDatabase, 'workspace'>,
  options: LedgerCompositionOptions = { now: Date.now, effectExecutors: { get: () => undefined } },
): TestRecordWritingStores {
  const host = recordWritingStores(
    {
      workspace: async (id) => await database.workspace(id),
      releaseWorkspace: async () => undefined,
    },
    options,
    { idleDropMs: 0 },
  )
  return {
    store: async (workspaceId) => (await host.acquire(workspaceId, 'permanent')).workspace.store,
    workspaceStore: heldJobStores(host),
    close: async () => await host.close(),
    host,
  }
}
