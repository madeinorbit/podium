/**
 * A CLIENT APP FOLLOWS A CONVERSATION FROM A POSITION (POD-9057; design POD-9047).
 *
 * The position is the session's rev in Podium's item store (`chat_items`): a page the client app
 * read says "complete up to rev R", and the client app follows from R. The machine role answers
 * from the store, never from a session in memory:
 *
 *   1. the follower is registered first, so every item stored from now on reaches it;
 *   2. the store is read: every item new or changed since R, in rev order, with the head rev of
 *      the same statement (`ChatItemsRepository.follow`);
 *   3. `transcriptItems` frames carry them, then `transcriptFollowing {rev: head}`;
 *   4. the in-progress turn's newest preview frame;
 *   5. the items stored while the read ran, those above the head only, so none is sent twice;
 *   6. from then on each item as the gate stores it.
 *
 * Too far behind (more than {@link TRANSCRIPT_FOLLOW_MAX_ITEMS} items, or items moved into packs
 * since R): `transcriptReread`, and the client app reads the newest page and follows from its rev.
 *
 * WHAT IT HOLDS is the follow list: per session, the connections following it and the last rev
 * each was sent, the newest preview frame of the turn in progress, and the machine told to send
 * fine detail. Nothing about a session that nobody follows; a connection's entries go when its
 * socket closes. Following never loads the session.
 *
 * PUSHES come from the gate's batch listener (`session-wiring.ts`), which hears one session's
 * committed slices in commit order: the gateway runs a session's events through one FIFO and
 * awaits each slice's listeners before the next (`SessionRuntimeGateway.drain`). So a follower's
 * pushes rise in rev, and a client app that sees a rev more than one above the last it holds has
 * missed something (an item the store took without publishing it) and follows again.
 *
 * THE FINE-DETAIL SIGNAL (`runtimeWatch`, POD-2745) follows the follower count: `fine` when a
 * session's count goes from 0 to 1, `coarse` when it goes back to 0, and `fine` again when the
 * session is bound again (a daemon that reconnected holds no watches).
 */
import { createLogger, describeError } from '@podium/logger'
import type { MachineId, SessionId, TranscriptItem } from '@podium/model'
import {
  type ServerMessage,
  TRANSCRIPT_FOLLOW_FRAME_BYTES,
  TRANSCRIPT_FOLLOW_MAX_ITEMS,
  type TurnPreviewMessage,
} from '@podium/protocol'
import type { ControlMessage, RuntimeEvent } from '@podium/protocol/daemon'
import type {
  ChatItemPosition,
  ChatItemsRepository,
  StoredChatItem,
} from '../../store/chat-items'

const log = createLogger('server:transcript-follows')

/** A follower's connection: its id and how to send it a frame. */
export interface FollowConnection {
  readonly id: string
  send(message: ServerMessage): void
}

export interface TranscriptFollowsPorts {
  readonly items: Pick<ChatItemsRepository, 'follow'>
  /** The session's machine, from its row; undefined for no row or a deleted one. */
  machineOf(sessionId: SessionId): Promise<MachineId | undefined>
  toMachine(machineId: MachineId, message: ControlMessage): void
  /** The preview plane is on (`turnPreviewEnabled`): only then is a fine watch asked for. */
  readonly fineWatch: boolean
}

/** An item with where the store holds it: what a client app places by seq. */
export function stampedItem(stored: Pick<StoredChatItem, 'item' | 'seq' | 'rev'>): TranscriptItem {
  return { ...stored.item, seq: stored.seq, rev: stored.rev }
}

interface Follower {
  readonly connection: FollowConnection
  /** The highest rev this follower holds: its `fromRev`, then the head and each push sent. */
  sent: number
  /**
   * `catching-up`: the store read runs, and pushes wait in {@link waiting}. `live`: pushes go
   * out as they come. `reread`: told to read again; pushes are dropped until it follows again.
   */
  state: 'catching-up' | 'live' | 'reread'
  waiting: TranscriptItem[]
}

interface SessionFollows {
  readonly followers: Map<string, Follower>
  /** The newest preview frame of the turn in progress, for a follower that joins mid-turn. */
  preview: TurnPreviewMessage | undefined
  /** The machine last told `fine` for this session. */
  watched: MachineId | undefined
}

/** The bytes of a `transcriptItems` frame with no items. */
function frameOverhead(sessionId: SessionId): number {
  return Buffer.byteLength(JSON.stringify({ type: 'transcriptItems', sessionId, items: [] }))
}

export class TranscriptFollows {
  private readonly sessions = new Map<SessionId, SessionFollows>()

  constructor(private readonly ports: TranscriptFollowsPorts) {}

  /** How many connections follow the session. */
  followerCount(sessionId: SessionId): number {
    return this.sessions.get(sessionId)?.followers.size ?? 0
  }

  /**
   * Follow `sessionId` on `connection` from `fromRev`. The caller has checked that the
   * connection's person may read the session. Following it again starts over from `fromRev`.
   */
  async follow(connection: FollowConnection, sessionId: SessionId, fromRev: number): Promise<void> {
    let entry = this.sessions.get(sessionId)
    if (!entry) {
      entry = { followers: new Map(), preview: undefined, watched: undefined }
      this.sessions.set(sessionId, entry)
    }
    const first = entry.followers.size === 0
    const follower: Follower = {
      connection,
      sent: fromRev,
      state: 'catching-up',
      waiting: [],
    }
    entry.followers.set(connection.id, follower)
    if (first) void this.watch(sessionId, entry)

    let read: Awaited<ReturnType<TranscriptFollowsPorts['items']['follow']>>
    try {
      read = await this.ports.items.follow(sessionId, fromRev, TRANSCRIPT_FOLLOW_MAX_ITEMS + 1)
    } catch (error) {
      log.warn('follow read failed', { sessionId, err: describeError(error) })
      if (this.current(sessionId, follower)) this.reread(follower, sessionId)
      return
    }
    if (!this.current(sessionId, follower)) return
    if (read.packedAbove || read.items.length > TRANSCRIPT_FOLLOW_MAX_ITEMS) {
      this.reread(follower, sessionId)
      return
    }
    if (!this.sendItems(follower, sessionId, read.items.map(stampedItem))) return
    follower.sent = Math.max(fromRev, read.head)
    connection.send({ type: 'transcriptFollowing', sessionId, rev: follower.sent })
    const waiting = follower.waiting
    follower.waiting = []
    follower.state = 'live'
    if (entry.preview) connection.send(entry.preview)
    if (waiting.length > 0) this.push(follower, sessionId, waiting)
  }

  /** The connection stops following the session. */
  unfollow(connectionId: string, sessionId: SessionId): void {
    const entry = this.sessions.get(sessionId)
    if (!entry?.followers.delete(connectionId)) return
    if (entry.followers.size > 0) return
    this.sessions.delete(sessionId)
    // The preview goes with the followers: a turn may have ended by the time anyone comes back.
    if (entry.watched !== undefined && this.ports.fineWatch) {
      this.ports.toMachine(entry.watched, { type: 'runtimeWatch', sessionId, level: 'coarse' })
    }
  }

  /**
   * Items the gate stored for the session, from one committed slice: those stored new or changed,
   * each stamped with its seq and rev ({@link followedItems}), in rev order.
   */
  publish(sessionId: SessionId, items: readonly TranscriptItem[]): void {
    const entry = this.sessions.get(sessionId)
    if (!entry || items.length === 0) return
    for (const follower of entry.followers.values()) {
      if (follower.state === 'catching-up') follower.waiting.push(...items)
      else if (follower.state === 'live') this.push(follower, sessionId, items)
    }
  }

  /** A preview frame of the session's turn in progress: sent to its live followers and kept, the
   *  newest only, for a follower that joins; a `done` frame clears it. Nobody follows: dropped. */
  publishPreview(sessionId: SessionId, frame: TurnPreviewMessage): void {
    const entry = this.sessions.get(sessionId)
    if (!entry) return
    entry.preview = frame.done ? undefined : frame
    for (const follower of entry.followers.values()) {
      if (follower.state === 'live') follower.connection.send(frame)
    }
  }

  /**
   * The session was bound again by its machine: a daemon that reconnected holds no watches, so a
   * followed session asks for fine detail again.
   */
  rebound(sessionId: SessionId, machineId: MachineId): void {
    const entry = this.sessions.get(sessionId)
    if (!entry || entry.followers.size === 0 || !this.ports.fineWatch) return
    entry.watched = machineId
    this.ports.toMachine(machineId, { type: 'runtimeWatch', sessionId, level: 'fine' })
  }

  private current(sessionId: SessionId, follower: Follower): boolean {
    return this.sessions.get(sessionId)?.followers.get(follower.connection.id) === follower
  }

  /** The first follower arrived: ask the session's machine for fine detail. */
  private async watch(sessionId: SessionId, entry: SessionFollows): Promise<void> {
    if (!this.ports.fineWatch) return
    let machineId: MachineId | undefined
    try {
      machineId = await this.ports.machineOf(sessionId)
    } catch (error) {
      log.warn('follow machine read failed', { sessionId, err: describeError(error) })
      return
    }
    // Still followed, by the same entry, and not told yet (a bind may have told it meanwhile).
    if (machineId === undefined || this.sessions.get(sessionId) !== entry) return
    if (entry.followers.size === 0 || entry.watched !== undefined) return
    entry.watched = machineId
    this.ports.toMachine(machineId, { type: 'runtimeWatch', sessionId, level: 'fine' })
  }

  private reread(follower: Follower, sessionId: SessionId): void {
    follower.state = 'reread'
    follower.waiting = []
    follower.connection.send({ type: 'transcriptReread', sessionId })
  }

  /** Pushes above what the follower holds, in rev order. */
  private push(follower: Follower, sessionId: SessionId, items: readonly TranscriptItem[]): void {
    const fresh = items
      .filter((item) => (item.rev ?? 0) > follower.sent)
      .sort((a, b) => (a.rev ?? 0) - (b.rev ?? 0))
    if (fresh.length === 0) return
    if (!this.sendItems(follower, sessionId, fresh)) return
    follower.sent = fresh.at(-1)?.rev ?? follower.sent
  }

  /**
   * Send items in frames of at most {@link TRANSCRIPT_FOLLOW_MAX_ITEMS} items and
   * {@link TRANSCRIPT_FOLLOW_FRAME_BYTES} bytes. An item that fits no frame is not sent: the
   * follower is told to read again (a page holds it), and false is answered.
   */
  private sendItems(
    follower: Follower,
    sessionId: SessionId,
    items: readonly TranscriptItem[],
  ): boolean {
    const overhead = frameOverhead(sessionId)
    const sizes = items.map((item) => Buffer.byteLength(JSON.stringify(item)))
    if (sizes.some((size) => overhead + size > TRANSCRIPT_FOLLOW_FRAME_BYTES)) {
      this.reread(follower, sessionId)
      return false
    }
    let frame: TranscriptItem[] = []
    let bytes = overhead
    for (const [index, item] of items.entries()) {
      // One comma between two items.
      const size = sizes[index]! + (frame.length > 0 ? 1 : 0)
      if (
        frame.length >= TRANSCRIPT_FOLLOW_MAX_ITEMS ||
        bytes + size > TRANSCRIPT_FOLLOW_FRAME_BYTES
      ) {
        follower.connection.send({ type: 'transcriptItems', sessionId, items: frame })
        frame = []
        bytes = overhead
      }
      bytes += sizes[index]! + (frame.length > 0 ? 1 : 0)
      frame.push(item)
    }
    if (frame.length > 0) follower.connection.send({ type: 'transcriptItems', sessionId, items: frame })
    return true
  }
}

/**
 * The items one committed slice tells followers: every finished item the store took new or
 * changed, stamped with its seq and rev, in rev order. A key stored twice in one write shares one
 * position, and goes once, with the body the store kept (the last). A key written again by a later
 * write of the slice has a rev of its own and goes again: a follower sees every rev, so no gap.
 */
export function followedItems(
  events: readonly RuntimeEvent[],
  positions: readonly (readonly ChatItemPosition[] | undefined)[],
): TranscriptItem[] {
  const byRev = new Map<number, TranscriptItem>()
  for (const [index, event] of events.entries()) {
    if (event.t !== 'item' || event.item.kind !== 'complete') continue
    const position = positions[index]?.[0]
    if (!position || (position.change !== 'new' && position.change !== 'changed')) continue
    byRev.set(position.rev, { ...event.item.item, seq: position.seq, rev: position.rev })
  }
  return [...byRev.values()].sort((a, b) => (a.rev ?? 0) - (b.rev ?? 0))
}
