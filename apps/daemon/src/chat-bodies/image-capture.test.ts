/**
 * IMAGES BECOME BODIES (POD-9064): per harness, a fixture image in its own record shape goes
 * through the harness's mapper and the daemon's capture. The stored body is the image's exact
 * bytes, the tag carries its upright width and height, and the preview made from the spooled
 * bytes is WebP, at most 60 kB, its longest side at most 512 px, upright.
 */
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { transcriptRecordMapperFor } from '@podium/harness'
import {
  IMAGE_PREVIEW_MAX_BYTES,
  IMAGE_WHOLE_MAX_BYTES,
  type SessionId,
  TranscriptItem,
  type TranscriptTag,
  withoutLocalSources,
} from '@podium/model'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodedSize, jpegOf, noisyPng, withExifOrientation } from '../test-support/images'
import { createChatBodyCapture } from './capture'
import { makeImagePreview } from './image-preview'
import { ChatBodySpool } from './spool'

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  return { ...real, openSync: vi.fn(real.openSync) }
})

const SESSION = 'session-1' as SessionId
let root: string
let work: string
let uploads: string
let spool: ChatBodySpool
let png: Uint8Array
let rotatedJpeg: Uint8Array

beforeAll(async () => {
  png = noisyPng(900, 600, 7)
  // Stored 1200 × 800, EXIF 6: a quarter turn, upright 800 × 1200.
  rotatedJpeg = withExifOrientation(await jpegOf(noisyPng(1200, 800, 3)), 6)
})

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-images-'))
  work = join(root, 'work')
  uploads = join(root, 'uploads', SESSION)
  mkdirSync(work, { recursive: true })
  mkdirSync(uploads, { recursive: true })
  spool = new ChatBodySpool(join(root, 'spool'))
  vi.mocked(fs.openSync).mockClear()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function capture(item: TranscriptItem): TranscriptItem {
  return createChatBodyCapture({
    spool,
    transcriptPathOf: () => undefined,
    allowedFoldersOf: () => [work, uploads, join(root, 'gone')],
  })(SESSION, item)
}

function map(harness: string, record: unknown): TranscriptItem[] {
  const mapper = transcriptRecordMapperFor(harness)
  if (!mapper) throw new Error(`no ${harness} mapper`)
  return mapper(record)
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

/** The image tags of what leaves the machine, checked to be a valid wire item. */
function imageTags(item: TranscriptItem): TranscriptTag[] {
  expect('imageSources' in item).toBe(false)
  expect(TranscriptItem.safeParse(item).success).toBe(true)
  return (item.tags ?? []).filter((tag) => tag.kind === 'image')
}

/** The body is the fixture's exact bytes; the preview fits and is upright. */
async function expectStored(
  tag: TranscriptTag | undefined,
  bytes: Uint8Array,
  upright: { width: number; height: number; mediaType: string },
): Promise<void> {
  expect(tag?.image).toEqual({
    sha256: sha(bytes),
    bytes: bytes.byteLength,
    mediaType: upright.mediaType,
    width: upright.width,
    height: upright.height,
    kept: 'whole',
  })
  const entry = spool.list().find((e) => e.sha256 === sha(bytes))
  if (!entry) throw new Error('the image is not waiting for upload')
  expect(entry.image).toEqual({})
  const stored = spool.read(entry, 0, entry.bytes)
  expect(stored && Buffer.from(stored).equals(Buffer.from(bytes))).toBe(true)
  const preview = await makeImagePreview(spool.bodyPath(entry))
  if (!preview) throw new Error('no preview')
  expect(preview.byteLength).toBeLessThanOrEqual(IMAGE_PREVIEW_MAX_BYTES)
  const size = await decodedSize(preview)
  expect(size.format).toBe('webp')
  expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(512)
  // Upright, the aspect kept.
  expect(Math.sign(size.width - size.height)).toBe(Math.sign(upright.width - upright.height))
  expect(Math.abs(size.width / size.height - upright.width / upright.height)).toBeLessThan(0.02)
}

describe('golden: Claude Code', () => {
  it('stores an image held in the prompt, upright from its EXIF orientation', async () => {
    const [item] = map('claude-code', {
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-12-18T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '[Image #1] what is this?' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/jpeg', data: base64(rotatedJpeg) },
          },
        ],
      },
    })
    if (!item) throw new Error('no item')
    const [tag] = imageTags(capture(item))
    await expectStored(tag, rotatedJpeg, { width: 800, height: 1200, mediaType: 'image/jpeg' })
  })

  it('stores an image inside a tool result', async () => {
    const [item] = map('claude-code', {
      type: 'user',
      uuid: 'u2',
      timestamp: '2026-12-18T10:00:01.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_read',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: base64(png) },
              },
            ],
          },
        ],
      },
    })
    if (!item) throw new Error('no item')
    expect(item.role).toBe('tool')
    const [tag] = imageTags(capture(item))
    await expectStored(tag, png, { width: 900, height: 600, mediaType: 'image/png' })
  })
})

describe('golden: Codex', () => {
  it("stores the prompt's local_image file from the session's upload folder", async () => {
    const file = join(uploads, '0b5f8f62-7a43-4a55-9c3f-0c1d7f2e9a10.png')
    writeFileSync(file, png)
    const items = map('codex', {
      timestamp: '2026-12-18T10:00:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 't1',
        item: {
          type: 'UserMessage',
          id: 'm1',
          content: [
            { type: 'local_image', path: file },
            { type: 'text', text: '[Image #1]' },
          ],
        },
      },
    })
    const item = items.find((i) => i.role === 'user')
    if (!item) throw new Error('no item')
    const [tag] = imageTags(capture(item))
    expect(tag?.path).toBe(file)
    expect(tag?.label).toBe('0b5f8f62-7a43-4a55-9c3f-0c1d7f2e9a10.png')
    await expectStored(tag, png, { width: 900, height: 600, mediaType: 'image/png' })
  })
})

describe('golden: Grok', () => {
  it('stores an image chunk of a prompt', async () => {
    const [item] = map('grok', {
      timestamp: 1791556362,
      method: 'session/update',
      params: {
        sessionId: 's1',
        _meta: { eventId: 'e1', agentTimestampMs: 1791556362000 },
        update: {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'image',
            data: base64(rotatedJpeg),
            mimeType: 'image/jpeg',
            uri: 'file:///home/person/.grok/sessions/x/s1/assets/image-1.jpg',
          },
        },
      },
    })
    if (!item) throw new Error('no item')
    const [tag] = imageTags(capture(item))
    expect(tag?.label).toBe('image-1.jpg')
    await expectStored(tag, rotatedJpeg, { width: 800, height: 1200, mediaType: 'image/jpeg' })
  })
})

describe('golden: Pi', () => {
  it('stores an image part of a prompt and of a tool result', async () => {
    const [prompt] = map('pi', {
      type: 'message',
      id: 'p1',
      timestamp: '2026-12-18T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', data: base64(png), mimeType: 'image/png' },
        ],
      },
    })
    if (!prompt) throw new Error('no prompt')
    await expectStored(imageTags(capture(prompt))[0], png, {
      width: 900,
      height: 600,
      mediaType: 'image/png',
    })
    const [result] = map('pi', {
      type: 'message',
      id: 'p2',
      timestamp: '2026-12-18T10:00:01.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'call-1',
        content: [{ type: 'image', data: base64(rotatedJpeg), mimeType: 'image/jpeg' }],
      },
    })
    if (!result) throw new Error('no result')
    await expectStored(imageTags(capture(result))[0], rotatedJpeg, {
      width: 800,
      height: 1200,
      mediaType: 'image/jpeg',
    })
  })
})

describe('files the record names', () => {
  const codexPrompt = (path: string) =>
    map('codex', {
      timestamp: '2026-12-18T10:00:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 't1',
        item: { type: 'UserMessage', id: 'm1', content: [{ type: 'local_image', path }] },
      },
    }).find((i) => i.role === 'user') as TranscriptItem

  const openedPaths = () => vi.mocked(fs.openSync).mock.calls.map(([path]) => String(path))

  it('a file that is gone leaves "image not available" with its label', () => {
    const [tag] = imageTags(capture(codexPrompt(join(uploads, 'gone.png'))))
    expect(tag).toEqual({
      kind: 'image',
      label: 'gone.png',
      path: join(uploads, 'gone.png'),
      unavailable: true,
    })
    expect(spool.list()).toEqual([])
  })

  it('never reads a path outside the allowed folders, also through a link', () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    const secret = join(outside, 'secret.png')
    writeFileSync(secret, png)
    symlinkSync(secret, join(work, 'link.png'))
    for (const path of [
      secret,
      join(work, 'link.png'),
      join(work, '..', 'outside', 'secret.png'),
    ]) {
      const [tag] = imageTags(capture(codexPrompt(path)))
      expect(tag?.unavailable).toBe(true)
      expect(tag?.image).toBeUndefined()
    }
    expect(openedPaths().filter((path) => path.startsWith(outside))).toEqual([])
    expect(spool.list()).toEqual([])
  })

  it('never stores a file that does not start with an image signature', () => {
    const file = join(work, 'notes.png')
    writeFileSync(file, 'not a picture at all')
    const [tag] = imageTags(capture(codexPrompt(file)))
    expect(tag?.unavailable).toBe(true)
    expect(spool.list()).toEqual([])
  })

  it(`keeps only the preview and the true size of an image over ${IMAGE_WHOLE_MAX_BYTES} bytes`, async () => {
    const big = noisyPng(3400, 2600, 11)
    expect(big.byteLength).toBeGreaterThan(IMAGE_WHOLE_MAX_BYTES)
    const file = join(work, 'big.png')
    writeFileSync(file, big)
    const [tag] = imageTags(capture(codexPrompt(file)))
    expect(tag?.image).toMatchObject({
      bytes: big.byteLength,
      width: 3400,
      height: 2600,
      kept: 'preview',
    })
    const [entry] = spool.list()
    expect(entry?.image).toEqual({ previewOnly: true })
    const preview = entry ? await makeImagePreview(spool.bodyPath(entry)) : undefined
    expect(preview?.byteLength).toBeLessThanOrEqual(IMAGE_PREVIEW_MAX_BYTES)
  })
})

it('page reads and history never carry an image source', () => {
  const [item] = map('pi', {
    type: 'message',
    id: 'p1',
    message: {
      role: 'user',
      content: [{ type: 'image', data: base64(png), mimeType: 'image/png' }],
    },
  })
  if (!item) throw new Error('no item')
  expect('imageSources' in item).toBe(true)
  expect('imageSources' in withoutLocalSources(item)).toBe(false)
})
