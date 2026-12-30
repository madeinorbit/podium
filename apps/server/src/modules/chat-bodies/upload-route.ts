/**
 * THE BODY UPLOAD (POD-9059): `/machine-upload/chat-body/<session>/<sha256>[/<part>|/lost]`.
 *
 * A daemon uploads a long tool output's body after its item, in parts of exactly
 * `OUTPUT_BODY_PART_BYTES` (4 MiB) but the last. Served by the api role from the database and the
 * workspace's file storage only. Every request proves a machine upload token of the workspace the
 * edge bound it to (POD-9060, `chat-history/upload-token.ts`), whose machine is neither revoked
 * nor superseded and holds the named session.
 *
 * - `GET …/<sha256>`: what the server holds: `stored`, `lost`, or `missing` with the parts in.
 * - `PUT …/<sha256>/<part>`: one part; its SHA-256 in `x-podium-sha256`, the whole body's size
 *   and media type in headers. The part is written once, outside any transaction (a part already
 *   there must hold these bytes). When the part is the last, every part must be in and the whole
 *   body's SHA-256 must be the one named: then ONE short commit inserts the `chat_bodies` row.
 *   The same body again is answered `stored`.
 * - `PUT …/<sha256>/lost`: the daemon dropped the body (`x-podium-lost-reason`); a row with the
 *   reason and no files tells readers it will not come.
 *
 * - IMAGES (POD-9064): an image's preview is uploaded first as a body of its own; each part of
 *   the image names it in `x-podium-body-preview`, and the last part's commit links it, after
 *   checking it is a stored WebP body of the same session. `PUT …/<sha256>/preview-only`: an
 *   image larger than the server keeps; its true size, media type and preview make its row.
 *
 * While the person keeps transcripts off the server (`chat-history/copies.ts`) nothing is taken:
 * the state read, which every upload starts with, is refused with `copies-off` unless the body is
 * stored, and so is each part. The lost report still is: it tells readers the body will not come.
 *
 * Parts without a row are orphans the file audit removes a day later.
 */
import { createHash } from 'node:crypto'
import type { BlobStore } from '@podium/blob-store'
import { BlobConditionFailed } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import {
  IMAGE_PREVIEW_MEDIA_TYPE,
  IMAGE_WHOLE_MAX_BYTES,
  type MachineId,
  OUTPUT_BODY_PART_BYTES,
  type SessionId,
} from '@podium/model'
import {
  CHAT_BODY_BYTES_HEADER,
  CHAT_BODY_LOST_REASON_HEADER,
  CHAT_BODY_LOST_REASONS,
  CHAT_BODY_MEDIA_TYPE_HEADER,
  CHAT_BODY_PREVIEW_HEADER,
  type ChatBodyUploadAnswer,
  COPIES_OFF_REASON,
  isChatBodySha256,
} from '@podium/protocol'
import { MACHINE_UPLOAD_SHA256_HEADER } from '@podium/protocol/daemon'
import type { Context, Hono } from 'hono'
import type { SessionStore } from '../../store'
import { chatBodyPartKey } from '../../store/chat-bodies'
import { keepsTranscriptCopies } from '../chat-history/copies'
import { verifyMachineUploadToken } from '../chat-history/upload-token'

const log = createLogger('server:chat-bodies')

export const CHAT_BODY_STATE_ROUTE = '/machine-upload/chat-body/:sessionId/:sha256'
export const CHAT_BODY_PART_ROUTE = '/machine-upload/chat-body/:sessionId/:sha256/:part'

/** A body the daemon keeps is at most two ends of 25 MB: no part number reaches this. */
const MAX_PARTS = 64
const PART = /^(?:0|[1-9][0-9]?)$/
const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:;\s*[a-z0-9_-]+=[a-z0-9_.-]+)*$/i

/** What the route needs of the request's workspace. */
export interface ChatBodyUploadWorkspace {
  readonly id: string
  readonly store: Pick<
    SessionStore,
    'chatBodies' | 'database' | 'machines' | 'secrets' | 'sessions' | 'settings' | 'transact'
  >
  readonly files: Pick<BlobStore, 'head' | 'put' | 'get' | 'conditionalWrites'>
}

export interface ChatBodyUploadRouteOptions {
  readonly workspaceOf: (request: Request) => ChatBodyUploadWorkspace
  readonly now?: () => number
}

type Refuse = (status: 400 | 401 | 403 | 404 | 409 | 413, reason: string) => Response

export function registerChatBodyUploadRoute(app: Hono, options: ChatBodyUploadRouteOptions): void {
  const now = options.now ?? Date.now

  /** The token, its machine, the session: the session id, or the refusal. */
  const admit = async (
    c: Context,
    workspace: ChatBodyUploadWorkspace,
    refuse: Refuse,
  ): Promise<{ sessionId: SessionId; sha256: string } | Response> => {
    const store = workspace.store
    const token = c.req.header('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1]
    if (!token) return refuse(401, 'no token')
    const verified = verifyMachineUploadToken(
      await store.secrets.machineUploadTokenKey(),
      token,
      workspace.id,
      now(),
    )
    if (!verified.ok) return refuse(401, verified.reason)
    const machineId: MachineId = verified.claims.machineId
    const machine = await store.machines.getMachine(machineId)
    if (!machine || machine.revokedAt || machine.supersededBy) return refuse(403, 'machine revoked')
    const sha256 = c.req.param('sha256') ?? ''
    if (!isChatBodySha256(sha256)) return refuse(400, 'bad sha256')
    const sessionId = c.req.param('sessionId') as SessionId
    const session = await store.sessions.getSession(sessionId)
    if (!session || session.deletedAt) return refuse(404, 'no-session')
    if (session.machineId !== machineId) return refuse(403, 'other-machine')
    return { sessionId, sha256 }
  }

  app.get(CHAT_BODY_STATE_ROUTE, async (c) => {
    const answer = (body: ChatBodyUploadAnswer, status: 200 | 400 | 401 | 403 | 404 = 200) =>
      c.json(body, status)
    const refuse: Refuse = (status, reason) => c.json({ ok: false, reason }, status)
    const workspace = options.workspaceOf(c.req.raw)
    const admitted = await admit(c, workspace, refuse)
    if (admitted instanceof Response) return admitted
    const { sessionId, sha256 } = admitted
    const row = await workspace.store.chatBodies.get(sessionId, sha256)
    if (row) return answer({ ok: true, state: row.lostReason ? 'lost' : 'stored' })
    if (!(await keepsTranscriptCopies(workspace.store))) return refuse(403, COPIES_OFF_REASON)
    const have: number[] = []
    for (let part = 0; part < MAX_PARTS; part++) {
      if ((await workspace.files.head(chatBodyPartKey(sessionId, sha256, part))) === undefined)
        break
      have.push(part)
    }
    return answer({ ok: true, state: 'missing', have })
  })

  app.put(CHAT_BODY_PART_ROUTE, async (c) => {
    const refuse: Refuse = (status, reason) => c.json({ ok: false, reason }, status)
    const answer = (body: ChatBodyUploadAnswer) => c.json(body, 200)
    const workspace = options.workspaceOf(c.req.raw)
    const admitted = await admit(c, workspace, refuse)
    if (admitted instanceof Response) return admitted
    const { sessionId, sha256 } = admitted
    const store = workspace.store
    const partText = c.req.param('part') ?? ''

    if (partText === 'lost') {
      const reason = c.req.header(CHAT_BODY_LOST_REASON_HEADER) ?? ''
      if (!(CHAT_BODY_LOST_REASONS as readonly string[]).includes(reason))
        return refuse(400, 'bad reason')
      await store.transact(
        async () => await store.chatBodies.markLost(sessionId, sha256, reason, now()),
      )
      log.info('tool output body lost', { sessionId, reason })
      return answer({ ok: true, state: 'lost' })
    }

    if (!(await keepsTranscriptCopies(store))) return refuse(403, COPIES_OFF_REASON)

    if (partText === 'preview-only') {
      const bytesText = c.req.header(CHAT_BODY_BYTES_HEADER) ?? ''
      if (!/^[0-9]{1,12}$/.test(bytesText)) return refuse(400, 'bad size')
      const total = Number(bytesText)
      if (total <= IMAGE_WHOLE_MAX_BYTES) return refuse(400, 'kept whole')
      const mediaType = c.req.header(CHAT_BODY_MEDIA_TYPE_HEADER) ?? ''
      if (!/^image\/[a-z0-9.+-]+$/i.test(mediaType)) return refuse(400, 'bad media type')
      const preview = await previewOf(c, store, sessionId)
      if (preview instanceof Response) return preview
      if (!preview) return refuse(400, 'no preview')
      await store.transact(
        async () =>
          await store.chatBodies.storePreviewOnly(sessionId, {
            sha256,
            bytes: total,
            mediaType,
            previewSha256: preview,
            storedAt: now(),
          }),
      )
      log.info('image kept as its preview', { sessionId, bytes: total })
      return answer({ ok: true, state: 'stored' })
    }

    if (!PART.test(partText)) return refuse(400, 'bad part')
    const part = Number(partText)
    const bytesText = c.req.header(CHAT_BODY_BYTES_HEADER) ?? ''
    if (!/^[0-9]{1,12}$/.test(bytesText)) return refuse(400, 'bad size')
    const total = Number(bytesText)
    const parts = Math.max(1, Math.ceil(total / OUTPUT_BODY_PART_BYTES))
    if (total === 0 || parts > MAX_PARTS || part >= parts) return refuse(400, 'bad part')
    const mediaType = c.req.header(CHAT_BODY_MEDIA_TYPE_HEADER) ?? ''
    if (mediaType.length > 128 || !MEDIA_TYPE.test(mediaType)) return refuse(400, 'bad media type')
    const partSha = c.req.header(MACHINE_UPLOAD_SHA256_HEADER)?.toLowerCase() ?? ''
    if (!isChatBodySha256(partSha)) return refuse(400, 'bad sha256')
    const previewSha = c.req.header(CHAT_BODY_PREVIEW_HEADER)?.toLowerCase()
    if (previewSha !== undefined && (!isChatBodySha256(previewSha) || previewSha === sha256))
      return refuse(400, 'bad preview')

    // Stored already: nothing to read.
    const before = await store.chatBodies.get(sessionId, sha256)
    if (before && !before.lostReason) {
      await c.req.raw.body?.cancel().catch(() => undefined)
      return answer({ ok: true, state: 'stored' })
    }

    const expected =
      part < parts - 1 ? OUTPUT_BODY_PART_BYTES : total - (parts - 1) * OUTPUT_BODY_PART_BYTES
    const bytes = await bodyWithin(c.req.raw, expected)
    if (!bytes) return refuse(413, 'too large')
    if (bytes.byteLength !== expected) return refuse(400, 'part size differs')
    if (sha256Hex(bytes) !== partSha) return refuse(400, 'sha256 differs')
    // The part, outside any transaction, once.
    const key = chatBodyPartKey(sessionId, sha256, part)
    const written = await writeOnce(workspace.files, key, bytes)
    if (!written) return refuse(409, 'part differs')
    if (part < parts - 1) return answer({ ok: true, state: 'part' })

    // The last part: every part in, and the whole body is the one named.
    const whole = createHash('sha256')
    for (let n = 0; n < parts; n++) {
      const found = n === part ? { bytes } : await readPart(workspace.files, sessionId, sha256, n)
      if (!found) return refuse(409, `part ${n} missing`)
      whole.update(found.bytes)
    }
    if (whole.digest('hex') !== sha256) return refuse(400, 'body sha256 differs')
    const preview = await previewOf(c, store, sessionId)
    if (preview instanceof Response) return preview
    await store.transact(
      async () =>
        await store.chatBodies.store(sessionId, {
          sha256,
          bytes: total,
          mediaType,
          parts,
          storedAt: now(),
          ...(preview ? { previewSha256: preview } : {}),
        }),
    )
    log.info('tool output body stored', { sessionId, bytes: total, parts })
    return answer({ ok: true, state: 'stored' })
  })
}

/**
 * The preview an image's upload names (`x-podium-body-preview`), checked: a stored WebP body of
 * the same session. Undefined when none is named; a 409 while it is not in (the daemon sends it
 * first, so this is a retry's race), a 400 when it is not a preview.
 */
async function previewOf(
  c: Context,
  store: ChatBodyUploadWorkspace['store'],
  sessionId: SessionId,
): Promise<string | undefined | Response> {
  const sha = c.req.header(CHAT_BODY_PREVIEW_HEADER)?.toLowerCase()
  if (sha === undefined) return undefined
  if (!isChatBodySha256(sha)) return c.json({ ok: false, reason: 'bad preview' }, 400)
  const row = await store.chatBodies.get(sessionId, sha)
  if (!row || row.lostReason) return c.json({ ok: false, reason: 'preview missing' }, 409)
  if (row.mediaType !== IMAGE_PREVIEW_MEDIA_TYPE)
    return c.json({ ok: false, reason: 'not a preview' }, 400)
  return sha
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function readPart(
  files: ChatBodyUploadWorkspace['files'],
  sessionId: SessionId,
  sha256: string,
  part: number,
): Promise<{ bytes: Uint8Array } | undefined> {
  const found = await files.get(chatBodyPartKey(sessionId, sha256, part))
  if (!found) return undefined
  return { bytes: new Uint8Array(await new Response(found.body).arrayBuffer()) }
}

/** Write the part once. False when a part already there holds other bytes. */
async function writeOnce(
  files: ChatBodyUploadWorkspace['files'],
  key: ReturnType<typeof chatBodyPartKey>,
  bytes: Uint8Array,
): Promise<boolean> {
  if ((await files.head(key)) === undefined) {
    try {
      await files.put(key, bytes, {
        contentType: 'application/octet-stream',
        ...(files.conditionalWrites ? { ifAbsent: true as const } : {}),
      })
      return true
    } catch (error) {
      if (!(error instanceof BlobConditionFailed)) throw error
    }
  }
  const found = await files.get(key)
  if (!found) throw new Error(`body part ${key} vanished while it was written`)
  return (
    sha256Hex(new Uint8Array(await new Response(found.body).arrayBuffer())) === sha256Hex(bytes)
  )
}

/** The request's body, at most `limit` bytes; undefined when it is larger. */
async function bodyWithin(request: Request, limit: number): Promise<Uint8Array | undefined> {
  const length = request.headers.get('content-length')
  if (length !== null && /^\d+$/.test(length) && Number(length) > limit) return undefined
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const parts: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const read = await reader.read()
    if (read.done) break
    bytes += read.value.byteLength
    if (bytes > limit) {
      void reader.cancel()
      return undefined
    }
    parts.push(read.value)
  }
  const out = new Uint8Array(bytes)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}
