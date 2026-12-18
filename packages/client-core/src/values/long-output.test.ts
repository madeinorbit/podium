import { CHAT_BODY_TOTAL_HEADER } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import {
  chunkReadLength,
  decodeChunk,
  formatBytes,
  LONG_OUTPUT_CHUNK_BYTES,
  longOutputFacts,
  pendingRetryMs,
  previewText,
  readBody,
} from './long-output'

const encoder = new TextEncoder()

/** Read a whole body chunk after chunk, as a view does when scrolled to the end. */
function readAll(
  body: Uint8Array,
  chunkBytes: number,
): { text: string; chunks: number; starts: number[] } {
  let start: number | undefined = 0
  let text = ''
  const starts: number[] = []
  while (start !== undefined) {
    const length = chunkReadLength(start, body.byteLength, { chunkBytes })
    const chunk = decodeChunk(body.subarray(start, start + length), start, body.byteLength, {
      chunkBytes,
    })
    expect(chunk.from).toBe(start)
    starts.push(start)
    text += chunk.text
    start = chunk.next
  }
  return { text, chunks: starts.length, starts }
}

describe('long output chunks', () => {
  it('stacks chunks into the whole text, each ending at a line', () => {
    const lines = Array.from({ length: 5000 }, (_, n) => `line ${n} ${'x'.repeat(n % 90)}`)
    const text = `${lines.join('\n')}\n`
    const body = encoder.encode(text)
    const read = readAll(body, 4096)
    expect(read.text).toBe(text)
    expect(read.chunks).toBeGreaterThan(10)
    for (const start of read.starts.slice(1)) expect(body[start - 1]).toBe(10)
  })

  it('cuts a line longer than the look-ahead between two characters', () => {
    const text = `${'€'.repeat(20_000)}\nend\n`
    const body = encoder.encode(text)
    const read = readAll(body, 1000)
    expect(read.text).toBe(text)
    for (const start of read.starts) expect((body[start] ?? 0) & 0xc0).not.toBe(0x80)
  })

  it('starts an unaligned read after its first line break', () => {
    const text = Array.from({ length: 4000 }, (_, n) => `row ${n}`).join('\n')
    const body = encoder.encode(text)
    const start = body.byteLength - 2000
    const length = chunkReadLength(start, body.byteLength, { aligned: false })
    const chunk = decodeChunk(body.subarray(start, start + length), start, body.byteLength, {
      aligned: false,
    })
    expect(body[chunk.from - 1]).toBe(10)
    expect(chunk.next).toBeUndefined()
    expect(text.endsWith(chunk.text)).toBe(true)
    expect(chunk.text.startsWith('row ')).toBe(true)
  })

  it('reads one chunk and its look-ahead at most', () => {
    expect(chunkReadLength(0, 10 * LONG_OUTPUT_CHUNK_BYTES)).toBeLessThanOrEqual(
      LONG_OUTPUT_CHUNK_BYTES + 4096,
    )
    expect(chunkReadLength(100, 120)).toBe(20)
  })
})

describe('long output facts', () => {
  it('says size, lines and what was left out', () => {
    expect(formatBytes(5_242_880)).toBe('5.2 MB')
    expect(formatBytes(120_000_000)).toBe('120 MB')
    expect(formatBytes(4097)).toBe('4 kB')
    expect(
      longOutputFacts({
        sha256: 'a'.repeat(64),
        bytes: 120_000_000,
        mediaType: 'text/plain',
        lines: 1_200_000,
        cut: { at: 25_000_000, bytes: 70_000_000 },
      }),
    ).toEqual({ size: '120 MB', lines: '1,200,000 lines', leftOut: '70 MB left out' })
  })

  it('joins first and last lines with one marked gap', () => {
    expect(previewText('a\nb\n', 'y\nz')).toBe('a\nb\n…\ny\nz')
    expect(previewText('aaaa', 'zzzz')).toBe('aaaa\n…\nzzzz')
    expect(previewText('whole\n', undefined)).toBe('whole\n')
  })

  it('waits 1, 2, 4 … 30 s for a body on its way', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(pendingRetryMs)).toEqual([
      1000, 2000, 4000, 8000, 16_000, 30_000, 30_000,
    ])
  })
})

describe('readBody', () => {
  const url = 'https://podium.test/files/chat-body/s/abc'
  it('asks for the range and reads the true total', async () => {
    const seen: (string | null)[] = []
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get('range'))
      return new Response('hello', {
        status: 206,
        headers: { [CHAT_BODY_TOTAL_HEADER]: '9000' },
      })
    }) as typeof fetch
    const answer = await readBody(fetcher, url, { offset: 10, length: 5 })
    expect(seen).toEqual(['bytes=10-14'])
    expect(answer).toMatchObject({ state: 'bytes', total: 9000 })
  })

  it('tells on its way, lost and refused apart', async () => {
    const answer = (status: number, body: unknown) =>
      (async () => Response.json(body, { status })) as unknown as typeof fetch
    expect(await readBody(answer(404, { state: 'pending' }), url)).toEqual({ state: 'pending' })
    expect(await readBody(answer(410, { state: 'lost', reason: 'dropped' }), url)).toEqual({
      state: 'lost',
    })
    expect(await readBody(answer(404, { error: 'not found' }), url)).toEqual({
      state: 'failed',
      status: 404,
    })
  })
})
