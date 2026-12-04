import type { SessionStore } from '../../store'
import { type JobKind, type JobKinds, type JobOutcome, jobKinds } from '../jobs/kinds'
import { QUOTA_HISTORY_PRUNE_JOB, QUOTA_HISTORY_RETENTION_MS } from './prune-job-refs'

export const QUOTA_HISTORY_PRUNE_BATCH = 500

/** One bounded batch, inside the transaction that finishes the background job. */
export async function pruneQuotaWindows(
  store: SessionStore,
  maxItems: number,
  now: number,
): Promise<JobOutcome> {
  const removed = await store.quotaHistory.prune(now - QUOTA_HISTORY_RETENTION_MS, maxItems)
  if (removed >= maxItems) return 'more'
  const oldest = await store.quotaHistory.oldestReset()
  return oldest === undefined ? 'done' : { again: { at: oldest + QUOTA_HISTORY_RETENTION_MS } }
}

export function defineQuotaHistoryPruneJob(
  registry: JobKinds,
  now: () => number = Date.now,
): JobKind<undefined> {
  return registry.define({
    ...QUOTA_HISTORY_PRUNE_JOB,
    maxItems: QUOTA_HISTORY_PRUNE_BATCH,
    run: async (ctx) => {
      const store = ctx.store
      if (!store) throw new Error(`${ctx.kind} is a workspace's job`)
      return await ctx.commit(
        () => pruneQuotaWindows(store, ctx.maxItems, now()),
        (outcome) => outcome,
      )
    },
  })
}

export const quotaHistoryPruneJob = defineQuotaHistoryPruneJob(jobKinds)
