/** Test fixtures for the history backfill (POD-9060): a native source the way the file chain pages it. */
import type { TranscriptSource } from '@podium/harness/store'
import type { TranscriptItem } from '@podium/model'

/** A source over `items` (oldest first) that pages back the way the file chain does. */
export function sliceSource(
  items: readonly TranscriptItem[],
): TranscriptSource & { reads: number } {
  const source = {
    reads: 0,
    async readSlice(opts: { anchor?: string; direction: 'before' | 'after'; limit: number }) {
      source.reads += 1
      if (opts.direction !== 'before') throw new Error('only before')
      const end =
        opts.anchor === undefined ? items.length : items.findIndex((i) => i.cursor === opts.anchor)
      if (end < 0) return { items: [], hasMore: false }
      const start = Math.max(0, end - opts.limit)
      const page = items.slice(start, end)
      return {
        items: page,
        ...(page[0]?.cursor ? { head: page[0].cursor } : {}),
        ...(page.at(-1)?.cursor ? { tail: page.at(-1)?.cursor } : {}),
        hasMore: start > 0,
      }
    },
  }
  return source as unknown as TranscriptSource & { reads: number }
}

export function item(n: number, extra: Partial<TranscriptItem> = {}): TranscriptItem {
  return {
    id: `item-${n}`,
    cursor: `c:${n}`,
    role: n % 2 === 0 ? 'user' : 'assistant',
    text: `message ${n}`,
    ...extra,
  } as TranscriptItem
}
