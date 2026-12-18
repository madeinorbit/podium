/**
 * EACH FINISHED ITEM LEAVES THE MACHINE ONCE (POD-9055).
 *
 * The daemon keeps each session's last finished item (`item_positions`, moved with the item's
 * outbox row). This module decides where a session's items go on from when the daemon starts or
 * adopts it, and asks the session's driver to read on from there (`readOn`, see
 * `packages/harness/src/driver/read-on.ts`):
 *
 * - A session this daemon starts fresh is marked "from the start": everything in its source is
 *   new. A daemon restart before its first item then reads it all.
 * - A session the daemon adopts (after a restart), or starts on an existing conversation, reads
 *   on from its stored item. With no stored item it starts at the end of its source: older
 *   history belongs to the conversation backfill, not to the live item path.
 *
 * When the stored item is not found in the source and no later file of its chain is, the
 * session continues from the end and the gap is logged with the session id. The session's
 * position then moves to the source's newest item, so a second restart does not read the same
 * stretch again.
 */
import type { AgentSessionHandle, ReadOnOutcome } from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { ItemPositionStore } from '../db'

const log = createLogger('daemon:session-items')

export interface SessionItemFlow {
  /** A session this daemon starts fresh, before any of its items is sent. */
  started(sessionId: SessionId): void
  /** A session adopted, or started on an existing conversation: read on from its position. */
  adopted(handle: AgentSessionHandle): Promise<ReadOnOutcome | undefined>
}

export function createSessionItemFlow(
  positions: Pick<ItemPositionStore, 'startFor' | 'markStarted' | 'advance'>,
): SessionItemFlow {
  return {
    started(sessionId) {
      positions.markStarted(sessionId)
    },
    async adopted(handle) {
      const { sessionId, driver } = handle.binding
      if (!handle.readOn) {
        // Items the harness wrote while no daemon watched it are not sent: outbox only.
        log.info('session items: no read-on for this driver', { sessionId, driver })
        return undefined
      }
      const start = positions.startFor(sessionId)
      let outcome: ReadOnOutcome
      try {
        outcome = await handle.readOn(start)
      } catch (error) {
        log.warn('session items: read-on failed', { sessionId, driver, err: error })
        return undefined
      }
      switch (outcome.kind) {
        case 'read':
          if (outcome.items > 0 || outcome.truncated)
            log.info('session items: read on', {
              sessionId,
              from: outcome.from,
              items: outcome.items,
              ...(outcome.truncated ? { truncated: true } : {}),
            })
          if (outcome.from === 'next-file')
            log.warn('session items: stored item not found; continued from the next file', {
              sessionId,
              items: outcome.items,
            })
          break
        case 'gap':
          log.warn('session items: stored item not found; continuing from the end', {
            sessionId,
            reason: outcome.reason,
            scanned: outcome.scanned,
          })
          break
        default:
          break
      }
      // Nothing was sent from where the session now stands: the newest item becomes its place.
      if ((outcome.kind === 'end' || outcome.kind === 'gap') && outcome.newest)
        positions.advance(sessionId, outcome.newest)
      return outcome
    },
  }
}
