/**
 * LONG TOOL OUTPUT, STORED APART FROM ITS ITEM (POD-9059).
 *
 * An item whose output is longer than 4 kB carries a preview and a reference
 * (`toolExecution.output.body`, `@podium/model` `TranscriptOutputBody`). The whole text, its
 * "body", goes its own way:
 *
 * - THE UPLOAD. The daemon sends the body to the api role after the item, in parts of exactly
 *   `OUTPUT_BODY_PART_BYTES` (4 MiB) but the last: `PUT /machine-upload/chat-body/<session>/
 *   <sha256>/<part>`, the machine upload token (POD-9060) as the bearer, the part's SHA-256 in
 *   `x-podium-sha256` and the whole body's size and media type in
 *   {@link CHAT_BODY_BYTES_HEADER} and {@link CHAT_BODY_MEDIA_TYPE_HEADER}. Each part lands as
 *   `chat-bodies/<session>/<sha256>/<part>` in the workspace's file storage. When the last part is
 *   in, the api role checks the whole body's SHA-256 and inserts the `chat_bodies` row; the same
 *   body again is answered as stored. `GET` on `…/<sha256>` says what the server holds, so a
 *   retry sends only the parts it lacks. A body the daemon had to drop is reported with
 *   `PUT …/<sha256>/lost` and {@link CHAT_BODY_LOST_REASON_HEADER}.
 * - THE READ. `GET /files/chat-body/<session>/<sha256>` serves the body by byte range to anyone
 *   who may read the session; 404 with `{ state: 'pending' }` while it is on its way, 410 with
 *   `{ state: 'lost' }` when it will not come.
 */
import { z } from 'zod'

/** The upload's header: the size of the whole stored body, in bytes. */
export const CHAT_BODY_BYTES_HEADER = 'x-podium-body-bytes'
/** The upload's header: the body's media type. */
export const CHAT_BODY_MEDIA_TYPE_HEADER = 'x-podium-body-media-type'
/** The lost report's header: why the body will not come. */
export const CHAT_BODY_LOST_REASON_HEADER = 'x-podium-lost-reason'
/** The read's answer header: the size of the whole stored body. */
export const CHAT_BODY_TOTAL_HEADER = 'x-podium-body-total'

/** Why a body will not come. `dropped`: more bodies waited on the daemon than it keeps. */
export const CHAT_BODY_LOST_REASONS = ['dropped'] as const
export type ChatBodyLostReason = (typeof CHAT_BODY_LOST_REASONS)[number]

const SHA256 = /^[0-9a-f]{64}$/

/** The upload path of one part, or of the body's state (no part). */
export function chatBodyUploadPath(
  sessionId: string,
  sha256: string,
  part?: number | 'lost',
): string {
  const base = `/machine-upload/chat-body/${encodeURIComponent(sessionId)}/${sha256}`
  return part === undefined ? base : `${base}/${part}`
}

/** The path a client app reads a body from. */
export function chatBodyReadPath(sessionId: string, sha256: string): string {
  return `/files/chat-body/${encodeURIComponent(sessionId)}/${sha256}`
}

export function isChatBodySha256(value: string): boolean {
  return SHA256.test(value)
}

/** What the server holds of a body: the upload's answers. */
export const ChatBodyUploadAnswer = z.union([
  z.object({
    ok: z.literal(true),
    /** `stored`: the body is whole and checked; `part`: this part is in, others are not;
     *  `missing`: no row yet (`have` lists the parts in); `lost`: reported lost. */
    state: z.enum(['stored', 'part', 'missing', 'lost']),
    have: z.array(z.number().int().nonnegative()).max(64).optional(),
  }),
  z.object({ ok: z.literal(false), reason: z.string().max(200) }),
])
export type ChatBodyUploadAnswer = z.infer<typeof ChatBodyUploadAnswer>

/** The read's answer when there are no bytes to serve. */
export const ChatBodyReadState = z.object({
  state: z.enum(['pending', 'lost']),
  reason: z.string().max(200).optional(),
})
export type ChatBodyReadState = z.infer<typeof ChatBodyReadState>
