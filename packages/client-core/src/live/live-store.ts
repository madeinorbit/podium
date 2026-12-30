/**
 * THE LIVESTORE (ADR 12 D1; POD-5798; detailed design 2.2).
 *
 * One MobX home per signed-in user for CONDITIONS: readings of the present that
 * go stale with time. Connection, ping and clock skew; machine online and
 * load; this account's quota and usage; this device's unsent writes.
 *
 * - Never shown as current from a previous run. A fresh runtime starts with
 *   every reading unknown. SAVED readings (POD-8050) are cached on disk beside
 *   the replica as last-known values (POD-8047, `seedCachedReadings`): a cold
 *   start shows them as `last` with their observation time, never as known, and
 *   the first live value replaces them. Every other reading is never saved.
 * - Each new value replaces the old one whole (`@observableRef`, frozen maps).
 * - Unknown until the first reading. A reading that goes stale (the connection
 *   was declared lost) becomes unknown again, keeping `last` for "last seen".
 *   The socket hub decides that, once, for every held topic (POD-6945); the
 *   reading follows its topic, so this store never marks readings itself.
 * - Written only by services: the live feed applies topics and connection
 *   facts at most once per frame, and the outbox service writes its counts.
 *   Screens and models read it; nothing else writes it.
 * - Created with the user's runtime and disposed with it, at sign-out.
 */

import { createDemandAtoms, lazy } from '@podium/mobx-helpers'
import {
  type HostMetricsWire,
  type LiveTopicOf,
  type LiveValueOf,
  livePartsOf,
  RECORDS,
  type RecordDeclaration,
  type RecordLiveTopicKind,
  type RecordLiveTopicOf,
  type SavedLiveTopic,
  type SessionAgentStateLive,
} from '@podium/model'
import type {
  AccountQuotaPayload,
  AccountUsagePayload,
  ActivityFeedEntry,
  MachineConditionPayload,
  ServerFeatureFacts,
  SessionConditionPayload,
  SessionMurmurLabelPayload,
  SessionTerminalStatePayload,
} from '@podium/protocol'
import {
  action,
  compareStructural,
  type ObservableMap,
  observable,
  observableRef,
  runInAction,
} from 'mobx'
import type { OutboxDeadLetterEntry } from '../outbox'

/**
 * A condition's reading (ADR 7 Amendment 2 D20). Known: `at` is when this client received the
 * value, `observedAt` its observation time when the server sent one (a saved reading, POD-8050).
 * Unknown keeps the newest value it had as `last`; `lastAt` is that value's observation time, for
 * a value the server sent last known, for one that went unknown when its connection was declared
 * lost, and for one read from the disk cache at a cold start (POD-8047). Observation times are
 * epoch milliseconds on the reporting machine's clock, so a screen that shows an age treats it as
 * approximate; an age is never taken from `since` or `at`, which are this client's.
 */
export type Reading<T> =
  | { readonly known: true; readonly value: T; readonly at: number; readonly observedAt?: number }
  | { readonly known: false; readonly last?: T; readonly lastAt?: number; readonly since: number }

export const knownReading = <T>(value: T, at: number, observedAt?: number): Reading<T> =>
  Object.freeze(
    observedAt === undefined ? { known: true, value, at } : { known: true, value, at, observedAt },
  )

export const unknownReading = <T>(since: number, last?: T, lastAt?: number): Reading<T> =>
  Object.freeze(
    last === undefined
      ? { known: false, since }
      : lastAt === undefined
        ? { known: false, last, since }
        : { known: false, last, lastAt, since },
  )

/** The newest value a reading carries: the current one, or the last before it went unknown. */
export const lastValue = <T>(reading: Reading<T> | undefined): T | undefined =>
  reading === undefined ? undefined : reading.known ? reading.value : reading.last

/** The observation time of {@link lastValue}, when the server sent one. */
export const lastObservedAt = (reading: Reading<unknown> | undefined): number | undefined =>
  reading === undefined ? undefined : reading.known ? reading.observedAt : reading.lastAt

/**
 * - `connecting`: no connection yet in this runtime (the first dial).
 * - `online`: connected and answering.
 * - `degraded`: connected, but pings are slow or late (typing will feel laggy).
 * - `offline`: the connection was declared lost (the hub's health rule, not
 *   every socket blip).
 */
export type ConnectionState = 'connecting' | 'online' | 'degraded' | 'offline'

export interface ConnectionCondition {
  readonly state: ConnectionState
  readonly reason?: import('../live-connection/workspace-close').WorkspaceClose
  /** When `state` began (epoch ms): "down for 12 s". */
  readonly since: number
  /** The latest ping round-trip; absent before the first pong and while offline. */
  readonly pingMs?: number
  /** Server clock minus this device's (ms); absent until a pong carried the server's clock. */
  readonly skewMs?: number
  /** The server's build, from the newest `welcome`. */
  readonly serverBuild?: string
  /** What the server's build and config say about its feature flags, from the
   *  newest `welcome` (POD-6677); joined with the instance's experimental
   *  toggles by `resolveFeatureStates`. */
  readonly serverFeatures?: ServerFeatureFacts
}

/** This device's unsent writes, as the outbox service last counted them. */
export interface OutboxCondition {
  readonly pending: number
  /** Parked writes waiting for a person to retry or discard them. */
  readonly deadLetters: readonly OutboxDeadLetterEntry[]
}

export type MachineCondition = MachineConditionPayload
/** Busy, gated requests, last input time and context use of one session. */
export type SessionCondition = SessionConditionPayload
/** Who controls one session's terminal, its size and its exit. */
export type SessionTerminalState = SessionTerminalStatePayload
/** A Concertmaster's activity label and the call it was written for, or null. */
export type SessionMurmurLabel = SessionMurmurLabelPayload
/** The session topics the store holds, each only while a reader watches it. */
export type SessionLiveTopicKind = RecordLiveTopicOf<'session'>

/** What a live reading's topic kind names (the subset the LiveStore holds). */
export type LiveTopicKind = RecordLiveTopicKind | 'account.quota' | 'account.usage'

export interface LiveStoreOptions {
  readonly now?: () => number
  /** First/last watcher of any declared record live part. An imperative read adds no demand. */
  readonly onRecordDemand?: (kind: RecordLiveTopicKind, id: string, watched: boolean) => void
  /** Demand for this account's usage remains separate: it belongs to no record. */
  readonly onUsageDemand?: (watched: boolean) => void
  /** First/last watcher of any entry of the activity feed: one demand for the whole feed. */
  readonly onActivityFeedDemand?: (watched: boolean) => void
}

/**
 * One saved reading read from the disk cache at a cold start (POD-8047): shown as last known,
 * with its observation time, until the first live value for its key replaces it.
 */
export interface CachedLiveReading {
  readonly topic: SavedLiveTopic
  readonly id: string
  readonly value: unknown
  readonly observedAt: number
}

/** One running session's entry of the activity feed (POD-8049). */
export interface SessionFeedActivity {
  /** The fine activity time (ISO 8601, the machine's clock); null before the first. */
  readonly activityAt: string | null
  readonly busy: boolean
  /**
   * What its agent does; null for a shell and before the first report. Read through
   * `agentNowOf` alone (`./agent-now.ts`), which also knows when the entry may speak.
   */
  readonly agent: SessionAgentStateLive | null
}

/**
 * One running session whose agent changed what it does, in an update of the feed. `current` is
 * null once the session left the feed. Never made from a snapshot, a cached value or a lost
 * connection: whoever acts on an event (a sound) hears it once.
 */
export interface SessionAgentChange {
  readonly sessionId: string
  readonly previous: SessionAgentStateLive | null
  readonly current: SessionAgentStateLive | null
}

/**
 * What the live feed applies to {@link LiveStore.sessionActivityFeed}, in order, once per frame:
 * a snapshot replaces the map, an update sets and deletes entries, `unknown` turns every known
 * entry unknown (the feed was released, closed, or its connection declared lost), keeping it as
 * `last`.
 */
export type ActivityFeedFrame =
  | { readonly kind: 'snapshot'; readonly entries: readonly ActivityFeedEntry[] }
  | {
      readonly kind: 'update'
      readonly changed: readonly ActivityFeedEntry[]
      readonly removed: readonly string[]
    }
  | { readonly kind: 'unknown' }

const cachedKey = (topic: string, id: string): string => `${topic}\u0000${id}`
/** The saved readings an entry of the activity feed is cached as: its time and flag, and its state. */
const FEED_TOPICS = ['session.activity', 'session.agentState'] as const
type FeedTopic = (typeof FEED_TOPICS)[number]
const isFeedTopic = (topic: string): topic is FeedTopic =>
  (FEED_TOPICS as readonly string[]).includes(topic)
/** The session id of a cached key of a {@link FEED_TOPICS} topic; undefined for another topic. */
const cachedFeedId = (key: string): string | undefined => {
  const [topic = '', id] = key.split('\u0000')
  return isFeedTopic(topic) ? id : undefined
}
const NO_FEED_VALUE: SessionFeedActivity = { activityAt: null, busy: false, agent: null }

const isoMs = (iso: string | null): number | undefined => {
  if (iso === null) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * Keep a previous value, with its observation time, when a fresh subscribe's pending reading
 * carries none.
 */
const carry = <T>(held: Reading<T> | undefined, next: Reading<T>): Reading<T> =>
  !next.known && next.last === undefined && lastValue(held) !== undefined
    ? unknownReading(next.since, lastValue(held), lastObservedAt(held))
    : next

/**
 * One map and one demand atom family per declared live part. Adding a part or
 * a payload field changes only the declaration, never this storage machinery.
 * No value here enters the durable replica.
 */
export class RecordLiveStore<const R extends readonly RecordDeclaration[]> {
  private readonly parts = new Map<
    string,
    {
      readonly readings: ObservableMap<string, Reading<unknown>>
      readonly demand: ReturnType<typeof createDemandAtoms<string>>
    }
  >()
  protected disposed = false

  constructor(records: R, onDemand?: (kind: LiveTopicOf<R>, id: string, watched: boolean) => void) {
    for (const { topic } of livePartsOf(records)) {
      this.parts.set(topic, {
        readings: observable.map<string, Reading<unknown>>(
          {},
          { deep: false, name: `LiveStore.${topic}` },
        ),
        demand: createDemandAtoms<string>((id) => `LiveStore.${topic}:${id}`, {
          onObserved: (id) => {
            if (!this.disposed) onDemand?.(topic, id, true)
          },
          onUnobserved: (id) => {
            if (!this.disposed) onDemand?.(topic, id, false)
          },
        }),
      })
    }
  }

  /** The map itself adds no demand; lifetime holders and indexes may inspect it. */
  readingsOf<K extends LiveTopicOf<R>>(kind: K): ObservableMap<string, Reading<LiveValueOf<R, K>>> {
    const part = this.parts.get(kind)
    if (!part) throw new Error(`undeclared live topic ${kind}`)
    return part.readings as ObservableMap<string, Reading<LiveValueOf<R, K>>>
  }

  /** A tracked read holds this topic until the last watcher leaves. */
  recordReading<K extends LiveTopicOf<R>>(
    kind: K,
    id: string,
  ): Reading<LiveValueOf<R, K>> | undefined {
    if (this.disposed) return undefined
    this.parts.get(kind)?.demand.observe(id)
    return this.readingsOf(kind).get(id)
  }

  watchedRecords(): ReadonlyArray<{ readonly kind: LiveTopicOf<R>; readonly id: string }> {
    return [...this.parts].flatMap(([kind, part]) =>
      [...part.demand.keys()].map((id) => ({ kind: kind as LiveTopicOf<R>, id })),
    )
  }

  watchedIds(kind: LiveTopicOf<R>): readonly string[] {
    return [...(this.parts.get(kind)?.demand.keys() ?? [])]
  }

  /** The feed's generic dispatch. Unknown kinds belong to non-record readings. */
  @action protected applyRecordTopic(
    kind: string,
    id: string,
    reading: Reading<unknown> | undefined,
  ): boolean {
    const part = this.parts.get(kind)
    if (!part) return false
    if (!this.disposed) {
      if (reading) part.readings.set(id, carry(part.readings.get(id), reading))
      else part.readings.delete(id)
    }
    return true
  }

  @action applyTopic<K extends LiveTopicOf<R>>(
    kind: K,
    id: string,
    reading: Reading<LiveValueOf<R, K>> | undefined,
  ): void {
    this.applyRecordTopic(kind, id, reading)
  }

  /** Sign-out: clear demand without reporting releases to a service already stopped. */
  @action dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const part of this.parts.values()) {
      part.demand.clear()
      part.readings.clear()
    }
  }

  get isDisposed(): boolean {
    return this.disposed
  }
}

const NOT_BORN_CONNECTION: ConnectionCondition = Object.freeze({ state: 'connecting', since: 0 })
const NOT_BORN_READING: Reading<never> = Object.freeze({ known: false, since: 0 })

const EMPTY_OUTBOX: OutboxCondition = Object.freeze({ pending: 0, deadLetters: Object.freeze([]) })

export class LiveStore extends RecordLiveStore<typeof RECORDS> {
  // Placeholders until the constructor stamps the runtime's birth time.
  @observableRef accessor connection: ConnectionCondition = NOT_BORN_CONNECTION
  @observableRef accessor quota: Reading<AccountQuotaPayload> = NOT_BORN_READING
  /** Read through {@link usage}, which is what asks for it. */
  @observableRef private accessor usageReading: Reading<AccountUsagePayload> = NOT_BORN_READING
  @observableRef accessor outbox: OutboxCondition = EMPTY_OUTBOX
  // Named model-facing readers share the declared maps; these allocate no storage.
  get machineConditions() {
    return this.readingsOf('machine.condition')
  }
  get machineMetrics() {
    return this.readingsOf('machine.metrics')
  }
  get sessionConditions() {
    return this.readingsOf('session.condition')
  }
  get sessionTerminalStates() {
    return this.readingsOf('session.terminalState')
  }

  private readonly now: () => number
  private readonly usageDemand
  /**
   * THE ACTIVITY FEED (POD-8049): every running session I may see, by id. An entry is known while
   * the feed is held, its connection is not declared lost and the server says its machine is
   * live; otherwise it is unknown, its value kept as `last` with its activity time as `lastAt`.
   * An entry may outlive its record or come before it: nothing reads it without the record, and
   * the next `removed` or snapshot clears it.
   */
  private readonly activityFeedReadings = observable.map<string, Reading<SessionFeedActivity>>(
    {},
    { deep: false, name: 'LiveStore.sessionActivityFeed' },
  )
  private readonly activityFeedDemand
  /**
   * POD-8047 — the `topic\0id` keys whose reading is still the one read from the disk cache: no
   * value from the server has replaced it yet. Read only by actions, never by a derivation.
   */
  private readonly cachedKeys = new Set<string>()
  /** The agents the feed's last batch moved ({@link sessionAgentChanges}). */
  @observableRef private accessor agentChanges: readonly SessionAgentChange[] = []

  constructor(options: LiveStoreOptions = {}) {
    super(RECORDS, options.onRecordDemand)
    this.now = options.now ?? Date.now
    const born = this.now()
    // The first readings: unknown from the moment the runtime is born.
    runInAction(() => {
      this.connection = Object.freeze({ state: 'connecting', since: born })
      this.quota = unknownReading(born)
      this.usageReading = unknownReading(born)
    })
    this.usageDemand = createDemandAtoms<'usage'>(() => 'LiveStore.usage', {
      onObserved: () => {
        if (!this.disposed) options.onUsageDemand?.(true)
      },
      onUnobserved: () => {
        if (!this.disposed) options.onUsageDemand?.(false)
      },
    })
    this.activityFeedDemand = createDemandAtoms<'feed'>(() => 'LiveStore.sessionActivityFeed', {
      onObserved: () => {
        if (!this.disposed) options.onActivityFeedDemand?.(true)
      },
      onUnobserved: () => {
        if (!this.disposed) options.onActivityFeedDemand?.(false)
      },
    })
  }

  /** The activity feed's map. Reading it adds no demand; {@link sessionActivityOf} does. */
  get sessionActivityFeed(): ObservableMap<string, Reading<SessionFeedActivity>> {
    return this.activityFeedReadings
  }

  /**
   * One running session's entry of the activity feed. A tracked read holds the whole feed (one
   * subscription for every session) while anybody watches any entry.
   */
  sessionActivityOf(sessionId: string): Reading<SessionFeedActivity> | undefined {
    if (this.disposed) return undefined
    this.activityFeedDemand.observe('feed')
    return this.activityFeedReadings.get(sessionId)
  }

  /**
   * The agents that changed what they do in the feed's last batch: a new list per batch that
   * moved one, so a reaction to it runs once per event. A tracked read holds the feed.
   */
  sessionAgentChanges(): readonly SessionAgentChange[] {
    if (!this.disposed) this.activityFeedDemand.observe('feed')
    return this.agentChanges
  }

  /** Whether a reader is watching the activity feed (the live feed's demand). */
  get activityFeedWatched(): boolean {
    return this.activityFeedDemand.size > 0
  }

  /** Changes sign-out would lose: unapplied writes and authored work kept for recovery.
   * Applied writes waiting for the replica are already safe on the server. */
  @lazy get unsyncedChangeCount(): number {
    return this.outbox.pending + this.outbox.deadLetters.length
  }

  /** A machine's online reading; unknown until its first. */
  conditionOf(machineId: string): Reading<MachineCondition> | undefined {
    return this.machineConditions.get(machineId)
  }

  /** A machine's online as this device knows it: undefined until its first
   *  reading (the input `isSessionReconnecting` takes, ADR 12 D1). */
  onlineOf(machineId: string): boolean | undefined {
    const reading = this.machineConditions.get(machineId)
    return reading?.known ? reading.value.online : undefined
  }

  /**
   * A machine's host metrics. Reading it inside a reaction or an observer IS
   * the demand: the topic is held while somebody watches, and released when the
   * last watcher goes. An untracked read (a handler) neither holds nor releases.
   */
  metricsOf(machineId: string): Reading<HostMetricsWire> | undefined {
    return this.recordReading('machine.metrics', machineId)
  }

  /**
   * One session's condition: gated requests and context use (POD-6764); busy
   * and the last input are the saved reading `session.activity` (POD-8050). Like {@link metricsOf}, a tracked read is the demand: the
   * `session.condition` topic is held while somebody watches this session.
   * Unknown until its first reading; the server answers a session nothing runs
   * from its stored row.
   */
  sessionConditionOf(sessionId: string): Reading<SessionCondition> | undefined {
    return this.recordReading('session.condition', sessionId)
  }

  /**
   * One session's terminal state: who controls it, its size, its exit. Held
   * while somebody watches. The size is also stored on the server, so it is
   * known while the session's daemon is offline.
   */
  sessionTerminalStateOf(sessionId: string): Reading<SessionTerminalState> | undefined {
    return this.recordReading('session.terminalState', sessionId)
  }

  /**
   * A Concertmaster's activity label for the call in flight (POD-7528). Held
   * while somebody watches: the server asks the model only then.
   */
  sessionMurmurLabelOf(sessionId: string): Reading<SessionMurmurLabel> | undefined {
    return this.recordReading('session.murmurLabel', sessionId)
  }

  /** The sessions somebody is watching a live reading of (the live feed's demand). */
  watchedSessions(kind: SessionLiveTopicKind): readonly string[] {
    return this.watchedIds(kind)
  }

  /**
   * This account's token usage. Like {@link metricsOf}, a tracked read is the
   * demand: `account.usage` is held while a usage reader watches this.
   */
  usage(): Reading<AccountUsagePayload> {
    this.usageDemand.observe('usage')
    return this.usageReading
  }

  /** Whether a reader is watching {@link usage} (the live feed's demand). */
  get usageWatched(): boolean {
    return this.usageDemand.size > 0
  }

  /** The machines somebody is watching the metrics of (the live feed's demand). */
  get watchedMetrics(): readonly string[] {
    return this.watchedIds('machine.metrics')
  }

  /** "Used up until": the latest reset among windows at 100%, per agent of each machine. */
  @lazy get quotaUsedUpUntil(): string | null {
    const quota = lastValue(this.quota)
    if (!quota) return null
    let until: string | null = null
    for (const machine of quota.machines)
      for (const agent of machine.agents)
        for (const window of agent.windows)
          if (
            window.usedPercent >= 100 &&
            window.resetsAt !== '' &&
            (until === null || window.resetsAt > until)
          )
            until = window.resetsAt
    return until
  }

  // ---------------------------------------------------------------------------
  // Writes: services only
  // ---------------------------------------------------------------------------

  /** One topic reading (the live feed, once per frame). Undefined forgets the key. */
  @action override applyTopic(
    kind: LiveTopicKind,
    id: string,
    reading: Reading<unknown> | undefined,
  ): void {
    if (this.disposed) return
    // A pending reading keeps the cached value as `last`; anything else from the server replaces it.
    if (reading === undefined || reading.known || reading.last !== undefined)
      this.cachedKeys.delete(cachedKey(kind, id))
    if (this.applyRecordTopic(kind, id, reading)) return
    switch (kind) {
      case 'account.quota':
        this.quota = carry(
          this.quota,
          (reading as Reading<AccountQuotaPayload> | undefined) ?? unknownReading(this.now()),
        )
        return
      case 'account.usage':
        this.usageReading = carry(
          this.usageReading,
          (reading as Reading<AccountUsagePayload> | undefined) ?? unknownReading(this.now()),
        )
        return
    }
  }

  /** The activity feed's frames (the live feed, once per frame, in the order they came). */
  @action applyActivityFeed(frames: readonly ActivityFeedFrame[]): void {
    if (this.disposed) return
    const now = this.now()
    const map = this.activityFeedReadings
    const readingOf = (entry: ActivityFeedEntry): Reading<SessionFeedActivity> => {
      const value: SessionFeedActivity = Object.freeze({
        activityAt: entry.activityAt,
        busy: entry.busy,
        agent: entry.agent === null ? null : Object.freeze({ ...entry.agent }),
      })
      return entry.live
        ? knownReading(value, now, isoMs(value.activityAt))
        : unknownReading(now, value, isoMs(value.activityAt))
    }
    const changes: SessionAgentChange[] = []
    // An update follows a snapshot, so what an entry held before is what this app showed.
    const moved = (sessionId: string, current: SessionAgentStateLive | null): void => {
      const held = lastValue(map.get(sessionId))
      if (held !== undefined && !compareStructural(held.agent, current))
        changes.push({ sessionId, previous: held.agent, current })
    }
    for (const frame of frames) {
      switch (frame.kind) {
        case 'snapshot': {
          map.replace(frame.entries.map((entry) => [entry.id, readingOf(entry)] as const))
          // A session the snapshot leaves out has no entry: a cached reading of it goes too.
          const running = new Set(frame.entries.map((entry) => entry.id))
          for (const key of [...this.cachedKeys]) {
            const id = cachedFeedId(key)
            if (id !== undefined && !running.has(id)) this.dropCachedFeed(id)
          }
          break
        }
        case 'update':
          for (const entry of frame.changed) {
            moved(entry.id, entry.agent)
            map.set(entry.id, readingOf(entry))
          }
          for (const id of frame.removed) {
            moved(id, null)
            map.delete(id)
            this.dropCachedFeed(id)
          }
          break
        case 'unknown':
          for (const [id, reading] of map) {
            if (reading.known)
              map.set(id, unknownReading(now, reading.value, isoMs(reading.value.activityAt)))
          }
          break
        default:
          frame satisfies never
      }
    }
    if (changes.length > 0) this.agentChanges = changes
  }

  /**
   * POD-8047 — the saved readings read from the disk cache, once, when the runtime starts: each
   * becomes an unknown reading with its value as `last` and its observation time as `lastAt`,
   * never known. A key that already has a reading keeps it (live always wins). A cached
   * `session.activity` and `session.agentState` also fill the activity feed's entry, which
   * lists read.
   */
  @action seedCachedReadings(rows: readonly CachedLiveReading[]): void {
    if (this.disposed) return
    const now = this.now()
    const entries = new Map<string, { value: SessionFeedActivity; at: number }>()
    for (const row of rows) {
      const readings = this.readingsOf(row.topic) as ObservableMap<string, Reading<unknown>>
      if (readings.has(row.id)) continue
      readings.set(row.id, unknownReading(now, row.value, row.observedAt))
      this.cachedKeys.add(cachedKey(row.topic, row.id))
      if (!isFeedTopic(row.topic) || this.activityFeedReadings.has(row.id)) continue
      const held = entries.get(row.id)
      const value = held?.value ?? NO_FEED_VALUE
      if (row.topic === 'session.agentState') {
        const agent = row.value as LiveValueOf<typeof RECORDS, 'session.agentState'>
        entries.set(row.id, { value: { ...value, agent }, at: held?.at ?? row.observedAt })
      } else {
        // The entry's time is the activity's, whichever of the two is read first.
        const { activityAt, busy } = row.value as LiveValueOf<typeof RECORDS, 'session.activity'>
        entries.set(row.id, { value: { ...value, activityAt, busy }, at: row.observedAt })
      }
    }
    for (const [id, { value, at }] of entries)
      this.activityFeedReadings.set(id, unknownReading(now, Object.freeze(value), at))
  }

  /** The cached parts of an entry the server's feed no longer has: forget them. */
  private dropCachedFeed(id: string): void {
    for (const topic of FEED_TOPICS)
      if (this.cachedKeys.delete(cachedKey(topic, id))) this.readingsOf(topic).delete(id)
  }

  @action setConnection(next: ConnectionCondition): void {
    if (this.disposed) return
    this.connection = Object.freeze({ ...next })
  }

  @action setOutbox(next: OutboxCondition): void {
    if (this.disposed) return
    if (next.pending === this.outbox.pending && next.deadLetters === this.outbox.deadLetters) return
    this.outbox = Object.freeze({ pending: next.pending, deadLetters: next.deadLetters })
  }

  /** Sign-out: forget every reading and stop reporting demand. */
  @action override dispose(): void {
    if (this.disposed) return
    super.dispose()
    this.usageDemand.clear()
    this.activityFeedDemand.clear()
    this.activityFeedReadings.clear()
    this.agentChanges = []
    this.cachedKeys.clear()
    this.quota = unknownReading(this.now())
    this.usageReading = unknownReading(this.now())
    this.outbox = EMPTY_OUTBOX
  }
}
