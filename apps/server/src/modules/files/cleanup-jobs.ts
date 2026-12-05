import { type BlobKey, joinKey } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import type { IssuePanelArtifactWire } from '@podium/model'
import { pendingUploadKey } from '../issues/pending-uploads'
import { type JobKinds, type JobOutcome, type JobRunContext, jobKinds } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import {
  ARTIFACT_UPLOAD_EXPIRY,
  FILE_AUDIT_EVERY_MS,
  FILE_ORPHAN_AUDIT,
  PENDING_UPLOAD_EXPIRY,
  UPLOAD_MAX_AGE_MS,
} from './cleanup-refs'
import { fileJobStorage, filePassFenced } from './job-storage'
import { OrphanAudit } from './orphan-audit'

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
        const files = fileJobStorage(ctx.database).files.forWorkspace(store.workspaceId)
        const rows = await store.pendingUploads.createdBefore(
          now() - UPLOAD_MAX_AGE_MS,
          ctx.maxItems,
        )
        for (const row of rows) {
          ctx.signal.throwIfAborted()
          let key: BlobKey | undefined
          try {
            key = pendingUploadKey(row)
          } catch {
            /* an invalid row names no blob */
          }
          if (key !== undefined) await files.delete(key)
        }
        return await ctx.commit(
          async () => {
            await store.pendingUploads.deleteBatch(rows.map((row) => row.id))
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
        const files = fileJobStorage(ctx.database).files.forWorkspace(store.workspaceId)
        // One upload can itself contain many chunks: bound the blobs as well as the rows.
        const [row] = await store.artifactUploads.createdBefore(now() - UPLOAD_MAX_AGE_MS, 1)
        if (row) {
          const prefix = joinKey('artifacts', '.uploads', row.issueId, row.uploadId)
          let count = 0
          for await (const entry of files.list(prefix)) {
            ctx.signal.throwIfAborted()
            await files.delete(entry.key)
            count++
            if (count === ctx.maxItems) break
          }
          if (count === ctx.maxItems) return 'more'
        }
        return await ctx.commit(
          async () => {
            if (row) await store.artifactUploads.delete(row.issueId, row.uploadId)
            const oldest = await store.artifactUploads.oldestCreatedAt()
            return at(oldest === undefined ? undefined : oldest + UPLOAD_MAX_AGE_MS)
          },
          (outcome) => outcome,
        )
      }),
  })
  const audit = registry.define({
    ...FILE_ORPHAN_AUDIT,
    maxItems: BATCH,
    run: async (ctx) =>
      await filePass(ctx, async () => {
        const store = ctx.store
        if (!store) throw new Error('file cleanup requires a workspace')
        const deps = fileJobStorage(ctx.database)
        const files = deps.files.forWorkspace(store.workspaceId)
        const auditTranscripts =
          typeof deps.auditTranscripts === 'function'
            ? await deps.auditTranscripts(store)
            : deps.auditTranscripts
        // Exception approved by POD-6951: the existing whole-root safety ceiling needs a
        // whole pass. POD-7945 bounds its listings, reference reads and deletions.
        const report = await new OrphanAudit(
          files,
          store.workspaceId,
          {
            pendingUploads: store.pendingUploads,
            artifactUploads: store.artifactUploads,
            panelArtifacts: async (issueIds) =>
              (await store.issues.panel.forIssues(
                'issuePanelArtifact',
                issueIds,
              )) as IssuePanelArtifactWire[],
            ...(auditTranscripts ? { lake: store.conversations.mirror } : {}),
          },
          { now },
        ).run()
        log.info('file orphan audit', { roots: report.roots })
        const remaining = Object.values(report.roots).reduce(
          (n, root) => n + root.listed - root.deleted,
          0,
        )
        return await ctx.commit(async () => {
          if (remaining > 0)
            await scheduleJob(ctx.database, FILE_ORPHAN_AUDIT, {
              workspaceId: store.workspaceId,
              payload: undefined,
              due: { at: now() + FILE_AUDIT_EVERY_MS },
            })
        }, 'done')
      }),
  })
  return { pending, artifact, audit }
}

export const FILE_CLEANUP_JOBS = defineFileCleanupJobs(jobKinds)
