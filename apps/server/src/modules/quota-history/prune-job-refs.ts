import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'

/** Windows that reset longer ago than this are dropped. */
export const QUOTA_HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

/** One row per workspace with history; opening a window schedules its expiry. */
export const QUOTA_HISTORY_PRUNE_JOB: JobKindRef<undefined> = Object.freeze({
  kind: 'quota-history.prune',
  lane: 'worker',
  payload: NO_PAYLOAD,
})
