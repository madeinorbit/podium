/**
 * THE PACK JOB OF A QUIET SESSION (POD-9058; design POD-9047): `chat.pack`, one row per session,
 * keyed by its id, on lane `worker`.
 *
 * The append that writes a session's first `chat_items` row inserts the row, due in 7 days
 * (`store/chat-items.ts`). A run:
 *
 * 1. reads the session's rows: none left, it finishes (in a commit that checks again, so an item
 *    appended meanwhile keeps its job); the newest row younger than 7 days, it comes back when
 *    that row is 7 days old;
 * 2. reads the session's lowest rows, about {@link CHAT_PACK_RAW_BYTES} of items, and encodes
 *    them as one pack file (`store/chat-pack-file.ts`);
 * 3. writes the file, outside any transaction, under the file-storage write fence. A file is
 *    never overwritten: a file already under the key is an earlier run's of the same rows, and is
 *    adopted after its SHA-256 is checked;
 * 4. in ONE commit with its finish: checks the range's rows are still the ones in the file,
 *    inserts the `chat_packs` row and deletes the rows (`ChatPacksRepository.commitPack`). Rows
 *    left: it runs again at once (one file a run). None: it finishes.
 *
 * A run killed between 3 and 4 leaves the rows as they were and the file without a row: the next
 * run writes the same file (same rows, same bytes, same key) and adopts it, or, when the rows
 * changed, the orphan audit removes the old file a day later. An item appended during a run has a
 * seq above the range and stays a row; an item of the range changed during a run fails the check,
 * and the next run packs it as it is now.
 */
import { BlobConditionFailed, type BlobKey, type BlobStore } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import {
  chatPackKey,
  chatPackSha256,
  type EncodedChatPack,
  encodeChatPack,
  readAll,
} from '../../store/chat-pack-file'
import {
  CHAT_PACK_AFTER_MS,
  CHAT_PACK_JOB_KIND,
  type ChatPack,
  type ChatPackState,
} from '../../store/chat-packs'
import { fileJobStorage, filePassFenced } from '../files/job-storage'
import {
  type JobKindRef,
  type JobKinds,
  type JobOutcome,
  type JobRunContext,
  jobKinds,
  NO_PAYLOAD,
} from '../jobs/kinds'

const log = createLogger('server:chat-pack')

export const CHAT_PACK: JobKindRef<undefined> = {
  kind: CHAT_PACK_JOB_KIND,
  lane: 'worker',
  payload: NO_PAYLOAD,
}

/** The items one file takes, by their stored size: aimed at about 1 MiB compressed (decision 2). */
export const CHAT_PACK_RAW_BYTES = 8 * 1024 * 1024
/** The most items one file takes, whatever their size. */
export const CHAT_PACK_MAX_ITEMS = 20_000

/**
 * How many of the session's lowest rows the next file takes: the rows split evenly over as many
 * files as their size needs, so the last file is not a small remainder.
 */
export function itemsPerFile(
  state: Pick<ChatPackState, 'rows' | 'bodyBytes'>,
  rawBytes = CHAT_PACK_RAW_BYTES,
): number {
  const files = Math.max(1, Math.round(state.bodyBytes / rawBytes))
  return Math.min(CHAT_PACK_MAX_ITEMS, Math.max(1, Math.ceil(state.rows / files)))
}

export interface ChatPackJobOptions {
  readonly now?: () => number
  /** Tests only: the hold, for a crash test's takeover. */
  readonly holdMs?: number
  /** Tests only: the stored bytes one file takes ({@link CHAT_PACK_RAW_BYTES}). */
  readonly rawBytesPerFile?: number
}

export function defineChatPackJob(registry: JobKinds, options: ChatPackJobOptions = {}) {
  const now = options.now ?? Date.now
  const rawBytes = options.rawBytesPerFile ?? CHAT_PACK_RAW_BYTES
  return registry.define({
    ...CHAT_PACK,
    // One file a run.
    maxItems: 1,
    held: true,
    ...(options.holdMs === undefined ? {} : { holdMs: options.holdMs }),
    run: async (ctx) => {
      try {
        return await fileJobStorage(ctx.database).fence.runWriter(() => run(ctx, now, rawBytes))
      } catch (error) {
        if (filePassFenced(error)) return { again: { delayMs: 60_000 } }
        throw error
      }
    },
  })
}

async function run(
  ctx: JobRunContext<undefined>,
  now: () => number,
  rawBytes: number,
): Promise<JobOutcome | undefined> {
  const store = ctx.store
  if (!store) throw new Error('chat.pack requires a workspace')
  const sessionId = ctx.key as SessionId
  const packs = store.chatPacks
  const state = await packs.state(sessionId)
  if (state.rows === 0) {
    // Finish only where no row has come since: the append inserts no job while this row lives.
    return await ctx.commit(
      async () => (await packs.state(sessionId)).rows > 0,
      (rows): JobOutcome => (rows ? 'more' : 'done'),
    )
  }
  const quietAt = (state.newestStoredAt ?? 0) + CHAT_PACK_AFTER_MS
  if (quietAt > now()) return { again: { at: quietAt } }

  const rows = await packs.lowestRows(sessionId, itemsPerFile(state, rawBytes))
  if (rows.length === 0) return 'more'
  ctx.signal.throwIfAborted()
  const encoded = await encodeChatPack(rows)
  const key = chatPackKey(sessionId, encoded.firstSeq, encoded.sha256)
  const files = fileJobStorage(ctx.database).files.forWorkspace(store.workspaceId)
  ctx.signal.throwIfAborted()
  await writeOnce(files, key, encoded)
  const pack: ChatPack = {
    firstSeq: encoded.firstSeq,
    lastSeq: encoded.lastSeq,
    maxRev: encoded.maxRev,
    fileKey: key,
    bytes: encoded.bytes.byteLength,
    items: encoded.items,
    sha256: encoded.sha256,
  }
  return await ctx.commit(
    async () => await packs.commitPack(sessionId, pack),
    (result): JobOutcome => {
      if (!result.committed) {
        log.info('pack range changed during the run; packing it again', {
          sessionId,
          firstSeq: pack.firstSeq,
          lastSeq: pack.lastSeq,
        })
        return 'more'
      }
      return result.rowsLeft ? 'more' : 'done'
    },
  )
}

/**
 * Write the file once. A file already under the key is an earlier run's of the same rows (its key
 * carries their hash): it is kept when its bytes are these, and never overwritten.
 */
async function writeOnce(files: BlobStore, key: BlobKey, pack: EncodedChatPack): Promise<void> {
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

export const CHAT_PACK_JOB = defineChatPackJob(jobKinds)
