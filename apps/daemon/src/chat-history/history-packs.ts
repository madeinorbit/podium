/**
 * A SESSION'S HISTORY FROM BEFORE THE ITEM STORE, AS PACK FILES (POD-9060; design POD-9047).
 *
 * The server names the session's lowest stored item (the JOIN: its key and seq), or none. This
 * reads the session's native source and cuts what lies before the join into pack files of
 * `@podium/runtime/chat-pack`, numbered so the item just before the join takes the join's seq
 * minus 1 (0 when nothing is stored) and earlier ones count down, every item with rev 0.
 *
 * - The join is found by its key first: the item's `id`, else its `cursor`, as the server stores
 *   it.
 * - A source that names the join item differently (POD-9099: a codex rollout records no id for a
 *   message or a thought, the live stream named it by the app-server's id) finds it by the
 *   join's content fingerprint and time, with the read-on's own rule (`findByFingerprint` in
 *   `packages/harness/src/driver/read-on.ts`): a tool by its call id, any other item by its role
 *   and text nearest the join's time within a minute. The history is then cut below the item
 *   found, by its own key, in a second read.
 * - A join found neither way, found only by a guess (two items qualify, say the same text twice
 *   within the minute), or whose text match has no time to weigh: `cannot-join` with that
 *   reason, and nothing is written.
 * - Nothing before the join (or an empty source with no join): `none`.
 *
 * HOW IT READS. The source is paged back from its newest item, the one direction a page read
 * can say it found its anchor in (see `packages/harness/src/driver/read-on.ts`). Every key seen
 * at or after the join is remembered, and an item before the join whose key was already seen
 * (newer in the source, or the join itself) is left out: the server holds it, or the history
 * holds its newer copy. So each key is uploaded once, at its newest place before the join.
 *
 * THE CUT IS FIXED BY THE SOURCE (`@podium/runtime/chat-history-cut`, which the server's fill from
 * its raw copy uses too). Files are cut from the join downward. The same source and join give the
 * same files, byte for byte, so a daemon restarted mid-upload makes the same ranges again and the
 * server answers the finished ones as done.
 *
 * THE FILES go to a spool folder on disk as they are made, never all in memory; the caller
 * uploads them newest first and removes the folder.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type FingerprintPoint,
  findByFingerprint,
  fingerprintSettled,
  mayMatchFingerprint,
} from '@podium/harness/driver/host'
import type { TranscriptSource } from '@podium/harness/store'
import type { TranscriptItem } from '@podium/model'
import type { ChatHistoryJoin } from '@podium/protocol/daemon'
import { MACHINE_UPLOAD_MAX_BYTES } from '@podium/protocol/daemon'
import { HISTORY_SCAN_LIMIT, HistoryCut, historyItemKey } from '@podium/runtime/chat-history-cut'

/** Items one page read asks for. */
export const HISTORY_READ_PAGE = 256

/** One pack file in the spool. */
export interface SpooledHistoryPack {
  readonly firstSeq: number
  readonly lastSeq: number
  readonly items: number
  readonly sha256: string
  readonly bytes: number
  readonly path: string
}

/**
 * Why a join was not found: `not-found` by key or fingerprint; `ambiguous`, more than one item
 * matches the fingerprint; `no-time`, items match the text but the join or they carry no time.
 */
export type CannotJoinReason = 'not-found' | 'ambiguous' | 'no-time'

export type HistoryPackPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'cannot-join'; readonly reason: CannotJoinReason }
  /** The files, oldest first. */
  | {
      readonly kind: 'packs'
      readonly packs: readonly SpooledHistoryPack[]
      readonly skipped: number
    }
  /** The source could not be cut: too long, or one item too large for a file. */
  | { readonly kind: 'unfit'; readonly reason: 'too-long' | 'item-too-large' }

export interface BuildHistoryPacksInput {
  readonly source: TranscriptSource
  readonly join: ChatHistoryJoin | undefined
  /** An empty folder the files go to (made here, emptied first). */
  readonly spoolDir: string
  readonly signal?: AbortSignal
  /** Called between pages, so a long read gives the event loop back. */
  readonly pause?: () => Promise<void>
  readonly rawBytes?: number
  readonly maxItems?: number
  readonly maxFileBytes?: number
  readonly scanLimit?: number
}

/** Read the source and spool its history's files. */
export async function buildHistoryPacks(input: BuildHistoryPacksInput): Promise<HistoryPackPlan> {
  const byKey = await cut(input, input.join?.key, input.join)
  if (byKey.kind === 'plan') return byKey.plan
  // The key is not in the source: its item, found by content, and cut below by its own key.
  const join = input.join as ChatHistoryJoin
  const match = findByFingerprint(byKey.candidates, join)
  const timed = join.ts !== undefined && Number.isFinite(Date.parse(join.ts))
  if (!match)
    return cannotJoin(
      input.spoolDir,
      !timed && byKey.candidates.length > 0 ? 'no-time' : 'not-found',
    )
  if (match.ambiguous) return cannotJoin(input.spoolDir, 'ambiguous')
  const key = historyItemKey(byKey.candidates[match.index]!)
  if (key === '') return cannotJoin(input.spoolDir, 'not-found')
  const byMatch = await cut(input, key, undefined)
  // The source changed between the two reads (a replaced file): nothing is guessed.
  return byMatch.kind === 'plan' ? byMatch.plan : cannotJoin(input.spoolDir, 'not-found')
}

/**
 * One read of the source, cut below the item keyed `joinKey` (everything when none). When that
 * key is not there: `missed`, with the items that may be the join item by `point`'s fingerprint,
 * oldest first; the read then stops once the fingerprint cannot find anything older.
 */
async function cut(
  input: BuildHistoryPacksInput,
  joinKey: string | undefined,
  point: FingerprintPoint | undefined,
): Promise<Cut> {
  try {
    return await cutBelow(input, joinKey, point)
  } catch (error) {
    if (error instanceof ItemTooLarge) return plan(await unfit(input.spoolDir, 'item-too-large'))
    throw error
  }
}

type Cut =
  | { readonly kind: 'plan'; readonly plan: HistoryPackPlan }
  | { readonly kind: 'missed'; readonly candidates: TranscriptItem[] }

/** A file past the upload limit: one item too large for a file. */
class ItemTooLarge extends Error {}

async function cutBelow(
  input: BuildHistoryPacksInput,
  joinKey: string | undefined,
  point: FingerprintPoint | undefined,
): Promise<Cut> {
  const maxFileBytes = input.maxFileBytes ?? MACHINE_UPLOAD_MAX_BYTES
  const scanLimit = input.scanLimit ?? HISTORY_SCAN_LIMIT
  await rm(input.spoolDir, { recursive: true, force: true })
  await mkdir(input.spoolDir, { recursive: true })

  // Before the join is found, every key read is at or after it.
  let found = joinKey === undefined
  const fingerprint = point?.fingerprint
  // The items that may be the join item by content, newest first.
  const candidates: TranscriptItem[] = []
  const packs: SpooledHistoryPack[] = []
  let scanned = 0
  const history = new HistoryCut({
    next: input.join === undefined ? 0 : input.join.seq - 1,
    rawBytes: input.rawBytes,
    maxItems: input.maxItems,
    write: async (encoded) => {
      if (encoded.bytes.byteLength > maxFileBytes) throw new ItemTooLarge()
      const path = join(input.spoolDir, `${encoded.firstSeq}.pack`)
      await writeFile(path, encoded.bytes)
      packs.push({
        firstSeq: encoded.firstSeq,
        lastSeq: encoded.lastSeq,
        items: encoded.items,
        sha256: encoded.sha256,
        bytes: encoded.bytes.byteLength,
        path,
      })
    },
  })

  let anchor: string | undefined
  for (;;) {
    input.signal?.throwIfAborted()
    const page = await input.source.readSlice({
      ...(anchor ? { anchor } : {}),
      direction: 'before',
      limit: HISTORY_READ_PAGE,
    })
    for (let at = page.items.length - 1; at >= 0; at--) {
      const item = page.items[at] as TranscriptItem
      scanned += 1
      if (found) {
        await history.add(item)
        continue
      }
      const key = historyItemKey(item)
      history.stored(key)
      if (key === joinKey) found = true
      else if (fingerprint && mayMatchFingerprint(item, fingerprint)) candidates.push(item)
    }
    if (scanned > scanLimit) return plan(await unfit(input.spoolDir, 'too-long'))
    // Not found by key, and the fingerprint can match nothing older than this page.
    if (!found && point && fingerprintSettled(page.items as TranscriptItem[], point)) break
    const head = page.head
    if (!page.hasMore || page.items.length === 0 || head === undefined || head === anchor) break
    anchor = head
    await input.pause?.()
  }
  if (!found) return { kind: 'missed', candidates: candidates.reverse() }
  await history.end()
  if (packs.length === 0) {
    await rm(input.spoolDir, { recursive: true, force: true })
    return plan({ kind: 'none' })
  }
  // Made newest first; a plan names them oldest first.
  return plan({ kind: 'packs', packs: packs.reverse(), skipped: history.skipped })
}

const plan = (made: HistoryPackPlan) => ({ kind: 'plan', plan: made }) as const

async function cannotJoin(spoolDir: string, reason: CannotJoinReason): Promise<HistoryPackPlan> {
  await rm(spoolDir, { recursive: true, force: true })
  return { kind: 'cannot-join', reason }
}

async function unfit(
  spoolDir: string,
  reason: 'too-long' | 'item-too-large',
): Promise<HistoryPackPlan> {
  await rm(spoolDir, { recursive: true, force: true })
  return { kind: 'unfit', reason }
}
