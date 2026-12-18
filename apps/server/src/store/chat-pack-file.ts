/**
 * THE PACK FILE OF A QUIET SESSION'S ITEMS (POD-9058; design POD-9047).
 *
 * One file holds the items of one seq range of one session, in seq order, each with its seq,
 * rev and key, as newline-separated JSON, compressed with zstd (with its frame checksum):
 *
 *   {"format":"podium-chat-pack","version":1,"first":<seq>,"last":<seq>,"items":<n>}
 *   {"seq":<seq>,"rev":<rev>,"key":<key>,"item":<the stored item, byte for byte>}
 *   …
 *
 * The item is the row's `body` text as stored, so a packed item reads back exactly as its row
 * did. The same rows encode to the same bytes (zstd at a fixed level is deterministic), so a run
 * that dies after writing its file and before its commit writes the same file again, under the
 * same key, and the next run adopts it.
 *
 * THE KEY is `chat/<session>/<first_seq>-<first 16 hex of the file's SHA-256>` under the
 * workspace prefix, built only by {@link chatPackKey}. A file is never overwritten.
 */
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { constants, zstdCompress, zstdDecompress } from 'node:zlib'
import { type BlobKey, blobKey, decodeKeySegment, keySegment } from '@podium/blob-store'
import type { SessionId, TranscriptItem } from '@podium/model'

const compress = promisify(zstdCompress)
const decompress = promisify(zstdDecompress)

/** The key root of pack files, under the workspace prefix. */
export const CHAT_PACK_ROOT = 'chat'
export const CHAT_PACK_FORMAT = 'podium-chat-pack'
export const CHAT_PACK_VERSION = 1
/** zstd level 9: the ratio and cost on real conversations are measured by `chat-pack.measure.test.ts`. */
const ZSTD_LEVEL = 9
/** A decompressed file is refused past this: the writer stops near 8 MiB of rows a file. */
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024

/** One stored row as a pack file carries it. `body` is the stored item's JSON text. */
export interface ChatPackRow {
  readonly seq: number
  readonly rev: number
  readonly key: string
  readonly body: string
}

/** A packed item, read back. */
export interface PackedChatItem {
  readonly seq: number
  readonly rev: number
  readonly key: string
  readonly item: TranscriptItem
}

export interface EncodedChatPack {
  readonly bytes: Uint8Array
  /** Hex SHA-256 of {@link bytes}. */
  readonly sha256: string
  readonly firstSeq: number
  readonly lastSeq: number
  readonly maxRev: number
  readonly items: number
}

/** The file of a pack, for its session and first seq (seqs can be negative). */
export function chatPackKey(sessionId: SessionId, firstSeq: number, sha256: string): BlobKey {
  if (!Number.isSafeInteger(firstSeq)) throw new RangeError('a pack starts at an integer seq')
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new RangeError('a pack key takes a hex SHA-256')
  return blobKey(`${CHAT_PACK_ROOT}/${keySegment(sessionId)}/${firstSeq}-${sha256.slice(0, 16)}`)
}

/** The session and first seq a pack key names, or undefined for a key no pack has. */
export function chatPackKeyParts(
  key: string,
): { sessionId: SessionId; firstSeq: number } | undefined {
  const parts = key.split('/')
  if (parts.length !== 3 || parts[0] !== CHAT_PACK_ROOT) return undefined
  const match = /^(-?(?:0|[1-9][0-9]*))-[0-9a-f]{16}$/.exec(parts[2] ?? '')
  if (!match) return undefined
  const firstSeq = Number(match[1])
  if (!Number.isSafeInteger(firstSeq)) return undefined
  try {
    const sessionId = decodeKeySegment(parts[1] ?? '')
    if (keySegment(sessionId) !== parts[1]) return undefined
    return { sessionId: sessionId as SessionId, firstSeq }
  } catch {
    return undefined
  }
}

/** Pack rows of one session, in seq order (checked), into the file's bytes. */
export async function encodeChatPack(rows: readonly ChatPackRow[]): Promise<EncodedChatPack> {
  const first = rows[0]
  const last = rows.at(-1)
  if (!first || !last) throw new RangeError('a pack holds at least one item')
  let maxRev = 0
  const lines: string[] = [
    JSON.stringify({
      format: CHAT_PACK_FORMAT,
      version: CHAT_PACK_VERSION,
      first: first.seq,
      last: last.seq,
      items: rows.length,
    }),
  ]
  let previous: number | undefined
  for (const row of rows) {
    if (previous !== undefined && row.seq <= previous)
      throw new RangeError('a pack holds its items in rising seq order')
    previous = row.seq
    if (row.rev > maxRev) maxRev = row.rev
    // The body is stored JSON text: spliced in as it is, never parsed and written again.
    lines.push(
      `{"seq":${row.seq},"rev":${row.rev},"key":${JSON.stringify(row.key)},"item":${row.body}}`,
    )
  }
  const bytes = new Uint8Array(
    await compress(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), {
      params: {
        [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
        [constants.ZSTD_c_checksumFlag]: 1,
      },
    }),
  )
  return {
    bytes,
    sha256: chatPackSha256(bytes),
    firstSeq: first.seq,
    lastSeq: last.seq,
    maxRev,
    items: rows.length,
  }
}

export function chatPackSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** A pack file's items, in seq order. Throws on a file that is not a pack. */
export async function decodeChatPack(bytes: Uint8Array): Promise<PackedChatItem[]> {
  const text = (await decompress(bytes, { maxOutputLength: MAX_DECOMPRESSED_BYTES })).toString(
    'utf8',
  )
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const header = JSON.parse(lines[0] ?? 'null') as {
    format?: unknown
    version?: unknown
    items?: unknown
  } | null
  if (header?.format !== CHAT_PACK_FORMAT || header.version !== CHAT_PACK_VERSION)
    throw new Error('not a conversation pack file of this version')
  const out: PackedChatItem[] = []
  for (let n = 1; n < lines.length; n++) {
    const entry = JSON.parse(lines[n] as string) as PackedChatItem
    out.push({ seq: entry.seq, rev: entry.rev, key: entry.key, item: entry.item })
  }
  if (out.length !== header.items) throw new Error('a pack file holds fewer items than it says')
  return out
}

/** Read a whole stream into one buffer. */
export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}
