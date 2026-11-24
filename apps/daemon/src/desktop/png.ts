/**
 * PNG ENCODING FOR DESKTOP FRAMES (POD-7526).
 *
 * The desktop's pixels come from X as 32-bit ZPixmap rows (blue, green, red,
 * pad on a little-endian server). A screenshot for the agent and a frame for the
 * live view are both 8-bit RGB PNGs, filtered with "Sub" (what a desktop's flat
 * regions compress best with for the least work) and deflated by zlib.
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

export function crc32(bytes: Uint8Array, seed = 0): number {
  let c = (seed ^ 0xffffffff) >>> 0
  for (let i = 0; i < bytes.length; i++) {
    c = (CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(data, crc32(head.subarray(4, 8))), 0)
  return Buffer.concat([head, data, crc])
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export interface PixelSource {
  readonly width: number
  readonly height: number
  /** Bytes per row. */
  readonly stride: number
  /** 4 bytes per pixel. */
  readonly data: Uint8Array
  /** Byte offsets of red, green and blue within a pixel. */
  readonly order: { r: number; g: number; b: number }
}

/** The usual order of a 24/32-bit TrueColor ZPixmap from a little-endian server. */
export const BGRX = { r: 2, g: 1, b: 0 } as const

/** Encode a rectangle of 32-bit pixels as an RGB PNG. */
export function encodePng(
  source: PixelSource,
  rect: { x: number; y: number; width: number; height: number } = {
    x: 0,
    y: 0,
    width: source.width,
    height: source.height,
  },
  level = 3,
): Buffer {
  const { width, height } = rect
  const rowBytes = width * 3
  const raw = Buffer.alloc((rowBytes + 1) * height)
  const { r, g, b } = source.order
  for (let y = 0; y < height; y++) {
    const out = y * (rowBytes + 1)
    raw[out] = 1 // filter: Sub
    let at = (rect.y + y) * source.stride + rect.x * 4
    let pr = 0
    let pg = 0
    let pb = 0
    for (let x = 0, o = out + 1; x < width; x++, at += 4, o += 3) {
      const cr = source.data[at + r] as number
      const cg = source.data[at + g] as number
      const cb = source.data[at + b] as number
      raw[o] = (cr - pr) & 0xff
      raw[o + 1] = (cg - pg) & 0xff
      raw[o + 2] = (cb - pb) & 0xff
      pr = cr
      pg = cg
      pb = cb
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.writeUInt8(8, 8) // bit depth
  header.writeUInt8(2, 9) // colour type: RGB
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
