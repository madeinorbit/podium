import type { BlobBody, BlobKey, BlobPutOptions, BlobStore } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import { PlanLimitReached, type WorkspaceLimitsOf } from '../../plan-limits'
import { afterCommit, spanOpen } from '../../store/executor/executor'
import type { WorkspaceLifecycle } from '../../workspace-lifecycle'

/** Reservations belong to uploads, never to the shared blob store or transcript writer. */
export interface UploadBytes {
  checkStoredBytes(bytes: number, memberStarted?: boolean): Promise<void>
  releaseUploadBytes(bytes: number): Promise<void>
}

export function storedByteUploads(
  workspaceId: WorkspaceId,
  lifecycle: Pick<WorkspaceLifecycle, 'reserveUploadBytes' | 'releaseUploadBytes'>,
  limitsOf?: WorkspaceLimitsOf,
): UploadBytes {
  return {
    async checkStoredBytes(bytes, memberStarted = true) {
      // An agent's output is accounted for, but never asks a billing plugin or refuses its limit.
      const limits = memberStarted ? await limitsOf?.() : null
      const allowed = limits?.storedBytes ?? null
      const answer = await lifecycle.reserveUploadBytes(workspaceId, bytes, allowed)
      if (!answer.ok && allowed !== null) {
        throw new PlanLimitReached('storedBytes', allowed, answer.current, limits?.upgradeUrl)
      }
    },
    async releaseUploadBytes(bytes) {
      if (bytes === 0) return
      const release = async () => await lifecycle.releaseUploadBytes(workspaceId, bytes)
      // Discard/expiry may remove a workspace row in a transaction. The global reservation
      // transaction follows its commit, and a rollback gives nothing back.
      if (spanOpen()) afterCommit(release, 'uploads.release-bytes')
      else await release()
    },
  }
}

/**
 * Known bytes reserve before storage. A stream without a declared length reserves its actual
 * size after storage, before the caller can publish a ref; a refusal removes the object.
 * File storage is always outside a database transaction.
 */
export async function putUpload(
  files: BlobStore,
  uploadBytes: UploadBytes | undefined,
  key: BlobKey,
  body: BlobBody,
  options?: BlobPutOptions,
  memberStarted = true,
): ReturnType<BlobStore['put']> {
  if (spanOpen()) throw new Error('an upload cannot write files inside a transaction')
  const known = body instanceof Uint8Array ? body.byteLength : undefined
  if (known !== undefined) await uploadBytes?.checkStoredBytes(known, memberStarted)
  let written = false
  try {
    const result = await files.put(key, body, options)
    written = true
    if (known === undefined) await uploadBytes?.checkStoredBytes(result.size, memberStarted)
    return result
  } catch (error) {
    if (known !== undefined) await uploadBytes?.releaseUploadBytes(known)
    // Keep the plan refusal if immediate cleanup fails. The snapshot's prefix cleanup and
    // the already-scheduled orphan audit still owe deletion of these unpublished bytes.
    else if (written) await files.delete(key).catch(() => {})
    throw error
  }
}
