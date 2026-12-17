import { isThinkingItem } from '@podium/model'
import type { TranscriptReadInput, TranscriptSlice } from './transcript-read'

/** Extra pages a conversation read takes to make up for thinking rows. */
const MAX_EXTRA_PAGES = 8

/**
 * A SESSION'S CONVERSATION: its transcript without the agent's recorded
 * thinking (POD-9052).
 *
 * Readers that ask what was said — `podium session read`, the recap, the
 * credential switch's tail — read a window of `limit` rows. Thinking rows are
 * not part of what was said, and counted in that window they would push said
 * rows out of it. So this read drops them and reads on past them, in the read's
 * own direction, until the window holds as many rows as it would have held
 * with no thinking recorded at all. Head and tail move with the extra pages, so
 * paging on from them continues where this window ends.
 */
export async function readConversation(
  read: (input: TranscriptReadInput) => Promise<TranscriptSlice>,
  input: TranscriptReadInput,
): Promise<TranscriptSlice> {
  const first = await read(input)
  let items = first.items.filter((item) => !isThinkingItem(item))
  let missing = first.items.length - items.length
  let { head, tail, hasMore } = first
  for (let page = 0; missing > 0 && hasMore && page < MAX_EXTRA_PAGES; page++) {
    const anchor = input.direction === 'before' ? head : tail
    if (!anchor) break
    const more = await read({ ...input, anchor, limit: missing })
    if (more.reset || more.items.length === 0) break
    const said = more.items.filter((item) => !isThinkingItem(item))
    missing = more.items.length - said.length
    if (input.direction === 'before') {
      items = [...said, ...items]
      head = more.head ?? head
    } else {
      items = [...items, ...said]
      tail = more.tail ?? tail
    }
    hasMore = more.hasMore
  }
  return {
    ...first,
    items,
    ...(head !== undefined ? { head } : {}),
    ...(tail !== undefined ? { tail } : {}),
    hasMore,
  }
}

/** {@link readConversation} over `read`, as a read of the same shape: what a reader that
 *  looks back a fixed number of rows for a tool call or an answer is handed, so thinking
 *  rows never push what it looks for out of its window (POD-9052). */
export function conversationReader(
  read: (input: TranscriptReadInput) => Promise<TranscriptSlice>,
): (input: TranscriptReadInput) => Promise<TranscriptSlice> {
  return async (input) => await readConversation(read, input)
}
