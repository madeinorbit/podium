import { isBlobKey } from '@podium/blob-store'
import { z } from 'zod'
import type { JobKindRef } from '../jobs/kinds'

/**
 * Where a started pass goes on; absent when the next run may start one. A cursor the build
 * before POD-9213 saved is read as its `after`; that build refuses this shape, which it would
 * otherwise finish as a listing of the remaining files only.
 */
export const UsageMeasureState = z
  .object({
    /** The last key of the page before; absent on the first page. */
    after: z
      .string()
      .refine((value): boolean => isBlobKey(value))
      .optional(),
    /** How often this page was listed again. */
    repeats: z.number().int().nonnegative().optional(),
  })
  .optional()
export type UsageMeasureState = z.infer<typeof UsageMeasureState>

export const USAGE_MEASURE_JOB: JobKindRef<UsageMeasureState> = {
  kind: 'usage.measure',
  lane: 'worker',
  payload: UsageMeasureState,
}

/** The previous build's old generations are reclaimed in bounded database-only batches. */
export const USAGE_PRUNE_JOB: JobKindRef<undefined> = {
  kind: 'usage.prune',
  lane: 'worker',
  payload: z.undefined(),
}
