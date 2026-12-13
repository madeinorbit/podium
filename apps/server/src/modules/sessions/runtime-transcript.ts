import type { SessionId, TranscriptItem } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import type { EventsRepository } from '../../store/events'
import { mergeTranscriptItems } from './transcript-merge'

/**
 * The runtime event log is the durable source for complete driver transcript
 * items. Terminal and server drivers share this projection, including when a
 * legacy provider-file observation is fenced or unavailable.
 */
export function runtimeTranscriptDeltaFromEvent(
  event: RuntimeEvent,
): { items: TranscriptItem[]; reset?: boolean; tail?: string } | undefined {
  if (event.t === 'transcript-reset') {
    return {
      items: [...event.items],
      reset: true,
      ...(event.tail !== undefined ? { tail: event.tail } : {}),
    }
  }
  if (event.t !== 'item' || event.item.kind !== 'complete') return undefined
  return { items: [event.item.item] }
}

/**
 * A session's complete driver transcript items from its stored runtime events, from the last
 * reset on: the projection a resident session holds in memory, read without one (POD-8024,
 * POD-8163). Bounded by the event read's own limit.
 */
export async function storedRuntimeTranscript(
  events: Pick<EventsRepository, 'listRuntimeTranscriptEvents'>,
  sessionId: SessionId,
): Promise<TranscriptItem[]> {
  const stored = await events.listRuntimeTranscriptEvents(sessionId)
  const reset = stored.findLastIndex((event) => event.t === 'transcript-reset')
  return mergeTranscriptItems(
    [],
    stored
      .slice(Math.max(0, reset))
      .flatMap((event) => runtimeTranscriptDeltaFromEvent(event)?.items ?? []),
  )
}
