/**
 * AN IMAGE'S KIND AND UPRIGHT SIZE FROM ITS HEADER (POD-9064), synchronously.
 *
 * The capture runs on the send path, synchronously, so items keep their order (`capture.ts`):
 * the size an image is shown at must be known before its item leaves, without decoding it. This
 * reads only the header: PNG `IHDR`, GIF's screen descriptor, WebP `VP8 `/`VP8L`/`VP8X`, BMP's
 * info header, and JPEG's frame header with the EXIF orientation from `APP1`. An orientation of
 * 5 to 8 turns the image a quarter, so width and height swap.
 *
 * A file that does not start with one of these signatures is not an image to us: it is never
 * stored, and its tag says "image not available".
 */

export interface ImageHeader {
  readonly format: 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp'
  readonly mediaType: string
  /** Upright: the EXIF orientation applied. */
  readonly width: number
  readonly height: number
}

/** Enough of a file's start to read any header here: JPEG's frame header can follow a large
 *  EXIF block or colour profile, and APP segments are at most 64 kB each. */
export const IMAGE_HEADER_WINDOW = 1024 * 1024
/** The bytes that say what a file is. */
export const IMAGE_SIGNATURE_BYTES = 12

const MEDIA: Record<ImageHeader['format'], string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
}

/** The image kind a file's first bytes name, or undefined when they name none we read. */
export function imageSignature(bytes: Uint8Array): ImageHeader['format'] | undefined {
  const at = (i: number) => bytes[i] ?? -1
  const ascii = (from: number, text: string) =>
    [...text].every((char, i) => at(from + i) === char.charCodeAt(0))
  if (at(0) === 0x89 && ascii(1, 'PNG\r\n\x1a\n')) return 'png'
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'jpeg'
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'gif'
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'webp'
  if (ascii(0, 'BM') && bytes.byteLength >= 26) return 'bmp'
  return undefined
}

/** The header of an image's first bytes ({@link IMAGE_HEADER_WINDOW} suffice), or undefined. */
export function readImageHeader(bytes: Uint8Array): ImageHeader | undefined {
  const format = imageSignature(bytes)
  if (!format) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let size: { width: number; height: number } | undefined
  try {
    size =
      format === 'png'
        ? png(view)
        : format === 'gif'
          ? { width: view.getUint16(6, true), height: view.getUint16(8, true) }
          : format === 'webp'
            ? webp(view)
            : format === 'bmp'
              ? bmp(view)
              : jpeg(view)
  } catch {
    // A header shorter than it says: not an image we can place.
    return undefined
  }
  if (!size || size.width <= 0 || size.height <= 0) return undefined
  return { format, mediaType: MEDIA[format], ...size }
}

function png(view: DataView): { width: number; height: number } | undefined {
  // 8-byte signature, then the IHDR chunk: length, "IHDR", width, height.
  if (view.getUint32(12) !== 0x49484452) return undefined
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

function webp(view: DataView): { width: number; height: number } | undefined {
  const chunk = view.getUint32(12)
  if (chunk === 0x56503820) {
    // "VP8 ": a key frame's start code at 23, then 14-bit width and height.
    if (view.getUint8(23) !== 0x9d || view.getUint8(24) !== 0x01 || view.getUint8(25) !== 0x2a)
      return undefined
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
  }
  if (chunk === 0x5650384c) {
    // "VP8L": signature 0x2f, then 14 bits width - 1, 14 bits height - 1.
    if (view.getUint8(20) !== 0x2f) return undefined
    const bits = view.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 0x56503858) {
    // "VP8X": 24-bit canvas width - 1 and height - 1 at 24 and 27.
    const u24 = (at: number) =>
      view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16)
    return { width: u24(24) + 1, height: u24(27) + 1 }
  }
  return undefined
}

function bmp(view: DataView): { width: number; height: number } | undefined {
  const infoSize = view.getUint32(14, true)
  if (infoSize === 12) return { width: view.getUint16(18, true), height: view.getUint16(20, true) }
  // A negative height is a top-down bitmap, the same size.
  return { width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) }
}

/** JPEG: walk the markers to the frame header; note the EXIF orientation on the way. */
function jpeg(view: DataView): { width: number; height: number } | undefined {
  let orientation = 1
  let at = 2
  while (at + 4 <= view.byteLength) {
    if (view.getUint8(at) !== 0xff) return undefined
    const marker = view.getUint8(at + 1)
    // Fill bytes and markers without a length.
    if (marker === 0xff) {
      at += 1
      continue
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return undefined
    const length = view.getUint16(at + 2)
    if (length < 2) return undefined
    const body = at + 4
    if (marker === 0xe1 && orientation === 1) orientation = exifOrientation(view, body, length - 2)
    // SOF0 to SOF15, but DHT (c4), JPG (c8) and DAC (cc).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = view.getUint16(body + 1)
      const width = view.getUint16(body + 3)
      return orientation >= 5 && orientation <= 8
        ? { width: height, height: width }
        : { width, height }
    }
    at += 2 + length
  }
  return undefined
}

/** The orientation tag (0x0112) of an APP1 `Exif` block; 1 when there is none. */
function exifOrientation(view: DataView, start: number, length: number): number {
  const end = Math.min(view.byteLength, start + length)
  if (start + 14 > end) return 1
  // "Exif\0\0"
  if (view.getUint32(start) !== 0x45786966 || view.getUint16(start + 4) !== 0) return 1
  const tiff = start + 6
  const order = view.getUint16(tiff)
  const little = order === 0x4949
  if (!little && order !== 0x4d4d) return 1
  const u16 = (at: number) => view.getUint16(at, little)
  const u32 = (at: number) => view.getUint32(at, little)
  if (u16(tiff + 2) !== 42) return 1
  const ifd = tiff + u32(tiff + 4)
  if (ifd + 2 > end) return 1
  const entries = u16(ifd)
  for (let i = 0; i < entries; i++) {
    const entry = ifd + 2 + i * 12
    if (entry + 12 > end) return 1
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8)
      return value >= 1 && value <= 8 ? value : 1
    }
  }
  return 1
}
