/**
 * THE ACTIVITY FEED'S ONE SUBSCRIPTION ON A HUB (POD-8049).
 *
 * Reference-counted like a topic key: the first holder asks the server, the last release sends
 * `activityFeedUnsubscribe`. It is asked on every new socket and after every declared loss. A new
 * socket the connection was not declared lost across asks from the last position applied, so a
 * short reconnect costs one update instead of the whole map. After a declared loss every entry
 * is unknown, and only fresh values can make them known: it asks for a snapshot. It
 * keeps no entries: the holders (the live feed service) keep those. What it keeps is where the
 * feed stands and which socket it was asked on.
 *
 * - A snapshot always applies and starts the position over.
 * - An update applies only in the held epoch with a larger seq; a seq may skip (a batch with
 *   nothing for this connection sends it nothing).
 * - A declared loss and a close make every entry unknown: the holders hear `onUnknown`.
 *   `overflow` is asked again on the next heartbeat; `revoked` only after an access move.
 */
import {
  type ActivityFeedClientMessage,
  type ActivityFeedClosedReason,
  type ActivityFeedEntry,
  type ActivityFeedPosition,
  type ActivityFeedServerMessage,
  isNewerTopicPosition,
} from '@podium/protocol'

/** A holder of the activity feed. */
export interface ActivityFeedListener {
  /** The whole map: every entry this connection may see, replacing what was held. */
  readonly onSnapshot: (entries: readonly ActivityFeedEntry[]) => void
  /** These entries are new or changed; these ids left the map. */
  readonly onUpdate: (changed: readonly ActivityFeedEntry[], removed: readonly string[]) => void
  /** Nothing held is current any more (a declared loss, or the server closed the feed). */
  readonly onUnknown: () => void
}

export class ActivityFeedSubscription {
  private readonly listeners = new Set<ActivityFeedListener>()
  /** The newest position applied: the next ask resumes from it. */
  private position: ActivityFeedPosition | undefined
  /** The socket the feed was last asked on. */
  private askedOn: object | undefined
  /** The server ended it with `revoked`: not asked again until access moves. */
  private revoked = false

  /** Add one holder. True for the first: the caller then asks. */
  acquire(listener: ActivityFeedListener): boolean {
    this.listeners.add(listener)
    return this.listeners.size === 1
  }

  /** Remove one holder. True when it was the last: the caller sends the unsubscribe. */
  release(listener: ActivityFeedListener): boolean {
    if (!this.listeners.delete(listener) || this.listeners.size > 0) return false
    // Released, its holders' entries go unknown: a later holder starts from a snapshot.
    this.askedOn = undefined
    this.position = undefined
    return true
  }

  get held(): boolean {
    return this.listeners.size > 0
  }

  /** The ask `socket` still owes, if any; it counts as asked from here on. */
  toAsk(socket: object): ActivityFeedClientMessage | undefined {
    if (!this.held || this.revoked || this.askedOn === socket) return undefined
    this.askedOn = socket
    return {
      type: 'activityFeedSubscribe',
      ...(this.position !== undefined ? { from: this.position } : {}),
    }
  }

  /**
   * The connection was declared lost: owed a new ask, and nothing held is current. The ask is for
   * a snapshot: a resume would send only what changed, and could not make the rest known again.
   */
  lost(): void {
    this.askedOn = undefined
    this.position = undefined
    if (this.held) this.notifyUnknown()
  }

  /** The person's access moved: a revoked feed is asked again. */
  accessMoved(): void {
    if (!this.revoked) return
    this.revoked = false
    this.askedOn = undefined
  }

  apply(msg: ActivityFeedServerMessage): void {
    if (!this.held) return
    switch (msg.type) {
      case 'activityFeedSnapshot':
        this.position = msg.position
        for (const listener of [...this.listeners]) listener.onSnapshot(msg.entries)
        return
      case 'activityFeedUpdate':
        if (this.position === undefined || !isNewerTopicPosition(this.position, msg.position))
          return
        this.position = msg.position
        for (const listener of [...this.listeners]) listener.onUpdate(msg.changed, msg.removed)
        return
      case 'activityFeedClosed':
        this.closed(msg.reason)
        return
      default:
        msg satisfies never
    }
  }

  private closed(reason: ActivityFeedClosedReason): void {
    // Asked again on the next heartbeat (overflow), or after an access move (revoked).
    this.askedOn = undefined
    this.position = undefined
    if (reason === 'revoked') this.revoked = true
    this.notifyUnknown()
  }

  private notifyUnknown(): void {
    for (const listener of [...this.listeners]) listener.onUnknown()
  }
}
