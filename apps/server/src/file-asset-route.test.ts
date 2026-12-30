// apps/server/src/file-asset-route.test.ts
import { asMachineId } from '@podium/model'
import { ASSET_SLICE_BYTES } from '@podium/protocol'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { type AssetReader, registerAssetRoute } from './file-asset-route'
import type { AssetSlice, AssetTarget } from './modules/files/asset-query'
import { isAllowedRoot } from './root-allowlist'

const MiB = 1024 * 1024
const MACHINE = asMachineId('machine-1')

/** Bytes that differ along the file, so a slice in the wrong place shows. */
function patterned(size: number): Buffer {
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < size; i++) bytes[i] = (i * 131 + (i >> 11)) & 0xff
  return bytes
}

/** A machine that answers `file.asset` slices of `source`, recording every ask. */
function machineWith(source: Buffer, contentType = 'image/png') {
  const asks: { target: AssetTarget; offset: number; length: number }[] = []
  const readSlice = vi.fn(
    async (target: AssetTarget, offset: number, length: number): Promise<AssetSlice> => {
      asks.push({ target, offset, length })
      expect(length).toBeLessThanOrEqual(ASSET_SLICE_BYTES)
      return {
        ok: true,
        size: source.length,
        contentType,
        bytes: source.subarray(offset, offset + length),
      }
    },
  )
  return { asks, readSlice }
}

function reader(overrides: Partial<AssetReader> = {}): AssetReader {
  return {
    mayRead: async () => true,
    allowsRoot: () => true,
    rootMachine: async () => MACHINE,
    readSlice: async () => ({ ok: false, error: 'not found' }),
    ...overrides,
  }
}

const app = (overrides: Partial<AssetReader>) => {
  const hono = new Hono()
  registerAssetRoute(hono, () => reader(overrides))
  return hono
}

const bytesOf = async (res: Response) => Buffer.from(await res.arrayBuffer())

describe('GET /files/asset: bytes as file.asset slices (POD-8194)', () => {
  it('serves a 9 MiB picture without a range as consecutive slices, streamed', async () => {
    const source = patterned(9 * MiB)
    const { asks, readSlice } = machineWith(source)
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/a.png')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('content-length')).toBe(String(source.length))
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect((await bytesOf(res)).equals(source)).toBe(true)
    // 9 MiB over 3,141,632-byte slices: three full ones and a fourth of 12,288 bytes.
    const slices = Math.ceil(source.length / ASSET_SLICE_BYTES)
    expect(slices).toBe(4)
    expect(asks.map((ask) => ask.offset)).toEqual(
      Array.from({ length: slices }, (_, n) => n * ASSET_SLICE_BYTES),
    )
    expect(asks[0]?.target).toEqual({ sessionId: 's', path: '/w/a.png' })
  })

  it('serves the same picture for Range: bytes=0- as 206 with the whole content-range', async () => {
    const source = patterned(9 * MiB)
    const { readSlice } = machineWith(source)
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/a.png', {
      headers: { range: 'bytes=0-' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe(`bytes 0-${source.length - 1}/${source.length}`)
    expect((await bytesOf(res)).equals(source)).toBe(true)
  })

  it('answers a suffix range after a one-byte size probe', async () => {
    const source = patterned(9 * MiB)
    const { asks, readSlice } = machineWith(source)
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/a.png', {
      headers: { range: 'bytes=-1000' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe(
      `bytes ${source.length - 1000}-${source.length - 1}/${source.length}`,
    )
    expect((await bytesOf(res)).equals(source.subarray(source.length - 1000))).toBe(true)
    expect(asks.map(({ offset, length }) => [offset, length])).toEqual([
      [0, 1],
      [source.length - 1000, 1000],
    ])
  })

  it('answers a middle range across several slices', async () => {
    const source = patterned(9 * MiB)
    const { readSlice } = machineWith(source)
    const start = 1_000_000
    const end = start + 5 * MiB - 1
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/a.png', {
      headers: { range: `bytes=${start}-${end}` },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe(`bytes ${start}-${end}/${source.length}`)
    expect(res.headers.get('content-length')).toBe(String(5 * MiB))
    expect((await bytesOf(res)).equals(source.subarray(start, end + 1))).toBe(true)
  })

  it.each([
    ['bytes=4-6', [4, 3], '456', 'bytes 4-6/10'],
    ['bytes=4-', [4, ASSET_SLICE_BYTES], '456789', 'bytes 4-9/10'],
    ['bytes=8-99', [8, 92], '89', 'bytes 8-9/10'],
    ['bytes=-3', [7, 3], '789', 'bytes 7-9/10'],
  ])('resolves %s against the total file size', async (header, lastAsk, body, contentRange) => {
    const { asks, readSlice } = machineWith(Buffer.from('0123456789'), 'video/mp4')
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/demo.mp4', {
      headers: { range: header },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe(contentRange)
    expect((await bytesOf(res)).toString()).toBe(body)
    const last = asks.at(-1)
    expect([last?.offset, last?.length]).toEqual(lastAsk)
  })

  it('answers 416 with the total size for an unsatisfiable range', async () => {
    const { readSlice } = machineWith(Buffer.from('0123456789'))
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/demo.mp4', {
      headers: { range: 'bytes=10-' },
    })
    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe('bytes */10')
  })

  it('rejects malformed and multipart ranges without asking', async () => {
    const { readSlice } = machineWith(Buffer.from('0123456789'))
    const hono = app({ readSlice })
    for (const range of ['items=1-2', 'bytes=4-2', 'bytes=0-1,3-4', 'bytes=-0']) {
      expect(
        (await hono.request('/files/asset?sessionId=s&path=/w/demo.mp4', { headers: { range } }))
          .status,
      ).toBe(416)
    }
    expect(readSlice).not.toHaveBeenCalled()
  })

  it('answers 413 for a whole file over 10 MiB after the first slice, as the old limit did', async () => {
    const { asks, readSlice } = machineWith(patterned(10 * MiB + 1))
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/big.png')
    expect(res.status).toBe(413)
    expect(await res.text()).toBe('not found')
    expect(asks).toHaveLength(1)
  })

  it('serves a range of a file over 10 MiB', async () => {
    const source = patterned(12 * MiB)
    const { readSlice } = machineWith(source)
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/big.png', {
      headers: { range: `bytes=${11 * MiB}-` },
    })
    expect(res.status).toBe(206)
    expect((await bytesOf(res)).equals(source.subarray(11 * MiB))).toBe(true)
  })

  it('cuts the response when a slice fails after the first byte was sent', async () => {
    const source = patterned(9 * MiB)
    const { readSlice: answer } = machineWith(source)
    let asked = 0
    const readSlice = vi.fn(async (target: AssetTarget, offset: number, length: number) => {
      asked++
      if (asked === 2) return { ok: false as const, error: "machine 'laptop' is offline" }
      return await answer(target, offset, length)
    })
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/a.png')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe(String(source.length))
    await expect(res.arrayBuffer()).rejects.toThrow(/offline/)
    expect(asked).toBe(2)
  })

  it.each([
    [{ ok: false as const, error: "machine 'laptop' is offline" }, 404],
    [{ ok: false as const, error: 'timeout' }, 404],
    [{ ok: false as const, error: 'outside workspace' }, 404],
    [{ ok: false as const, error: 'too large', tooLarge: true as const }, 413],
  ])('answers a refused first slice %j with %i and its words, at once', async (slice, status) => {
    const readSlice = vi.fn(async () => slice)
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/a.png')
    expect(res.status).toBe(status)
    expect(await res.text()).toBe(slice.error)
    expect(readSlice).toHaveBeenCalledTimes(1)
  })

  it('serves an empty file as an empty 200', async () => {
    const { readSlice } = machineWith(Buffer.alloc(0))
    const res = await app({ readSlice }).request('/files/asset?sessionId=s&path=/w/empty.txt')
    expect(res.status).toBe(200)
    expect((await bytesOf(res)).length).toBe(0)
  })
})

describe('GET /files/asset: preview isolation', () => {
  const url = '/files/asset?sessionId=s&path=/repo/report.pdf'
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg"><script>document.title="unexpected"</script></svg>'

  it.each([
    ['image/svg+xml', 'iframe'],
    ['text/html', 'document'],
    ['application/pdf', 'embed'],
    ['image/png', 'image'],
    ['application/octet-stream', 'object'],
    ['text/plain', undefined],
  ])('restricts frame ancestors for %s with destination %s', async (contentType, dest) => {
    const server = app(machineWith(Buffer.from('file contents'), contentType))
    for (const range of [undefined, 'bytes=0-']) {
      for (const download of ['', '&download=1']) {
        const headers = new Headers()
        headers.set('origin', 'https://other.example.com')
        headers.set('referer', 'https://other.example.com/page')
        if (range) headers.set('range', range)
        if (dest) headers.set('sec-fetch-dest', dest)
        const res = await server.request(`${url}${download}`, { headers })
        expect(res.status).toBe(range ? 206 : 200)
        expect(res.headers.get('content-security-policy')?.split('; ')).toContain(
          "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost",
        )
        await res.arrayBuffer()
      }
    }
  })

  it('lets the configured app frame assets without trusting the requesting origin', async () => {
    const server = new Hono()
    const { readSlice } = machineWith(Buffer.from('%PDF-1.4'), 'application/pdf')
    registerAssetRoute(
      server,
      () => reader({ readSlice }),
      new Set(['https://app.example.com:8443']),
    )
    const res = await server.request(`${url}&preview=pdf`, {
      headers: { origin: 'https://other.example.com', range: 'bytes=0-' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost https://app.example.com:8443",
    )
    await res.arrayBuffer()
  })

  it.each([
    'iframe',
    'document',
    'image',
    undefined,
  ])('blocks SVG scripts even with a PDF path and destination %s', async (dest) => {
    const server = app(machineWith(Buffer.from(svg), 'image/svg+xml'))
    const headers = new Headers()
    if (dest) headers.set('sec-fetch-dest', dest)
    const res = await server.request(url, { headers })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(svg)
    expect(res.headers.get('content-type')).toBe('image/svg+xml')
    expect(res.headers.get('content-security-policy')?.split('; ')).toContain('sandbox')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('checks the returned type on the actual PDF request, including ranges', async () => {
    const server = app(machineWith(Buffer.from(svg), 'image/svg+xml'))
    const headers = { range: 'bytes=0-', 'sec-fetch-dest': 'iframe' }
    const raw = await server.request(url, { headers })
    expect(raw.status).toBe(206)
    expect(raw.headers.get('content-security-policy')?.split('; ')).toContain('sandbox')
    const refused = await server.request(`${url}&preview=pdf`, { headers })
    expect(refused.status).toBe(415)
    expect(await refused.text()).not.toContain(svg)
    const pdf = app(machineWith(Buffer.from('%PDF-1.4'), ' Application/PDF '))
    const ok = await pdf.request(`${url}&preview=pdf`, { headers })
    expect(ok.status).toBe(206)
    expect(ok.headers.get('content-type')).toBe('application/pdf')
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
  })
})

describe('GET /files/asset: who may read', () => {
  it.each([
    undefined,
    'bytes=0-',
  ])('sandboxes HTML so a repo page cannot ride the session cookie (%s)', async (range) => {
    const { readSlice } = machineWith(Buffer.from('<h1>hi</h1>'), 'text/html; charset=utf-8')
    const res = await app({ readSlice }).request(
      '/files/asset?root=/w&path=/w/mock.html',
      range ? { headers: { range } } : undefined,
    )
    expect(res.status).toBe(range ? 206 : 200)
    expect(res.headers.get('content-security-policy')).toContain('sandbox')
    expect(res.headers.get('content-security-policy')).not.toContain('allow-same-origin')
    expect(res.headers.get('content-security-policy')).toContain("form-action 'none'")
    expect(res.headers.get('content-security-policy')).toContain("connect-src 'none'")
    expect(res.headers.get('content-security-policy')).not.toContain('allow-forms')
    expect(res.headers.get('content-security-policy')).not.toContain('allow-popups')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('leaves an embedded image unsandboxed', async () => {
    const { readSlice } = machineWith(Buffer.from('PNG'))
    const res = await app({ readSlice }).request('/files/asset?root=/w&path=/w/a.png', {
      headers: { 'sec-fetch-dest': 'image' },
    })
    expect(res.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost",
    )
  })

  it('refuses a session the caller does not own exactly like a missing one, with no query', async () => {
    // POD-6284: `mayRead` is the private-class gate. A refusal must not reach the machine.
    const { readSlice } = machineWith(Buffer.from('PRIVATE'))
    const mayRead = vi.fn(async () => false)
    const res = await app({ mayRead, readSlice }).request('/files/asset?sessionId=s&path=/w/a.png')
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('no session')
    expect(mayRead).toHaveBeenCalledWith(expect.any(Request), { sessionId: 's' })
    expect(readSlice).not.toHaveBeenCalled()
  })

  it('refuses a checkout on a machine the caller may not use, before the root check', async () => {
    const { readSlice } = machineWith(Buffer.from('x'))
    const allowsRoot = vi.fn(() => true)
    const mayRead = vi.fn(async () => false)
    const res = await app({ mayRead, allowsRoot, readSlice }).request(
      '/files/asset?root=%2Frepo&machineId=machine-2&path=a.md',
    )
    expect(res.status).toBe(404)
    expect(mayRead).toHaveBeenCalledWith(expect.any(Request), { machineId: 'machine-2' })
    expect(allowsRoot).not.toHaveBeenCalled()
    expect(readSlice).not.toHaveBeenCalled()
  })

  it('reads the machine of an unpinned root from rows; none answers not found', async () => {
    const { readSlice } = machineWith(Buffer.from('A'))
    const rootMachine = vi.fn(async (root: string) => (root === '/repo' ? MACHINE : undefined))
    const mayRead = vi.fn(async () => true)
    const allowsRoot = vi.fn(() => true)
    const hono = app({ rootMachine, mayRead, allowsRoot, readSlice })
    expect((await hono.request('/files/asset?root=%2Frepo&path=%2Frepo%2Fa.txt')).status).toBe(200)
    expect(mayRead).toHaveBeenCalledWith(expect.any(Request), { machineId: MACHINE })
    expect(allowsRoot).toHaveBeenCalledWith('/repo', MACHINE)
    expect(readSlice.mock.calls[0]?.[0]).toEqual({
      machineId: MACHINE,
      root: '/repo',
      path: '/repo/a.txt',
    })
    readSlice.mockClear()
    const unknown = await hono.request('/files/asset?root=%2Felsewhere&path=%2Felsewhere%2Fa.txt')
    expect(unknown.status).toBe(404)
    expect(await unknown.text()).toBe('not found')
    expect(readSlice).not.toHaveBeenCalled()
  })

  it('rejects an unregistered worktree root before asking the machine', async () => {
    const { readSlice } = machineWith(Buffer.from('x'))
    const allowsRoot = vi.fn(() => false)
    const res = await app({ allowsRoot, readSlice }).request(
      '/files/asset?root=%2F&machineId=machine-2&path=%2Fetc%2Fpasswd',
      { headers: { range: 'bytes=0-9' } },
    )
    expect(res.status).toBe(403)
    expect(allowsRoot).toHaveBeenCalledWith('/', 'machine-2')
    expect(readSlice).not.toHaveBeenCalled()
  })

  it('rejects an unregistered worktree root after asynchronous authorization denies it', async () => {
    const { readSlice } = machineWith(Buffer.from('PRIVATE'))
    // A Promise resolving to false must not be treated as a truthy permission grant.
    const allowsRoot = vi.fn(async () => false)
    const res = await app({ allowsRoot, readSlice }).request(
      '/files/asset?root=%2F&machineId=machine-2&path=%2Fetc%2Fpasswd',
    )
    expect(res.status).toBe(403)
    expect(await res.text()).toBe('forbidden')
    expect(readSlice).not.toHaveBeenCalled()
  })

  it('collapses .. in the root BEFORE authorizing it, so a crafted prefix cannot escape', async () => {
    const { readSlice } = machineWith(Buffer.from('x'))
    const allowsRoot = vi.fn((root: string) => root === '/repo' || root.startsWith('/repo/'))
    const res = await app({ allowsRoot, readSlice }).request(
      `/files/asset?root=${encodeURIComponent('/repo/../../etc')}&path=${encodeURIComponent('/etc/passwd')}`,
    )
    expect(res.status).toBe(403)
    expect(allowsRoot).toHaveBeenCalledWith('/etc', MACHINE)
    expect(readSlice).not.toHaveBeenCalled()
  })

  it('forwards the collapsed root, so the authorized root is the one that is read', async () => {
    const { readSlice } = machineWith(Buffer.from('A'), 'text/plain; charset=utf-8')
    const allowsRoot = vi.fn(() => true)
    const res = await app({ allowsRoot, readSlice }).request(
      `/files/asset?root=${encodeURIComponent('/repo/sub/..')}&path=${encodeURIComponent('/repo/a.txt')}`,
    )
    expect(res.status).toBe(200)
    expect(allowsRoot).toHaveBeenCalledWith('/repo', MACHINE)
    expect(readSlice.mock.calls[0]?.[0]).toMatchObject({ root: '/repo' })
  })

  it('rejects a relative worktree root outright', async () => {
    const { readSlice } = machineWith(Buffer.from('x'))
    const allowsRoot = vi.fn(() => true)
    const res = await app({ allowsRoot, readSlice }).request(
      '/files/asset?root=repo&path=%2Frepo%2Fa.txt',
    )
    expect(res.status).toBe(403)
    expect(allowsRoot).not.toHaveBeenCalled()
    expect(readSlice).not.toHaveBeenCalled()
  })

  it('400s on missing params', async () => {
    const res = await app({}).request('/files/asset')
    expect(res.status).toBe(400)
  })

  it('serves the file as a download named after its basename when asked', async () => {
    const { readSlice } = machineWith(Buffer.from('<h1>hi</h1>'), 'text/html; charset=utf-8')
    const res = await app({ readSlice }).request(
      '/files/asset?sessionId=s&path=/w/site/index.html&download=1',
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="index.html"')
    // The desktop app's webview shows a page whatever the disposition says; it saves this type.
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    expect(res.headers.get('content-security-policy')?.split('; ')).toContain('sandbox')
  })
})

it.each([
  ['/repo/sub/..', '/repo', '/repo/../../etc', '/etc'],
  [
    String.raw`C:\repo\sub\..`,
    String.raw`C:\repo`,
    String.raw`C:\repo\..\..\etc`,
    String.raw`C:\etc`,
  ],
  [
    String.raw`\\host\share\repo\sub\..`,
    String.raw`\\host\share\repo`,
    String.raw`\\host\share\repo\..\etc`,
    String.raw`\\host\share\etc`,
  ],
])('machine paths: authorizes the normalized asset root %s', async (input, root, escaped, outside) => {
  const { readSlice } = machineWith(Buffer.from('A'))
  const allowsRoot = vi.fn((candidate: string) => candidate === root)
  const hono = app({ allowsRoot, readSlice })
  const request = (value: string) =>
    `/files/asset?root=${encodeURIComponent(value)}&machineId=windows-host&path=a.txt`
  expect((await hono.request(request(input))).status).toBe(200)
  expect(allowsRoot).toHaveBeenCalledWith(root, 'windows-host')
  expect(readSlice.mock.calls[0]?.[0]).toEqual({ root, machineId: 'windows-host', path: 'a.txt' })
  readSlice.mockClear()
  expect((await hono.request(request(escaped))).status).toBe(403)
  expect(allowsRoot).toHaveBeenLastCalledWith(outside, 'windows-host')
  expect(readSlice).not.toHaveBeenCalled()
})

it.each([
  '.. ',
  '...',
  '.. .',
  'file.',
  'file ',
])('machine paths: rejects ambiguous Windows asset root segment %s', async (segment) => {
  const { readSlice } = machineWith(Buffer.from('x'))
  const allowsRoot = vi.fn(() => true)
  const root = String.raw`C:\repo` + '\\' + segment
  const res = await app({ allowsRoot, readSlice }).request(
    `/files/asset?root=${encodeURIComponent(root)}&path=shot.png`,
  )
  expect(res.status).toBe(403)
  expect(allowsRoot).not.toHaveBeenCalled()
  expect(readSlice).not.toHaveBeenCalled()
})

it('refuses a Unicode lookalike worktree root before reading an asset', async () => {
  const { readSlice } = machineWith(Buffer.from('x'))
  const res = await app({
    allowsRoot: (root) => isAllowedRoot([String.raw`C:\work`], root),
    readSlice,
  }).request(`/files/asset?root=${encodeURIComponent(String.raw`C:\worK\secret`)}&path=shot.png`)
  expect(res.status).toBe(403)
  expect(readSlice).not.toHaveBeenCalled()
})
