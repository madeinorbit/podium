/** Bounded storage work, followed by one guarded database commit. No storage in a write. */
import { type BlobKey, blobKey } from '@podium/blob-store'
import type { BlobDeletion } from '../../store/blob-deletions'
import { type JobKinds, type JobOutcome, type JobRunContext, jobKinds } from '../jobs/kinds'
import { BLOB_DELETE_DUE, type BlobDeleteCursor } from './blob-deletion-ref'
import { fileJobStorage, filePassFenced } from './job-storage'
import { storedByteUploads } from './stored-bytes'

export function defineBlobDeletionJob(registry: JobKinds, now = Date.now) {
  return registry.define({
    ...BLOB_DELETE_DUE,
    maxItems: 500,
    held: true,
    keepHoldAtStop: true,
    run: async (ctx) => {
      try {
        return await fileJobStorage(ctx.database).fence.runWriter(() => run(ctx, now))
      } catch (error) {
        if (filePassFenced(error)) return { again: { delayMs: 60_000 } }
        throw error
      }
    },
  })
}

async function run(ctx: JobRunContext<BlobDeleteCursor>, now: () => number) {
  const store = ctx.store
  if (!store) throw new Error('blob.delete-due requires a workspace')
  const lifecycle = ctx.database.workspaceLifecycle
  const rows = await store.blobDeletions.due(now(), ctx.maxItems)
  // A move may write a key again between its deletion here and the release below.
  const before = await lifecycle.uploadGenerationOf(store.workspaceId)
  const files = fileJobStorage(ctx.database).files.forWorkspace(store.workspaceId)
  const completed: BlobDeletion[] = []
  const deleted: BlobKey[] = []
  let budget = ctx.maxItems
  let cursor: BlobDeleteCursor
  for (const row of rows) {
    if (budget === 0) break
    ctx.signal.throwIfAborted()
    const saved = ctx.payload
    let after: BlobKey | undefined =
      saved?.key === row.key &&
      saved.isPrefix === row.isPrefix &&
      saved.requestedAt === row.requestedAt
        ? blobKey(saved.after)
        : undefined
    // BlobHead has no timestamp. A bounded list uses the existing mtime/LastModified
    // contract on every adapter; an exact key stops at the first key at or past it.
    const slash = row.key.lastIndexOf('/')
    const prefix = row.isPrefix
      ? blobKey(row.key)
      : slash < 0
        ? undefined
        : blobKey(row.key.slice(0, slash))
    const limit = budget
    let listed = 0,
      finished = false
    for await (const entry of files.list(prefix, { after, limit })) {
      ctx.signal.throwIfAborted()
      listed++
      budget--
      after = entry.key
      if (!row.isPrefix && entry.key > row.key) {
        finished = true
        break
      }
      if (row.isPrefix || entry.key === row.key) {
        // A later PUT owns these bytes, even though its content-addressed key was queued.
        // S3 rounds LastModified to a second. Keep an ambiguous timestamp in the
        // request's second too: it may be a rewrite that happened after the request.
        const ambiguous =
          entry.modifiedAt % 1_000 === 0 &&
          entry.modifiedAt >= Math.floor(row.requestedAt / 1_000) * 1_000
        if (entry.modifiedAt <= row.requestedAt && !ambiguous) {
          await files.delete(entry.key)
          deleted.push(entry.key)
        }
        if (!row.isPrefix) {
          finished = true
          break
        }
      }
    }
    if (finished || listed < limit) completed.push(row)
    else {
      if (after !== undefined)
        cursor = { key: row.key, isPrefix: row.isPrefix, requestedAt: row.requestedAt, after }
      break
    }
  }
  return await ctx.commit(
    async () => {
      await store.blobDeletions.remove(completed)
      if (deleted.length)
        await storedByteUploads(store.workspaceId, lifecycle).releaseUploadBytes(0, deleted, before)
      const next = await store.blobDeletions.nextDue()
      await store.blobDeletions.progress(cursor)
      return next === undefined ? 'done' : { again: { at: next } }
    },
    (outcome) => outcome as JobOutcome,
  )
}

export const BLOB_DELETION_JOB = defineBlobDeletionJob(jobKinds)
