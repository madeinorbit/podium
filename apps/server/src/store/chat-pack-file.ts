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
 *
 * THE FORMAT lives in `@podium/runtime/chat-pack` (POD-9060): the daemon writes a session's
 * history from before the item store in it. This module keeps the key, which only the server
 * builds, and re-exports the format.
 */
import {
  BlobConditionFailed,
  type BlobKey,
  type BlobStore,
  blobKey,
  decodeKeySegment,
  keySegment,
} from '@podium/blob-store'
import type { SessionId } from '@podium/model'
import { chatPackSha256 } from '@podium/runtime/chat-pack'

export {
  CHAT_PACK_FORMAT,
  CHAT_PACK_VERSION,
  type ChatPackRow,
  chatPackSha256,
  decodeChatPack,
  type EncodedChatPack,
  encodeChatPack,
  type PackedChatItem,
} from '@podium/runtime/chat-pack'

/** The key root of pack files, under the workspace prefix. */
export const CHAT_PACK_ROOT = 'chat'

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

/** Read a whole stream into one buffer. */
export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/**
 * Write a pack's file once. A file already under the key is an earlier run's of the same items (its
 * key carries their hash): it is kept when its bytes are these, and never overwritten.
 */
export async function writeChatPackFile(
  files: Pick<BlobStore, 'head' | 'put' | 'get' | 'conditionalWrites'>,
  key: BlobKey,
  pack: { readonly bytes: Uint8Array; readonly sha256: string },
): Promise<void> {
  if ((await files.head(key)) === undefined) {
    try {
      await files.put(key, pack.bytes, {
        contentType: 'application/zstd',
        ...(files.conditionalWrites ? { ifAbsent: true as const } : {}),
      })
      return
    } catch (error) {
      if (!(error instanceof BlobConditionFailed)) throw error
    }
  }
  const found = await files.get(key)
  if (!found) throw new Error(`pack file ${key} vanished while it was written`)
  if (chatPackSha256(await readAll(found.body)) !== pack.sha256)
    throw new Error(`pack file ${key} holds other bytes; a pack file is never overwritten`)
}
