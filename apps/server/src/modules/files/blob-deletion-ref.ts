import { z } from 'zod'
import type { JobKindRef } from '../jobs/kinds'

export const BLOB_DELETE_PAYLOAD = z
  .object({
    key: z.string().max(1024),
    isPrefix: z.boolean(),
    requestedAt: z.number(),
    after: z.string().max(1024),
  })
  .optional()

export type BlobDeleteCursor = z.infer<typeof BLOB_DELETE_PAYLOAD>
export const BLOB_DELETE_DUE: JobKindRef<BlobDeleteCursor> = {
  kind: 'blob.delete-due',
  lane: 'worker',
  payload: BLOB_DELETE_PAYLOAD,
}
