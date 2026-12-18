/**
 * AN IMAGE'S PREVIEW (POD-9064), made on the daemon before the image is uploaded.
 *
 * WebP, its longest side at most {@link IMAGE_PREVIEW_LONGEST_SIDE} (never enlarged), at most
 * {@link IMAGE_PREVIEW_MAX_BYTES}: the quality is lowered first, then the size halved, until it
 * fits. The decoder and encoder are Bun's own (`Bun.Image`: libjpeg-turbo, libspng, libwebp,
 * linked into the runtime), so they run inside the compiled daemon on every platform it ships
 * for, with no native module; EXIF orientation is applied. GIF gives its first frame.
 *
 * A decode that fails (a damaged file, a format the codecs lack) gives no preview: the image is
 * still stored and a client shows the image itself in the space its size reserves.
 */
import { createLogger } from '@podium/logger'
import { IMAGE_PREVIEW_LONGEST_SIDE, IMAGE_PREVIEW_MAX_BYTES } from '@podium/model'

const log = createLogger('daemon:chat-bodies')

/** Qualities tried at each size, best first. */
const QUALITIES = [80, 60, 40, 20] as const
/** The smallest longest side tried before giving up. */
const SMALLEST_SIDE = 32
/** No image the daemon previews is larger than this many pixels (a header can claim anything). */
const MAX_PIXELS = 200_000_000

export type MakeImagePreview = (input: string | Uint8Array) => Promise<Uint8Array | undefined>

interface BunImage {
  resize(width: number, height: number, options: Record<string, unknown>): BunImage
  webp(options: { quality: number }): BunImage
  bytes(): Promise<Uint8Array>
}
type BunImageClass = new (
  input: string | Uint8Array,
  options?: { maxPixels?: number; autoOrient?: boolean },
) => BunImage

/** Whether this runtime has the image codecs (Bun 1.4 and later). */
export function imageCodecs(): BunImageClass | undefined {
  const image = (globalThis as { Bun?: { Image?: unknown } }).Bun?.Image
  return typeof image === 'function' ? (image as BunImageClass) : undefined
}

/** The preview of an image (its bytes, or the path of a file holding them), or undefined. */
export const makeImagePreview: MakeImagePreview = async (input) => {
  const Image = imageCodecs()
  if (!Image) return undefined
  try {
    for (let side = IMAGE_PREVIEW_LONGEST_SIDE; side >= SMALLEST_SIDE; side = Math.floor(side / 2))
      for (const quality of QUALITIES) {
        const bytes = await new Image(input, { maxPixels: MAX_PIXELS, autoOrient: true })
          .resize(side, side, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality })
          .bytes()
        if (bytes.byteLength <= IMAGE_PREVIEW_MAX_BYTES) return bytes
      }
    return undefined
  } catch (err) {
    log.warn('an image preview could not be made', { err })
    return undefined
  }
}
