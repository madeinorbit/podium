/**
 * IMAGES IN A CONVERSATION (POD-9064): an image is a large body (POD-9059) with its upright size.
 *
 * An adapter that finds an image in a record tags the item (`tags`, `kind: 'image'`) and says
 * where the image's bytes are ({@link ImageSource}): in the record (base64), or in a file the
 * record names. Adapters never open files. Only the daemon resolves a source, before the item
 * leaves the machine, and removes it: the source is not part of the wire item.
 *
 * The daemon stores the image as a body (`chat-bodies`) and sets the tag's {@link TranscriptImage}:
 * the body's SHA-256, its true size and media type, and its width and height read from the file
 * header with the EXIF orientation applied, so a client can reserve the image's space before any
 * byte loads. A small WebP preview ({@link IMAGE_PREVIEW_LONGEST_SIDE}, at most
 * {@link IMAGE_PREVIEW_MAX_BYTES}) is its own body, linked from the image's `chat_bodies` row and
 * read through the image (`GET /files/chat-body/<session>/<sha256>/preview`). An image over
 * {@link IMAGE_WHOLE_MAX_BYTES} keeps only its preview and its true size (`kept: 'preview'`).
 *
 * A file the record names that is gone, or that is not an image, leaves the tag with its label
 * and `unavailable`: the chat says "image not available", once.
 */
import { z } from 'zod'

/** An image up to this size is kept whole; above it, only its preview and its true size. */
export const IMAGE_WHOLE_MAX_BYTES = 20 * 1000 * 1000
/** The preview's longest side, in pixels. */
export const IMAGE_PREVIEW_LONGEST_SIDE = 512
/** The preview's largest size, in bytes. */
export const IMAGE_PREVIEW_MAX_BYTES = 60 * 1000
/** The preview's media type. */
export const IMAGE_PREVIEW_MEDIA_TYPE = 'image/webp'

/** A dimension no image header the daemon reads can exceed (`0x3fff * 4`, generous). */
const DIMENSION = z.number().int().positive().max(1_000_000)

/** A stored image (wire): what the tag of an image whose bytes the daemon read carries. */
export const TranscriptImage = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** The image's true size, in bytes, also when only its preview is kept. */
  bytes: z.number().int().positive(),
  mediaType: z.string().min(1).max(128),
  /** Upright width and height: the EXIF orientation is applied. */
  width: DIMENSION,
  height: DIMENSION,
  /** `whole`: the image itself is stored; `preview`: it was larger than
   *  {@link IMAGE_WHOLE_MAX_BYTES} and only its preview is. */
  kept: z.enum(['whole', 'preview']),
})
export type TranscriptImage = z.infer<typeof TranscriptImage>

/**
 * WHERE AN ADAPTER FOUND AN IMAGE'S BYTES (daemon only, never on the wire), for the image tag at
 * index `tag` of the item's `tags`: base64 in the record, or a file the record names as this
 * item's image (an absolute path as recorded). The daemon reads a file only inside the session's
 * allowed folders after a real-path check, and only when it starts with an image signature.
 */
export type ImageSource = { readonly tag: number } & (
  | { readonly base64: string; readonly mediaType?: string }
  | { readonly file: string }
)

/** An item as an adapter returns it: the wire item and where its images' bytes are. */
export interface ImageSourceCarrier {
  imageSources?: readonly ImageSource[]
}

/** A `data:<type>;base64,<data>` URL split into its parts; undefined for anything else. */
export function parseBase64DataUrl(url: string): { mediaType: string; base64: string } | undefined {
  const match = /^data:([^;,]+)((?:;[^;,]+)*);base64,/i.exec(url)
  if (!match?.[1]) return undefined
  return { mediaType: match[1].toLowerCase(), base64: url.slice(match[0].length) }
}

/** A `file://` URI as a machine path; a plain path as itself; undefined for other schemes. */
export function filePathOfUri(uri: string): string | undefined {
  if (!/^[a-z][a-z0-9+.-]*:/i.test(uri) || /^[A-Za-z]:[\\/]/.test(uri)) return uri
  if (!uri.toLowerCase().startsWith('file://')) return undefined
  // file://host/path or file:///path: the path starts at the first slash after the host.
  const rest = uri.slice('file://'.length).replace(/[?#].*$/, '')
  const slash = rest.indexOf('/')
  if (slash < 0) return undefined
  try {
    const path = decodeURIComponent(rest.slice(slash))
    // file:///C:/x → C:/x on Windows paths.
    return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path
  } catch {
    return undefined
  }
}
