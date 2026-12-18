import type { SessionId, TranscriptItem } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import type { ChatItemPosition } from '../../store/chat-items'
import type { EventsRepository } from '../../store/events'
import { mergeTranscriptItems } from './transcript-merge'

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
 * A session's complete driver transcript items from its stored runtime events: the projection a
 * resident session holds in memory, read without one (POD-8024, POD-8163). Bounded by the event
 * read's own limit. A stored event of a retired arm does not parse and is skipped by the read.
 */
export async function storedRuntimeTranscript(
  events: Pick<EventsRepository, 'listRuntimeTranscriptEvents'>,
  sessionId: SessionId,
): Promise<TranscriptItem[]> {
  const stored = await events.listRuntimeTranscriptEvents(sessionId)
  return mergeTranscriptItems(
    [],
    stored.flatMap((event) => runtimeTranscriptDeltaFromEvent(event)?.items ?? []),
  )
}
