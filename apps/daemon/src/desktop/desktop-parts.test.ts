import { chmodSync, mkdtempSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { xauthorityEntry } from './desktop'
import { keysymForChar, keysymForName, parseChord } from './keysyms'
import { capturesDiffer, desktopUnavailableReason, ownPrivateFolder } from './manager'
import { BGRX, crc32, encodePng } from './png'
import { Body, encodeRequest, pad4, parseSetup, setupRequest } from './x11'

describe('key names', () => {
  it('maps xdotool chords to keysyms, modifiers first', () => {
    expect(parseChord('Return')).toEqual([0xff0d])
    expect(parseChord('ctrl+l')).toEqual([0xffe3, 0x6c])
    expect(parseChord('ctrl+shift+T')).toEqual([0xffe3, 0xffe1, 0x54])
    expect(parseChord('alt+F4')).toEqual([0xffe9, 0xffc1])
    expect(parseChord('super')).toEqual([0xffeb])
    expect(parseChord('ctrl++')).toEqual([0xffe3, 0x2b])
    expect(parseChord('+')).toEqual([0x2b])
  })

  it('takes the browser key names the live view sends', () => {
    expect(keysymForName('Enter')).toBe(0xff0d)
    expect(keysymForName('ArrowLeft')).toBe(0xff51)
    expect(keysymForName('Backspace')).toBe(0xff08)
    expect(keysymForName('Control')).toBe(0xffe3)
    expect(keysymForName('Meta')).toBe(0xffeb)
    expect(keysymForName('a')).toBe(0x61)
    expect(keysymForName('Ä')).toBe(0xc4)
  })

  it('refuses an unknown name in a sentence', () => {
    expect(() => parseChord('ctrl+bogus')).toThrow(/unknown key "bogus"/)
    expect(() => parseChord('  ')).toThrow(/a key is required/)
  })

  it('types Latin-1 directly and anything else as a Unicode keysym', () => {
    expect(keysymForChar('A')).toBe(0x41)
    expect(keysymForChar('é')).toBe(0xe9)
    expect(keysymForChar('€')).toBe(0x0100_20ac)
    expect(keysymForChar('\n')).toBe(0xff0d)
    expect(keysymForChar('\u0001')).toBeUndefined()
  })
})

/** Decode an RGB, Sub-filtered PNG the way a viewer would. */
function decodePng(png: Buffer): { width: number; height: number; rgb: Buffer } {
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  let at = 8
  let width = 0
  let height = 0
  const idat: Buffer[] = []
  while (at < png.length) {
    const length = png.readUInt32BE(at)
    const type = png.toString('latin1', at + 4, at + 8)
    const data = png.subarray(at + 8, at + 8 + length)
    expect(png.readUInt32BE(at + 8 + length)).toBe(crc32(png.subarray(at + 4, at + 8 + length)))
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
    }
    if (type === 'IDAT') idat.push(data)
    at += 12 + length
  }
  const raw = inflateSync(Buffer.concat(idat))
  const rgb = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1)
    expect(raw[row]).toBe(1)
    for (let i = 0; i < width * 3; i++) {
      const left = i >= 3 ? (rgb[y * width * 3 + i - 3] as number) : 0
      rgb[y * width * 3 + i] = ((raw[row + 1 + i] as number) + left) & 0xff
    }
  }
  return { width, height, rgb }
}

describe('PNG frames', () => {
  it('encodes BGRX pixels as RGB that decodes back to the same colours', () => {
    const width = 5
    const height = 3
    const data = new Uint8Array(width * height * 4)
    for (let p = 0; p < width * height; p++) {
      data[p * 4] = p * 3 // blue
      data[p * 4 + 1] = 200 - p // green
      data[p * 4 + 2] = 255 - p * 7 // red
    }
    const png = encodePng({ width, height, stride: width * 4, data, order: BGRX })
    const decoded = decodePng(png)
    expect(decoded.width).toBe(width)
    expect(decoded.height).toBe(height)
    for (let p = 0; p < width * height; p++) {
      expect([...decoded.rgb.subarray(p * 3, p * 3 + 3)]).toEqual([255 - p * 7, 200 - p, p * 3])
    }
  })

  it('encodes a sub-rectangle', () => {
    const data = new Uint8Array(4 * 4 * 4).fill(0)
    data[(2 * 4 + 1) * 4 + 2] = 99 // red at (1, 2)
    const png = encodePng(
      { width: 4, height: 4, stride: 16, data, order: BGRX },
      {
        x: 1,
        y: 2,
        width: 2,
        height: 1,
      },
    )
    const decoded = decodePng(png)
    expect([decoded.width, decoded.height]).toEqual([2, 1])
    expect([...decoded.rgb]).toEqual([99, 0, 0, 0, 0, 0])
  })

  it('notices a changed screen and an unchanged one', () => {
    const a = new Uint8Array([1, 2, 3, 4])
    expect(capturesDiffer(undefined, a)).toBe(true)
    expect(capturesDiffer(Uint8Array.from(a), a)).toBe(false)
    expect(capturesDiffer(new Uint8Array([1, 2, 3, 5]), a)).toBe(true)
  })
})

describe('X11 wire', () => {
  it('pads and frames a request in 4-byte units', () => {
    expect(pad4(5)).toBe(8)
    const request = encodeRequest(
      98,
      0,
      new Body().u16(5).skip(2).padded(Buffer.from('XTEST')).build(),
    )
    expect(request.readUInt8(0)).toBe(98)
    expect(request.readUInt16LE(2)).toBe(request.length / 4)
    expect(request.length).toBe(4 + 4 + 8)
    expect(request.toString('latin1', 8, 13)).toBe('XTEST')
  })

  it('sends a little-endian setup with the cookie', () => {
    const cookie = Buffer.alloc(16, 7)
    const setup = setupRequest({ name: 'MIT-MAGIC-COOKIE-1', data: cookie })
    expect(setup.readUInt8(0)).toBe(0x6c)
    expect(setup.readUInt16LE(2)).toBe(11)
    expect(setup.readUInt16LE(6)).toBe(18)
    expect(setup.readUInt16LE(8)).toBe(16)
    expect(setup.toString('latin1', 12, 30)).toBe('MIT-MAGIC-COOKIE-1')
    expect(setup.subarray(32, 48)).toEqual(cookie)
  })

  it('reads the screen and formats from a setup reply', () => {
    const vendor = Buffer.from('Test')
    const head = Buffer.alloc(40)
    head.writeUInt8(1, 0)
    head.writeUInt32LE(0x0040_0000, 12)
    head.writeUInt32LE(0x001f_ffff, 16)
    head.writeUInt16LE(vendor.length, 24)
    head.writeUInt8(1, 28) // screens
    head.writeUInt8(1, 29) // formats
    head.writeUInt8(8, 34)
    head.writeUInt8(255, 35)
    const format = Buffer.from([24, 32, 32, 0, 0, 0, 0, 0])
    const screen = Buffer.alloc(40)
    screen.writeUInt32LE(0x1e5, 0)
    screen.writeUInt16LE(1280, 20)
    screen.writeUInt16LE(800, 22)
    screen.writeUInt8(24, 38)
    screen.writeUInt8(1, 39) // one depth
    const depth = Buffer.alloc(8)
    depth.writeUInt8(24, 0)
    depth.writeUInt16LE(1, 2)
    const visual = Buffer.alloc(24)
    const bytes = Buffer.concat([head, vendor, format, screen, depth, visual])
    bytes.writeUInt16LE((bytes.length - 8) / 4, 6)
    const setup = parseSetup(bytes)
    expect(setup.vendor).toBe('Test')
    expect(setup.minKeycode).toBe(8)
    expect(setup.maxKeycode).toBe(255)
    expect(setup.formats).toEqual([{ depth: 24, bitsPerPixel: 32, scanlinePad: 32 }])
    expect(setup.screens[0]).toMatchObject({ root: 0x1e5, width: 1280, height: 800, rootDepth: 24 })
  })

  it('writes an Xauthority entry any host matches', () => {
    const entry = xauthorityEntry(92, Buffer.alloc(16, 1))
    expect(entry.readUInt16BE(0)).toBe(0xffff)
    expect(entry.readUInt16BE(2)).toBe(0) // address
    expect(entry.readUInt16BE(4)).toBe(2)
    expect(entry.toString('latin1', 6, 8)).toBe('92')
    expect(entry.readUInt16BE(8)).toBe(18)
    expect(entry.toString('latin1', 10, 28)).toBe('MIT-MAGIC-COOKIE-1')
    expect(entry.readUInt16BE(28)).toBe(16)
  })
})

describe('availability', () => {
  it('names why a machine cannot run a desktop', () => {
    expect(desktopUnavailableReason('darwin', '/usr/bin/Xvfb')).toMatch(/needs Linux.*macOS/)
    expect(desktopUnavailableReason('linux', undefined)).toBe(
      'Xvfb is not installed on this machine. Install it with: sudo apt install xvfb',
    )
    expect(desktopUnavailableReason('linux', '/usr/bin/Xvfb')).toBeUndefined()
  })
})

describe('the desktops folder', () => {
  it('is made private, and a shared or linked one is refused', () => {
    const base = mkdtempSync(join(tmpdir(), 'podium-desktop-root-'))
    const fresh = join(base, 'fresh')
    ownPrivateFolder(fresh)
    const open = join(base, 'open')
    ownPrivateFolder(open)
    chmodSync(open, 0o777)
    expect(() => ownPrivateFolder(open)).toThrow(/not a private folder/)
    const link = join(base, 'link')
    symlinkSync(fresh, link)
    expect(() => ownPrivateFolder(link)).toThrow(/not a private folder/)
  })
})
