/**
 * THE ONLY CHAT UPLOAD MOVER. A job's hold orders storage effects across processes. Copies
 * and deletes run outside every database transaction; the panel and row finish together.
 *
 * Remaining window: a holder cut off from the database, but not storage, for longer than a
 * hold can finish a hung delete after its replacement and a move in the opposite direction
 * completed. The row/hold re-read narrows that window to one storage call; no storage fence.
 */
import { randomUUID } from 'node:crypto'
import { IssuePanelArtifactWire } from '@podium/model'
import { composedLedgerOf } from '../../ledger-composition'
import { afterCommit } from '../../store/executor/executor'
import type { PendingUploadRow } from '../../store/pending-uploads'
import { IssueArtifactStore, memberKey } from '../issues/artifact-store'
import { pendingUploadKey } from '../issues/pending-uploads'
import { type JobKinds, type JobRunContext, jobKinds } from '../jobs/kinds'
import { blobDeleteDelayDays } from './blob-delete-delay'
import { blobDeletionsFor } from './delete-blobs-later'
import { fileJobStorage } from './job-storage'
import { UPLOAD_MOVE } from './upload-move-refs'

class UploadMoveChanged extends Error {}

export function defineUploadMoveJob(registry: JobKinds) {
  return registry.define({
    ...UPLOAD_MOVE,
    maxItems: 1,
    held: true,
    keepHoldAtStop: true,
    holdMs: 15_000,
    retry: { limit: 5 },
    atLimit: 'park',
    run: runUploadMove,
  })
}

async function runUploadMove(ctx: JobRunContext<undefined>) {
  const store = ctx.store
  if (!store) throw new Error('upload move requires a workspace')
  const storage = fileJobStorage(ctx.database)
  const delayed = blobDeleteDelayDays() > 0
  const artifacts = new IssueArtifactStore({
    deletions: blobDeletionsFor(store),
    files: storage.files.forWorkspace(store.workspaceId),
    uploads: store.artifactUploads,
  })
  const moveChargesIfCurrent = async (row: PendingUploadRow) =>
    await ctx.checkpoint(async () => {
      if (ctx.signal.aborted || !row.claimed || !row.move) return false
      const current = await store.pendingUploads.get(row.id)
      const matches =
        !ctx.signal.aborted &&
        current?.move === row.move &&
        current?.claimed?.issueId === row.claimed?.issueId &&
        current?.claimed?.artifactId === row.claimed?.artifactId
      if (matches) {
        const pending = pendingUploadKey(row)
        const artifact = memberKey(row.claimed.issueId, row.claimed.artifactId, row.entry)
        await ctx.database.workspaceLifecycle.moveUploadBytes(
          store.workspaceId,
          row.size,
          [row.move === 'claiming' ? pending : artifact],
          row.move === 'claiming' ? artifact : pending,
        )
      }
      return matches
    })
  return await storage.fence.runWriter(async () => {
    for (;;) {
      if (ctx.signal.aborted) return 'done' as const
      const row = await store.pendingUploads.get(ctx.key)
      if (!row?.move) return 'done' as const
      if (!row.claimed) throw new Error('moving upload has no claim')
      try {
        const { issueId, artifactId } = row.claimed
        const key = pendingUploadKey(row)
        if (row.move === 'claiming') {
          if (ctx.signal.aborted) return 'done' as const
          const snap = await artifacts.adoptCopy({
            issueId,
            artifactId,
            from: key,
            entry: row.entry,
          })
          if (!(await moveChargesIfCurrent(row))) return 'done' as const
          if (!delayed) await artifacts.adoptDelete(key)
          let release = false
          await ctx.checkpoint(async () => {
            const issue = await store.issues.getIssue(issueId)
            if (!issue || issue.deletedAt) {
              if (!(await store.pendingUploads.releaseDeletedIssue(row.id, issueId, artifactId)))
                throw new UploadMoveChanged('upload move changed before its deleted issue release')
              release = true
              return
            }
            const writer = composedLedgerOf(store)?.writes.system('files.upload-move')
            if (!writer) throw new Error('upload move requires its Ledger composition')
            await writer.commit({
              write: async (scope) => {
                const panel = await store.issues.panel.read(issueId)
                const path = `chat-uploads/${row.id}/${row.entry}`
                const existing = panel.artifacts.find((a) => a.path === path)
                if (!(await store.pendingUploads.finishClaim(row.id, issueId, artifactId))) {
                  const current = await store.pendingUploads.get(row.id)
                  if (
                    current?.claimed?.issueId === issueId &&
                    !current.move &&
                    existing?.artifactId === artifactId
                  )
                    return
                  throw new UploadMoveChanged('upload move changed before its claim commit')
                }
                if (delayed) await artifacts.adoptDelete(key)
                await store.issues.panel.save(
                  scope,
                  'issuePanelArtifact',
                  IssuePanelArtifactWire.parse({
                    id: existing?.id ?? randomUUID(),
                    issueId,
                    position:
                      existing?.position ??
                      (await store.issues.panel.next('issuePanelArtifact', issueId)),
                    path,
                    title: row.filename,
                    artifactId,
                    entry: snap.entry,
                    files: snap.files,
                    chatUploadId: row.id,
                    chatUploadOwner: row.ownerUserId,
                    addedAt: new Date().toISOString(),
                  }),
                )
              },
            })
            afterCommit(async () => {
              await store.events.appendEvent({
                ts: new Date().toISOString(),
                kind: 'issue.panel',
                subject: issueId,
                repoPath: issue.repoPath,
                payload: { seq: issue.seq, op: 'artifact-add' },
              })
            }, 'upload-move:panel-event')
          })
          if (release) continue
        } else {
          if (ctx.signal.aborted) return 'done' as const
          await artifacts.relinquishCopy({ issueId, artifactId, to: key })
          if (!(await moveChargesIfCurrent(row))) return 'done' as const
          if (!delayed) await artifacts.relinquishDelete(issueId, artifactId)
          await ctx.checkpoint(async () => {
            if (!(await store.pendingUploads.finishRelease(row.id, issueId, artifactId))) {
              const current = await store.pendingUploads.get(row.id)
              if (!current?.claimed && !current?.move) return
              throw new UploadMoveChanged('upload move changed before its release commit')
            }
            if (delayed) await artifacts.relinquishDelete(issueId, artifactId)
          })
        }
      } catch (error) {
        // A guarded final write lost to another state. Its panel write rolled back; decide
        // again from the row, rather than retrying the previous direction blindly.
        if (!(error instanceof UploadMoveChanged)) throw error
      }
      // A release may have started since the checkpoint. Re-read before finishing the job.
    }
  })
}

export const UPLOAD_MOVE_JOB = defineUploadMoveJob(jobKinds)
