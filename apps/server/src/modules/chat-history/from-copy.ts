/**
 * FILLING OLDER CHATS FROM THE SERVER'S RAW COPY (POD-9204).
 *
 * A chat reads only the item store. An older one is filled by its machine, from the harness's own
 * file (POD-9060); when that file is gone (Claude Code deletes its files after 30 days) the machine
 * reports `none` and the chat is empty, although the server may hold a raw byte copy of the file,
 * the transcript lake. The job `chat.history-from-copy` (`from-copy-job.ts`) cuts that copy into
 * the packs the machine would have sent.
 *
 * WHEN IT RUNS. Scheduled by data only: once per workspace by the migration marked
 * `-- podium:backfill-job`, and by the transaction that records a machine's `none` for a session
 * with a raw copy (`service.ts`). One row a workspace, so one chat at a time.
 *
 * A leaf module: what schedules the kind names it without its handler. {@link cutCopy} is the
 * reading and cutting, apart from the store, so the dry run (`apps/server/scripts/chat-history-dry-run.ts`)
 * measures the very same work.
 */
import { setTimeout as delay } from 'node:timers/promises'
import { itemFingerprint } from '@podium/harness/driver'
import type { TranscriptItem } from '@podium/model'
import {
  HISTORY_SCAN_LIMIT,
  HistoryCut,
  type HistoryCutOptions,
} from '@podium/runtime/chat-history-cut'
import { z } from 'zod'
import { CHAT_HISTORY_FROM_COPY_KIND } from '../../store/chat-history'
import { chatItemKey } from '../../store/chat-items'
import type { JobKindRef } from '../jobs/kinds'
import type { LakeCopy } from '../memory/lake'

/** The last session the job looked at; none at the start. */
const CURSOR = z.object({ after: z.string() }).optional()

export const CHAT_HISTORY_FROM_COPY: JobKindRef<z.infer<typeof CURSOR>> = {
  kind: CHAT_HISTORY_FROM_COPY_KIND,
  lane: 'worker',
  payload: CURSOR,
}

/** The longest rest after one window. */
const REST_MAX_MS = 250

/**
 * Rest as long as the last window took: the reading uses at most about half of one processor, and
 * other jobs run between its windows.
 */
export async function restAfterWindow(tookMs: number, signal?: AbortSignal): Promise<void> {
  await delay(Math.min(tookMs, REST_MAX_MS), undefined, signal ? { signal } : {})
}

export interface CutCopyOptions extends Omit<HistoryCutOptions, 'next'> {
  readonly signal?: AbortSignal
  /** Called after each window, with the ms it took. */
  readonly pause?: (tookMs: number) => Promise<void>
  readonly scanLimit?: number
}

export type CopyCut =
  /** Every item is in a file; `items` 0: the copy holds none that can be stored. */
  | { readonly kind: 'cut'; readonly items: number; readonly skipped: number }
  /** More items than one session is read for. */
  | { readonly kind: 'too-long' }

/**
 * Cut a session's raw copy into history packs, numbered from 0 down (the session has stored
 * nothing), each file handed to `write` as it is closed.
 *
 * AN ITEM THAT IS IN TWO INCARNATIONS (the harness wrote its file anew) is stored once, in its
 * newest place: by its key, and, for an item named only by its position (a codex message), by its
 * time, role and text, since its position's name differs from one incarnation to the next. Two
 * equal items of ONE incarnation both stay.
 */
export async function cutCopy(copy: LakeCopy, options: CutCopyOptions): Promise<CopyCut> {
  const cut = new HistoryCut({ ...options, next: 0 })
  const scanLimit = options.scanLimit ?? HISTORY_SCAN_LIMIT
  let scanned = 0
  let left = 0
  let entry: number | undefined
  /** The position-named items of the newer incarnations, and of the one being read. */
  const newer = new Set<string>()
  let own: string[] = []
  let startedAt = performance.now()
  for await (const window of copy.windows) {
    options.signal?.throwIfAborted()
    if (window.entry !== entry) {
      for (const name of own) newer.add(name)
      own = []
      entry = window.entry
    }
    for (const item of window.items.toReversed()) {
      scanned += 1
      const name = nameByContent(item)
      if ((name !== undefined && newer.has(name)) || 'refused' in chatItemKey(item)) {
        left += 1
        continue
      }
      // The oldest incarnation's names have no older one to meet.
      if (name !== undefined && entry > 0) own.push(name)
      await cut.add(item)
    }
    if (scanned > scanLimit) return { kind: 'too-long' }
    await options.pause?.(performance.now() - startedAt)
    startedAt = performance.now()
  }
  await cut.end()
  return { kind: 'cut', items: cut.taken, skipped: cut.skipped + left }
}

/** What an item named by its position is known by in another incarnation; undefined for any other. */
function nameByContent(item: TranscriptItem): string | undefined {
  if (item.id !== item.cursor || item.ts === undefined) return undefined
  return `${item.ts}|${itemFingerprint(item)}`
}
