import type { SessionId, TranscriptItem } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import {
  CHAT_ITEMS_PAGE_MAX,
  type ChatItemPosition,
  type ChatItemsPage,
  type ChatItemsRepository,
  UnreadableChatPack,
} from '../../store/chat-items'

/**
 * The runtime event log is the durable source for complete driver transcript
 * items. Terminal and server drivers share this projection: a finished item
 * reaches the server as one complete `item` event and no other way (POD-9055).
 */
export function runtimeTranscriptDeltaFromEvent(
  event: RuntimeEvent,
): { items: TranscriptItem[] } | undefined {
  if (event.t !== 'item' || event.item.kind !== 'complete') return undefined
  return { items: [event.item.item] }
}

/**
 * THE ITEMS ONE ACCEPTED SLICE TELLS THE REST OF THE SERVER (POD-9055), in order. `shown`: every
 * finished item the session's item store took new or changed, for the session's buffer and its
 * clients. `added`: the ones it took new, for the `transcript.delta` bus. An item the store already
 * held the same, or refused, is in neither. An event without a position (no item store behind the
 * gate) counts as new.
 */
export function acceptedTranscriptItems(
  events: readonly RuntimeEvent[],
  positions: readonly (readonly ChatItemPosition[] | undefined)[],
): { shown: TranscriptItem[]; added: TranscriptItem[] } {
  const shown: TranscriptItem[] = []
  const added: TranscriptItem[] = []
  for (const [index, event] of events.entries()) {
    if (event.t !== 'item' || event.item.kind !== 'complete') continue
    const change = positions[index]?.[0]?.change ?? 'new'
    if (change === 'same' || change === 'refused') continue
    shown.push(event.item.item)
    if (change === 'new') added.push(event.item.item)
  }
  return { shown, added }
}

/**
 * An AskUserQuestion call with its input: the item a question's synthesis reads its options from
 * (`InteractionService.readQuestionOptions`).
 */
export function isQuestionItem(item: TranscriptItem): boolean {
  return item.role === 'tool' && item.toolName === 'AskUserQuestion' && !!item.toolInputJson
}

/**
 * A SESSION'S FINISHED ITEMS FROM THE CONVERSATION ITEM STORE (`chat_items`, POD-9054): its
 * newest `limit` items, in seq order, the order they arrived in. No session object is needed
 * (POD-8024, POD-8163), and nothing is cut at a `transcript-reset`: the store keeps every item a
 * session ever finished.
 *
 * ORDER. The event-log reader this replaces merged its items through `mergeTranscriptItems`,
 * which sorts by each item's own timestamp (an item without one first). Seq order is the order
 * of the native transcript file; it differs where an item's timestamp disagrees with its place
 * (a tool call's row dated at its start but written after a later message, an item without a
 * timestamp). Readers that merge these items with another source still sort by timestamp.
 */
export async function storedRuntimeTranscript(
  chatItems: Pick<ChatItemsRepository, 'newest' | 'before'>,
  sessionId: SessionId,
  limit = CHAT_ITEMS_PAGE_MAX,
): Promise<TranscriptItem[]> {
  const page = await chatItems.newest(sessionId, limit)
  let stored = page.items
  // A packed session (POD-9058): each page reads at most one pack file, so the newest `limit`
  // may take several pages. An unpacked session's first page is the whole answer.
  for (let packed = page.packed === true; packed && stored.length < limit; ) {
    const first = stored[0]
    if (first === undefined) break
    let older: ChatItemsPage
    try {
      older = await chatItems.before(sessionId, first.seq, limit - stored.length)
    } catch (err) {
      // The storage did not answer for an older pack: the newer items are the answer (POD-9535).
      if (err instanceof UnreadableChatPack) break
      throw err
    }
    if (older.items.length === 0) break
    stored = [...older.items, ...stored]
    packed = older.packed === true
  }
  return stored.map((item) => item.item)
}
