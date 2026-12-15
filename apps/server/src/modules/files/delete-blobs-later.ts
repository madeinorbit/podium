import { type BlobStore, blobKey } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import type { SessionStore } from '../../store'
import { scheduleJob } from '../jobs/schedule'
import { blobDeleteDelayDays } from './blob-delete-delay'
import { BLOB_DELETE_DUE } from './blob-deletion-ref'
import {
  type BlobDeletions,
  type BlobDeletionTargets,
  deleteAfterCommit,
} from './immediate-blob-deletions'
import { fileJobStorage } from './job-storage'

/**
 * Enqueue in the same workspace transaction that removes the reference. Zero retention
 * keeps self-hosted's immediate after-commit behavior; neither path calls storage in a write.
 */
export async function deleteBlobsLater(
  tx: SessionStore,
  workspaceId: WorkspaceId,
  targets: BlobDeletionTargets,
  options: { delayDays?: number; now?: () => number; files?: BlobStore } = {},
): Promise<void> {
  if (workspaceId !== tx.workspaceId) throw new Error('blob deletion requires its own workspace')
  const rows =
    'prefix' in targets
      ? [{ key: blobKey(targets.prefix), isPrefix: true }]
      : targets.map((key) => ({ key: blobKey(key), isPrefix: false }))
  if (rows.length === 0) return
  const delayDays = options.delayDays ?? blobDeleteDelayDays()
  if (delayDays === 0) {
    await deleteAfterCommit(
      () => options.files ?? fileJobStorage(tx.database).files.forWorkspace(workspaceId),
      targets,
    )
    return
  }
  await tx.transact(async () => {
    const requestedAt = (options.now ?? Date.now)(),
      dueAt = requestedAt + delayDays * 86_400_000
    await tx.blobDeletions.enqueue(rows, requestedAt, dueAt)
    await scheduleJob(tx.database, BLOB_DELETE_DUE, {
      workspaceId,
      payload: undefined,
      due: { at: dueAt },
    })
  })
}

export function blobDeletionsFor(store: SessionStore, files?: BlobStore): BlobDeletions {
  return {
    retainsBytes: blobDeleteDelayDays() > 0,
    transact: async (fn) => await store.transact(fn),
    delete: (targets) => deleteBlobsLater(store, store.workspaceId, targets, { files }),
  }
}
