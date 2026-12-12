import { type BlobKey, type BlobStore, blobKey } from '@podium/blob-store'
import { createLogger, describeError } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { SessionStore } from '../../store'
import { currentScope } from '../../store/executor/context'
import { afterCommit } from '../../store/executor/executor'
import type { TransactionRunner } from '../../store/executor/sync-drizzle'
import { scheduleJob } from '../jobs/schedule'
import { blobDeleteDelayDays } from './blob-delete-delay'
import { BLOB_DELETE_DUE } from './blob-deletion-ref'
import { fileJobStorage } from './job-storage'

export type BlobDeletionTargets = readonly BlobKey[] | { readonly prefix: BlobKey }
export interface BlobDeletions {
  transact: TransactionRunner
  delete(targets: BlobDeletionTargets): Promise<void>
}
const log = createLogger('server:blob-deletion')

/** Storage is resolved and touched only after the caller's transaction commits. */
async function deleteAfterCommit(
  files: () => BlobStore,
  targets: BlobDeletionTargets,
): Promise<void> {
  const remove = async () => {
    try {
      const source = files()
      if ('prefix' in targets) {
        for await (const entry of source.list(targets.prefix)) await source.delete(entry.key)
      } else {
        for (const key of targets) await source.delete(key)
      }
    } catch (error) {
      log.warn('blob deletion failed; the orphan audit will retry', { err: describeError(error) })
    }
  }
  if (currentScope().kind === 'transaction') afterCommit(remove, 'blob.delete-after-commit')
  else await remove()
}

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
  await tx.queries.createOrJoinTransaction(async () => {
    if (delayDays === 0) {
      await deleteAfterCommit(
        () => options.files ?? fileJobStorage(tx.database).files.forWorkspace(workspaceId),
        targets,
      )
      return
    }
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
    transact: store.queries.createOrJoinTransaction,
    delete: (targets) => deleteBlobsLater(store, store.workspaceId, targets, { files }),
  }
}

/** Standalone stores without database rows (storage contract tests and import tooling). */
export function immediateBlobDeletions(files: BlobStore): BlobDeletions {
  return {
    transact: async (fn) => await fn(),
    delete: async (targets) => {
      await deleteAfterCommit(() => files, targets)
    },
  }
}
