/** Actual cleanup reasons and effects inside independent server processes. Test IPC only. */
import { randomUUID } from 'node:crypto'
import { blobKey } from '@podium/blob-store'
import { asCredentialId, asIssueId, asUserId } from '@podium/model'
import { buildIdentity } from '../../../../packages/identity/src/core'
import { saveCode, saveInvitation } from '../../../../packages/identity/src/expiry'
import { invitationById } from '../../../../packages/identity/src/membership/statements'
import { codeById } from '../../../../packages/identity/src/statements'
import { FILE_ORPHAN_AUDIT, UPLOAD_MAX_AGE_MS } from '../modules/files/cleanup-refs'
import { fileJobStorage } from '../modules/files/job-storage'
import { pendingUploadKey } from '../modules/issues/pending-uploads'
import { scheduleJob } from '../modules/jobs/schedule'
import type { SessionStore } from '../store'

export interface CoreRecurringTimerOp {
  action: 'seed' | 'state'
  kind: string
}
const uploadId = '72950000-0000-4000-8000-000000000001'
const issue = asIssueId('iss_timer_expiry')
const credentialId = asCredentialId('cred_timer-expiry')
const orphan = blobKey('artifacts/iss_timer_expiry/orphan/a')

export async function coreTestRecurringTimer(
  store: SessionStore,
  op: CoreRecurringTimerOp,
): Promise<boolean> {
  const files = fileJobStorage(store.database).files.forWorkspace(store.workspaceId)
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the timer fixture needs its administrator')
  const now = Date.now()
  const identity = await buildIdentity({
    database: store.identityDatabase(),
    secret: 'test-identity-source-for-timer-cleanup',
    loginMethods: { password: true },
    mail: null,
    selfSignUp: false,
    accounts: 'local',
    hosts: { kind: 'self-hosted' },
    sameMachine: null,
    rateLimit: { storage: 'memory' },
    newMemberId: randomUUID,
  })
  if (op.action === 'seed') {
    switch (op.kind) {
      case 'credentials.expiry':
        await store.credentials.insert({
          id: credentialId,
          ownerUserId: asUserId(owner.id),
          label: 'Timer credential',
          type: 'anthropic.api-key',
          expiresAt: new Date(now - 1).toISOString(),
        })
        break
      case 'files.pending-upload-expiry':
        await files.put(pendingUploadKey({ id: uploadId, entry: 'a' }), new Uint8Array([1]))
        await store.pendingUploads.insert({
          id: uploadId,
          ownerUserId: asUserId(owner.id),
          filename: 'a',
          entry: 'a',
          mediaType: 'text/plain',
          size: 1,
          createdAt: now - UPLOAD_MAX_AGE_MS - 1,
        })
        break
      case 'files.artifact-upload-expiry':
        await files.put(
          blobKey(`artifacts/.uploads/${issue}/${uploadId}/0000/00000000`),
          new Uint8Array([1]),
        )
        await store.artifactUploads.begin({
          issueId: issue,
          uploadId,
          beginJson: '{}',
          received: [],
          createdAt: now - UPLOAD_MAX_AGE_MS - 1,
        })
        break
      case 'files.orphan-audit':
        // The orphan audit judges only day-old objects; local tests retain them through the
        // real age guard (unit tests exercise deletion using the memory bucket's clock).
        await files.put(orphan, new Uint8Array([1]))
        await scheduleJob(store.database, FILE_ORPHAN_AUDIT, {
          workspaceId: store.workspaceId,
          payload: undefined,
        })
        break
      case 'identity.invitation-expiry':
        await saveInvitation(identity.runtime, {
          id: 'expired-timer-invitation',
          workspaceId: store.workspaceId,
          memberId: 'invited',
          tokenHash: 'd'.repeat(64),
          email: null,
          createdBy: 'setup',
          now: new Date(now - 1_000),
          expiresAt: new Date(now - 1),
        })
        break
      case 'identity.code-expiry':
        await saveCode(identity.runtime, {
          id: 'expired-timer-code',
          purpose: 'hand-over',
          accountId: null,
          codeHash: 'd'.repeat(64),
          receiverChallenge: null,
          device: null,
          createdBy: null,
          now: new Date(now - 1_000),
          expiresAt: new Date(now - 1),
        })
        break
      default:
        throw new Error(`unknown timer ${op.kind}`)
    }
    return true
  }
  switch (op.kind) {
    case 'credentials.expiry':
      return (
        (await store.credentials.get(credentialId))?.status === 'attention' &&
        (await store.notices.listOpen(asUserId(owner.id), { limit: 50 })).filter(
          (notice) => notice.dedupeKey === `credential-attention:${credentialId}`,
        ).length === 1
      )
    case 'files.pending-upload-expiry':
      return (
        (await store.pendingUploads.get(uploadId)) === undefined &&
        (await files.head(pendingUploadKey({ id: uploadId, entry: 'a' }))) === undefined
      )
    case 'files.artifact-upload-expiry':
      return (await store.artifactUploads.get(issue, uploadId)) === undefined
    case 'files.orphan-audit': {
      const row = await store.database.jobs.get(store.workspaceId, FILE_ORPHAN_AUDIT.kind, '')
      return (
        row?.holder === null &&
        (row.dueAt ?? 0) > Date.now() + UPLOAD_MAX_AGE_MS / 2 &&
        (await files.head(orphan)) !== undefined
      )
    }
    case 'identity.invitation-expiry':
      return (
        (await invitationById(identity.runtime.db()).run({ id: 'expired-timer-invitation' }))
          .length === 0
      )
    case 'identity.code-expiry':
      return (await codeById(identity.runtime.db()).run({ id: 'expired-timer-code' })).length === 0
    default:
      throw new Error(`unknown timer ${op.kind}`)
  }
}
