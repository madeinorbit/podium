/**
 * TEST IMAGES (POD-9064): deterministic pictures built in the test, so no binary fixture is
 * committed. A noisy PNG (its preview has to give up quality and size to fit in 60 kB), and a
 * JPEG carrying an EXIF orientation, so the upright size differs from the stored one.
 */
import { deflateSync } from 'node:zlib'

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.byteLength)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)))
  return out
}

/** A `width` × `height` RGB PNG of seeded noise over a gradient. */
export function noisyPng(width: number, height: number, seed = 1): Uint8Array {
  let state = seed >>> 0 || 1
  const random = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) & 0xff
  }
  const raw = new Uint8Array(height * (1 + width * 3))
  let at = 0
  for (let y = 0; y < height; y++) {
    raw[at++] = 0
    for (let x = 0; x < width; x++) {
      raw[at++] = ((x * 255) / width + random() / 2) & 0xff
      raw[at++] = ((y * 255) / height + random() / 2) & 0xff
      raw[at++] = random()
    }
  }
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header[8] = 8 // bit depth
  header[9] = 2 // RGB
  const parts = [
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(deflateSync(raw, { level: 1 }))),
    chunk('IEND', new Uint8Array()),
  ]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/** A JPEG with an APP1 EXIF block naming `orientation`, right after its start marker. */
export function withExifOrientation(jpeg: Uint8Array, orientation: number): Uint8Array {
  // Big-endian TIFF with one IFD entry: Orientation (0x0112), SHORT, count 1.
  const tiff = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1]
  tiff.push(0, orientation, 0, 0, 0, 0, 0, 0)
  const payload = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff]
  const length = payload.length + 2
  const app1 = [0xff, 0xe1, (length >> 8) & 0xff, length & 0xff, ...payload]
  const out = new Uint8Array(jpeg.byteLength + app1.length)
  out.set(jpeg.subarray(0, 2))
  out.set(app1, 2)
  out.set(jpeg.subarray(2), 2 + app1.length)
  return out
}

type BunImageCtor = new (
  input: Uint8Array,
) => { jpeg(o?: { quality?: number }): { bytes(): Promise<Uint8Array> } }

/** A JPEG of `png`, encoded by Bun's own codecs. */
export async function jpegOf(png: Uint8Array): Promise<Uint8Array> {
  const Image = (globalThis as unknown as { Bun: { Image: BunImageCtor } }).Bun.Image
  return await new Image(png).jpeg({ quality: 90 }).bytes()
}

/** Width, height and format of an encoded image, as Bun's codecs read it (EXIF applied). */
export async function decodedSize(
  bytes: Uint8Array,
): Promise<{ width: number; height: number; format: string }> {
  const Image = (
    globalThis as unknown as {
      Bun: {
        Image: new (
          input: Uint8Array,
        ) => { metadata(): Promise<{ width: number; height: number; format: string }> }
      }
    }
  ).Bun.Image
  return await new Image(bytes).metadata()
}
