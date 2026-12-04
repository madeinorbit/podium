/**
 * Opt-in, peer-attributed feed lifecycle trace.
 *
 * Aggregate performance counters answer "how often" but deliberately discard
 * identity. Reconnect investigations need the inverse view: one bounded line per
 * accepted peer event, carrying the server-minted peer id.
 *
 * Disabled by default. Set `PODIUM_TRACE_FEED_PEERS=1` for a diagnostic run.
 * No cookie, user id, request URL, payload, or row data is recorded.
 */
import { createLogger } from '@podium/logger'

const log = createLogger('server:gateway')

export type FeedPeerTraceEvent = {
  /** A `/feed` admission that sent NO world (POD-2061): the peer presented a cursor the log
   *  could serve, so it was framed from there. The other peer events traced the combined
   *  `/client` socket and went with it (POD-7769). */
  readonly event: 'resume'
  readonly peerId: string
  readonly wireVersion: number
  readonly fromSeq: number
  readonly headSeq: number
  readonly durationMs: number
}

/** Whether feed peer events are logged; a field that costs a read is read only then. */
export function feedPeerTraceEnabled(): boolean {
  return process.env.PODIUM_TRACE_FEED_PEERS === '1'
}

export function traceFeedPeer(event: FeedPeerTraceEvent): void {
  if (!feedPeerTraceEnabled()) return
  // The record's own `ts` is the timestamp now, and each field is its own
  // column rather than a JSON string inside a message.
  log.info('feed peer event', { ...event })
}
