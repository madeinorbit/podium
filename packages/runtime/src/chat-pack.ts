/**
 * THE PACK FILE OF CONVERSATION ITEMS, shared by the server and the daemon (POD-9058 format;
 * POD-9060 moved it here so the daemon writes the files of a session's history in it).
 *
 * One file holds the items of one seq range of one session, in seq order, each with its seq,
 * rev and key, as newline-separated JSON, compressed with zstd (with its frame checksum):
 *
 *   {"format":"podium-chat-pack","version":1,"first":<seq>,"last":<seq>,"items":<n>}
 *   {"seq":<seq>,"rev":<rev>,"key":<key>,"item":<the stored item, byte for byte>}
 *   …
 *
 * The item is the row's `body` text as stored, so a packed item reads back exactly as its row
 * did. The same rows encode to the same bytes (zstd at a fixed level is deterministic): a run
 * that writes the same rows again writes the same file, with the same SHA-256.
 *
 * The server's copy (`apps/server/src/store/chat-pack-file.ts`, POD-9058) holds the same code
 * and the file key; it is to re-export this module once both have landed.
 */
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { constants, zstdCompress, zstdDecompress } from 'node:zlib'
import type { TranscriptItem } from '@podium/model'

const compress = promisify(zstdCompress)
const decompress = promisify(zstdDecompress)

export const CHAT_PACK_FORMAT = 'podium-chat-pack'
export const CHAT_PACK_VERSION = 1
/** zstd level: about 9x on conversation JSON, some 30 ms a MiB of input. */
const ZSTD_LEVEL = 9
/** A decompressed file is refused past this: a writer stops near 8 MiB of rows a file. */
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

/** The header line of a pack file. */
export interface ChatPackHeader {
  readonly first: number
  readonly last: number
  readonly items: number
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
  return (await decodeChatPackWithHeader(bytes)).items
}

/** A pack file's header and items, in file order. Throws on a file that is not a pack. */
export async function decodeChatPackWithHeader(
  bytes: Uint8Array,
): Promise<{ header: ChatPackHeader; items: PackedChatItem[] }> {
  const text = (await decompress(bytes, { maxOutputLength: MAX_DECOMPRESSED_BYTES })).toString(
    'utf8',
  )
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const header = JSON.parse(lines[0] ?? 'null') as {
    format?: unknown
    version?: unknown
    first?: unknown
    last?: unknown
    items?: unknown
  } | null
  if (header?.format !== CHAT_PACK_FORMAT || header.version !== CHAT_PACK_VERSION)
    throw new Error('not a conversation pack file of this version')
  const items: PackedChatItem[] = []
  for (let n = 1; n < lines.length; n++) {
    const entry = JSON.parse(lines[n] as string) as PackedChatItem
    items.push({ seq: entry.seq, rev: entry.rev, key: entry.key, item: entry.item })
  }
  if (items.length !== header.items) throw new Error('a pack file holds fewer items than it says')
  return {
    header: {
      first: Number(header.first),
      last: Number(header.last),
      items: Number(header.items),
    },
    items,
  }
}
