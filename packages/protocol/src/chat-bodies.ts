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
 * - AN IMAGE (POD-9064) is a body too. Its preview (WebP, at most 60 kB) goes first, as a body of
 *   its own; then each part of the image names it in {@link CHAT_BODY_PREVIEW_HEADER}, and the
 *   image's row links it. An image larger than the server keeps sends no parts:
 *   `PUT …/<sha256>/preview-only` with its true size, media type and preview, and its row holds
 *   only those. An image whose preview could not be made goes without the header.
 * - THE READ. `GET /files/chat-body/<session>/<sha256>` serves the body by byte range to anyone
 *   who may read the session; 404 with `{ state: 'pending' }` while it is on its way, 410 with
 *   `{ state: 'lost' }` when it will not come (`reason: 'too-large'` for an image of which only
 *   the preview is kept). `GET …/<sha256>/preview` serves an image's preview; 404 with
 *   `{ state: 'none' }` when the image has none.
 */
import { z } from 'zod'

/** The upload's header: the size of the whole stored body, in bytes. */
export const CHAT_BODY_BYTES_HEADER = 'x-podium-body-bytes'
/** The upload's header: the body's media type. */
export const CHAT_BODY_MEDIA_TYPE_HEADER = 'x-podium-body-media-type'
/** The lost report's header: why the body will not come. */
export const CHAT_BODY_LOST_REASON_HEADER = 'x-podium-lost-reason'
/** An image's upload header (POD-9064): the SHA-256 of its preview, uploaded before it. */
export const CHAT_BODY_PREVIEW_HEADER = 'x-podium-body-preview'
/** The read's answer header: the size of the whole stored body. */
export const CHAT_BODY_TOTAL_HEADER = 'x-podium-body-total'

/** Why a body will not come. `dropped`: more bodies waited on the daemon than it keeps.
 *  `too-large`: an image larger than the server keeps (POD-9064); with a preview its row says so
 *  through `preview-only`, without one through this report.
 *  `copies-off`: the person turned copies of transcripts off while it waited (POD-9520). */
export const CHAT_BODY_LOST_REASONS = ['dropped', 'too-large', 'copies-off'] as const
export type ChatBodyLostReason = (typeof CHAT_BODY_LOST_REASONS)[number]

/** A machine upload's refusal while copies of transcripts are off (POD-9520): nothing was taken,
 *  and nothing will be until they are on again. */
export const COPIES_OFF_REASON = 'copies-off' satisfies ChatBodyLostReason

const SHA256 = /^[0-9a-f]{64}$/

/** The upload path of one part, or of the body's state (no part). */
export function chatBodyUploadPath(
  sessionId: string,
  sha256: string,
  part?: number | 'lost' | 'preview-only',
): string {
  const base = `/machine-upload/chat-body/${encodeURIComponent(sessionId)}/${sha256}`
  return part === undefined ? base : `${base}/${part}`
}

/** The path a client app reads a body from. */
export function chatBodyReadPath(sessionId: string, sha256: string): string {
  return `/files/chat-body/${encodeURIComponent(sessionId)}/${sha256}`
}

/** The path a client app reads an image's preview from (POD-9064). */
export function chatBodyPreviewReadPath(sessionId: string, sha256: string): string {
  return `${chatBodyReadPath(sessionId, sha256)}/preview`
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
  /** `none`: the image has no preview (its decode failed on the machine). */
  state: z.enum(['pending', 'lost', 'none']),
  reason: z.string().max(200).optional(),
})
export type ChatBodyReadState = z.infer<typeof ChatBodyReadState>
