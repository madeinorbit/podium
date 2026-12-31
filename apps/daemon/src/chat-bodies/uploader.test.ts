/**
 * Bodies go up after their items, part by part, and survive a link break and a daemon restart
 * (POD-9059). The server here is a small stand-in that speaks the upload protocol: it keeps the
 * parts it was given, answers which it has, and stores the body once its whole hash checks out.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type FullOutputCarrier,
  IMAGE_PREVIEW_MAX_BYTES,
  type ImageSourceCarrier,
  OUTPUT_BODY_PART_BYTES,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import {
  CHAT_BODY_BYTES_HEADER,
  CHAT_BODY_LOST_REASON_HEADER,
  CHAT_BODY_MEDIA_TYPE_HEADER,
  CHAT_BODY_PREVIEW_HEADER,
} from '@podium/protocol'
import {
  MACHINE_UPLOAD_SHA256_HEADER,
  type MachineUploadTokenMessage,
} from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodedSize, noisyPng } from '../test-support/images'
import { createChatBodyCapture } from './capture'
import { ChatBodySpool } from './spool'
import { ChatBodyUploader } from './uploader'

const SESSION = 'session-1' as SessionId
const token = async (): Promise<MachineUploadTokenMessage> => ({
  type: 'machineUploadToken',
  requestId: 'r' as MachineUploadTokenMessage['requestId'],
  ok: true,
  token: 'mu1.test',
  expiresAt: Date.now() + 900_000,
})
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-body-upload-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** A stand-in for the api role's upload routes. */
class FakeServer {
  readonly parts = new Map<string, Map<number, Buffer>>()
  readonly stored = new Map<string, Buffer>()
  readonly lost = new Map<string, string>()
  /** Images (POD-9064): the preview each stored image named, and preview-only rows. */
  readonly previews = new Map<string, string>()
  readonly previewOnly = new Map<string, { bytes: number; mediaType: string; preview: string }>()
  readonly mediaTypes = new Map<string, string>()
  stores = 0
  requests: string[] = []
  /** The person keeps transcripts off this server (POD-9520). */
  copiesOff = false
  /** Throw a network error on the request with this number (1-based). */
  breakAt: number | undefined

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    this.requests.push(`${init?.method ?? 'GET'} ${String(input)}`)
    if (this.breakAt === this.requests.length) throw new TypeError('fetch failed')
    const path = new URL(String(input)).pathname.split('/').slice(3)
    const [session, sha, part] = path.map(decodeURIComponent)
    const key = `${session}/${sha}`
    const headers = new Headers(init?.headers)
    if (!headers.get('authorization')?.startsWith('Bearer '))
      return Response.json({ ok: false }, { status: 401 })
    if (this.stored.has(key)) return Response.json({ ok: true, state: 'stored' })
    if (this.lost.has(key)) return Response.json({ ok: true, state: 'lost' })
    if (this.copiesOff && part !== 'lost')
      return Response.json({ ok: false, reason: 'copies-off' }, { status: 403 })
    if (init?.method === 'GET')
      return Response.json({
        ok: true,
        state: 'missing',
        have: [...(this.parts.get(key)?.keys() ?? [])],
      })
    if (part === 'lost') {
      this.lost.set(key, headers.get(CHAT_BODY_LOST_REASON_HEADER) ?? '')
      return Response.json({ ok: true, state: 'lost' })
    }
    const preview = headers.get(CHAT_BODY_PREVIEW_HEADER)
    if (preview && !this.stored.has(`${session}/${preview}`))
      return Response.json({ ok: false, reason: 'preview missing' }, { status: 409 })
    if (part === 'preview-only') {
      this.previewOnly.set(key, {
        bytes: Number(headers.get(CHAT_BODY_BYTES_HEADER)),
        mediaType: headers.get(CHAT_BODY_MEDIA_TYPE_HEADER) ?? '',
        preview: preview ?? '',
      })
      this.stored.set(key, Buffer.alloc(0))
      return Response.json({ ok: true, state: 'stored' })
    }
    const bytes = Buffer.from(init?.body as Uint8Array)
    if (
      createHash('sha256').update(bytes).digest('hex') !== headers.get(MACHINE_UPLOAD_SHA256_HEADER)
    )
      return Response.json({ ok: false, reason: 'hash' }, { status: 400 })
    const total = Number(headers.get('x-podium-body-bytes'))
    const count = Math.max(1, Math.ceil(total / OUTPUT_BODY_PART_BYTES))
    const held = this.parts.get(key) ?? new Map<number, Buffer>()
    held.set(Number(part), bytes)
    this.parts.set(key, held)
    if (held.size < count) return Response.json({ ok: true, state: 'part' })
    const whole = Buffer.concat([...Array(count).keys()].map((n) => held.get(n) ?? Buffer.alloc(0)))
    if (createHash('sha256').update(whole).digest('hex') !== sha)
      return Response.json({ ok: false, reason: 'hash' }, { status: 400 })
    this.stored.set(key, whole)
    this.mediaTypes.set(key, headers.get(CHAT_BODY_MEDIA_TYPE_HEADER) ?? '')
    if (preview) this.previews.set(key, preview)
    this.parts.delete(key)
    this.stores += 1
    return Response.json({ ok: true, state: 'stored' })
  }) as typeof fetch
}

function uploader(spool: ChatBodySpool, server: FakeServer, outbox = () => 0): ChatBodyUploader {
  return new ChatBodyUploader({
    spool,
    calls: { uploadToken: token },
    outboxPending: outbox,
    uploadUrl: (path) => `https://podium.test${path}`,
    linked: () => false,
    fetch: server.fetch,
    sleep: async () => undefined,
  })
}

function spoolWith(text: string): { spool: ChatBodySpool; item: TranscriptItem } {
  const spool = new ChatBodySpool(join(root, 'spool'))
  const item = createChatBodyCapture({ spool, transcriptPathOf: () => undefined })(SESSION, {
    id: 'r',
    role: 'tool',
    text: '',
    fullOutput: { text },
  } as TranscriptItem & FullOutputCarrier)
  return { spool, item }
}

const big = (bytes: number) => Buffer.alloc(bytes, 'line of output\n').toString()

describe('chat body uploads', () => {
  it('sends a body in parts of 4 MiB and lets it go once stored', async () => {
    const text = big(9 * 1024 * 1024)
    const { spool, item } = spoolWith(text)
    const server = new FakeServer()
    await uploader(spool, server).start()
    const sha = item.toolExecution?.output?.body?.sha256
    expect(server.stored.get(`${SESSION}/${sha}`)?.toString()).toBe(text)
    expect(server.requests.filter((r) => r.startsWith('PUT'))).toHaveLength(3)
    expect(spool.list()).toEqual([])
  })

  it.each([
    'the machine knows',
    'only the server knows',
  ])('copies off (%s): sends no byte of a waiting body and reports it lost (POD-9520)', async (who) => {
    const { spool, item } = spoolWith(big(50_000))
    const server = new FakeServer()
    server.copiesOff = true
    const run = new ChatBodyUploader({
      spool,
      calls: { uploadToken: token },
      outboxPending: () => 0,
      uploadUrl: (path) => `https://podium.test${path}`,
      linked: () => false,
      fetch: server.fetch,
      ...(who === 'the machine knows' ? { copies: () => false } : {}),
    })
    await run.start()
    const sha = item.toolExecution?.output?.body?.sha256
    expect([...server.lost]).toEqual([[`${SESSION}/${sha}`, 'copies-off']])
    expect(server.requests.filter((r) => r.startsWith('PUT') && !r.endsWith('/lost'))).toEqual([])
    expect(spool.list()).toEqual([])
  })

  it('waits for the items ahead of it in the outbox', async () => {
    const { spool } = spoolWith(big(10_000))
    const server = new FakeServer()
    let pending = 3
    const run = new ChatBodyUploader({
      spool,
      calls: { uploadToken: token },
      outboxPending: () => pending,
      uploadUrl: (path) => `https://podium.test${path}`,
      linked: () => false,
      fetch: server.fetch,
      sleep: async () => {
        expect(server.requests).toEqual([])
        pending -= 1
      },
    })
    await run.start()
    expect(server.stores).toBe(1)
  })

  it('ends as one stored body after a link break mid-body', async () => {
    const text = big(9 * 1024 * 1024)
    const { spool } = spoolWith(text)
    const server = new FakeServer()
    // GET, PUT 0, then the third request fails like a dropped link.
    server.breakAt = 3
    const run = uploader(spool, server)
    await run.start()
    expect(server.stores).toBe(0)
    expect(spool.list()).toHaveLength(1)
    await run.linkUp()
    expect(server.stores).toBe(1)
    expect(spool.list()).toEqual([])
    // The part the server had was not sent again.
    expect(server.requests.filter((r) => r.endsWith('/0'))).toHaveLength(1)
  })

  it('delivers a body after a daemon restart between its item and its upload', async () => {
    const text = big(50_000)
    const { item } = spoolWith(text)
    // The daemon stops before the link comes up; the next one finds the body waiting.
    const after = new ChatBodySpool(join(root, 'spool'))
    const server = new FakeServer()
    await uploader(after, server).linkUp()
    expect(
      server.stored.get(`${SESSION}/${item.toolExecution?.output?.body?.sha256}`)?.toString(),
    ).toBe(text)
    expect(after.list()).toEqual([])
  })

  it('reports a dropped body lost, and forgets it once the server knows', async () => {
    let now = 0
    const spool = new ChatBodySpool(join(root, 'small'), { maxBytes: 15_000, now: () => ++now })
    const into = createChatBodyCapture({ spool, transcriptPathOf: () => undefined })
    for (const n of [1, 2])
      into(SESSION, {
        id: `r${n}`,
        role: 'tool',
        text: '',
        fullOutput: { text: `${n}${big(10_000)}` },
      } as TranscriptItem & FullOutputCarrier)
    const server = new FakeServer()
    await uploader(spool, server).start()
    expect([...server.lost.values()]).toEqual(['dropped'])
    expect(server.stores).toBe(1)
    expect(spool.list()).toEqual([])
  })

  it('keeps a body the server refuses for now, and lets go of one refused for good', async () => {
    const { spool } = spoolWith(big(10_000))
    const busy = (async () =>
      Response.json({ ok: false, reason: 'busy' }, { status: 503 })) as typeof fetch
    const gone = (async () =>
      Response.json({ ok: false, reason: 'session' }, { status: 404 })) as typeof fetch
    const make = (fetcher: typeof fetch) =>
      new ChatBodyUploader({
        spool,
        calls: { uploadToken: token },
        outboxPending: () => 0,
        uploadUrl: (path) => `https://podium.test${path}`,
        linked: () => false,
        fetch: fetcher,
      })
    await make(busy).start()
    expect(spool.list()).toHaveLength(1)
    await make(gone).start()
    expect(spool.list()).toEqual([])
  })
})

describe('image uploads (POD-9064)', () => {
  function spoolImage(bytes: Uint8Array): { spool: ChatBodySpool; item: TranscriptItem } {
    const spool = new ChatBodySpool(join(root, 'spool'))
    const item = createChatBodyCapture({ spool, transcriptPathOf: () => undefined })(SESSION, {
      id: 'p',
      role: 'user',
      text: '',
      tags: [{ kind: 'image' }],
      imageSources: [{ tag: 0, base64: Buffer.from(bytes).toString('base64') }],
    } as TranscriptItem & ImageSourceCarrier)
    return { spool, item }
  }

  it('sends the preview first, then the image naming it', async () => {
    const png = noisyPng(900, 600, 5)
    const { spool, item } = spoolImage(png)
    const image = item.tags?.[0]?.image
    if (!image) throw new Error('no image')
    const server = new FakeServer()
    await uploader(spool, server).start()
    const preview = server.previews.get(`${SESSION}/${image.sha256}`)
    if (!preview) throw new Error('the image names no preview')
    const previewBytes = server.stored.get(`${SESSION}/${preview}`)
    if (!previewBytes) throw new Error('the preview is not stored')
    expect(previewBytes.byteLength).toBeLessThanOrEqual(IMAGE_PREVIEW_MAX_BYTES)
    expect(server.mediaTypes.get(`${SESSION}/${preview}`)).toBe('image/webp')
    expect((await decodedSize(previewBytes)).width).toBeLessThanOrEqual(512)
    expect(server.stored.get(`${SESSION}/${image.sha256}`)?.equals(Buffer.from(png))).toBe(true)
    expect(spool.list()).toEqual([])
  })

  it('sends only the preview and the true size of an image larger than the server keeps', async () => {
    const png = noisyPng(3400, 2600, 9)
    const { spool, item } = spoolImage(png)
    const image = item.tags?.[0]?.image
    expect(image?.kept).toBe('preview')
    const server = new FakeServer()
    await uploader(spool, server).start()
    const row = server.previewOnly.get(`${SESSION}/${image?.sha256}`)
    expect(row).toMatchObject({ bytes: png.byteLength, mediaType: 'image/png' })
    expect(server.stored.get(`${SESSION}/${row?.preview}`)?.byteLength).toBeLessThanOrEqual(
      IMAGE_PREVIEW_MAX_BYTES,
    )
    // No part of the image itself went up.
    expect(server.requests.filter((r) => r.includes(`${image?.sha256}/0`))).toEqual([])
    expect(spool.list()).toEqual([])
  })

  it('sends an image whose preview cannot be made without one', async () => {
    const png = noisyPng(64, 48, 2)
    const { spool, item } = spoolImage(png)
    const server = new FakeServer()
    await new ChatBodyUploader({
      spool,
      calls: { uploadToken: token },
      outboxPending: () => 0,
      uploadUrl: (path) => `https://podium.test${path}`,
      linked: () => false,
      fetch: server.fetch,
      sleep: async () => undefined,
      makePreview: async () => undefined,
    }).start()
    const sha = item.tags?.[0]?.image?.sha256
    expect(server.stored.get(`${SESSION}/${sha}`)?.equals(Buffer.from(png))).toBe(true)
    expect(server.previews.size).toBe(0)
  })
})
