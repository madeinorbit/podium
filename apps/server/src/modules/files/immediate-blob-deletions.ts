import type { BlobKey, BlobStore } from '@podium/blob-store'
import { currentScope } from '../../store/executor/context'
import { afterCommit } from '../../store/executor/executor'
import type { TransactionRunner } from '../../store/executor/sync-drizzle'

export type BlobDeletionTargets = readonly BlobKey[] | { readonly prefix: BlobKey }
export interface BlobDeletions {
  /** Deferred backup-window deletion keeps the physical bytes charged until they go. */
  readonly retainsBytes?: boolean
  transact: TransactionRunner
  delete(targets: BlobDeletionTargets): Promise<void>
}

/** Storage is resolved and touched only after the caller's transaction commits. */
export async function deleteAfterCommit(
  files: () => BlobStore,
  targets: BlobDeletionTargets,
): Promise<void> {
  const remove = async () => {
    const source = files()
    if ('prefix' in targets) {
      for await (const entry of source.list(targets.prefix)) await source.delete(entry.key)
    } else {
      for (const key of targets) await source.delete(key)
    }
  }
  if (currentScope().kind === 'transaction') afterCommit(remove, 'blob.delete-after-commit')
  else await remove()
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
