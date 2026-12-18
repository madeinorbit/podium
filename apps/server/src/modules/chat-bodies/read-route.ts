/**
 * THE BODY READ (POD-9059): `GET /files/chat-body/<session>/<sha256>`, by byte range.
 *
 * A client app opens a long tool output and reads its body here, a range at a time; nothing is
 * fetched before a person opens the item. Served by the api role from the `chat_bodies` row and
 * the workspace's file storage, so it answers with the machine off. Auth is the rest of
 * `/files/*`'s (the edge binds the workspace, `clientAuthGuard` the person); the session must be
 * one the person may read, or the answer is the same 404 as for a session that does not exist.
 *
 * - 200 / 206 with the bytes; `x-podium-body-total` is the whole stored body's size. A range is
 *   at most {@link CHAT_BODY_MAX_RANGE_BYTES}; no range is the whole body (copy all, download).
 * - 404 `{ state: 'pending' }`: the item names a body that is not in yet. The client asks again.
 * - 410 `{ state: 'lost' }`: the daemon reported it will not come; `reason: 'too-large'` for an
 *   image of which only the preview is kept (POD-9064).
 *
 * `GET …/<sha256>/preview` serves an image's preview (POD-9064), found through the image's row,
 * the same way; 404 `{ state: 'pending' }` while the image is not in, 404 `{ state: 'none' }`
 * when the image has no preview (the client shows the image itself).
 */
import type { BlobStore } from '@podium/blob-store'
import { OUTPUT_BODY_PART_BYTES, type SessionId } from '@podium/model'
import { CHAT_BODY_TOTAL_HEADER, type ChatBodyReadState, isChatBodySha256 } from '@podium/protocol'
import type { Context, Hono } from 'hono'
import { parseByteRange, resolveByteRange } from '../../http-byte-range'
import type { SessionStore } from '../../store'
import { type ChatBody, chatBodyPartKey } from '../../store/chat-bodies'

export const CHAT_BODY_READ_ROUTE = '/files/chat-body/:sessionId/:sha256'
export const CHAT_BODY_PREVIEW_ROUTE = '/files/chat-body/:sessionId/:sha256/preview'
/** The most one ranged answer carries. */
export const CHAT_BODY_MAX_RANGE_BYTES = 4 * 1024 * 1024

export interface ChatBodyReadWorkspace {
  readonly store: Pick<SessionStore, 'chatBodies'>
  readonly files: Pick<BlobStore, 'get'>
  /** Whether the request's person may read the session. */
  mayReadSession(request: Request, sessionId: SessionId): Promise<boolean>
}

export interface ChatBodyReadRouteOptions {
  readonly workspaceOf: (request: Request) => ChatBodyReadWorkspace
}

export function registerChatBodyReadRoute(app: Hono, options: ChatBodyReadRouteOptions): void {
  app.get(CHAT_BODY_READ_ROUTE, async (c: Context) => {
    const state = (body: ChatBodyReadState, status: 404 | 410) =>
      c.json(body, status, { 'cache-control': 'no-store' })
    const sessionId = c.req.param('sessionId') as SessionId
    const sha256 = c.req.param('sha256') ?? ''
    if (!isChatBodySha256(sha256)) return c.json({ error: 'not found' }, 404)
    const workspace = options.workspaceOf(c.req.raw)
    if (!(await workspace.mayReadSession(c.req.raw, sessionId)))
      return c.json({ error: 'not found' }, 404)
    const body = await workspace.store.chatBodies.get(sessionId, sha256)
    if (!body) return state({ state: 'pending' }, 404)
    if (body.lostReason) return state({ state: 'lost', reason: body.lostReason }, 410)
    return serve(c, workspace, sessionId, body)
  })

  app.get(CHAT_BODY_PREVIEW_ROUTE, async (c: Context) => {
    const state = (body: ChatBodyReadState, status: 404 | 410) =>
      c.json(body, status, { 'cache-control': 'no-store' })
    const sessionId = c.req.param('sessionId') as SessionId
    const sha256 = c.req.param('sha256') ?? ''
    if (!isChatBodySha256(sha256)) return c.json({ error: 'not found' }, 404)
    const workspace = options.workspaceOf(c.req.raw)
    if (!(await workspace.mayReadSession(c.req.raw, sessionId)))
      return c.json({ error: 'not found' }, 404)
    const image = await workspace.store.chatBodies.get(sessionId, sha256)
    if (!image) return state({ state: 'pending' }, 404)
    if (!image.previewSha256) {
      if (image.lostReason) return state({ state: 'lost', reason: image.lostReason }, 410)
      return state({ state: 'none' }, 404)
    }
    const preview = await workspace.store.chatBodies.get(sessionId, image.previewSha256)
    if (!preview || preview.lostReason) return state({ state: 'none' }, 404)
    return serve(c, workspace, sessionId, preview)
  })
}

/** A stored body's bytes, whole or the range the request names. */
function serve(
  c: Context,
  workspace: ChatBodyReadWorkspace,
  sessionId: SessionId,
  body: ChatBody,
): Response {
  const requested = parseByteRange(c.req.header('range'))
  if (requested === 'invalid') return c.body(null, 416, rangeHeaders(body))
  const range = requested
    ? resolveByteRange(requested, body.bytes, CHAT_BODY_MAX_RANGE_BYTES)
    : { offset: 0, length: body.bytes, end: body.bytes - 1 }
  if (range === 'unsatisfiable') return c.body(null, 416, rangeHeaders(body))
  const headers: Record<string, string> = {
    'content-type': body.mediaType,
    'content-length': String(range.length),
    'accept-ranges': 'bytes',
    // A body never changes: its name is its hash.
    'cache-control': 'private, max-age=31536000, immutable',
    [CHAT_BODY_TOTAL_HEADER]: String(body.bytes),
    'x-content-type-options': 'nosniff',
    ...(requested ? { 'content-range': `bytes ${range.offset}-${range.end}/${body.bytes}` } : {}),
  }
  return c.body(
    partsStream(workspace.files, sessionId, body, range.offset, range.length),
    requested ? 206 : 200,
    headers,
  )
}

function rangeHeaders(body: ChatBody): Record<string, string> {
  return { 'content-range': `bytes */${body.bytes}`, [CHAT_BODY_TOTAL_HEADER]: String(body.bytes) }
}

/** The body's bytes `[offset, offset + length)`, read part by part as the reader asks. */
function partsStream(
  files: ChatBodyReadWorkspace['files'],
  sessionId: SessionId,
  body: ChatBody,
  offset: number,
  length: number,
): ReadableStream<Uint8Array> {
  let at = offset
  const end = offset + length
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (at >= end) {
        controller.close()
        return
      }
      const part = Math.floor(at / OUTPUT_BODY_PART_BYTES)
      const within = at - part * OUTPUT_BODY_PART_BYTES
      const take = Math.min(OUTPUT_BODY_PART_BYTES - within, end - at)
      const found = await files.get(chatBodyPartKey(sessionId, body.sha256, part), {
        offset: within,
        length: take,
      })
      if (!found) {
        controller.error(new Error(`body part ${part} is missing`))
        return
      }
      const bytes = new Uint8Array(await new Response(found.body).arrayBuffer())
      if (bytes.byteLength !== take) {
        controller.error(new Error(`body part ${part} is shorter than its row says`))
        return
      }
      controller.enqueue(bytes)
      at += take
    },
  })
}
