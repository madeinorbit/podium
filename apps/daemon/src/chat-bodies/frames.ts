/**
 * WHERE A LONG OUTPUT'S BODY IS TAKEN (POD-9059): every frame the daemon sends passes here
 * first. A finished item (`runtimeEvent` `item` `complete`) gets its body stored and its
 * reference set; an item still running (`runtimeFineEvent` `partial`) only loses the source,
 * which must not leave the machine. Every other frame passes unchanged.
 */
import { withoutLocalSources } from '@podium/model'
import type { DaemonMessage } from '@podium/protocol/daemon'
import type { ChatBodyCapture } from './capture'

export function captureFrameBodies(
  message: DaemonMessage,
  capture: ChatBodyCapture | undefined,
): DaemonMessage {
  if (message.type === 'runtimeEvent') {
    const event = message.event
    if (event.t !== 'item' || event.item.kind !== 'complete') return message
    const item = capture
      ? capture(message.sessionId, event.item.item)
      : withoutLocalSources(event.item.item)
    if (item === event.item.item) return message
    return { ...message, event: { ...event, item: { ...event.item, item } } }
  }
  if (message.type === 'runtimeFineEvent') {
    const event = message.event
    if (event.t !== 'item' || event.item.kind !== 'partial') return message
    const item = withoutLocalSources(event.item.item)
    if (item === event.item.item) return message
    return { ...message, event: { ...event, item: { ...event.item, item } } }
  }
  return message
}
