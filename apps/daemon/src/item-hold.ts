// LEGACY(remove-after: 2027-06): holds finished chat items for a server below daemon wire 5; dropping it lets such a server shorten them for good.
import { createLogger } from '@podium/logger'
import { FULL_ITEMS_DAEMON_WIRE_VERSION } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'

const log = createLogger('daemon:item-hold')

export interface ItemHold {
  /** How many waiting reports this link will not carry. */
  readonly count: number
  /** A link to a server speaking `serverWire` is up; the caller replays its whole outbox next. */
  linked(serverWire: number): void
  /** Whether this retained event stays in the outbox on this link. */
  keeps(event: DaemonMessage & { deliveryId: string }): boolean
  /** Whether a live fragment must not go to this server at all. */
  drops(message: DaemonMessage): boolean
}

/**
 * FINISHED CHAT ITEMS WAIT FOR A SERVER THAT KEEPS THEM WHOLE (POD-9187).
 *
 * In a fleet update the server moves last, so a new daemon works for a while with the previous
 * release's server. One below wire 5 confirms a finished item after dropping every part it does
 * not know (a tool's output, a picture's place, an attachment's state), and refuses a thinking
 * item. The confirmation deletes the daemon's report, which is the only full copy. So the items
 * stay in the outbox, on disk and in order, and the first link to a newer server sends them.
 *
 * The rule is the wire version the two ends agreed on, not how the link was dialled: it states
 * what the server cannot do, and ends by itself. `changed` drives the text the machine shows.
 */
export function createItemHold(changed: (holding: boolean) => void): ItemHold {
  const held = new Set<string>()
  let shortens = false
  let wire = 0
  let holding = false
  return {
    get count() {
      return held.size
    },
    linked(serverWire) {
      wire = serverWire
      shortens = serverWire < FULL_ITEMS_DAEMON_WIRE_VERSION
      if (holding && !shortens) {
        holding = false
        log.warn('the server is updated: sending the finished chat items held for it', {
          count: held.size,
          serverWire,
        })
        changed(false)
      }
      held.clear()
    },
    keeps(event) {
      if (!shortens || event.type !== 'runtimeEvent' || event.event.t !== 'item') return false
      held.add(event.deliveryId)
      if (!holding) {
        holding = true
        log.warn('holding finished chat items until the server is updated: it would shorten them', {
          serverWire: wire,
          neededWire: FULL_ITEMS_DAEMON_WIRE_VERSION,
        })
        changed(true)
      }
      return true
    },
    drops(message) {
      if (!shortens || message.type !== 'runtimeFineEvent') return false
      const { item } = message.event
      return item.kind === 'delta' ? item.thinking !== undefined : item.item.role === 'thinking'
    },
  }
}
