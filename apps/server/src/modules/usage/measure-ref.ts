import { isBlobKey } from '@podium/blob-store'
import { z } from 'zod'
import type { JobKindRef } from '../jobs/kinds'

/** A committed page boundary; the upload baseline belongs to this entire listing. */
export const UsageMeasureState = z
  .object({
    after: z.string().refine((value): boolean => isBlobKey(value)),
    blobBytes: z.number().int().nonnegative().safe(),
    acceptedAtStart: z.number().int().nonnegative().safe(),
    // LEGACY(remove-after: 2027-03): accept checkpoints from before the release counter; removing this requires their restart path to retire too.
    releasedAtStart: z.number().int().nonnegative().safe().optional(),
  })
  .optional()
export type UsageMeasureState = z.infer<typeof UsageMeasureState>

export const USAGE_MEASURE_JOB: JobKindRef<UsageMeasureState> = {
  kind: 'usage.measure',
  lane: 'worker',
  payload: UsageMeasureState,
}

/** Old snapshots and consumed receipts are reclaimed in bounded database-only batches. */
export const USAGE_PRUNE_JOB: JobKindRef<undefined> = {
  kind: 'usage.prune',
  lane: 'worker',
  payload: z.undefined(),
}
