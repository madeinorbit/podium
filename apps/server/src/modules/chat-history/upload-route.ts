/**
 * THE MACHINE UPLOAD ROUTE (POD-9060): `PUT /machine-upload/history/<session>/<first>/<last>`.
 *
 * A daemon uploads one pack file of a session's history from before the item store. Served by
 * the api role, from the database and the workspace's file storage only; nothing is kept between
 * two requests. Every request:
 *
 * 1. proves a machine upload token of the workspace the edge bound the request to
 *    (`upload-token.ts`), and that its machine is neither revoked nor superseded;
 * 2. names a session of that machine, and the seq its history was numbered below
 *    ({@link CHAT_HISTORY_BELOW_HEADER}): the session must still stand there;
 * 3. carries at most {@link MACHINE_UPLOAD_MAX_BYTES}, whose SHA-256 is the one named
 *    ({@link MACHINE_UPLOAD_SHA256_HEADER}), and which is a pack file of exactly the range named,
 *    every item with rev 0, its key the item's own (`chatItemKey`), each key once.
 *
 * The same range with the same file again is answered as done; the same range with another
 * file, or a range that meets a stored one, is refused. The file is written first, outside any
 * transaction; the row goes in one short commit that checks the range again. A file left without
 * a row (a refusal between the two, a crash) is an orphan the file audit removes.
 */
import type { BlobStore } from '@podium/blob-store'
import { BlobConditionFailed } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import { type MachineId, type SessionId, TranscriptItem } from '@podium/model'
import {
  CHAT_HISTORY_BELOW_HEADER,
  MACHINE_UPLOAD_MAX_BYTES,
  MACHINE_UPLOAD_SHA256_HEADER,
} from '@podium/protocol/daemon'
import { chatPackSha256, decodeChatPackWithHeader } from '@podium/runtime/chat-pack'
import type { Context, Hono } from 'hono'
import type { SessionStore } from '../../store'
import type { ChatHistoryBelow } from '../../store/chat-history'
import { chatItemKey } from '../../store/chat-items'
import { chatPackKey } from '../../store/chat-pack-file'
import { verifyMachineUploadToken } from './upload-token'

const log = createLogger('server:machine-upload')

export const CHAT_HISTORY_UPLOAD_ROUTE = '/machine-upload/history/:sessionId/:first/:last'

/** What the route needs of the request's workspace. */
export interface MachineUploadWorkspace {
  readonly id: string
  readonly store: Pick<SessionStore, 'chatHistory' | 'machines' | 'secrets' | 'transact'>
  readonly files: Pick<BlobStore, 'head' | 'put' | 'get' | 'conditionalWrites'>
}

export interface MachineUploadRouteOptions {
  /** The workspace the edge bound `request` to. */
  readonly workspaceOf: (request: Request) => MachineUploadWorkspace
  readonly now?: () => number
}

const SEQ = /^-?(?:0|[1-9][0-9]{0,15})$/
const SHA256 = /^[0-9a-f]{64}$/

/** The request's body, at most `limit` bytes; undefined when it is larger. */
async function bodyWithin(request: Request, limit: number): Promise<Uint8Array | undefined> {
  const length = request.headers.get('content-length')
  if (length !== null && /^\d+$/.test(length) && Number(length) > limit) return undefined
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const parts: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    bytes += part.value.byteLength
    if (bytes > limit) {
      void reader.cancel()
      return undefined
    }
    parts.push(part.value)
  }
  const out = new Uint8Array(bytes)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

/** Why a file is not the pack its path names; undefined when it is. */
async function packProblem(
  bytes: Uint8Array,
  first: number,
  last: number,
): Promise<{ problem: string } | { items: number }> {
  let decoded: Awaited<ReturnType<typeof decodeChatPackWithHeader>>
  try {
    decoded = await decodeChatPackWithHeader(bytes)
  } catch {
    return { problem: 'not a pack file' }
  }
  const { header, items } = decoded
  if (header.first !== first || header.last !== last) return { problem: 'range differs' }
  if (items[0]?.seq !== first || items.at(-1)?.seq !== last) return { problem: 'range differs' }
  const keys = new Set<string>()
  let previous: number | undefined
  for (const entry of items) {
    if (!Number.isSafeInteger(entry.seq) || (previous !== undefined && entry.seq <= previous))
      return { problem: 'seqs do not rise' }
    previous = entry.seq
    if (entry.rev !== 0) return { problem: 'a history item takes rev 0' }
    const parsed = TranscriptItem.safeParse(entry.item)
    if (!parsed.success) return { problem: 'not a conversation item' }
    const keyed = chatItemKey(parsed.data)
    if ('refused' in keyed || keyed.key !== entry.key) return { problem: 'item key differs' }
    if (keys.has(entry.key)) return { problem: 'a key twice' }
    keys.add(entry.key)
  }
  return { items: items.length }
}

export function registerMachineUploadRoute(app: Hono, options: MachineUploadRouteOptions): void {
  const now = options.now ?? Date.now
  app.put(CHAT_HISTORY_UPLOAD_ROUTE, async (c: Context) => {
    const refuse = (status: 400 | 401 | 403 | 404 | 409 | 413, reason: string) =>
      c.json({ ok: false, reason }, status)
    const workspace = options.workspaceOf(c.req.raw)
    const store = workspace.store

    // 1. The token, and its machine.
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

    // 2. What the path and headers name.
    const sessionId = c.req.param('sessionId') as SessionId
    const firstText = c.req.param('first')
    const lastText = c.req.param('last')
    if (!firstText || !lastText || !SEQ.test(firstText) || !SEQ.test(lastText))
      return refuse(400, 'bad range')
    const first = Number(firstText)
    const last = Number(lastText)
    if (first > last || last > 0) return refuse(400, 'bad range')
    const sha256 = c.req.header(MACHINE_UPLOAD_SHA256_HEADER)?.toLowerCase()
    if (!sha256 || !SHA256.test(sha256)) return refuse(400, 'bad sha256')
    const belowText = c.req.header(CHAT_HISTORY_BELOW_HEADER)
    let below: ChatHistoryBelow
    if (belowText === 'none') below = 'none'
    else if (belowText !== undefined && SEQ.test(belowText)) below = Number(belowText)
    else return refuse(400, 'bad below')

    // 3. The session and the range, before the body is read.
    const range = { firstSeq: first, lastSeq: last, sha256 }
    const before = await store.chatHistory.checkRange(sessionId, machineId, below, range)
    if (before.kind === 'done') return c.json({ ok: true, state: 'done' })
    if (before.kind === 'refused') return refusal(c, before.reason)

    // 4. The body.
    const bytes = await bodyWithin(c.req.raw, MACHINE_UPLOAD_MAX_BYTES)
    if (!bytes) return refuse(413, 'too large')
    if (chatPackSha256(bytes) !== sha256) return refuse(400, 'sha256 differs')
    const checked = await packProblem(bytes, first, last)
    if ('problem' in checked) return refuse(400, checked.problem)

    // 5. The file, outside any transaction; then the row, checked again.
    const fileKey = chatPackKey(sessionId, first, sha256)
    await writeOnce(workspace.files, fileKey, bytes, sha256)
    const stored = await store.transact(
      async () =>
        await store.chatHistory.insert(sessionId, machineId, below, {
          ...range,
          fileKey,
          bytes: bytes.byteLength,
          items: checked.items,
        }),
    )
    if (stored.kind === 'refused') return refusal(c, stored.reason)
    log.info('history pack stored', { sessionId, machineId, first, last, bytes: bytes.byteLength })
    return c.json({ ok: true, state: stored.kind === 'done' ? 'done' : 'stored' })
  })
}

function refusal(c: Context, reason: string) {
  const status = reason === 'no-session' ? 404 : reason === 'other-machine' ? 403 : 409
  return c.json({ ok: false, reason }, status)
}

/** Write the file once; a file already under the key must hold these bytes (its key names them). */
async function writeOnce(
  files: MachineUploadWorkspace['files'],
  key: ReturnType<typeof chatPackKey>,
  bytes: Uint8Array,
  sha256: string,
): Promise<void> {
  if ((await files.head(key)) === undefined) {
    try {
      await files.put(key, bytes, {
        contentType: 'application/zstd',
        ...(files.conditionalWrites ? { ifAbsent: true as const } : {}),
      })
      return
    } catch (error) {
      if (!(error instanceof BlobConditionFailed)) throw error
    }
  }
  const found = await files.get(key)
  if (!found) throw new Error(`pack file ${key} vanished while it was written`)
  if (chatPackSha256(new Uint8Array(await new Response(found.body).arrayBuffer())) !== sha256)
    throw new Error(`pack file ${key} holds other bytes; a pack file is never overwritten`)
}
