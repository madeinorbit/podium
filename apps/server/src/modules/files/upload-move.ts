import { randomBytes } from 'node:crypto'
import { attachmentKindFor } from '@podium/harness/driver'
import { createLogger } from '@podium/logger'
import { asArtifactId, type IssueId, type UserId } from '@podium/model'
import { assetTypeForExtension } from '@podium/protocol'
import type { RuntimeAttachmentRef } from '@podium/protocol/daemon'
import { composedLedgerOf } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { spanOpen } from '../../store/executor/executor'
import { IssueRefusal } from '../issues/service/refusal'
import { scheduleJob } from '../jobs/schedule'
import {
  UPLOAD_MOVE,
  UPLOAD_MOVE_TIMEOUT,
  UPLOAD_MOVE_UNAVAILABLE,
  UPLOAD_MOVE_WAIT_MS,
} from './upload-move-refs'

const log = createLogger('server:upload-move')
export interface UploadClaim {
  readonly uploadId: string
  readonly ownerUserId: UserId
}

/** No waiting or storage I/O in a workspace write, including a caller's enclosing write. */
function outsideWrite(): void {
  if (spanOpen()) {
    log.error('upload move wait attempted inside a workspace write')
    throw new IssueRefusal(UPLOAD_MOVE_TIMEOUT)
  }
}

/**
 * Every upload is claimed into `issueId` and at rest there (its panel entry holds the bytes, no
 * move runs): a read only, safe inside any workspace write. The message write of a synced send
 * reads this after its prerequisite claimed the files outside the write (POD-8109, POD-8062).
 */
export async function chatUploadsAtRest(
  store: SessionStore,
  issueId: IssueId,
  inputs: readonly UploadClaim[],
): Promise<boolean> {
  const panel = await store.issues.panel.read(issueId)
  for (const { uploadId, ownerUserId } of inputs) {
    const row = await store.pendingUploads.get(uploadId)
    if (
      !row ||
      row.ownerUserId !== ownerUserId ||
      row.claimed?.issueId !== issueId ||
      row.move ||
      !panel.artifacts.some(
        (entry) => entry.chatUploadId === uploadId && entry.artifactId === row.claimed?.artifactId,
      )
    )
      return false
  }
  return true
}

/**
 * Record every claim and ask the background worker for the moves: rows only, so a new task's
 * create does it in its own write. Nothing waits here; a reader sees `moving` until it is done.
 */
export async function beginChatUploadClaims(
  store: SessionStore,
  issueId: IssueId,
  inputs: readonly UploadClaim[],
): Promise<void> {
  await store.transact(async () => {
    const issue = await store.issues.getIssue(issueId)
    if (!issue || issue.deletedAt) throw new IssueRefusal(UPLOAD_MOVE_UNAVAILABLE)
    const panel = await store.issues.panel.read(issueId)
    for (const { uploadId, ownerUserId } of inputs) {
      const row = await store.pendingUploads.get(uploadId)
      if (!row || row.ownerUserId !== ownerUserId) throw new IssueRefusal(UPLOAD_MOVE_UNAVAILABLE)
      if (row.claimed && row.claimed.issueId !== issueId)
        throw new IssueRefusal(
          'this attachment was already sent with another task; attach the file again',
        )
      if (row.move === 'releasing') throw new IssueRefusal(UPLOAD_MOVE_UNAVAILABLE)
      if (row.move === 'claiming') continue
      if (
        row.claimed?.issueId === issueId &&
        panel.artifacts.some(
          (a) => a.chatUploadId === uploadId && a.artifactId === row.claimed?.artifactId,
        )
      )
        continue
      const artifactId = row.claimed?.artifactId ?? asArtifactId(randomBytes(6).toString('hex'))
      if (!(await store.pendingUploads.beginClaim(uploadId, issueId, artifactId)))
        throw new IssueRefusal(UPLOAD_MOVE_UNAVAILABLE)
      await scheduleJob(store.database, UPLOAD_MOVE, {
        workspaceId: store.workspaceId,
        key: uploadId,
        payload: undefined,
      })
    }
  })
}

/**
 * The files `ownerUserId` attached when they made the task, for its first agent. Read before the
 * task has had a session, so none of them came from a chat. Only the uploader may hand a file to
 * an agent, so a start by somebody else gets none. A file still on its way into the task counts;
 * one whose day-old upload row is gone is named by its panel entry.
 */
export async function creationUploads(
  store: SessionStore,
  issueId: IssueId,
  ownerUserId: UserId,
): Promise<RuntimeAttachmentRef[]> {
  const files = new Map<string, RuntimeAttachmentRef>()
  const add = (id: string, filename: string, mediaType: string) =>
    files.set(id, { id, filename, mediaType, kind: attachmentKindFor(mediaType) })
  for (const entry of (await store.issues.panel.read(issueId)).artifacts) {
    if (!entry.chatUploadId || !entry.artifactId || entry.chatUploadOwner !== ownerUserId) continue
    const name = entry.title ?? entry.entry ?? entry.path
    add(entry.chatUploadId, name, mediaTypeOfName(name))
  }
  for (const row of await store.pendingUploads.claimedBy(issueId)) {
    if (row.ownerUserId !== ownerUserId || row.move === 'releasing') continue
    add(row.id, row.filename, row.mediaType)
  }
  return [...files.values()].slice(0, CREATION_UPLOADS_MAX)
}

/** The bound of a message's attachments (`sessions.create`, `issues.create`). */
const CREATION_UPLOADS_MAX = 20

/** A panel entry keeps no media type: its name says it. */
const mediaTypeOfName = (name: string): string =>
  assetTypeForExtension(name.slice(name.lastIndexOf('.') + 1).toLowerCase())?.split(';')[0] ??
  'application/octet-stream'

/** Wait for the files that are still on their way into the task; the others need nothing. */
export async function settleChatUploads(
  store: SessionStore,
  issueId: IssueId,
  inputs: readonly UploadClaim[],
): Promise<void> {
  const { artifacts } = await store.issues.panel.read(issueId)
  const missing = inputs.filter(
    ({ uploadId }) => !artifacts.some((a) => a.chatUploadId === uploadId && a.artifactId),
  )
  if (missing.length > 0) await claimChatUploads(store, issueId, missing)
}

/** Begin every file together, then await ONE bounded result for the whole message or launch. */
export async function claimChatUploads(
  store: SessionStore,
  issueId: IssueId,
  inputs: readonly UploadClaim[],
): Promise<void> {
  if (spanOpen()) {
    // The synced send's prerequisite already waited after its own commit. Inside the
    // message write only an at-rest replay is allowed: no scheduling, storage or wait.
    if (await chatUploadsAtRest(store, issueId, inputs)) return
    outsideWrite()
  }
  await beginChatUploadClaims(store, issueId, inputs)
  const read = async (): Promise<'moving' | 'done'> => {
    let moving = false
    for (const { uploadId, ownerUserId } of inputs) {
      const row = await store.pendingUploads.get(uploadId)
      if (
        !row ||
        row.ownerUserId !== ownerUserId ||
        row.claimed?.issueId !== issueId ||
        row.move === 'releasing'
      )
        throw new IssueRefusal(UPLOAD_MOVE_UNAVAILABLE)
      if (row.move) moving = true
      else if (
        !(await store.issues.panel.read(issueId)).artifacts.some(
          (a) => a.chatUploadId === uploadId && a.artifactId === row.claimed?.artifactId,
        )
      )
        throw new IssueRefusal(UPLOAD_MOVE_UNAVAILABLE)
    }
    return moving ? 'moving' : 'done'
  }
  if (await awaitUploadMoves(store, read)) return
  const jobs = await Promise.all(
    inputs.map((input) =>
      store.database.jobs.get(store.workspaceId, UPLOAD_MOVE.kind, input.uploadId),
    ),
  )
  if (jobs.some((job) => job?.holder === null && job.attempt === 0))
    log.error('background worker did not take files.upload-move', {
      workspaceId: store.workspaceId,
    })
  throw new IssueRefusal(UPLOAD_MOVE_TIMEOUT)
}

/** A claiming upload is kept, so draft compensation cannot delete its only copy. */
export async function releaseChatUploads(store: SessionStore, issueId: IssueId): Promise<boolean> {
  outsideWrite()
  let returned = true
  const ids = await store.transact(async () => {
    const rows = await store.pendingUploads.claimedBy(issueId)
    const waiting: string[] = []
    for (const row of rows) {
      if (row.move === 'claiming') {
        returned = false
        continue
      }
      if (!row.claimed) continue
      if (row.move !== 'releasing') {
        if (!(await store.pendingUploads.beginRelease(row.id, issueId, row.claimed.artifactId))) {
          returned = false
          continue
        }
        const writer = composedLedgerOf(store)?.writes.system('files.upload-move')
        if (!writer) throw new Error('upload release requires its Ledger composition')
        await writer.commit({
          write: async (scope) => {
            for (const entry of (await store.issues.panel.read(issueId)).artifacts)
              if (entry.chatUploadId === row.id)
                await store.issues.panel.remove(scope, 'issuePanelArtifact', issueId, entry.id)
          },
        })
        await scheduleJob(store.database, UPLOAD_MOVE, {
          workspaceId: store.workspaceId,
          key: row.id,
          payload: undefined,
        })
      }
      waiting.push(row.id)
    }
    return waiting
  })
  if (!ids.length) return returned
  const read = async (): Promise<'moving' | 'done'> => {
    let moving = false
    for (const id of ids) {
      const row = await store.pendingUploads.get(id)
      if (row?.move) moving = true
      else if (!row || row.claimed) returned = false
    }
    return moving ? 'moving' : 'done'
  }
  return (await awaitUploadMoves(store, read)) && returned
}

/**
 * Subscribe before reading, as awaitEffect does. No read loop: one read per workspace job
 * wake-up, plus the first and the final read. A move publishes that existing signal after
 * its commit because a release's final row write creates no client record. One bound covers
 * every file, including the first read. A dropped signal is healed by the final read.
 */
async function awaitUploadMoves(
  store: SessionStore,
  read: () => Promise<'moving' | 'done'>,
): Promise<boolean> {
  outsideWrite()
  let resolve!: (done: boolean) => void
  let reject!: (error: unknown) => void
  const settled = new Promise<boolean>((yes, no) => {
    resolve = yes
    reject = no
  })
  const check = async () => {
    if ((await read()) === 'done') resolve(true)
  }
  const off = store.database.wakeUps.subscribeJobs((workspace) => {
    if (workspace !== undefined && workspace !== store.workspaceId) return
    void check().catch(reject)
  })
  const timer = setTimeout(() => resolve(false), UPLOAD_MOVE_WAIT_MS)
  try {
    await check()
    return (await settled) || (await read()) === 'done'
  } finally {
    clearTimeout(timer)
    off()
  }
}
