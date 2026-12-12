/**
 * THE `operations.cleanup` JOB (POD-8127): see `cleanup.ts` for when it is scheduled and why
 * it is not recurring.
 *
 * SAFE TO REPEAT: `retryPendingCleanup` re-runs each kind's idempotent `onCancel` for the rows
 * still pending and writes their new cleanup status; a row already complete is not touched.
 */
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { OPERATION_CLEANUP_RETRY_MS, OPERATIONS_CLEANUP } from './cleanup'

/** Declare the kind with `registry`; tests pass their own. */
export function defineOperationCleanupJob(registry: JobKinds = jobKinds) {
  return registry.define({
    ...OPERATIONS_CLEANUP,
    maxItems: 1,
    // One `onCancel` may take its whole cancel deadline (60 s) per pending row.
    holdMs: 5 * 60_000,
    // The engine and the kinds' `onCancel` live in the machine process (POD-7710 decides
    // where the machine's services go).
    needsMachineLink: { removedBy: 'POD-7710' },
    run: async (ctx) => {
      const { store, machine } = ctx
      if (store === undefined || machine === undefined) {
        throw new Error(`${ctx.kind} needs its workspace's composition`)
      }
      await machine.live.operations.engine.retryPendingCleanup()
      const pending = await store.operations.pendingCleanup()
      return pending.length > 0 ? { again: { delayMs: OPERATION_CLEANUP_RETRY_MS } } : 'done'
    },
  })
}

export const OPERATION_CLEANUP_JOB = defineOperationCleanupJob()
