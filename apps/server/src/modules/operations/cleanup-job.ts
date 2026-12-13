/** The restart-safe cancellation retry. Live `onCancel` runs only in the machine child. */
import { isTerminalOperationState } from '@podium/protocol'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { cleanupCanceledServerMove } from '../server-transfer/cleanup'
import { cleanupCanceledUpdate } from '../updates/cleanup'
import { type DurableCleanupResult, OPERATIONS_CLEANUP } from './cleanup'
import { isCleanupPending } from './store'

/** Declare the kind with `registry`; tests pass their own. */
export function defineOperationCleanupJob(registry: JobKinds = jobKinds) {
  return registry.define({
    ...OPERATIONS_CLEANUP,
    maxItems: 1,
    run: async (ctx) => {
      const { store } = ctx
      if (store === undefined) throw new Error(`${ctx.kind} needs its workspace's store`)
      if (!ctx.database.capabilities.serverUpdates) {
        throw new Error(`${ctx.kind} is only available on a self-hosted server`)
      }
      const row = (await store.operations.pendingCleanup())[0]
      if (!row?.operation) return 'done'
      const cleanup: DurableCleanupResult =
        row.kind === 'update'
          ? cleanupCanceledUpdate(row.operation)
          : row.kind === 'server-move'
            ? await cleanupCanceledServerMove(row.operation)
            : {
                status: 'needs-attention',
                pending: [{ what: `Inspect cancellation cleanup for operation kind ${row.kind}.` }],
              }
      return await ctx.commit(
        async () => {
          // Read under the write lease: the live cancel or another writer may have finished.
          const current = await store.operations.get(row.id)
          if (
            current?.operation &&
            isTerminalOperationState(current.state) &&
            isCleanupPending(current.operation)
          ) {
            await store.operations.update({
              ...current.operation,
              exclusionGroup: current.exclusionGroup,
              createdAt: current.createdAt,
              updatedAt: Date.now(),
              details: { ...current.operation.details, cleanup },
            })
          }
          return (await store.operations.pendingCleanup()).length > 0
        },
        (left) => (left ? 'more' : 'done'),
      )
    },
  })
}

export const OPERATION_CLEANUP_JOB = defineOperationCleanupJob()
