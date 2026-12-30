/**
 * THE TOPIC CONFORMANCE HARNESS — ADR 7 Amendment 2 D25.
 *
 * One harness, every kind. It wires the REAL pieces end to end:
 *
 *   client SocketHub ─ in-memory socket ─ server TopicRouting ─ fake daemon
 *
 * The client side is the production hub and its subscription registry; the
 * server side is the production routing, the daemon producer, the daemon
 * ingress and the machine-condition producer, composed the way `relay.ts`
 * composes them. Only the daemon is a fake: it samples while it holds a
 * `topicWatch on`, and nothing else, so "no subscriber, no samples" is a
 * counted fact.
 *
 * A later kind joins by adding a {@link TopicConformanceCase} and calling
 * {@link describeTopicConformance}; `topics.test.ts` in the protocol package
 * fails until every declared kind has one (the totality test, D17).
 */

import {
  SocketHub,
  type TopicState,
  type WebSocketLike,
} from '@podium/client-core/socket-transport'
import {
  asMachineId,
  asSessionId,
  asUserId,
  type HostMetricsWire,
  type MachineId,
  savedOfAgentState,
  type TranscriptItem,
  type UserId,
} from '@podium/model'
import {
  asSubscriberId,
  CAP_TOPICS_V1,
  type ClientMessage,
  encode,
  parseCheckoutTopicId,
  parseTopicKey,
  type ServerMessage,
  SubscriptionRegistry,
  TOPIC_KINDS,
  type TopicKind,
  type TopicPayload,
  type TopicWatchMessage,
  topicKey,
  topicRefFromRoutingKey,
  topicRoutingKey,
  type VisibilityResolver,
} from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userClientPrincipal } from '../gateway/client-principal'
import { type ClientConn, ClientRegistry } from '../gateway/client-registry'
import { createDaemonTopicIngress } from '../gateway/topic-ingress'
import {
  agentDetailProducer,
  daemonTopicProducer,
  type TopicProducers,
  TopicRouting,
} from '../gateway/topic-routing'
import { MurmurLabelTopic } from '../modules/concertmaster/labels/murmur-labels'
import { DesktopTopic } from '../modules/desktop/topic'
import { SavedReadings } from '../modules/live-readings'
import { MachineConditionTopic } from '../modules/machines/condition-topic'
import { AccountQuotaTopic, AccountUsageTopic } from '../modules/quota-history/quota-topic'
import { type SessionLiveKind, SessionLiveTopics } from '../modules/sessions/live-topics'
import { Session } from '../modules/sessions/session'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import type {
  SavedSessionActivityRow,
  SavedSessionAgentStateRow,
  SavedSessionContextUseRow,
} from '../store/saved-readings'

export const MACHINE = asMachineId('m-conformance')
export const OTHER_MACHINE = asMachineId('m-other')
export const USER = asUserId('u-viewer')
export const OTHER_USER = asUserId('u-stranger')
export const SAMPLE_INTERVAL_MS = 5_000
/** A session USER owns and runs, and one nobody in the world may see. */
export const SESSION = asSessionId('s-conformance')
export const OTHER_SESSION = asSessionId('s-other')

/**
 * Let queued microtasks and zero-delay timers run, several rounds deep: a
 * server producer that reads before it publishes (account.quota's pass awaits
 * the sampler, the custodians and the usage read) schedules its frame a few
 * hops after the subscribe. No fake time passes.
 */
export const settle = async (): Promise<void> => {
  for (let round = 0; round < 8; round++) await vi.advanceTimersByTimeAsync(0)
}

export const hostSample = (n: number): HostMetricsWire => ({
  hostname: 'conformance-host',
  sampledAt: new Date(Date.now()).toISOString(),
  memory: { totalBytes: 1_000, availableBytes: 1_000 - n, swapTotalBytes: 0, swapFreeBytes: 0 },
})

// ---------------------------------------------------------------------------
// The fake daemon
// ---------------------------------------------------------------------------

/**
 * Samples only while the server holds a watch on one of its keys. A daemon
 * WITHOUT `topics.v1` (`legacy`) instead samples always, as today's daemon does,
 * and reports through the pre-topics frame.
 *
 * Its lifecycle mirrors the real daemon's (`host-runtime.ts`, ADR 7 Amendment 2
 * D22): the watches are PER LINK, so a link loss stops every topic producer at
 * once, exactly as a process exit does. The legacy always-on timer is not a
 * watch: it survives a link loss (reporting nothing while no link is up) and
 * stops only with the process.
 */
/** A desktop frame per host sample: each sample is a new screen. */
const desktopSample = (
  sample: HostMetricsWire,
): import('@podium/protocol').DesktopTopicPublish => ({
  state: 'live',
  width: 1280,
  height: 800,
  frame: {
    seq: sample.memory.totalBytes - sample.memory.availableBytes,
    width: 1280,
    height: 800,
    png: `frame-${sample.memory.availableBytes}`,
  },
})

export class FakeDaemon {
  connected = false
  /** Every topicWatch the server sent, in order. */
  readonly watches: TopicWatchMessage[] = []
  /** Samples taken (topic or legacy), counted over a test's window. */
  samples = 0
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>()
  private legacyTimer: ReturnType<typeof setInterval> | undefined
  private n = 0

  constructor(
    readonly machineId: MachineId,
    private readonly report: (
      machineId: MachineId,
      sample: HostMetricsWire,
      viaTopic: boolean,
      key?: string,
    ) => void,
    readonly topics: boolean,
  ) {}

  /** The server's control frame. No frame arrives while no link is up. */
  receive(frame: TopicWatchMessage): void {
    if (!this.connected) return
    this.watches.push(frame)
    if (!frame.on) {
      const timer = this.timers.get(frame.key)
      if (timer) clearInterval(timer)
      this.timers.delete(frame.key)
      return
    }
    if (this.timers.has(frame.key)) return
    this.timers.set(
      frame.key,
      setInterval(() => this.sample(frame.key), SAMPLE_INTERVAL_MS),
    )
    // A demanded key is sampled at once, as the daemon's own sampler does.
    this.sample(frame.key)
  }

  get watching(): number {
    return this.timers.size
  }

  /** One sample now, if anything demands it (or always, on a legacy daemon). */
  sample(key?: string): void {
    if (!this.connected) return
    if (this.topics && this.timers.size === 0) return
    this.samples += 1
    const sample = hostSample(++this.n)
    if (this.topics)
      for (const held of key ? [key] : this.timers.keys())
        this.report(this.machineId, sample, true, held)
    else this.report(this.machineId, sample, false)
  }

  /** The link came up. A new link starts with NO demand (D22). */
  linkUp(): void {
    this.connected = true
    this.stopWatches()
    if (!this.topics && !this.legacyTimer)
      this.legacyTimer = setInterval(() => this.sample(), SAMPLE_INTERVAL_MS)
  }

  /** The link went down: every topic producer stops with it (D22). */
  linkDown(): void {
    this.connected = false
    this.stopWatches()
  }

  /** The process died: the link and everything it ran, the legacy timer included. */
  exit(): void {
    this.linkDown()
    if (this.legacyTimer) clearInterval(this.legacyTimer)
    this.legacyTimer = undefined
  }

  private stopWatches(): void {
    for (const timer of this.timers.values()) clearInterval(timer)
    this.timers.clear()
  }
}

// ---------------------------------------------------------------------------
// The in-memory client socket
// ---------------------------------------------------------------------------

class BridgeSocket implements WebSocketLike {
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  open = false
  closed = false
  constructor(private readonly receive: (msg: ClientMessage) => void) {}
  send(data: string | Uint8Array): void {
    if (this.open && typeof data === 'string') this.receive(JSON.parse(data) as ClientMessage)
  }
  /** The close event comes later, as a real WebSocket's does: a handler detached first never hears it. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.open = false
    queueMicrotask(() => this.onclose?.({}))
  }
  /** Asynchronous, as a network is: a reply never lands inside the sender's turn. */
  deliver(msg: ServerMessage): void {
    const data = encode(msg)
    queueMicrotask(() => {
      if (this.open) this.onmessage?.({ data })
    })
  }
}

/** One client runtime: a production SocketHub over an in-memory socket. */
export interface ConformanceClient {
  readonly hub: SocketHub
  readonly user: UserId
  /** The server connection behind the CURRENT socket. */
  conn(): ClientConn | undefined
  /** Server frames this client received, all sockets, in order. */
  readonly received: ServerMessage[]
  /** `Date.now()` at each entry of {@link received}. */
  readonly receivedAt: number[]
  /** Kill the socket from the server side (a network drop). */
  drop(): void
  /** Refuse (or allow again) stream sends to this client, as a full socket would. */
  setPressure(on: boolean): void
  /** Hold this client's pongs (a busy server); releasing answers every held ping. */
  holdPongs(on: boolean): void
  /** Hold EVERY server frame to this client (a silent server); releasing delivers them. */
  silence(on: boolean): void
  /** Frames of one type for one key. */
  frames(type: ServerMessage['type'], key?: string): ServerMessage[]
}

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

export interface TopicWorld {
  readonly subscriptions: SubscriptionRegistry
  readonly clients: ClientRegistry
  /** The CURRENT server's routing: {@link restartServer} replaces it. */
  readonly topics: TopicRouting
  readonly daemon: FakeDaemon
  /** Producer start/stop calls per kind, for the lifecycle case. */
  readonly lifecycle: Record<TopicKind, { start: number; stop: number }>
  /** Who may see which machine: `${user}:${machineId}`. */
  readonly visible: Set<string>
  /** Newest metrics per machine, as the hosts service keeps them. */
  readonly latestMetrics: Map<MachineId, HostMetricsWire>
  /** Pre-topics `hostMetricsChanged` broadcasts sent to clients without topics. */
  legacyBroadcasts: number
  /**
   * The `account.quota` producer over saved test readings (POD-5798): `quota.samples`
   * counts saved reads, `quota.produce()` changes the reading and
   * runs one live pass.
   */
  readonly quota: {
    readonly topic: AccountQuotaTopic
    readonly samples: number
    produce(): Promise<void>
  }
  /**
   * The session topics over one running session (POD-6764): `produce` moves a
   * live reading of that kind (the terminal's size, or the context reading).
   */
  readonly session: {
    readonly live: SessionLiveTopics
    produce(kind: SessionLiveKind): Promise<void>
  }
  /**
   * The saved reading `session.activity` (POD-8050) over an in-memory table: `produce` saves a
   * newer value of the running session, as its machine's report does, and sends it on.
   */
  readonly activity: {
    readonly readings: SavedReadings
    produce(): Promise<void>
  }
  /** The `session.murmurLabel` producer over a fake model: each produce is a new call in flight. */
  readonly murmur: {
    readonly topic: MurmurLabelTopic
    produce(): Promise<void>
  }
  /** The `account.usage` producer: `usage.harvests` counts transcript reads. */
  readonly usage: {
    readonly topic: AccountUsageTopic
    readonly harvests: number
    produce(): Promise<void>
  }
  client(user?: UserId, link?: ConformanceLink): Promise<ConformanceClient>
  attachDaemon(): Promise<void>
  /** The daemon's server link drops; the process lives on. */
  detachDaemon(): Promise<void>
  /** The daemon process restarts: link down, a new process, link up. */
  restartDaemon(): Promise<void>
  /** Re-check visibility for every connection, as a feed rescope does. */
  revalidate(): Promise<void>
  /**
   * The server process restarts: every client socket is closed from the server
   * side and a new routing, with a new epoch, serves the reconnects.
   */
  restartServer(): Promise<void>
  /** The next `count` snapshot reads fail: the producer throws, or its promise rejects. */
  failSnapshots(count: number, how: 'throw' | 'reject'): void
  /** The next `count` visibility reads on subscribe throw (a kernel read failure). */
  failVisibility(count: number): void
  dispose(): void
}

/**
 * A slow link: the socket opens one round trip after it is dialled (a
 * handshake costs at least one), and the `n`-th pong arrives `rttMs(n)` after
 * its ping. Every other frame is immediate.
 */
export interface ConformanceLink {
  readonly rttMs: (n: number) => number
}

export async function createTopicWorld(
  options: { daemonTopics?: boolean } = {},
): Promise<TopicWorld> {
  const subscriptions = new SubscriptionRegistry()
  const clients = new ClientRegistry()
  const visible = new Set<string>([`${USER}:${MACHINE}`, `${USER}:${SESSION}`])
  const latestMetrics = new Map<MachineId, HostMetricsWire>()
  const lifecycle = Object.fromEntries(
    Object.keys(TOPIC_KINDS).map((kind) => [kind, { start: 0, stop: 0 }]),
  ) as Record<TopicKind, { start: number; stop: number }>
  const hubs: SocketHub[] = []
  let legacyBroadcasts = 0
  /** Every open server-side socket, by connection id: a server restart closes them all. */
  const serverSockets = new Map<string, BridgeSocket>()
  let serverGeneration = 0
  const snapshotFailures = { count: 0, how: 'throw' as 'throw' | 'reject' }
  let visibilityFailures = 0
  const readVisibility = (): void => {
    if (visibilityFailures === 0) return
    visibilityFailures -= 1
    throw new Error('conformance: visibility read failed')
  }

  // Late-bound exactly as relay.ts does: the producers close over the routing.
  let topics!: TopicRouting
  let daemon!: FakeDaemon

  const conditions = new MachineConditionTopic({
    condition: (machineId) => ({ online: machineId === daemon.machineId && daemon.connected }),
    now: () => Date.now(),
    publish: (machineId, value) => topics.publish('machine.condition', machineId, value),
  })
  const metrics = daemonTopicProducer({
    kind: 'machine.metrics',
    machineOf: (id) => asMachineId(id),
    supportsTopics: (machineId) =>
      machineId === daemon.machineId && daemon.connected && daemon.topics,
    send: (machineId, frame) => {
      if (machineId === daemon.machineId && daemon.connected) daemon.receive(frame)
    },
    snapshot: (id) => latestMetrics.get(asMachineId(id)),
  })
  const counted = (
    kind: TopicKind,
    producer: TopicProducers[TopicKind],
  ): TopicProducers[TopicKind] => ({
    ...producer,
    ...(producer.snapshot
      ? {
          snapshot: (id: string) => {
            if (snapshotFailures.count === 0) return producer.snapshot?.(id)
            snapshotFailures.count -= 1
            const failure = new Error('conformance: snapshot read failed')
            if (snapshotFailures.how === 'throw') throw failure
            return Promise.reject(failure)
          },
        }
      : {}),
    start: (id) => {
      lifecycle[kind].start += 1
      producer.start?.(id)
    },
    stop: (id) => {
      lifecycle[kind].stop += 1
      producer.stop?.(id)
    },
  })
  const latestProcesses = new Map<
    string,
    import('@podium/protocol').TopicPayload<'machine.processes'>
  >()
  const extra = (kind: 'checkout.changed' | 'machine.processes') =>
    daemonTopicProducer({
      kind,
      machineOf: (id) =>
        kind === 'checkout.changed' ? parseCheckoutTopicId(id)?.machineId : asMachineId(id),
      supportsTopics: () => daemon.connected && daemon.topics,
      send: (_machine, frame) => daemon.receive(frame),
      snapshot: (id) => (kind === 'checkout.changed' ? null : latestProcesses.get(id)),
    })
  // `account.quota` over saved test readings: MACHINE is in USER's custody, and
  // every reading names a new percentage so each pass is a new value.
  let quotaReading = 0
  let quotaSamples = 0
  const quotaTopic = new AccountQuotaTopic({
    readQuota: async () => {
      quotaSamples += 1
      return [
        {
          machineId: MACHINE,
          machineName: 'conformance',
          hostname: 'conformance.local',
          agents: [
            {
              agent: 'claude-code',
              status: 'ok',
              windows: [
                {
                  key: 'five_hour',
                  label: '5h',
                  usedPercent: quotaReading,
                  resetsAt: '2026-11-08T15:00:00.000Z',
                  windowMinutes: 300,
                },
              ],
              fetchedAt: '2026-11-08T12:00:00.000Z',
            },
          ],
        },
      ]
    },
    publish: (user, value) => topics.publish('account.quota', user, value),
  })
  // `account.usage` over a fake harvest: each read names a new scan time.
  let usageReading = 0
  let usageHarvests = 0
  const usageTopic = new AccountUsageTopic({
    readUsage: async () => {
      usageHarvests += 1
      return {
        hostname: 'conformance.local',
        sampledAt: new Date(
          Date.parse('2026-11-08T12:00:00.000Z') + usageReading * 1000,
        ).toISOString(),
        buckets: [],
      }
    },
    publish: (user, value) => topics.publish('account.usage', user, value),
  })
  // The session topics over ONE running session, wired as the sessions module
  // wires them: the terminal's live listener reports each move.
  const session = new Session({
    ownerUserId: USER,
    sessionId: SESSION,
    durableLabel: 'podium-conformance',
    agentKind: 'shell',
    cwd: '/w',
    title: 'w',
    origin: { kind: 'spawn' },
    createdAt: '2026-11-10T00:00:00.000Z',
    geometry: { cols: 80, rows: 24 },
    machineId: MACHINE,
    toDaemon: () => {},
  })
  const sessionLive = new SessionLiveTopics({
    session: (id) => (id === SESSION ? session : undefined),
    stored: async () => undefined,
    publish: (kind, id, value) => topics.publish(kind, id, value),
  })
  session.terminal.setLiveListener(() => sessionLive.changed(SESSION))
  let sessionReading = 0
  const sessionProducer = (kind: SessionLiveKind): TopicProducers[TopicKind] => ({
    start: (id) => sessionLive.start(kind, asSessionId(id)),
    stop: (id) => sessionLive.stop(kind, asSessionId(id)),
    snapshot: (id) => sessionLive.snapshot(kind, asSessionId(id)),
  })
  // POD-8050: the saved reading `session.activity` over an in-memory table, live while the
  // session's machine is attached.
  const savedActivity = new Map<string, SavedSessionActivityRow>()
  const savedContext = new Map<string, SavedSessionContextUseRow>()
  const savedState = new Map<string, SavedSessionAgentStateRow>()
  let activityReading = 0
  const savedReadings = new SavedReadings({
    repository: {
      // The activity feed's read (POD-8049) is not part of these topics.
      runningSessionActivities: async () => [],
      saveSessionContextUse: async (sessionId, value, observedAt, machineId) => {
        savedContext.set(sessionId, {
          sessionId,
          value,
          observedAt,
          machineId,
          savedAt: 0,
          session: { status: 'live', machineId: MACHINE, deleted: false },
          linkHolder: undefined,
        })
        return true
      },
      saveSessionAgentState: async (sessionId, value, observedAt, machineId) => {
        savedState.set(sessionId, {
          sessionId,
          value,
          observedAt,
          machineId,
          savedAt: 0,
          session: { status: 'live', machineId: MACHINE, deleted: false },
          linkHolder: undefined,
        })
        return true
      },
      sessionAgentStates: async (ids) =>
        new Map(ids.flatMap((id) => (savedState.has(id) ? [[id, savedState.get(id)!]] : []))),
      sessionsPresent: async () => [],
      sessionContextUses: async (ids) =>
        new Map(ids.flatMap((id) => (savedContext.has(id) ? [[id, savedContext.get(id)!]] : []))),
      saveSessionActivity: async (sessionId, value, observedAt, machineId) => {
        savedActivity.set(sessionId, {
          sessionId,
          value,
          observedAt,
          machineId,
          savedAt: 0,
          session: { status: 'live', machineId: MACHINE, deleted: false },
          linkHolder: undefined,
        })
        return true
      },
      sessionActivities: async (ids) =>
        new Map(ids.flatMap((id) => (savedActivity.has(id) ? [[id, savedActivity.get(id)!]] : []))),
    },
    links: { linkedHere: () => daemon.connected, holder: undefined },
    publish: (topic, id, value) => topics.publish(topic, id, value),
    defer: (fn) => void Promise.resolve().then(fn),
  })
  const agentDetail = agentDetailProducer({
    machineOf: (id) => (id === SESSION ? MACHINE : undefined),
    supportsTopics: () => daemon.connected && daemon.topics,
    send: (_machine, frame) => daemon.receive(frame),
    publish: (id, value) => topics.publish('session.agentDetail', id, value),
  })
  // POD-7526: a session's desktop, produced by the session's machine.
  const desktopTopic = new DesktopTopic({
    machineOf: (id) => (id === SESSION || id === OTHER_SESSION ? MACHINE : undefined),
    online: () => daemon.connected,
    send: (_machine, frame) => daemon.receive(frame),
    publish: (id, value) => topics.publish('session.desktop', id, value),
  })
  // POD-7528: activity labels, over a fake background model that answers at once.
  const murmurTranscripts = new Map<string, TranscriptItem[]>()
  let murmurCalls = 0
  const murmurTopic = new MurmurLabelTopic({
    actor: async () => USER,
    transcript: (id) => murmurTranscripts.get(id),
    conversation: async () => [{ kind: 'user', body: 'Fix the login test' }],
    complete: async () => ({ text: `Checking login step ${murmurCalls}` }),
    publish: (id, value) => topics.publish('session.murmurLabel', id, value),
    now: () => Date.now(),
    minGapMs: 0,
  })
  const producers: TopicProducers = {
    'session.agentDetail': counted('session.agentDetail', agentDetail),
    'session.murmurLabel': counted('session.murmurLabel', {
      start: (id) => murmurTopic.start(id),
      stop: (id) => murmurTopic.stop(id),
      snapshot: (id) => murmurTopic.snapshot(id),
    }),
    // A class producer: its methods live on the prototype, which `counted`'s
    // spread would drop, so the table names each one.
    'session.desktop': counted('session.desktop', {
      start: (id) => desktopTopic.start(id),
      stop: (id) => desktopTopic.stop(id),
      snapshot: (id) => desktopTopic.snapshot(id),
      machineOf: (id) => desktopTopic.machineOf(id),
    }),
    'session.terminalState': counted(
      'session.terminalState',
      sessionProducer('session.terminalState'),
    ),
    'session.condition': counted('session.condition', sessionProducer('session.condition')),
    'session.activity': counted('session.activity', savedReadings.producer('session.activity')),
    'session.contextUse': counted(
      'session.contextUse',
      savedReadings.producer('session.contextUse'),
    ),
    'session.agentState': counted(
      'session.agentState',
      savedReadings.producer('session.agentState'),
    ),
    'machine.condition': counted('machine.condition', {
      snapshot: (id) => conditions.snapshot(asMachineId(id)),
    }),
    'machine.metrics': counted('machine.metrics', metrics),
    'checkout.changed': counted('checkout.changed', extra('checkout.changed')),
    'machine.processes': counted('machine.processes', extra('machine.processes')),
    'account.quota': counted('account.quota', {
      start: (id) => quotaTopic.start(asUserId(id)),
      stop: (id) => quotaTopic.stop(asUserId(id)),
      snapshot: (id) => quotaTopic.snapshot(asUserId(id)),
    }),
    'account.usage': counted('account.usage', {
      start: (id) => usageTopic.start(asUserId(id)),
      stop: (id) => usageTopic.stop(asUserId(id)),
      snapshot: (id) => usageTopic.snapshot(asUserId(id)),
    }),
    'account.events': counted('account.events', {}),
  }
  const startServer = (): TopicRouting =>
    new TopicRouting({
      subscriptions,
      clients,
      prepareVisibility: async (): Promise<VisibilityResolver> => {
        readVisibility()
        return {
          canSee: (principal, entity) =>
            principal.kind === 'user' && visible.has(`${principal.user}:${entity.id}`),
        }
      },
      prepareMachineUse: async () => {
        readVisibility()
        return {
          canSee: (principal, entity) =>
            principal.kind === 'user' && visible.has(`${principal.user}:${entity.id}`),
        }
      },
      producers,
      epoch: serverGeneration === 0 ? 'conformance' : `conformance-restart-${serverGeneration}`,
    })
  topics = startServer()

  // As relay.ts binds it: an account notice goes on the topic when held.
  clients.routeAccountEvents(
    (conn, msg) =>
      topics.emit('account.events', conn.principal.user, msg, (id) => String(id) === conn.id).size >
      0,
  )

  // The hosts service's role in the chain: keep the newest sample, hand it on.
  const installMetrics = (machineId: MachineId, sample: HostMetricsWire | undefined): void => {
    if (sample) latestMetrics.set(machineId, sample)
    else latestMetrics.delete(machineId)
    topics.publish('machine.metrics', machineId, sample)
    for (const conn of clients.values()) {
      if (!conn.caps.has(CAP_TOPICS_V1)) {
        legacyBroadcasts += 1
        conn.send({ type: 'hostMetricsChanged', hosts: [...latestMetrics.values()] })
      }
    }
  }
  const ingress = createDaemonTopicIngress({
    producers,
    sinks: {
      'session.agentDetail': (_machine, payload, id) => agentDetail.receive(id, payload),
      'checkout.changed': (_machine, payload, id) =>
        topics.publish('checkout.changed', id, payload),
      'session.desktop': (_machine, payload, id) =>
        desktopTopic.receive(id, payload as import('@podium/protocol').DesktopTopicPublish),
      'machine.processes': (_machine, payload, id) => {
        const value = { breakdown: payload as import('@podium/protocol').HostMemoryBreakdown }
        latestProcesses.set(id, value)
        topics.publish('machine.processes', id, value)
      },
      'machine.metrics': (machineId, payload) =>
        installMetrics(machineId, { ...(payload as HostMetricsWire), machineId }),
    },
  })
  daemon = new FakeDaemon(
    MACHINE,
    (machineId, sample, viaTopic, key) => {
      if (viaTopic) {
        ingress.onTopicPublish(machineId, {
          type: 'topicPublish',
          key: key as import('@podium/protocol').TopicKey,
          payload:
            parseTopicKey(key ?? '')?.kind === 'checkout.changed'
              ? null
              : parseTopicKey(key ?? '')?.kind === 'machine.processes'
                ? { ...sample, supported: true, agents: [], projects: [], otherBytes: 0 }
                : parseTopicKey(key ?? '')?.kind === 'session.desktop'
                  ? desktopSample(sample)
                  : parseTopicKey(key ?? '')?.kind === 'session.agentDetail'
                    ? { line: 'Read file-' + sample.memory.availableBytes, tasks: [] }
                    : sample,
        })
      } else {
        // The pre-topics `hostMetrics` frame: the same sink, the old envelope.
        installMetrics(machineId, { ...sample, machineId })
      }
    },
    options.daemonTopics ?? true,
  )

  const world: TopicWorld = {
    subscriptions,
    clients,
    get topics() {
      return topics
    },
    daemon,
    lifecycle,
    visible,
    latestMetrics,
    quota: {
      topic: quotaTopic,
      get samples() {
        return quotaSamples
      },
      async produce() {
        quotaReading += 1
        await quotaTopic.pass()
      },
    },
    activity: {
      readings: savedReadings,
      async produce() {
        activityReading += 1
        await savedReadings.saveReading(
          'session.activity',
          SESSION,
          {
            busy: activityReading % 2 === 1,
            active: true,
            lastInputAt: new Date(Date.UTC(2026, 10, 10, 0, 0, activityReading)).toISOString(),
            lastHumanInputAt: null,
            lastOutputAt: null,
            activityAt: null,
            submittedAt: null,
            personSubmittedAt: null,
          },
          new Date(Date.UTC(2026, 10, 10, 0, 0, activityReading)).toISOString(),
          MACHINE,
        )
        await savedReadings.changed('session.activity', SESSION)
        const at = new Date(Date.UTC(2026, 10, 10, 0, 0, activityReading)).toISOString()
        await savedReadings.saveReading(
          'session.contextUse',
          SESSION,
          {
            usedTokens: null,
            capacityTokens: null,
            percent: activityReading % 100,
            measuredAt: at,
          },
          at,
          MACHINE,
        )
        await savedReadings.changed('session.contextUse', SESSION)
        const state = activityReading % 2 === 1 ? ('working' as const) : ('idle' as const)
        await savedReadings.saveReading(
          'session.agentState',
          SESSION,
          savedOfAgentState({ state, since: at }, at),
          at,
          MACHINE,
        )
        await savedReadings.changed('session.agentState', SESSION)
      },
    },
    murmur: {
      topic: murmurTopic,
      async produce() {
        murmurCalls += 1
        const items = murmurTranscripts.get(SESSION) ?? []
        items.push({
          id: `murmur-call-${murmurCalls}`,
          role: 'tool',
          text: '',
          toolName: 'Bash',
          toolInput: 'bun test login',
          toolUseId: `toolu_murmur_${murmurCalls}`,
        })
        murmurTranscripts.set(SESSION, items)
        murmurTopic.transcriptChanged(SESSION)
      },
    },
    session: {
      live: sessionLive,
      async produce(kind) {
        sessionReading += 1
        if (kind === 'session.terminalState') {
          // The daemon's report of a new size (the terminal's listener publishes).
          session.terminal.applyDaemonGeometry({ cols: 80 + sessionReading, rows: 24 })
        } else {
          session.setContextUsagePercent(sessionReading % 100)
          sessionLive.recheckNow()
        }
      },
    },
    usage: {
      topic: usageTopic,
      get harvests() {
        return usageHarvests
      },
      async produce() {
        usageReading += 1
        await usageTopic.pass()
      },
    },
    get legacyBroadcasts() {
      return legacyBroadcasts
    },
    set legacyBroadcasts(value: number) {
      legacyBroadcasts = value
    },
    async client(user = USER, link) {
      const received: ServerMessage[] = []
      let pings = 0
      const receivedAt: number[] = []
      let current: { socket: BridgeSocket; conn: ClientConn } | undefined
      let pressure = false
      let pongsHeld = false
      const heldPongs: (() => void)[] = []
      let silenced = false
      const heldFrames: (() => void)[] = []
      const makeSocket = (): WebSocketLike => {
        const id = clients.nextId()
        let socket!: BridgeSocket
        const conn: ClientConn = {
          id,
          principal: userClientPrincipal(id, user, 'admin'),
          send: (msg) => {
            received.push(msg)
            receivedAt.push(Date.now())
            if (silenced) heldFrames.push(() => socket.deliver(msg))
            else socket.deliver(msg)
          },
          sendStream: (msg) => {
            if (pressure) return false
            received.push(msg)
            receivedAt.push(Date.now())
            if (silenced) heldFrames.push(() => socket.deliver(msg))
            else socket.deliver(msg)
            return true
          },
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          viewports: new Map(),
          attached: new Set(),
          caps: new Set(),
          wireVersion: 1,
          transcriptSubs: new Set(),
          visible: false,
          viewVisible: new Set(),
          focused: null,
          viewModes: {},
        }
        socket = new BridgeSocket((msg) => {
          if (msg.type === 'hello') {
            conn.caps = new Set(msg.caps ?? [])
            conn.send({
              type: 'welcome',
              clientId: id,
              caps: conn.caps.has(CAP_TOPICS_V1) ? [CAP_TOPICS_V1] : [],
              ...(conn.caps.has(CAP_TOPICS_V1) ? { accountUser: user } : {}),
            })
            return
          }
          if (msg.type === 'ping') {
            const rtt = link?.rttMs(++pings)
            const answer = (): void => {
              if (rtt === undefined) conn.send({ type: 'pong' })
              else setTimeout(() => conn.send({ type: 'pong' }), rtt)
            }
            if (pongsHeld) heldPongs.push(answer)
            else answer()
            return
          }
          if (msg.type === 'topicSubscribe' || msg.type === 'topicUnsubscribe') {
            // As the mux's per-connection queue does: a failure is logged and dropped.
            void topics.route(conn, msg).catch(() => {})
          }
        })
        const origClose = socket.close.bind(socket)
        socket.close = () => {
          if (clients.get(id) === conn) {
            // The mux's order: topics first, then the registry entry.
            topics.disconnect(conn)
            clients.delete(id)
          }
          serverSockets.delete(id)
          origClose()
        }
        current = { socket, conn }
        // The server accepts on the next turn, like a real upgrade, or one
        // round trip later on a slow link.
        setTimeout(() => {
          if (socket.closed) return
          serverSockets.set(id, socket)
          clients.add(conn)
          socket.open = true
          socket.onopen?.({})
        }, link?.rttMs(0) ?? 0)
        return socket
      }
      const hub = new SocketHub({ url: 'ws://conformance', makeSocket })
      hubs.push(hub)
      hub.connect()
      await settle()
      return {
        hub,
        user,
        conn: () => current?.conn,
        received,
        receivedAt,
        drop: () => current?.socket.close(),
        setPressure: (on) => {
          pressure = on
        },
        holdPongs: (on) => {
          pongsHeld = on
          if (!on) for (const answer of heldPongs.splice(0)) answer()
        },
        silence: (on) => {
          silenced = on
          if (!on) for (const deliver of heldFrames.splice(0)) deliver()
        },
        frames: (type, key) =>
          received.filter(
            (msg) => msg.type === type && (key === undefined || ('key' in msg && msg.key === key)),
          ),
      }
    },
    async attachDaemon() {
      daemon.linkUp()
      conditions.changed(daemon.machineId)
      topics.machineAttached(daemon.machineId)
      await settle()
    },
    async detachDaemon() {
      daemon.linkDown()
      agentDetail.disconnected(daemon.machineId)
      installMetrics(daemon.machineId, undefined)
      conditions.changed(daemon.machineId)
      await settle()
    },
    async restartDaemon() {
      await world.detachDaemon()
      daemon.exit()
      await world.attachDaemon()
    },
    async revalidate() {
      await topics.revalidateSubscribers(
        [...clients.values()].map((conn) => asSubscriberId(conn.id)),
      )
      await settle()
    },
    async restartServer() {
      // The old process ends: each socket closes on the server's side, which
      // also forgets every key the old routing held for it.
      for (const socket of [...serverSockets.values()]) socket.close()
      serverGeneration += 1
      topics = startServer()
      await settle()
    },
    failSnapshots(count, how) {
      snapshotFailures.count = count
      snapshotFailures.how = how
    },
    failVisibility(count) {
      visibilityFailures = count
    },
    dispose() {
      for (const hub of hubs) hub.dispose()
      quotaTopic.dispose()
      usageTopic.dispose()
      daemon.exit()
    },
  }
  return world
}

// ---------------------------------------------------------------------------
// The cases
// ---------------------------------------------------------------------------

export interface TopicConformanceCase<K extends TopicKind> {
  readonly kind: K
  /** An id the conformance viewer may see. */
  readonly id: string
  /** An id nobody in the world may see (or that does not exist). */
  readonly hiddenId: string
  /** Make the producer emit a new value. Resolves once it has been handed on. */
  produce(world: TopicWorld): Promise<void>
  /** A value-kind payload the client should hold after `produce` (for ordering checks). */
  readonly describeValue: (value: TopicPayload<K>) => string
  /** Bring the world to "the producer can produce" (attach the daemon, …). */
  prepare(world: TopicWorld): Promise<void>
  /** Can this kind's visibility be revoked by the world's grant set? */
  readonly revocable: boolean
}

/** Hold a key on a client and record every state the listener hears. */
export function holdTopic<K extends TopicKind>(
  client: ConformanceClient,
  kind: K,
  id: string,
): { states: TopicState<TopicPayload<K>>[]; release: () => void } {
  const states: TopicState<TopicPayload<K>>[] = []
  const release = client.hub.subscribeTopic(kind, id, { onState: (state) => states.push(state) })
  return { states, release }
}

const serverHolds = (world: TopicWorld, kind: TopicKind, id: string): number =>
  world.subscriptions.subscribers(topicRoutingKey({ kind, id })).length

/**
 * THE LIFECYCLE ORACLE: the server's current value of a key is what a brand-new
 * client's first snapshot says. A held key is correct when it is known, at the
 * same position, with the same value. Any coalesced update is let through first,
 * so the two read the same instant.
 */
export async function expectCurrent<K extends TopicKind>(
  world: TopicWorld,
  client: ConformanceClient,
  c: TopicConformanceCase<K>,
): Promise<void> {
  await vi.advanceTimersByTimeAsync(TOPIC_KINDS[c.kind].minIntervalMs * 2 + 1)
  const fresh = await world.client()
  const truth = holdTopic(fresh, c.kind, c.id)
  await settle()
  const server = truth.states.at(-1)
  truth.release()
  fresh.hub.dispose()
  await settle()
  const held = client.hub.topicState(c.kind, c.id)
  expect(server?.status).toBe('value')
  expect(held?.status).toBe('value')
  if (held?.status !== 'value' || server?.status !== 'value') return
  expect(held.position).toEqual(server.position)
  expect(c.describeValue(held.value)).toBe(c.describeValue(server.value))
  expect(serverHolds(world, c.kind, c.id)).toBe(1)
}

/** The D25 cases, for one value kind. */
export function describeTopicConformance<K extends TopicKind>(c: TopicConformanceCase<K>): void {
  const decl = TOPIC_KINDS[c.kind]
  const key = topicKey(c.kind, c.id)

  describe(`topic conformance: ${c.kind}`, () => {
    let world: TopicWorld
    beforeEach(async () => {
      vi.useFakeTimers()
      world = await createTopicWorld()
      await c.prepare(world)
    })
    afterEach(() => {
      world.dispose()
      vi.useRealTimers()
    })

    it('1. subscribe gives a snapshot first, then updates in order', async () => {
      const client = await world.client()
      const held = holdTopic(client, c.kind, c.id)
      await settle()
      const frames = client.received.filter((m) => 'key' in m && m.key === key)
      expect(frames[0]?.type).toBe('topicSnapshot')
      expect(held.states.at(-1)?.status).toBe('value')
      const seqs: number[] = []
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(decl.minIntervalMs)
        await c.produce(world)
        await vi.advanceTimersByTimeAsync(decl.minIntervalMs)
      }
      for (const frame of client.frames('topicUpdate', key)) {
        if (frame.type === 'topicUpdate') seqs.push(frame.position.seq)
      }
      expect(seqs.length).toBeGreaterThanOrEqual(3)
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
      expect(new Set(seqs).size).toBe(seqs.length)
      expect(held.states.at(-1)?.status).toBe('value')
    })

    it('2. two holders in one runtime make ONE server subscription; the last release unsubscribes', async () => {
      const client = await world.client()
      const a = holdTopic(client, c.kind, c.id)
      const b = holdTopic(client, c.kind, c.id)
      await settle()
      expect(serverHolds(world, c.kind, c.id)).toBe(1)
      expect(client.frames('topicSnapshot', key)).toHaveLength(1)
      // The second holder heard the shared state at once.
      expect(b.states.at(-1)?.status).toBe('value')
      a.release()
      await settle()
      expect(serverHolds(world, c.kind, c.id)).toBe(1)
      b.release()
      await settle()
      expect(serverHolds(world, c.kind, c.id)).toBe(0)
    })

    it('3. with no subscriber the producer is stopped and nothing is published for a full interval', async () => {
      const client = await world.client()
      const held = holdTopic(client, c.kind, c.id)
      await settle()
      held.release()
      await settle()
      const before = client.received.length
      const samplesBefore = world.daemon.samples
      await vi.advanceTimersByTimeAsync(Math.max(decl.minIntervalMs, SAMPLE_INTERVAL_MS) * 2)
      await c.produce(world)
      await settle()
      expect(client.received.slice(before).filter((m) => 'key' in m && m.key === key)).toEqual([])
      if (decl.producer === 'daemon') {
        expect(world.daemon.watches.at(-1)).toEqual({ type: 'topicWatch', key, on: false })
        expect(world.daemon.samples).toBe(samplesBefore)
        expect(world.daemon.watching).toBe(0)
      }
    })

    it('4. disconnect then reconnect: the value goes unknown, then a fresh snapshot', async () => {
      const client = await world.client()
      const held = holdTopic(client, c.kind, c.id)
      await settle()
      expect(held.states.at(-1)?.status).toBe('value')
      client.drop()
      await settle()
      const lost = held.states.at(-1)
      expect(lost?.status).toBe('unknown')
      // The last value survives for "last seen".
      expect(lost?.status === 'unknown' && lost.last !== undefined).toBe(true)
      // The hub's backoff, then a new socket and the resubscribe.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(client.frames('topicSnapshot', key)).toHaveLength(2)
      expect(held.states.at(-1)?.status).toBe('value')
      expect(serverHolds(world, c.kind, c.id)).toBe(1)
    })

    it('4b. after a server restart, a loss declared on the still-open socket is asked again when it recovers', async () => {
      const client = await world.client()
      const held = holdTopic(client, c.kind, c.id)
      await settle()
      // The server restarts: the socket drops, the hub reconnects and re-asks.
      client.drop()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(held.states.at(-1)?.status).toBe('value')
      const snapshots = client.frames('topicSnapshot', key).length
      // The fresh server is busy: its pongs fall past the down threshold, but it
      // answers within the heartbeat timeout, so the socket is never closed.
      client.holdPongs(true)
      await vi.advanceTimersByTimeAsync(8_000)
      expect(client.hub.connectionHealth().status).toBe('down')
      expect(held.states.at(-1)?.status).toBe('unknown')
      client.holdPongs(false)
      await settle()
      expect(client.hub.connectionHealth().status).not.toBe('down')
      // No reconnect re-asks the key, so the recovery must: a fresh snapshot.
      expect(client.frames('topicSnapshot', key).length).toBe(snapshots + 1)
      expect(held.states.at(-1)?.status).toBe('value')
      expect(serverHolds(world, c.kind, c.id)).toBe(1)
    })

    if (decl.producer === 'daemon') {
      it('5. a daemon restart with subscribers re-sends topicWatch on, and updates resume', async () => {
        const client = await world.client()
        holdTopic(client, c.kind, c.id)
        await settle()
        const updatesBefore = client.frames('topicUpdate', key).length
        await world.restartDaemon()
        expect(world.daemon.watches.at(-1)).toEqual({ type: 'topicWatch', key, on: true })
        expect(world.daemon.watching).toBe(1)
        await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS * 2)
        expect(client.frames('topicUpdate', key).length).toBeGreaterThan(updatesBefore)
      })

      it('5b. a viewer that leaves while the daemon link is down leaves its producer stopped after reconnect', async () => {
        const client = await world.client()
        const held = holdTopic(client, c.kind, c.id)
        await settle()
        expect(world.daemon.watching).toBe(1)
        // The link drops: the daemon stops every producer at once (D22) …
        await world.detachDaemon()
        expect(world.daemon.watching).toBe(0)
        // … and the last viewer leaves during the outage. The `off` cannot reach it.
        held.release()
        await settle()
        expect(serverHolds(world, c.kind, c.id)).toBe(0)
        const watchesBefore = world.daemon.watches.length
        await world.attachDaemon()
        const samplesBefore = world.daemon.samples
        await vi.advanceTimersByTimeAsync(Math.max(decl.minIntervalMs, SAMPLE_INTERVAL_MS) * 3)
        // The reattach re-demands nothing for it (D21), so nothing runs or samples.
        expect(world.daemon.watches.slice(watchesBefore)).toEqual([])
        expect(world.daemon.watching).toBe(0)
        expect(world.daemon.samples).toBe(samplesBefore)
        expect(world.lifecycle[c.kind].stop).toBe(1)
      })
    }

    it('8. a refused subscribe looks like a missing key; revoking visibility closes with revoked and evicts', async () => {
      const client = await world.client()
      const hidden = holdTopic(client, c.kind, c.hiddenId)
      await settle()
      expect(client.frames('topicClosed', topicKey(c.kind, c.hiddenId))).toEqual([
        { type: 'topicClosed', key: topicKey(c.kind, c.hiddenId), reason: 'refused' },
      ])
      expect(hidden.states.at(-1)).toMatchObject({ status: 'closed', reason: 'refused' })
      expect(serverHolds(world, c.kind, c.hiddenId)).toBe(0)
      if (!c.revocable) return
      const held = holdTopic(client, c.kind, c.id)
      await settle()
      expect(serverHolds(world, c.kind, c.id)).toBe(1)
      world.visible.clear()
      await world.revalidate()
      expect(client.frames('topicClosed', key)).toEqual([
        { type: 'topicClosed', key, reason: 'revoked' },
      ])
      expect(held.states.at(-1)).toMatchObject({ status: 'closed', reason: 'revoked' })
      expect(serverHolds(world, c.kind, c.id)).toBe(0)
      expect(world.lifecycle[c.kind].stop).toBeGreaterThanOrEqual(1)
    })

    it('9. a value the socket refused is re-sent as the newest snapshot, never left stale', async () => {
      const client = await world.client()
      const held = holdTopic(client, c.kind, c.id)
      await settle()
      client.setPressure(true)
      await vi.advanceTimersByTimeAsync(decl.minIntervalMs)
      await c.produce(world)
      await vi.advanceTimersByTimeAsync(decl.minIntervalMs)
      const heardUnderPressure = held.states.length
      client.setPressure(false)
      await vi.advanceTimersByTimeAsync(1_000)
      // The refused value came back as a fresh snapshot once the socket drained.
      expect(held.states.length).toBeGreaterThan(heardUnderPressure)
      expect(held.states.at(-1)?.status).toBe('value')
    })

    it('10. the server never sends faster than the declared rate', async () => {
      const client = await world.client()
      holdTopic(client, c.kind, c.id)
      await settle()
      for (let i = 0; i < 8; i++) {
        await c.produce(world)
        await vi.advanceTimersByTimeAsync(Math.floor(decl.minIntervalMs / 4))
      }
      await vi.advanceTimersByTimeAsync(decl.minIntervalMs * 2)
      const at = client.received.flatMap((msg, index) =>
        msg.type === 'topicUpdate' && msg.key === key ? [client.receivedAt[index]!] : [],
      )
      expect(at.length).toBeGreaterThan(1)
      for (let i = 1; i < at.length; i++) {
        expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(decl.minIntervalMs)
      }
    })

    it('11. start runs once on the first subscriber and stop on the last, across a reconnect storm', async () => {
      const a = await world.client()
      const b = await world.client()
      holdTopic(a, c.kind, c.id)
      const heldB = holdTopic(b, c.kind, c.id)
      await settle()
      const life = world.lifecycle[c.kind]
      expect(life.start).toBe(1)
      for (let i = 0; i < 5; i++) {
        a.drop()
        await vi.advanceTimersByTimeAsync(20_000)
      }
      expect(life.start).toBe(1)
      expect(life.stop).toBe(0)
      heldB.release()
      a.hub.dispose()
      await settle()
      expect(serverHolds(world, c.kind, c.id)).toBe(0)
      expect(life.stop).toBe(1)
      if (decl.producer === 'daemon') expect(world.daemon.watching).toBe(0)
    })

    // -----------------------------------------------------------------------
    // 12. LIFECYCLE (POD-6945): after every event that can make a client miss
    // or distrust a value, the held key ends known at the server's current
    // value. Where the event allows, the value moves while the client cannot
    // hear it, so a stale value cannot pass.
    // -----------------------------------------------------------------------

    /** A held key with its first value, on one client. */
    const heldClient = async (): Promise<ConformanceClient> => {
      const client = await world.client()
      holdTopic(client, c.kind, c.id)
      await settle()
      expect(client.hub.topicState(c.kind, c.id)?.status).toBe('value')
      return client
    }

    it('12a. a dropped socket: the value moves during the outage, the reconnect brings it', async () => {
      const client = await heldClient()
      client.drop()
      await settle()
      await c.produce(world)
      await vi.advanceTimersByTimeAsync(1_000)
      await expectCurrent(world, client, c)
    })

    it('12b. a server restart: a new routing and epoch serve the reconnect', async () => {
      const client = await heldClient()
      const before = client.hub.topicState(c.kind, c.id)
      await world.restartServer()
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.advanceTimersByTimeAsync(decl.minIntervalMs)
      await c.produce(world)
      await expectCurrent(world, client, c)
      const after = client.hub.topicState(c.kind, c.id)
      expect(before?.status === 'value' && after?.status === 'value').toBe(true)
      if (before?.status === 'value' && after?.status === 'value')
        expect(after.position.epoch).not.toBe(before.position.epoch)
    })

    it('12c. a loss declared on the open socket: the value moves while it is lost', async () => {
      const client = await heldClient()
      client.holdPongs(true)
      // The next ping leaves within 2.5 s and is declared down 5 s later.
      await vi.advanceTimersByTimeAsync(8_000)
      expect(client.hub.connectionHealth().status).toBe('down')
      expect(client.hub.topicState(c.kind, c.id)?.status).toBe('unknown')
      await c.produce(world)
      client.holdPongs(false)
      await settle()
      expect(client.hub.connectionHealth().status).not.toBe('down')
      await expectCurrent(world, client, c)
    })

    it('12d. a silent server: the heartbeat closes the socket and the next one asks again', async () => {
      const client = await heldClient()
      const first = client.conn()
      client.silence(true)
      await vi.advanceTimersByTimeAsync(13_000)
      expect(client.conn()).not.toBe(first)
      await c.produce(world)
      client.silence(false)
      await vi.advanceTimersByTimeAsync(1_000)
      await expectCurrent(world, client, c)
    })

    it('12e. the phone is backgrounded and foregrounded: the value moved meanwhile', async () => {
      const client = await heldClient()
      client.hub.suspend()
      await settle()
      await vi.advanceTimersByTimeAsync(30_000)
      await c.produce(world)
      client.hub.connectNow()
      await settle()
      await expectCurrent(world, client, c)
    })

    it('12f. the client follows its server to a new origin', async () => {
      const client = await heldClient()
      await c.produce(world)
      client.hub.retarget('https://moved.example')
      await settle()
      await expectCurrent(world, client, c)
    })

    it('12g. a wake tears the socket down and dials again', async () => {
      const client = await heldClient()
      client.hub.wake()
      await c.produce(world)
      await vi.advanceTimersByTimeAsync(1_000)
      await expectCurrent(world, client, c)
    })

    it('12h. a key the server shed under pressure is asked again and recovers', async () => {
      const client = await heldClient()
      client.setPressure(true)
      await vi.advanceTimersByTimeAsync(decl.minIntervalMs)
      await c.produce(world)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(client.frames('topicClosed', key)).toContainEqual({
        type: 'topicClosed',
        key,
        reason: 'transient',
      })
      client.setPressure(false)
      // Asked again on the next heartbeat (2.5 s).
      await vi.advanceTimersByTimeAsync(3_000)
      await expectCurrent(world, client, c)
    })

    it('12i. a stopped hub started again ignores its old socket closing late', async () => {
      const client = await heldClient()
      // A runtime stop and start (a React remount): the old socket's close event
      // arrives after the new socket exists.
      client.hub.dispose()
      client.hub.connect()
      await settle()
      expect(client.hub.connectionHealth().status).not.toBe('down')
      expect(client.hub.topicState(c.kind, c.id)?.status).toBe('value')
      await vi.advanceTimersByTimeAsync(2_000)
      // One connection: no orphaned socket on the server.
      expect([...world.clients.values()]).toHaveLength(1)
      await c.produce(world)
      await expectCurrent(world, client, c)
    })

    for (const how of ['throw', 'reject'] as const) {
      it(`12j. a snapshot read that fails (${how}) is answered unknown, and the next value lands`, async () => {
        const client = await world.client()
        world.failSnapshots(1, how)
        holdTopic(client, c.kind, c.id)
        await settle()
        // Answered, not left waiting: an honest unknown with a position.
        expect(client.frames('topicSnapshot', key)).toHaveLength(1)
        expect(client.hub.topicState(c.kind, c.id)?.status).not.toBe('pending')
        await vi.advanceTimersByTimeAsync(decl.minIntervalMs)
        await c.produce(world)
        await expectCurrent(world, client, c)
      })
    }

    // A kind visible to its own account reads nothing on subscribe: no read to fail.
    const readsVisibility = decl.visibility !== 'account.self'

    it.skipIf(!readsVisibility)(
      '12k. a visibility read that fails is answered transient, and the next heartbeat asks again',
      async () => {
        const client = await world.client()
        world.failVisibility(1)
        holdTopic(client, c.kind, c.id)
        await settle()
        // Answered, not dropped, and never admitted without a decision.
        expect(client.frames('topicClosed', key)).toEqual([
          { type: 'topicClosed', key, reason: 'transient' },
        ])
        expect(client.frames('topicSnapshot', key)).toHaveLength(0)
        expect(serverHolds(world, c.kind, c.id)).toBe(0)
        await vi.advanceTimersByTimeAsync(3_000)
        await expectCurrent(world, client, c)
      },
    )

    it.skipIf(!readsVisibility)(
      '12l. a visibility read that keeps failing is asked again once per heartbeat, never in a loop',
      async () => {
        const client = await world.client()
        world.failVisibility(Number.POSITIVE_INFINITY)
        holdTopic(client, c.kind, c.id)
        await vi.advanceTimersByTimeAsync(10_000)
        // The first ask, then one per 2.5 s heartbeat: at most five in 10 s.
        const closes = client.frames('topicClosed', key)
        expect(closes.length).toBeGreaterThanOrEqual(3)
        expect(closes.length).toBeLessThanOrEqual(5)
        world.failVisibility(0)
        await vi.advanceTimersByTimeAsync(3_000)
        await expectCurrent(world, client, c)
      },
    )

    it('12m. a slow link (6-8 s round trips) is never declared down, and nothing is asked again', async () => {
      const client = await world.client(USER, { rttMs: (n) => 6_000 + (n % 3) * 1_000 })
      const statuses: string[] = []
      client.hub.on('connectionHealth', (health) => statuses.push(health.status))
      holdTopic(client, c.kind, c.id)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(statuses).not.toContain('down')
      expect(client.hub.connected).toBe(true)
      // One socket, one ask, one answer.
      expect(client.frames('topicSnapshot', key)).toHaveLength(1)
      await c.produce(world)
      await expectCurrent(world, client, c)
    })

    it('12n. on a slow link a real stall is still declared down within a bound, and ok returns after it', async () => {
      const client = await world.client(USER, { rttMs: () => 7_000 })
      holdTopic(client, c.kind, c.id)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(client.hub.connectionHealth().status).not.toBe('down')
      const statuses: { status: string; at: number }[] = []
      client.hub.on('connectionHealth', (health) =>
        statuses.push({ status: health.status, at: Date.now() }),
      )
      const stalledAt = Date.now()
      client.silence(true)
      await vi.advanceTimersByTimeAsync(30_000)
      const down = statuses.find((entry) => entry.status === 'down')
      expect(down).toBeDefined()
      // The heartbeat's 10 s of silence, after the next ping: well inside 25 s.
      expect((down?.at ?? Number.POSITIVE_INFINITY) - stalledAt).toBeLessThanOrEqual(25_000)
      client.silence(false)
      await vi.advanceTimersByTimeAsync(20_000)
      // The ok moment ConnectionService drains its outbox on comes after the loss.
      const okAfter = statuses.findIndex(
        (entry, index) => index > statuses.indexOf(down!) && entry.status === 'ok',
      )
      expect(okAfter).toBeGreaterThan(-1)
      await c.produce(world)
      await expectCurrent(world, client, c)
    })
  })
}

/** Kinds with a conformance run. The protocol totality test reads its mirror. */
export const CONFORMANCE_KINDS = new Set<TopicKind>()

export function registerConformance(kind: TopicKind): void {
  CONFORMANCE_KINDS.add(kind)
}

/** Refs a world's registry holds, for the "no second map" style checks. */
export const heldTopicKeys = (world: TopicWorld): string[] =>
  world.subscriptions.keys().filter((key) => topicRefFromRoutingKey(key) !== undefined)

export { OTHER_MACHINE as HIDDEN_MACHINE, OTHER_USER as STRANGER }
