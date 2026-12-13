import {
  isNewerTopicPosition,
  type PresencePayload,
  type PresenceRoomClientMessage,
  type RoomRef,
  type RoutingKey,
  roomRoutingKey,
  type TopicClientMessage,
  type TopicClosedReason,
  type TopicKey,
  type TopicKind,
  type TopicPayload,
  type TopicPosition,
  type TopicValueState,
  topicDeclaration,
  topicKey,
  topicRoutingKey,
} from '@podium/protocol'

export type ClientSubscriptionDurability = 'durable' | 'ephemeral'

/**
 * What a topic holder sees (ADR 7 Amendment 2 D20).
 *
 * - `pending`: subscribed, no snapshot yet. A fresh client shows this as
 *   unknown too; it is never a stale value.
 * - `value`: the server's current value at `position`. A saved reading's value
 *   (POD-8050) also carries `at`, the reporting machine's time of it (epoch ms).
 * - `unknown`: the server said unknown or last known, or the connection was
 *   declared lost; `last` is the newest value held before that, for "last
 *   seen", `lastAt` its observation time when the server sent one, and `since`
 *   when it went unknown. A saved reading the server answers `lastKnown` is
 *   unknown with that value as `last`.
 * - `closed`: the server ended the subscription (refused, revoked, …). It is
 *   asked again on the next socket, after a declared loss, or when the
 *   principal's access moves.
 */
export type TopicState<P = unknown> =
  | { readonly status: 'pending' }
  | {
      readonly status: 'value'
      readonly value: P
      readonly position: TopicPosition
      readonly at?: number
    }
  | {
      readonly status: 'unknown'
      readonly last?: P
      readonly lastAt?: number
      readonly since: number
    }
  | {
      readonly status: 'closed'
      readonly reason: TopicClosedReason
      readonly last?: P
      readonly lastAt?: number
    }

/** What a value frame says beside its payload: a saved reading's state and time (POD-8050). */
export interface TopicFrameReading {
  readonly state?: TopicValueState
  readonly observedAt?: string
}

export interface TopicListener<P = unknown> {
  /** Value kinds: every state change, starting with the current state. */
  readonly onState?: (state: TopicState<P>) => void
  /** Event kinds: one notice. */
  readonly onEvent?: (payload: P) => void
}

/** One held topic key: its holders and what the server last said about it. */
export interface TopicEntry {
  readonly key: TopicKey
  readonly kind: TopicKind
  readonly id: string
  readonly listeners: Set<TopicListener>
  state: TopicState
  /** The newest position applied; a log resubscribes from here. */
  position?: TopicPosition
  /**
   * The socket this key was last asked on (POD-6945). The hub asks every key
   * whose socket is not the current one; a declared loss or a `transient`
   * close forgets it, so the key is asked again.
   */
  askedOn?: object
}

export interface ClientSubscription {
  readonly key: RoutingKey
  readonly durability: ClientSubscriptionDurability
  readonly room?: RoomRef
  readonly payload?: PresencePayload
  readonly visible?: boolean
  readonly topic?: TopicEntry
}

const FEED_KEY = 'principal:authenticated' as RoutingKey

const sameRoom = (left: RoomRef, right: RoomRef): boolean =>
  left.kind === right.kind && left.id === right.id

/** The newest value a state holds, and its observation time: what "last seen" keeps. */
const lastOf = (state: TopicState): { last?: unknown; lastAt?: number } => {
  if (state.status === 'pending') return {}
  const last = state.status === 'value' ? state.value : state.last
  const lastAt = state.status === 'value' ? state.at : state.lastAt
  return {
    ...(last !== undefined ? { last } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
  }
}

const observedMs = (observedAt: string | undefined): number | undefined => {
  if (observedAt === undefined) return undefined
  const ms = Date.parse(observedAt)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * The one client-side subscription registry.
 *
 * Feed routing, presence rooms and topics share this table and differ only by
 * durability. Topics are REFERENCE-COUNTED per key per runtime (D20): two views
 * on one key are two listeners on one entry and one server subscription. The
 * authenticated principal is intentionally absent: the socket establishes it,
 * and a principal-derived value cached here could survive a sign-out or user
 * switch.
 */
export class ClientSubscriptionRegistry {
  private readonly subscriptions = new Map<RoutingKey, ClientSubscription>()

  constructor(feedEnabled: boolean) {
    if (feedEnabled) {
      this.subscriptions.set(FEED_KEY, {
        key: FEED_KEY,
        durability: 'durable',
      })
    }
  }

  subscribeRoom(room: RoomRef, payload?: PresencePayload, visible?: boolean): boolean {
    const key = roomRoutingKey(room)
    const fresh = !this.subscriptions.has(key)
    this.subscriptions.set(key, {
      key,
      durability: 'ephemeral',
      room,
      ...(payload !== undefined ? { payload } : {}),
      ...(visible !== undefined ? { visible } : {}),
    })
    return fresh
  }

  unsubscribeRoom(room: RoomRef): boolean {
    return this.subscriptions.delete(roomRoutingKey(room))
  }

  updateRoom(room: RoomRef, payload?: PresencePayload, visible?: boolean): boolean {
    const key = roomRoutingKey(room)
    const current = this.subscriptions.get(key)
    if (current?.room === undefined) return false
    this.subscriptions.set(key, {
      ...current,
      ...(payload !== undefined ? { payload } : {}),
      ...(visible !== undefined ? { visible } : {}),
    })
    return true
  }

  updateVisibility(visible: boolean): void {
    for (const [key, current] of this.subscriptions) {
      if (current.room !== undefined) this.subscriptions.set(key, { ...current, visible })
    }
  }

  room(room: RoomRef): ClientSubscription | undefined {
    const current = this.subscriptions.get(roomRoutingKey(room))
    return current?.room !== undefined && sameRoom(current.room, room) ? current : undefined
  }

  // -------------------------------------------------------------------------
  // Topics (ADR 7 Amendment 2 D20)
  // -------------------------------------------------------------------------

  /**
   * Add one holder. `fresh` is true for the key's FIRST holder: the caller then
   * sends `topicSubscribe`. A later holder shares the entry and its state.
   */
  acquireTopic(
    kind: TopicKind,
    id: string,
    listener: TopicListener,
  ): { fresh: boolean; entry: TopicEntry } {
    const routing = topicRoutingKey({ kind, id })
    const current = this.subscriptions.get(routing)?.topic
    if (current) {
      current.listeners.add(listener)
      return { fresh: false, entry: current }
    }
    const entry: TopicEntry = {
      key: topicKey(kind, id),
      kind,
      id,
      listeners: new Set([listener]),
      state: { status: 'pending' },
    }
    this.subscriptions.set(routing, { key: routing, durability: 'ephemeral', topic: entry })
    return { fresh: true, entry }
  }

  /** Remove one holder. True when it was the LAST: the caller sends `topicUnsubscribe`. */
  releaseTopic(kind: TopicKind, id: string, listener: TopicListener): boolean {
    const routing = topicRoutingKey({ kind, id })
    const entry = this.subscriptions.get(routing)?.topic
    if (!entry || !entry.listeners.delete(listener)) return false
    if (entry.listeners.size > 0) return false
    this.subscriptions.delete(routing)
    return true
  }

  /** The ids of `kind` this listener holds, read from the table itself. */
  topicIdsHeldBy(kind: TopicKind, listener: TopicListener): string[] {
    return this.topicEntries().flatMap((entry) =>
      entry.kind === kind && entry.listeners.has(listener) ? [entry.id] : [],
    )
  }

  topic(kind: TopicKind, id: string): TopicEntry | undefined {
    return this.subscriptions.get(topicRoutingKey({ kind, id }))?.topic
  }

  /**
   * A snapshot: always applied, it starts the position over (a new epoch
   * always arrives as one). An absent payload is the valid `unknown`.
   */
  applyTopicSnapshot(
    entry: TopicEntry,
    position: TopicPosition,
    payload: unknown,
    reading: TopicFrameReading = {},
  ): void {
    entry.position = position
    const at = observedMs(reading.observedAt)
    if (payload === undefined) {
      entry.state = { status: 'unknown', ...lastOf(entry.state), since: Date.now() }
    } else if (reading.state === 'lastKnown') {
      // A saved reading whose machine is not live now: the value is last seen, at its time.
      entry.state = {
        status: 'unknown',
        last: payload,
        ...(at !== undefined ? { lastAt: at } : {}),
        since: Date.now(),
      }
    } else {
      entry.state = {
        status: 'value',
        value: payload,
        position,
        ...(at !== undefined ? { at } : {}),
      }
    }
  }

  /** An update applies only if its position is newer in the same epoch (D19). */
  applyTopicUpdate(
    entry: TopicEntry,
    position: TopicPosition,
    payload: unknown,
    reading: TopicFrameReading = {},
  ): boolean {
    if (!isNewerTopicPosition(entry.position, position)) return false
    if (entry.position === undefined) return false
    this.applyTopicSnapshot(entry, position, payload, reading)
    return true
  }

  closeTopic(entry: TopicEntry, reason: TopicClosedReason): void {
    entry.state = { status: 'closed', reason, ...lastOf(entry.state) }
  }

  /**
   * The connection was declared lost: every value becomes unknown, keeping the
   * last one for "last seen" (D20), and every key is owed a new ask, since only
   * a fresh snapshot can make it known again. Returns the entries that changed.
   */
  markTopicsUnknown(since: number): TopicEntry[] {
    const changed: TopicEntry[] = []
    for (const subscription of this.subscriptions.values()) {
      const entry = subscription.topic
      if (!entry) continue
      entry.askedOn = undefined
      if (topicDeclaration(entry.kind).style !== 'value') continue
      if (entry.state.status === 'unknown') continue
      entry.state = { status: 'unknown', ...lastOf(entry.state), since }
      changed.push(entry)
    }
    return changed
  }

  topicEntries(): readonly TopicEntry[] {
    return [...this.subscriptions.values()].flatMap((s) => (s.topic ? [s.topic] : []))
  }

  /** This key is owed a new ask (the server shed it, or a holder wants a fresh snapshot). */
  forgetTopicAsk(entry: TopicEntry): void {
    entry.askedOn = undefined
  }

  /**
   * The principal's access moved (POD-6947): every key the server closed
   * (refused, revoked, …) is owed a new ask, and the server decides it again.
   */
  forgetClosedTopicAsks(): void {
    for (const entry of this.topicEntries()) {
      if (entry.state.status === 'closed') entry.askedOn = undefined
    }
  }

  /**
   * The asks `socket` still owes: every held key not asked on it, a log from
   * its last good position. They count as asked from here on.
   */
  topicsToAsk(socket: object): TopicClientMessage[] {
    return this.topicEntries().flatMap((entry): TopicClientMessage[] => {
      if (entry.askedOn === socket) return []
      entry.askedOn = socket
      return [
        {
          type: 'topicSubscribe',
          key: entry.key,
          ...(topicDeclaration(entry.kind).style === 'log' && entry.position
            ? { from: entry.position }
            : {}),
        },
      ]
    })
  }

  reconnectFrames(): PresenceRoomClientMessage[] {
    const frames: PresenceRoomClientMessage[] = []
    for (const subscription of this.subscriptions.values()) {
      if (subscription.durability !== 'ephemeral' || subscription.room === undefined) continue
      frames.push({ type: 'presenceSubscribe', room: subscription.room })
      if (subscription.payload !== undefined || subscription.visible !== undefined) {
        frames.push({
          type: 'presenceUpdate',
          room: subscription.room,
          ...(subscription.payload !== undefined ? { payload: subscription.payload } : {}),
          ...(subscription.visible !== undefined ? { visible: subscription.visible } : {}),
        })
      }
    }
    return frames
  }

  snapshot(): readonly ClientSubscription[] {
    return [...this.subscriptions.values()]
  }

  clearForPrincipalChange(): void {
    this.subscriptions.clear()
  }
}

/** Typed view of a held topic's state, for one kind. */
export type TopicStateOf<K extends TopicKind> = TopicState<TopicPayload<K>>
