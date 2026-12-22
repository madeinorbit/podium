/**
 * THE `chat.copy-runtime-items` JOB (POD-9054): see `chat-copy.ts` for what it copies and where.
 *
 * ONE RUN, ONE BOUNDED BATCH. The run reads before it writes: the cursor, then each session's
 * item-carrying events after it, oldest first, at most `maxItems` events and
 * {@link CHAT_COPY_ITEM_BUDGET} items (a reset is never split), across as many sessions as that
 * reaches (`maxItems` at most), and the keys of those sessions' pack files. Then ONE short
 * transaction copies them (`copyOlderBatch`, two or three statements per session, in one
 * change-log commit: the first row sets the session's synced transcript flag) and saves the cursor, and finishes the row: `more` while a session is
 * left, `done` after the last. The reads run outside it, so the transaction holds only the
 * writes; the head rev and the stored keys are read inside it, under the workspace write lock.
 *
 * EACH KEY ONCE. A key is written at its first occurrence with its final body: the batch reads
 * ahead for the newer complete items of its keys (`laterItemsOf`) before it writes, and never
 * rewrites a stored row. So a key split over two batches is never stored with an older body
 * first, a body the gate changed meanwhile is never overwritten, and a second copy writes
 * nothing.
 *
 * STARTED LATE (POD-9189). The gate's events carry its items too, so a copy that begins days
 * after the gate plans them as well. Each is stored already, as a row or, once its session was
 * quiet for a week, in a pack file: both are skipped by key.
 *
 * ONE BAD PACK FILE NEVER STOPS THE COPY (POD-9189). Which keys an unreadable pack holds is
 * unknown, so its session is passed by with an error log, never copied twice, and the copy goes
 * on. That session keeps what it has. Its history then comes from its machine: the backfill
 * uploads everything below the lowest stored item, at once when that item can be read, else on
 * the first machine link after the file is back (`modules/chat-history/service.ts`). Items that
 * only the event log still holds are not carried over for such a session.
 *
 * A STORAGE THAT DOES NOT ANSWER is not a bad file: the run ends before that session, and the job
 * tries it again with its backoff. Only the last attempt passes the session by, and only that one:
 * the next session whose file does not answer gets a run, and attempts, of its own.
 *
 * THE END. The copy stops at the highest runtime event id it saw when it began: the gate has
 * written every newer event's items to `chat_items` itself, in the event's own commit.
 */
import { createLogger } from '@podium/logger'
import type { SessionId, TranscriptItem } from '@podium/model'
import type { SessionStore } from '../../store'
import {
  type ChatCopyProgress,
  COPIED_SEQ_CEILING,
  type OlderChatItem,
  type OlderChatItems,
  type PackedKeys,
  UnreadableChatPack,
} from '../../store/chat-items'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { CHAT_COPY_RUNTIME_ITEMS } from './chat-copy'

const log = createLogger('server:chat-copy')

/** Items one run copies at most, besides the one reset that may pass it. */
export const CHAT_COPY_ITEM_BUDGET = 4_000

/** The cursor at a session's start: its item count decides its seqs. */
async function startSession(
  store: SessionStore,
  through: number,
  session: SessionId | undefined,
): Promise<ChatCopyProgress> {
  if (session === undefined) return { through, session: null, after: 0, slot: 0, total: 0 }
  const total = await store.events.runtimeItemCount(session, through)
  return { through, session, after: 0, slot: 0, total }
}

/** The keys in the session's packs, or what stopped their read. */
async function readPacks(
  store: SessionStore,
  sessionId: SessionId,
): Promise<PackedKeys | UnreadableChatPack> {
  try {
    return await store.chatItems.packedKeys(sessionId)
  } catch (err) {
    if (err instanceof UnreadableChatPack) return err
    throw err
  }
}

/** The seq of the `slot`th item of a session that carries `total`: the last one takes 0. */
function seqOf(slot: number, total: number): number {
  return COPIED_SEQ_CEILING - (total - 1 - slot)
}

export interface ChatCopyPlan {
  readonly copies: readonly OlderChatItems[]
  readonly next: ChatCopyProgress
}

/**
 * Plan one batch: what to copy, and the cursor after it. Reads only. `eventBudget` bounds the
 * events read and the sessions visited, {@link CHAT_COPY_ITEM_BUDGET} the items. Throws when the
 * storage does not answer for the batch's first session, unless this is the `lastAttempt`.
 */
export async function planChatCopy(
  store: SessionStore,
  eventBudget: number,
  { lastAttempt = false, itemBudget = CHAT_COPY_ITEM_BUDGET } = {},
): Promise<ChatCopyPlan> {
  let progress = await store.chatItems.copyProgress()
  if (!progress) {
    const through = await store.events.highestRuntimeEventId()
    progress = await startSession(
      store,
      through,
      through > 0 ? await store.events.nextRuntimeSubject('') : undefined,
    )
  }
  const copies: OlderChatItems[] = []
  let events = 0
  let items = 0
  let visited = 0
  while (progress.session !== null && events < eventBudget && items < itemBudget) {
    const session: SessionId = progress.session
    // A session whose row is gone (purged) gets no rows: nothing would ever delete them.
    const live = progress.total > 0 && (await store.sessions.getSession(session)) !== undefined
    let { after, slot } = progress
    const packed = live ? await readPacks(store, session) : undefined
    if (packed instanceof UnreadableChatPack) {
      if (!packed.damaged) {
        // What the batch has so far is saved first; the next run begins at this session.
        if (visited > 0) break
        if (!lastAttempt) throw packed
      }
      log.error('older items of a session are not copied: one of its pack files is unreadable', {
        sessionId: session,
        fileKey: packed.fileKey,
        err: packed,
      })
    }
    visited += 1
    let finished = true
    if (packed !== undefined && !(packed instanceof UnreadableChatPack)) {
      const limit = eventBudget - events
      const page = await store.events.runtimeItemEvents(session, after, progress.through, limit)
      // By key: the place (seq) of its first occurrence, the body of its last complete item (a
      // reset's copy only when the key has no other).
      const keyed = new Map<string, { seq: number; item: TranscriptItem; ordinary: boolean }>()
      let read = 0
      let found = 0
      for (const row of page) {
        read += 1
        after = row.id
        const occurrences = row.items.map((item) => ({ item, ordinary: !row.reset }))
        for (const { item, ordinary } of occurrences) {
          // Never past the count: a seq above the ceiling is the gate's.
          const seq = slot < progress.total ? seqOf(slot, progress.total) : undefined
          slot += 1
          found += 1
          const key = item.id !== '' ? item.id : (item.cursor ?? '')
          const seen = keyed.get(key)
          if (!seen) {
            if (seq !== undefined) keyed.set(key, { seq, item, ordinary })
          } else if (ordinary) {
            seen.item = item
            seen.ordinary = true
          }
        }
        if (items + found >= itemBudget) break
      }
      // A later batch's body of these keys is their body now: each key is written once.
      const later = await store.events.laterItemsOf(session, after, progress.through, [
        ...keyed.keys(),
      ])
      const batch: OlderChatItem[] = []
      for (const [key, entry] of keyed) {
        batch.push({ seq: entry.seq, item: later.get(key) ?? entry.item })
      }
      events += read
      items += found
      if (batch.length > 0) copies.push({ sessionId: session, items: batch, packed })
      // Done with the session when the page was read to its end and was not full.
      finished = read === page.length && page.length < limit
    }
    if (!finished) {
      progress = { ...progress, after, slot }
      break
    }
    progress = await startSession(
      store,
      progress.through,
      await store.events.nextRuntimeSubject(session),
    )
    if (visited >= eventBudget) break
  }
  return { copies, next: progress }
}

/** Declare the kind with `registry`; tests pass their own registry and a smaller batch. */
export function defineChatCopyJob(registry: JobKinds = jobKinds, maxItems = 500) {
  const kind = registry.define({
    ...CHAT_COPY_RUNTIME_ITEMS,
    maxItems,
    run: async (ctx) => {
      const store = ctx.store
      if (!store) throw new Error('the copy of older conversation items requires a workspace')
      const plan = await planChatCopy(store, ctx.maxItems, {
        lastAttempt: ctx.attempt >= kind.retry.limit,
      })
      return await ctx.commit(
        async () => {
          await store.chatItems.copyOlderBatch(plan.copies)
          await store.chatItems.saveCopyProgress(plan.next)
        },
        plan.next.session === null ? 'done' : 'more',
      )
    },
  })
  return kind
}

export const CHAT_COPY_JOB = defineChatCopyJob()
