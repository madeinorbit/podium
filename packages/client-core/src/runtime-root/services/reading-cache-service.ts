/**
 * THE READING CACHE SERVICE (POD-8047; design "Records and realtime", POD-7368, part B).
 *
 * One per runtime. It fills the LiveStore from the disk cache of saved readings when the
 * runtime is built, and writes behind what the LiveStore received from the server for a
 * saved topic.
 *
 * LOADING, once, in the constructor: before any screen reads the LiveStore. Every row read
 * when the replica opened is checked: its topic is still a declared saved reading of its
 * record type, its record is in the replica (in memory or only on disk), and its value parses
 * against the topic's current payload schema. A row that fails any check is deleted; there is
 * no migration of cached values. The rest become unknown readings with the value as `last`
 * and the observation time as `lastAt`, never known (`LiveStore.seedCachedReadings`).
 *
 * WRITING BEHIND: the newest value per (topic, record) the LiveStore received, a feed entry
 * merged into its session's `session.activity` value and its agent's state kept as the
 * session's `session.agentState` value. Written in one transaction at most once
 * every {@link WRITE_INTERVAL_MS}: a value arriving that long after the last write writes
 * everything waiting (no timer: a quiet stretch writes nothing until the next value). Once more
 * when the client goes to the background, and once at a clean stop; never per frame. Only records the replica holds at that moment are
 * written: a feed entry that came before its record waits in memory. A feed `removed`, or a
 * snapshot without the session, deletes its rows at the next write. A value no newer than the
 * one this client last read or wrote for its key is not written again; the feed's agent state has
 * no time of its own, so it counts as observed when it arrived and is new when it differs. Losing
 * the last seconds is harmless: it is a cache.
 *
 * The seal is the replica's (`ReadingCache.write`): after a sign-out erase began, nothing is
 * written. Nothing here decides anything; every reader keeps the rules "never known", "times,
 * not flags" and "live always wins" (docs/agents/frontend-data.md).
 */

import { createLogger } from '@podium/logger'
import { SAVED_LIVE_PARTS, type SavedLiveTopic } from '@podium/model'
import type { CachedReading, CachedReadingKey } from '@podium/sync/replica'
import { compareStructural, type ObservableMap, observe } from 'mobx'
import {
  type CachedLiveReading,
  type LiveStore,
  lastObservedAt,
  lastValue,
  type Reading,
  type SessionFeedActivity,
} from '../../live/live-store'
import type { ReadingCache } from '../../replica/contract'
import type { VisibilitySource } from '../connection/visibility'
import { ServiceLifetime } from './lifetime'

const log = createLogger('client-core:reading-cache')

/** At most one cache write per this many milliseconds while values arrive. */
export const WRITE_INTERVAL_MS = 30_000

const ACTIVITY: SavedLiveTopic = 'session.activity'
const AGENT: SavedLiveTopic = 'session.agentState'

/** What a cache row that does not stand becomes: deleted at this load. */
export interface CachedReadingPlan {
  readonly seed: readonly CachedLiveReading[]
  readonly drop: readonly CachedReadingKey[]
}

/**
 * Which cached rows to show and which to delete. A row is shown only when its topic is still
 * a declared saved reading of its record type, its record is in the replica, its observation
 * time is a number and its value parses against the topic's current payload schema.
 */
export function planCachedReadings(
  rows: readonly CachedReading[],
  holds: (entity: string, entityId: string) => boolean,
): CachedReadingPlan {
  const seed: CachedLiveReading[] = []
  const drop: CachedReadingKey[] = []
  for (const row of rows) {
    const part = SAVED_LIVE_PARTS.get(row.topic)
    const parsed =
      part !== undefined && part.of === row.entity && Number.isFinite(row.observedAt)
        ? part.schema.safeParse(row.value)
        : undefined
    if (parsed?.success !== true || part === undefined || !holds(row.entity, row.entityId)) {
      drop.push({ entity: row.entity, entityId: row.entityId, topic: row.topic })
      continue
    }
    seed.push({
      topic: part.topic,
      id: row.entityId,
      value: Object.freeze(parsed.data),
      observedAt: row.observedAt,
    })
  }
  return { seed, drop }
}

export interface ReadingCacheServiceInit {
  readonly live: LiveStore
  /** Absent where the replica stores nothing (tests, demo): the service does nothing. */
  readonly cache: ReadingCache | undefined
  readonly visibility: VisibilitySource
  readonly now?: () => number
}

type Pending = Omit<CachedReading, 'writtenAt'>

const keyOf = (topic: string, id: string): string => `${topic}\u0000${id}`

export class ReadingCacheService {
  private readonly lifetime = new ServiceLifetime()
  private readonly live: LiveStore
  private readonly cache: ReadingCache | undefined
  private readonly visibility: VisibilitySource
  private readonly now: () => number
  /** The newest value per key received since the last write, waiting to be written. */
  private readonly pending = new Map<string, Pending>()
  /** Keys whose row the next write deletes. */
  private readonly removed = new Map<string, CachedReadingKey>()
  /** The observation time this client last read or wrote per key: what is not new. */
  private readonly stored = new Map<string, number>()
  /** The agent state this client last read or queued per session: what is not new. */
  private readonly agents = new Map<string, SessionFeedActivity['agent']>()
  private lastWriteAt: number
  private writing: Promise<void> = Promise.resolve()

  constructor(init: ReadingCacheServiceInit) {
    this.live = init.live
    this.cache = init.cache
    this.visibility = init.visibility
    this.now = init.now ?? Date.now
    this.lastWriteAt = this.now()
    if (this.cache === undefined) return
    const plan = planCachedReadings(this.cache.loaded, (entity, id) =>
      this.cache ? this.cache.holds(entity, id) : false,
    )
    this.live.seedCachedReadings(plan.seed)
    for (const row of plan.seed) {
      this.stored.set(keyOf(row.topic, row.id), row.observedAt)
      if (row.topic === AGENT)
        this.agents.set(row.id, row.value as NonNullable<SessionFeedActivity['agent']>)
    }
    if (plan.drop.length > 0) this.write([], plan.drop)
  }

  start(): void {
    if (this.cache === undefined || !this.lifetime.start()) return
    for (const part of SAVED_LIVE_PARTS.values()) {
      const readings = this.live.readingsOf(part.topic) as unknown as ObservableMap<
        string,
        Reading<unknown>
      >
      this.lifetime.add(
        observe(readings, (change) => {
          // A delete here is a reader leaving the key, never the server removing it.
          if (change.type !== 'delete')
            this.noteReading(part.of, part.topic, change.name, change.newValue)
        }),
      )
    }
    this.lifetime.add(
      observe(this.live.sessionActivityFeed, (change) => {
        if (change.type === 'delete') this.noteFeedGone(change.name)
        else this.noteFeedEntry(change.name, change.newValue)
      }),
    )
    this.lifetime.add(
      this.visibility.subscribe(() => {
        if (!this.visibility.isVisible()) this.flush()
      }),
    )
  }

  /** A clean stop writes what is waiting. */
  stop(): void {
    if (!this.lifetime.active) return
    this.lifetime.stop()
    this.flush()
  }

  dispose(): void {
    this.stop()
    this.lifetime.dispose()
  }

  /** Resolves when every write started so far has settled (tests). */
  settled(): Promise<void> {
    return this.writing
  }

  /** Write everything waiting now, whatever the interval. */
  flush(): void {
    const cache = this.cache
    if (cache === undefined || (this.pending.size === 0 && this.removed.size === 0)) return
    const batch: CachedReading[] = []
    const writtenAt = this.now()
    for (const [key, reading] of this.pending) {
      // A value that came before its record waits for the next write.
      if (!cache.holds(reading.entity, reading.entityId)) continue
      batch.push({ ...reading, writtenAt })
      this.pending.delete(key)
      this.stored.set(key, reading.observedAt)
    }
    const removed = [...this.removed.values()]
    this.removed.clear()
    if (batch.length === 0 && removed.length === 0) return
    this.lastWriteAt = writtenAt
    this.write(batch, removed)
  }

  private write(batch: readonly CachedReading[], removed: readonly CachedReadingKey[]): void {
    const cache = this.cache
    if (cache === undefined) return
    this.writing = this.writing
      .then(() => cache.write(batch, removed))
      .catch((error: unknown) => {
        log.debug('reading cache write failed; the cache keeps what it had', { err: error })
      })
  }

  /** A topic's reading arrived from the server: its newest value waits for the next write. */
  private noteReading(
    entity: string,
    topic: SavedLiveTopic,
    id: string,
    reading: Reading<unknown> | undefined,
  ): void {
    const value = lastValue(reading)
    const observedAt = lastObservedAt(reading)
    if (value === undefined || observedAt === undefined) return
    this.queue({ entity, entityId: id, topic, value, observedAt })
  }

  /** A feed entry: its agent's state, and its time and busy flag over the session's newest full
   *  activity value. */
  private noteFeedEntry(id: string, reading: Reading<SessionFeedActivity> | undefined): void {
    const entry = lastValue(reading)
    if (entry === undefined) return
    this.noteAgent(id, entry.agent)
    const observedAt = lastObservedAt(reading)
    if (observedAt === undefined) return
    const key = keyOf(ACTIVITY, id)
    const base =
      (this.pending.get(key)?.value as Record<string, unknown> | undefined) ??
      (lastValue(this.live.readingsOf(ACTIVITY).get(id)) as Record<string, unknown> | undefined)
    this.queue({
      entity: 'session',
      entityId: id,
      topic: ACTIVITY,
      value: Object.freeze({
        active: false,
        lastInputAt: null,
        lastOutputAt: null,
        ...base,
        activityAt: entry.activityAt,
        busy: entry.busy,
      }),
      observedAt,
    })
  }

  private noteAgent(id: string, agent: SessionFeedActivity['agent']): void {
    if (agent === null) {
      this.forget(AGENT, id)
      return
    }
    if (compareStructural(this.agents.get(id), agent)) return
    this.queue({
      entity: 'session',
      entityId: id,
      topic: AGENT,
      value: agent,
      // Never before the row it replaces: the store keeps the newer of the two.
      observedAt: Math.max(this.now(), (this.stored.get(keyOf(AGENT, id)) ?? 0) + 1),
    })
    this.agents.set(id, agent)
  }

  /** The feed says the session has no entry: its cached parts go at the next write. */
  private noteFeedGone(id: string): void {
    this.forget(ACTIVITY, id)
    this.forget(AGENT, id)
  }

  private forget(topic: SavedLiveTopic, id: string): void {
    const key = keyOf(topic, id)
    this.pending.delete(key)
    if (topic === AGENT) this.agents.delete(id)
    // Only a row this client read or wrote: a session it never cached needs no delete.
    if (!this.stored.delete(key)) return
    this.removed.set(key, { entity: 'session', entityId: id, topic })
    this.writeWhenDue()
  }

  private queue(reading: Pending): void {
    const key = keyOf(reading.topic, reading.entityId)
    if (reading.observedAt <= (this.stored.get(key) ?? Number.NEGATIVE_INFINITY)) return
    const waiting = this.pending.get(key)
    if (waiting !== undefined && waiting.observedAt > reading.observedAt) return
    this.pending.set(key, reading)
    this.removed.delete(key)
    this.writeWhenDue()
  }

  /** Write what waits once {@link WRITE_INTERVAL_MS} passed since the last write. */
  private writeWhenDue(): void {
    if (this.lifetime.active && this.now() - this.lastWriteAt >= WRITE_INTERVAL_MS) this.flush()
  }
}
