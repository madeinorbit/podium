import { type BlobKey, joinKey } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import { pendingUploadKey } from '../issues/pending-uploads'
import { type JobKinds, type JobOutcome, type JobRunContext, jobKinds } from '../jobs/kinds'
import { blobDeleteDelayDays } from './blob-delete-delay'
import {
  ARTIFACT_UPLOAD_EXPIRY,
  FILE_AUDIT_EVERY_MS,
  FILE_ORPHAN_AUDIT,
  PENDING_UPLOAD_EXPIRY,
  UPLOAD_MAX_AGE_MS,
} from './cleanup-refs'
import { blobDeletionsFor, deleteBlobsLater } from './delete-blobs-later'
import { fileJobStorage, filePassFenced } from './job-storage'
import { ORPHAN_AUDIT_BATCH, OrphanAudit } from './orphan-audit'
import { storedByteUploads } from './stored-bytes'

const log = createLogger('server:file-cleanup')
const BATCH = 100
const FENCED_RETRY_MS = 60_000
const at = (deadline: number | undefined): JobOutcome =>
  deadline === undefined ? 'done' : { again: { at: deadline } }

/** All filesystem/bucket I/O is outside a database transaction. A fenced pass owes a retry. */
async function filePass<P>(ctx: JobRunContext<P>, run: () => Promise<JobOutcome | undefined>) {
  try {
    return await fileJobStorage(ctx.database).fence.runWriter(run)
  } catch (error) {
    if (filePassFenced(error)) return { again: { delayMs: FENCED_RETRY_MS } } as const
    throw error
  }
}

export function defineFileCleanupJobs(registry: JobKinds, now = Date.now) {
  const pending = registry.define({
    ...PENDING_UPLOAD_EXPIRY,
    maxItems: BATCH,
    run: async (ctx) =>
      await filePass(ctx, async () => {
        const store = ctx.store
        if (!store) throw new Error('file cleanup requires a workspace')
        const rows = await store.pendingUploads.createdBefore(
          now() - UPLOAD_MAX_AGE_MS,
          ctx.maxItems,
        )
        const keys: BlobKey[] = []
        for (const row of rows) {
          ctx.signal.throwIfAborted()
          let key: BlobKey | undefined
          try {
            key = pendingUploadKey(row)
          } catch {
            /* an invalid row names no blob */
          }
          if (key !== undefined) keys.push(key)
        }
        return await ctx.commit(
          async () => {
            const bytes = await store.pendingUploads.deleteBatch(rows.map((row) => row.id))
            await deleteBlobsLater(store, store.workspaceId, keys)
            if (blobDeleteDelayDays() === 0)
              await storedByteUploads(
                store.workspaceId,
                ctx.database.workspaceLifecycle,
              ).releaseUploadBytes(bytes, keys)
            const oldest = await store.pendingUploads.oldestCreatedAt()
            return at(oldest === undefined ? undefined : oldest + UPLOAD_MAX_AGE_MS)
          },
          (outcome) => outcome,
        )
      }),
  })
  const artifact = registry.define({
    ...ARTIFACT_UPLOAD_EXPIRY,
    maxItems: BATCH,
    run: async (ctx) =>
      await filePass(ctx, async () => {
        const store = ctx.store
        if (!store) throw new Error('file cleanup requires a workspace')
        // A prefix request keeps even a large upload's row removal to one short transaction.
        const [row] = await store.artifactUploads.createdBefore(now() - UPLOAD_MAX_AGE_MS, 1)
        return await ctx.commit(
          async () => {
            if (row) {
              const bytes = await store.artifactUploads.delete(row.issueId, row.uploadId)
              await deleteBlobsLater(store, store.workspaceId, {
                prefix: joinKey('artifacts', '.uploads', row.issueId, row.uploadId),
              })
              if (blobDeleteDelayDays() === 0)
                await storedByteUploads(
                  store.workspaceId,
                  ctx.database.workspaceLifecycle,
                ).releaseUploadBytes(bytes, {
                  prefix: joinKey('artifacts', '.uploads', row.issueId, row.uploadId),
                })
            }
            const oldest = await store.artifactUploads.oldestCreatedAt()
            return at(oldest === undefined ? undefined : oldest + UPLOAD_MAX_AGE_MS)
          },
          (outcome) => outcome,
        )
      }),
  })
  const audit = registry.define({
    ...FILE_ORPHAN_AUDIT,
    maxItems: ORPHAN_AUDIT_BATCH,
    run: async (ctx) =>
      await filePass(ctx, async () => {
        const store = ctx.store
        if (!store) throw new Error('file cleanup requires a workspace')
        const deps = fileJobStorage(ctx.database)
        const files = deps.files.forWorkspace(store.workspaceId)
        const auditTranscripts =
          ctx.payload?.lake ??
          (typeof deps.auditTranscripts === 'function'
            ? await deps.auditTranscripts(store)
            : deps.auditTranscripts)
        const batch = await new OrphanAudit(
          files,
          store.workspaceId,
          {
            references: store.fileAudit,
            pending: store.blobDeletions,
            deletions: blobDeletionsFor(store),
            lake: auditTranscripts,
          },
          { now },
        ).runBatch(ctx.payload, ctx.maxItems, ctx.signal, async (payload) => {
          await ctx.checkpoint(async () => await store.fileAudit.progress(payload))
        })
        const { report } = batch
        if (!batch.state) log.info('file orphan audit', { roots: report.roots })
        const remaining = Object.values(report.roots).reduce(
          (n, root) => n + root.listed - root.deleted,
          0,
        )
        return await ctx.commit(
          async () => await store.fileAudit.progress(batch.state),
          batch.state
            ? 'more'
            : remaining > 0 || ctx.payload?.written
              ? { again: { at: now() + FILE_AUDIT_EVERY_MS } }
              : 'done',
        )
      }),
  })
  return { pending, artifact, audit }
}

export const FILE_CLEANUP_JOBS = defineFileCleanupJobs(jobKinds)
