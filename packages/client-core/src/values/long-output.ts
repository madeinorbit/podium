/**
 * READING A LONG TOOL OUTPUT (POD-9059), the part web and phone share.
 *
 * An item whose output is longer than 4 kB carries its first and last lines and a reference
 * (`toolExecution.output.body`). Its whole text, the "body", is served by range at
 * `GET /files/chat-body/<session>/<sha256>` (`chatBodyReadPath`), and only fetched once a person
 * opens the output. A view reads it in chunks of {@link LONG_OUTPUT_CHUNK_BYTES} as it scrolls;
 * each chunk is cut at whole lines ({@link decodeChunk}), so chunks stack without a line split
 * between two of them. A body not stored yet is "on its way" and asked for again while the view
 * is open ({@link pendingRetryMs}); a lost one keeps the preview.
 */
import { storedBodyBytes, type TranscriptOutputBody } from '@podium/model'
import { CHAT_BODY_TOTAL_HEADER, chatBodyReadPath } from '@podium/protocol'

/** One chunk of the body: what a view loads at a time. */
export const LONG_OUTPUT_CHUNK_BYTES = 32 * 1024
/** Bytes read past a chunk's end to finish its last line; a longer line is cut at a character. */
export const LONG_OUTPUT_LOOKAHEAD_BYTES = 4 * 1024

/** The wait before asking again for a body on its way: 1, 2, 4 … 30 s. */
export function pendingRetryMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt))
}

/** "1.2 MB", "340 kB", "512 bytes". */
export function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(bytes >= 10_000_000 ? 0 : 1)} MB`
  if (bytes >= 1000) return `${Math.round(bytes / 1000)} kB`
  return `${bytes} bytes`
}

/** What a long output says about itself before anything is fetched. */
export function longOutputFacts(body: TranscriptOutputBody): {
  readonly size: string
  readonly lines: string
  /** "N MB left out" when the middle of a very long output was not kept. */
  readonly leftOut: string | undefined
} {
  return {
    size: formatBytes(body.bytes),
    lines: `${body.lines.toLocaleString('en-US')} ${body.lines === 1 ? 'line' : 'lines'}`,
    leftOut: body.cut ? `${formatBytes(body.cut.bytes)} left out` : undefined,
  }
}

/** An output's first and last lines as one text, the gap between them marked "…". */
export function previewText(head: string, tail: string | undefined): string {
  if (!tail) return head
  return `${head.endsWith('\n') ? head : `${head}\n`}…\n${tail}`
}

/** The URL a body is read from. */
export function longOutputUrl(httpOrigin: string, sessionId: string, sha256: string): string {
  return `${httpOrigin.replace(/\/+$/, '')}${chatBodyReadPath(sessionId, sha256)}`
}

/** What one read answered. */
export type BodyRead =
  | { readonly state: 'bytes'; readonly bytes: Uint8Array<ArrayBuffer>; readonly total: number }
  | { readonly state: 'pending' }
  | { readonly state: 'lost' }
  | { readonly state: 'failed'; readonly status: number }

/** Read `[offset, offset + length)` of a body, or the whole body without a range. */
export async function readBody(
  fetcher: typeof fetch,
  url: string,
  range?: { offset: number; length: number },
  signal?: AbortSignal,
): Promise<BodyRead> {
  const response = await fetcher(url, {
    credentials: 'include',
    ...(range
      ? { headers: { range: `bytes=${range.offset}-${range.offset + range.length - 1}` } }
      : {}),
    ...(signal ? { signal } : {}),
  })
  if (response.status === 404 || response.status === 410) {
    const answer = (await response.json().catch(() => undefined)) as { state?: string } | undefined
    if (answer?.state === 'pending') return { state: 'pending' }
    if (answer?.state === 'lost') return { state: 'lost' }
    return { state: 'failed', status: response.status }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return { state: 'failed', status: response.status }
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  const total = Number(response.headers.get(CHAT_BODY_TOTAL_HEADER) ?? bytes.byteLength)
  return { state: 'bytes', bytes, total: Number.isFinite(total) ? total : bytes.byteLength }
}

const decoder = new TextDecoder()
const isContinuation = (byte: number | undefined): boolean => ((byte ?? 0) & 0xc0) === 0x80

/**
 * The text of the chunk read at byte `start` of a body of `total` bytes, from `bytes` (the chunk
 * and up to {@link LONG_OUTPUT_LOOKAHEAD_BYTES} after it, {@link chunkReadLength}).
 *
 * The chunk ends after the first line break at or after `start + chunkBytes`; when the look-ahead
 * holds none, at a whole character. `next` is where the following chunk starts (undefined at the
 * end of the body): read there, chunks follow each other without a gap or a split line.
 * `aligned: false` is for a start chosen without knowing the lines (the end of the body): the
 * chunk then starts after the first line break, or at a whole character, and `from` says where.
 */
export function decodeChunk(
  bytes: Uint8Array,
  start: number,
  total: number,
  options: { aligned?: boolean; chunkBytes?: number } = {},
): { text: string; from: number; next: number | undefined } {
  const chunkBytes = options.chunkBytes ?? LONG_OUTPUT_CHUNK_BYTES
  let from = 0
  if (options.aligned === false && start > 0) {
    const lineEnd = bytes.subarray(0, LONG_OUTPUT_LOOKAHEAD_BYTES).indexOf(10)
    if (lineEnd >= 0) from = lineEnd + 1
    else while (from < bytes.byteLength && isContinuation(bytes[from])) from++
  }
  let to: number
  if (
    start + bytes.byteLength >= total &&
    bytes.byteLength - from <= chunkBytes + LONG_OUTPUT_LOOKAHEAD_BYTES
  ) {
    to = bytes.byteLength
  } else {
    const base = from + chunkBytes
    const lineEnd = bytes.subarray(base, base + LONG_OUTPUT_LOOKAHEAD_BYTES).indexOf(10)
    if (lineEnd >= 0) to = base + lineEnd + 1
    else {
      // Stop short of the buffer's end so the byte after the cut is known, then back off any
      // continuation bytes: the cut falls between two characters.
      to = Math.min(base + LONG_OUTPUT_LOOKAHEAD_BYTES, bytes.byteLength) - 4
      while (to > from && isContinuation(bytes[to])) to--
    }
  }
  return {
    text: decoder.decode(bytes.subarray(from, to)),
    from: start + from,
    next: start + to >= total ? undefined : start + to,
  }
}

/** How many bytes to read for the chunk at `start`: the chunk, its look-ahead, and for an
 * unaligned start the look-ahead that finds its first line. */
export function chunkReadLength(
  start: number,
  total: number,
  options: { aligned?: boolean; chunkBytes?: number } = {},
): number {
  const chunk = (options.chunkBytes ?? LONG_OUTPUT_CHUNK_BYTES) + LONG_OUTPUT_LOOKAHEAD_BYTES
  const extra = options.aligned === false ? LONG_OUTPUT_LOOKAHEAD_BYTES : 0
  return Math.max(0, Math.min(chunk + extra, total - start))
}

/** The stored size of a body, as the reader asks for it. */
export function longOutputStoredBytes(body: TranscriptOutputBody): number {
  return storedBodyBytes(body)
}
