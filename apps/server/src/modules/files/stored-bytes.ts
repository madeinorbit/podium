import type { BlobBody, BlobKey, BlobPutOptions, BlobStore } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import { PlanLimitReached, type WorkspaceLimitsOf } from '../../plan-limits'
import { afterCommit, spanOpen } from '../../store/executor/executor'
import type { WorkspaceLifecycle } from '../../workspace-lifecycle'

/** Reservations belong to uploads, never to the shared blob store or transcript writer. */
export interface UploadBytes {
  /** Precheck known bytes, then reserve the actual size after storage succeeds. */
  prepareUpload(
    bytes: number | undefined,
    memberStarted?: boolean,
  ): Promise<(storedBytes: number) => Promise<void>>
  releaseUploadBytes(bytes: number): Promise<void>
}

export function storedByteUploads(
  workspaceId: WorkspaceId,
  lifecycle: Pick<WorkspaceLifecycle, 'usageOf' | 'reserveUploadBytes' | 'releaseUploadBytes'>,
  limitsOf?: WorkspaceLimitsOf,
): UploadBytes {
  return {
    async prepareUpload(bytes, memberStarted = true) {
      // An agent's output is accounted for, but never asks a billing plugin or refuses its limit.
      const limits = memberStarted ? await limitsOf?.() : null
      const allowed = limits?.storedBytes ?? null
      if (bytes !== undefined && allowed !== null) {
        const current = (await lifecycle.usageOf(workspaceId)).storedBytes
        if (bytes > allowed - current) {
          throw new PlanLimitReached('storedBytes', allowed, current, limits?.upgradeUrl)
        }
      }
      return async (storedBytes) => {
        // A measurement may consume every reservation present before its listing. The blob
        // must already be visible before its bytes can join that baseline.
        const answer = await lifecycle.reserveUploadBytes(workspaceId, storedBytes, allowed)
        if (!answer.ok && allowed !== null) {
          throw new PlanLimitReached('storedBytes', allowed, answer.current, limits?.upgradeUrl)
        }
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
 * Known bytes get an early quota precheck. Every upload reserves its actual size after storage,
 * before the caller can publish a ref; a refusal removes the unpublished object.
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
  const accept = await uploadBytes?.prepareUpload(known, memberStarted)
  let written = false
  try {
    const result = await files.put(key, body, options)
    written = true
    await accept?.(result.size)
    return result
  } catch (error) {
    // Keep the plan refusal if immediate cleanup fails. The snapshot's prefix cleanup and
    // the already-scheduled orphan audit still owe deletion of these unpublished bytes.
    if (written) await files.delete(key).catch(() => {})
    throw error
  }
}
