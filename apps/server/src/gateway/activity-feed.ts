/**
 * THE ACTIVITY FEED (POD-8049; design "Records and realtime", POD-7368, part B, task 2).
 *
 * Every open client app learns the fine activity time and the busy flag of EVERY running session
 * it may see (`starting` or `live`, not deleted), not only of sessions on screen. One feed per
 * workspace per process, on the gateway's one subscription registry (`ACTIVITY_FEED_KEY`), so a
 * socket close, an overflow close and a disconnect release it like any other subscription. The
 * frames are `@podium/protocol`'s `activityFeed*`; it is no topic kind (see that file for why).
 *
 * EVERY SEND READS THE TABLE. All work runs one batch at a time ({@link ActivityFeed.flush}):
 * - A batch collects session ids for at most {@link ACTIVITY_FEED_BATCH_MS} (coalesced per id; the
 *   topics' {@link RateGate}, trailing: the first change opens the interval, so a burst is one frame),
 *   then reads them in ONE statement (`SavedReadings.readRunningActivity`), prepares ONE
 *   visibility batch for them, and sends each subscriber ONE `activityFeedUpdate` with the entries
 *   it may see and, as `removed`, the ids of its sent set that no longer run, are deleted, or that
 *   it may no longer see. A subscriber with nothing to learn gets no frame.
 * - A new subscriber is answered in the next batch, at once: ONE read of the whole running set,
 *   ONE visibility batch, one `activityFeedSnapshot` (at most {@link ACTIVITY_FEED_SNAPSHOT_MAX}
 *   entries, the newest by activity time, `cut: true` above that). A subscribe `from` a position
 *   of this epoch whose batches are all still in the window gets one update instead: the current
 *   values of every id changed since, and the removals, against a fresh visibility check.
 *
 * WHAT PUTS AN ID IN A BATCH, on every process that holds a subscriber:
 * - a saved activity value: the `saved-reading` wake-up signal (POD-8050) names the session after
 *   the commit of every `reportActivity` that changed the row, to every process, the writer's own
 *   included. When its transport reconnects (a signal may have been lost), the batch reads the
 *   whole running set and sends the rows saved at or after the newest `saved_at` this process has
 *   seen minus {@link ACTIVITY_FEED_SAVED_OVERLAP_MS}. `saved_at` is the DATABASE's clock;
 *   `observed_at` is each machine's own, and a row from a machine whose clock is behind would
 *   never be read by it. The overlap covers a transaction that committed after a later one began.
 * - a session record that changed (start, stop, delete, a new owner or issue): local refresh
 *   (`modules/local-refresh`) names the session ids from the change log; `all` reads the whole
 *   running set and recomputes every subscriber's membership. A changed record only changes
 *   membership: an entry the subscriber holds is not sent again for it.
 * - a machine's link going down or coming back: `machine.conditionChanged` here, the
 *   `machine-link` wake-up from another process. The batch reads the running set and sends that
 *   machine's sessions with their new `live`. No write.
 * - a person's access moving: {@link ActivityFeed.revalidateSubscribers}, on the trigger that
 *   re-checks their rooms and topics, recomputes what each of their subscribers may see over the
 *   running set: `removed` for what they lost, entries for what they gained.
 *
 * POSITIONS. `epoch` is made when this process starts listening (its first subscriber after none);
 * `seq` counts its batches. The last {@link ACTIVITY_FEED_WINDOW_BATCHES} batches are kept (ids
 * only) for a resume; a batch in which access moved, or the running set was read whole because
 * the log fell out of retention, ends what a resume may span. A frame the socket refused is
 * repaired by the next batch, which covers its ids again; after `TOPIC_RESEND_LIMIT` refusals in a
 * row the subscription is closed `overflow` and the client subscribes again.
 *
 * WHAT IS IN MEMORY (delivery state, like topic routing's; no table copy, `server-data.md`, "Saved
 * readings"): per subscriber the ids it was sent and its refused ids; per process the ids of the
 * batch being collected, the window of ids, and the newest `saved_at` read. No value is held
 * between batches. All of it goes when the last subscriber leaves.
 */

import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import {
  type ActivityFeedClientMessage,
  type ActivityFeedClosedReason,
  type ActivityFeedEntry,
  type ActivityFeedPosition,
  type ActivityFeedServerMessage,
  asSubscriberId,
  type Principal,
  type RoutingKey,
  type SubscriberId,
  type SubscriptionRegistry,
} from '@podium/protocol'
import type { RunningActivity } from '../modules/live-readings'
import type { ClientConn, ClientRegistry } from './client-registry'
import { RateGate, realTimers, type TopicTimers } from './rate-gate'
import { TOPIC_RESEND_LIMIT } from './topic-routing'

const log = createLogger('gateway:activity-feed')

/** How long a batch collects ids before it reads them. */
export const ACTIVITY_FEED_BATCH_MS = 1_000
/** How many batches a resume may span (ids only). */
export const ACTIVITY_FEED_WINDOW_BATCHES = 120
/** The most entries one snapshot carries; above it, the newest by activity time. */
export const ACTIVITY_FEED_SNAPSHOT_MAX = 5_000
/**
 * After a lost signal, how far before the newest `saved_at` already read the rows are read again:
 * a batch transaction that committed after a later one started saved an older `saved_at`.
 */
export const ACTIVITY_FEED_SAVED_OVERLAP_MS = 10_000

/** The feed's one key on the subscription registry. */
export const ACTIVITY_FEED_KEY = 'activityFeed' as RoutingKey

/** Who may see which of these sessions, prepared in one batch. */
export type ActivityFeedVisibility = (principal: Principal, sessionId: string) => boolean

/** What the feed is told; the composition calls these while {@link ActivityFeedDeps.listen} runs. */
export interface ActivityFeedInputs {
  /** Saved activity of these sessions changed; undefined: the signal reconnected, heal. */
  activityChanged(sessionIds: readonly string[] | undefined): void
  /** These session records changed; `all`: any may have. */
  sessionsChanged(sessionIds: readonly string[] | 'all'): void
  /** These machines' links went down or came back; `all`: any may have (a reconnect). */
  machinesChanged(machineIds: readonly string[] | 'all'): void
  /** A person's access moved somewhere: no resume may span this batch. */
  accessMoved(): void
}

export interface ActivityFeedDeps {
  readonly subscriptions: SubscriptionRegistry
  readonly clients: Pick<ClientRegistry, 'get' | 'deliver' | 'deliverStream'>
  /** The running sessions with their activity: all of them, or these ids. One statement. */
  readonly read: (sessionIds?: readonly string[]) => Promise<readonly RunningActivity[]>
  /** One visibility batch over these sessions. */
  readonly prepareVisibility: (sessionIds: readonly string[]) => Promise<ActivityFeedVisibility>
  /** Start hearing the inputs (at the first subscriber); answers the stop (at the last). */
  readonly listen: (inputs: ActivityFeedInputs) => () => void
  readonly timers?: TopicTimers
  readonly now?: () => number
  /** This process's epoch base. A restarted server always starts new epochs. */
  readonly epoch?: string
  /** {@link ACTIVITY_FEED_SNAPSHOT_MAX} unless a test lowers it. */
  readonly snapshotMax?: number
}

interface Subscriber {
  readonly id: SubscriberId
  readonly conn: ClientConn
  /** Answered with a snapshot or a resume; until then every batch tries to answer it. */
  ready: boolean
  /** The position the client asked to resume from. */
  from: ActivityFeedPosition | undefined
  /** The ids it holds, as far as this process sent them. */
  readonly sent: Set<string>
  /** Ids of frames the socket refused: the next frame covers them again. */
  readonly owed: Set<string>
  /** Refused sends in a row. */
  refusals: number
}

interface Pending {
  readonly values: Set<string>
  readonly members: Set<string>
  readonly machines: Set<string>
  readonly revalidate: Set<SubscriberId>
  allMachines: boolean
  rescan: boolean
  heal: boolean
  accessMoved: boolean
}

interface WindowBatch {
  readonly seq: number
  readonly ids: ReadonlySet<string>
  /** Membership may have moved for ids not named here: no resume across it. */
  readonly breaks: boolean
}

const emptyPending = (): Pending => ({
  values: new Set(),
  members: new Set(),
  machines: new Set(),
  revalidate: new Set(),
  allMachines: false,
  rescan: false,
  heal: false,
  accessMoved: false,
})

const entryOf = (row: RunningActivity): ActivityFeedEntry => ({
  id: row.sessionId,
  activityAt: row.activityAt,
  busy: row.busy,
  live: row.live,
})

/** Newest activity first; a session with no time yet last. */
const byActivityDesc = (a: RunningActivity, b: RunningActivity): number =>
  a.activityAt === b.activityAt
    ? 0
    : a.activityAt === null
      ? 1
      : b.activityAt === null
        ? -1
        : a.activityAt < b.activityAt
          ? 1
          : -1

export class ActivityFeed {
  private readonly subscribers = new Map<SubscriberId, Subscriber>()
  /** One batch per interval, trailing. */
  private readonly gate: RateGate
  private readonly epochBase: string
  private readonly snapshotMax: number
  private generation = 0
  private epoch = ''
  private seq = 0
  private window: WindowBatch[] = []
  private pending: Pending = emptyPending()
  private newestSavedAt: number | undefined
  private stopListening: (() => void) | undefined
  /** The batch running now; the next waits for it. */
  private work: Promise<void> = Promise.resolve()
  /** Statements this feed's batches read; tests count them. */
  reads = 0

  constructor(private readonly deps: ActivityFeedDeps) {
    this.gate = new RateGate({
      timers: deps.timers ?? realTimers,
      now: deps.now ?? (() => Date.now()),
      minIntervalMs: ACTIVITY_FEED_BATCH_MS,
      leading: false,
      release: () => this.runScheduled(),
    })
    this.epochBase = deps.epoch ?? randomUUID()
    this.snapshotMax = deps.snapshotMax ?? ACTIVITY_FEED_SNAPSHOT_MAX
  }

  // -------------------------------------------------------------------------
  // Client frames
  // -------------------------------------------------------------------------

  async route(conn: ClientConn, frame: ActivityFeedClientMessage): Promise<void> {
    switch (frame.type) {
      case 'activityFeedSubscribe':
        await this.subscribe(conn, frame.from)
        return
      case 'activityFeedUnsubscribe':
        this.remove(asSubscriberId(conn.id))
        return
      default:
        frame satisfies never
    }
  }

  /** The socket closed. Runs before presence's disconnect, which forgets every registry key. */
  disconnect(conn: ClientConn): void {
    this.remove(asSubscriberId(conn.id))
  }

  /**
   * Re-check what these subscribers may see (the trigger that re-checks their rooms and topics):
   * resolves when the batch that did it has sent its frames.
   */
  async revalidateSubscribers(subscriberIds: readonly SubscriberId[]): Promise<void> {
    let any = false
    for (const id of subscriberIds) {
      if (!this.subscribers.has(id)) continue
      this.pending.revalidate.add(id)
      any = true
    }
    if (any) await this.flush()
  }

  /** True while this connection holds the feed. */
  holds(conn: ClientConn): boolean {
    return this.subscribers.has(asSubscriberId(conn.id))
  }

  /**
   * Run the batch being collected now, and resolve when it and any batch before it have sent
   * their frames. Production runs it when the gate releases; tests call it to step the feed.
   */
  async flush(): Promise<void> {
    this.gate.cancel()
    const next = this.work.then(() => this.runBatch())
    this.work = next.catch(() => undefined)
    await next
  }

  // -------------------------------------------------------------------------
  // Inputs
  // -------------------------------------------------------------------------

  /** The inputs as the composition calls them; ignored while nobody subscribes. */
  readonly inputs: ActivityFeedInputs = {
    activityChanged: (sessionIds) => {
      if (this.subscribers.size === 0) return
      if (sessionIds === undefined) this.pending.heal = true
      else for (const id of sessionIds) this.pending.values.add(id)
      this.schedule()
    },
    sessionsChanged: (sessionIds) => {
      if (this.subscribers.size === 0) return
      if (sessionIds === 'all') this.pending.rescan = true
      else for (const id of sessionIds) this.pending.members.add(id)
      this.schedule()
    },
    machinesChanged: (machineIds) => {
      if (this.subscribers.size === 0 || machineIds.length === 0) return
      if (machineIds === 'all') this.pending.allMachines = true
      else for (const id of machineIds) this.pending.machines.add(id)
      this.schedule()
    },
    accessMoved: () => {
      if (this.subscribers.size === 0) return
      this.pending.accessMoved = true
      this.schedule()
    },
  }

  // -------------------------------------------------------------------------
  // Mechanism
  // -------------------------------------------------------------------------

  private async subscribe(conn: ClientConn, from: ActivityFeedPosition | undefined): Promise<void> {
    const id = asSubscriberId(conn.id)
    if (this.deps.clients.get(conn.id) !== conn) return
    // A repeated subscribe is the client starting over: its old state goes.
    this.subscribers.delete(id)
    this.deps.subscriptions.subscribe(ACTIVITY_FEED_KEY, {
      subscriberId: id,
      principal: conn.principal,
    })
    if (this.stopListening === undefined) this.startListening()
    this.subscribers.set(id, {
      id,
      conn,
      ready: false,
      from,
      sent: new Set(),
      owed: new Set(),
      refusals: 0,
    })
    await this.flush()
  }

  private remove(id: SubscriberId): void {
    if (!this.subscribers.delete(id)) return
    this.deps.subscriptions.unsubscribe(ACTIVITY_FEED_KEY, id)
    if (this.subscribers.size === 0) this.stopAll()
  }

  private startListening(): void {
    this.generation += 1
    this.epoch = `${this.epochBase}.${this.generation}`
    this.seq = 0
    this.window = []
    this.newestSavedAt = undefined
    this.pending = emptyPending()
    this.stopListening = this.deps.listen(this.inputs)
  }

  private stopAll(): void {
    this.stopListening?.()
    this.stopListening = undefined
    this.gate.dispose()
    this.pending = emptyPending()
    this.window = []
  }

  /** Something waits: it goes in the batch the gate releases. */
  private schedule(): void {
    if (this.gate.admit()) this.runScheduled()
  }

  private runScheduled(): void {
    void this.flush().catch((err: unknown) => log.warn('activity feed batch failed', { err }))
  }

  /** The subscriber is still this connection's and the connection is still open. */
  private current(sub: Subscriber): boolean {
    return this.subscribers.get(sub.id) === sub && this.deps.clients.get(sub.conn.id) === sub.conn
  }

  private async runBatch(): Promise<void> {
    const batch = this.pending
    this.pending = emptyPending()
    const subs = [...this.subscribers.values()]
    if (subs.length === 0) return
    const fresh = subs.filter((sub) => !sub.ready)
    const ready = subs.filter((sub) => sub.ready)
    const owed = new Set(ready.flatMap((sub) => [...sub.owed]))
    const whole =
      fresh.length > 0 ||
      batch.rescan ||
      batch.heal ||
      batch.machines.size > 0 ||
      batch.allMachines ||
      batch.revalidate.size > 0
    const named = new Set([...batch.values, ...batch.members, ...owed])
    const moved =
      batch.values.size > 0 ||
      batch.members.size > 0 ||
      batch.machines.size > 0 ||
      batch.allMachines ||
      batch.rescan ||
      batch.heal ||
      batch.revalidate.size > 0 ||
      batch.accessMoved
    if (!whole && named.size === 0) {
      if (moved) this.advance(new Set(), batch.accessMoved)
      return
    }

    let rows: readonly RunningActivity[]
    let canSee: ActivityFeedVisibility
    try {
      rows = whole ? await this.deps.read() : await this.deps.read([...named])
      this.reads += 1
      canSee = await this.deps.prepareVisibility(rows.map((row) => row.sessionId))
    } catch (err) {
      // Nothing is lost: the ids go back into the next batch, which tries again.
      log.warn('activity feed read failed', { err })
      this.requeue(batch)
      this.schedule()
      return
    }
    const byId = new Map(rows.map((row) => [row.sessionId as string, row]))

    // Values to send: the saved values named, the healed ones, and the sessions of a machine
    // whose link moved.
    const values = new Set(batch.values)
    if (batch.heal) {
      const since =
        this.newestSavedAt === undefined
          ? Number.NEGATIVE_INFINITY
          : this.newestSavedAt - ACTIVITY_FEED_SAVED_OVERLAP_MS
      for (const row of rows)
        if (row.savedAt !== undefined && row.savedAt >= since) values.add(row.sessionId)
    }
    if (batch.machines.size > 0 || batch.allMachines) {
      for (const row of rows) {
        if (batch.allMachines || batch.machines.has(row.machineId)) values.add(row.sessionId)
      }
    }
    for (const row of rows) {
      if (row.savedAt !== undefined && (this.newestSavedAt ?? -1) < row.savedAt) {
        this.newestSavedAt = row.savedAt
      }
    }
    if (moved) {
      this.advance(
        new Set([...values, ...batch.members]),
        batch.accessMoved || batch.rescan || batch.revalidate.size > 0,
      )
    }
    const position = { epoch: this.epoch, seq: this.seq }

    for (const sub of fresh) {
      if (this.current(sub)) this.answer(sub, rows, canSee, position)
    }
    for (const sub of ready) {
      if (!this.current(sub)) continue
      const full = batch.rescan || batch.revalidate.has(sub.id)
      const candidates = full
        ? new Set([...byId.keys(), ...sub.sent, ...sub.owed])
        : new Set([...values, ...batch.members, ...sub.owed])
      const changed: ActivityFeedEntry[] = []
      const removed: string[] = []
      for (const id of candidates) {
        const row = byId.get(id)
        if (row && canSee(sub.conn.principal, id)) {
          if (values.has(id) || sub.owed.has(id) || !sub.sent.has(id)) {
            changed.push(entryOf(row))
            sub.sent.add(id)
          }
        } else if (sub.sent.has(id) || sub.owed.has(id)) {
          removed.push(id)
          sub.sent.delete(id)
        }
      }
      if (changed.length === 0 && removed.length === 0) continue
      const covered = [...changed.map((entry) => entry.id), ...removed]
      this.send(sub, { type: 'activityFeedUpdate', position, changed, removed }, covered)
    }
  }

  /** Answer a new subscriber: a resume when its position allows one, else a snapshot. */
  private answer(
    sub: Subscriber,
    rows: readonly RunningActivity[],
    canSee: ActivityFeedVisibility,
    position: ActivityFeedPosition,
  ): void {
    const visible = rows.filter((row) => canSee(sub.conn.principal, row.sessionId))
    const since = sub.from ? this.idsSince(sub.from) : undefined
    if (since !== undefined && visible.length <= this.snapshotMax) {
      const visibleIds = new Set(visible.map((row) => row.sessionId as string))
      const changed = visible.filter((row) => since.has(row.sessionId)).map(entryOf)
      const removed = [...since].filter((id) => !visibleIds.has(id))
      sub.sent.clear()
      for (const id of visibleIds) sub.sent.add(id)
      if (this.send(sub, { type: 'activityFeedUpdate', position, changed, removed }, [])) {
        sub.ready = true
        sub.from = undefined
      }
      return
    }
    const cut = visible.length > this.snapshotMax
    const entries = cut ? [...visible].sort(byActivityDesc).slice(0, this.snapshotMax) : visible
    if (cut) {
      log.warn('activity feed snapshot cut', { running: visible.length, sent: this.snapshotMax })
    }
    sub.sent.clear()
    for (const row of entries) sub.sent.add(row.sessionId)
    const frame: ActivityFeedServerMessage = {
      type: 'activityFeedSnapshot',
      position,
      entries: entries.map(entryOf),
      ...(cut ? { cut: true as const } : {}),
    }
    if (this.send(sub, frame, [])) {
      sub.ready = true
      sub.from = undefined
    }
  }

  /**
   * The ids changed after `from`, when every batch after it is still in the window and none of
   * them moved membership beyond its ids; undefined otherwise (answer with a snapshot).
   */
  private idsSince(from: ActivityFeedPosition): Set<string> | undefined {
    if (from.epoch !== this.epoch || from.seq > this.seq) return undefined
    const after = this.window.filter((batch) => batch.seq > from.seq)
    if (after.length !== this.seq - from.seq) return undefined
    const ids = new Set<string>()
    for (const batch of after) {
      if (batch.breaks) return undefined
      for (const id of batch.ids) ids.add(id)
    }
    return ids
  }

  private advance(ids: ReadonlySet<string>, breaks: boolean): void {
    this.seq += 1
    this.window.push({ seq: this.seq, ids, breaks })
    if (this.window.length > ACTIVITY_FEED_WINDOW_BATCHES) this.window.shift()
  }

  /**
   * Hand one frame to the socket's lossy stream sink. A refusal owes its ids to the next batch
   * (a refused snapshot or resume is answered again); too many in a row close the feed.
   */
  private send(
    sub: Subscriber,
    frame: ActivityFeedServerMessage,
    covered: readonly string[],
  ): boolean {
    if (this.deps.clients.deliverStream(String(sub.id), frame)) {
      sub.refusals = 0
      sub.owed.clear()
      return true
    }
    if (!this.current(sub)) return false
    sub.refusals += 1
    if (sub.refusals >= TOPIC_RESEND_LIMIT) {
      this.close(sub, 'overflow')
      return false
    }
    for (const id of covered) sub.owed.add(id)
    this.schedule()
    return false
  }

  /** `activityFeedClosed` takes the ordinary send: a close the client never hears strands it. */
  private close(sub: Subscriber, reason: ActivityFeedClosedReason): void {
    this.remove(sub.id)
    this.deps.clients.deliver(sub.conn, { type: 'activityFeedClosed', reason })
  }

  /** A batch whose read failed: its ids join the next one. */
  private requeue(batch: Pending): void {
    for (const id of batch.values) this.pending.values.add(id)
    for (const id of batch.members) this.pending.members.add(id)
    for (const id of batch.machines) this.pending.machines.add(id)
    for (const id of batch.revalidate) this.pending.revalidate.add(id)
    this.pending.allMachines ||= batch.allMachines
    this.pending.rescan ||= batch.rescan
    this.pending.heal ||= batch.heal
    this.pending.accessMoved ||= batch.accessMoved
  }
}
