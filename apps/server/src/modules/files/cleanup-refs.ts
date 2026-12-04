import type { WorkspaceId } from '@podium/model'
import type { StoreDatabase } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import { NO_PAYLOAD } from '../jobs/kinds'

export const UPLOAD_MAX_AGE_MS = 24 * 60 * 60_000
export const FILE_AUDIT_EVERY_MS = 24 * 60 * 60_000
export const PENDING_UPLOAD_EXPIRY = {
  kind: 'files.pending-upload-expiry',
  lane: 'worker',
  payload: NO_PAYLOAD,
} as const
export const ARTIFACT_UPLOAD_EXPIRY = {
  kind: 'files.artifact-upload-expiry',
  lane: 'worker',
  payload: NO_PAYLOAD,
} as const

export const FILE_ORPHAN_AUDIT = {
  kind: 'files.orphan-audit',
  lane: 'worker',
  payload: NO_PAYLOAD,
} as const

/** One statement, in the transaction that creates the upload. */
export async function scheduleUploadExpiry(
  database: StoreDatabase,
  workspace: WorkspaceId,
  kind: string,
  createdAt: number,
) {
  await database.jobs.schedule({
    workspace,
    kind,
    key: '',
    lane: 'worker',
    dueAt: createdAt + UPLOAD_MAX_AGE_MS,
    payloadJson: null,
  })
  afterCommit(() => database.wakeUps.publishJob(workspace), 'file cleanup wake-up')
}

/** Before bytes are written: a crash before the reference row still leaves an audit owed. */
export async function scheduleFileAudit(
  database: StoreDatabase,
  workspace: WorkspaceId,
  at = Date.now(),
) {
  const { dueAt } = await database.jobs.schedule(
    {
      workspace,
      kind: FILE_ORPHAN_AUDIT.kind,
      key: '',
      lane: 'worker',
      dueAt: at + FILE_AUDIT_EVERY_MS,
      payloadJson: null,
    },
    { onlyEarlier: true },
  )
  if (dueAt !== null)
    afterCommit(() => database.wakeUps.publishJob(workspace), 'file audit wake-up')
}
