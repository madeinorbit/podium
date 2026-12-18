/**
 * THE CONNECTION SERVICE (POD-6681; detailed design 2.1).
 *
 * One per signed-in user, inside the runtime root. It owns that user's two
 * sockets for their whole session and nothing outside the root reaches them:
 *
 * - it builds the SocketHub (`./hub.ts`, the request socket `/client`), with the
 *   platform's heartbeat cadence, and the feed socket (`/feed`, POD-7768) that
 *   carries saved data into the replica. The hub passes its lifecycle on to the
 *   feed socket, so every reconnect, wake, suspend, retarget and stop below
 *   moves both; the feed socket's lost links reach the hub's `link` event;
 * - it dials once the root starts (a zero-delay timer, so the first paint is
 *   not held up by the dial);
 * - it reconnects at once when the client comes back on screen and when the
 *   browser says the network came back, instead of waiting out the hub's
 *   backoff;
 * - it owns "is this client on screen" (`./visibility.ts`) and hands each
 *   change to the root's other listeners before it reconnects;
 * - it tells the outbox when the connection's health returns, so the queue
 *   drains after a server restart behind a healthy network;
 * - it writes the connection condition (state, ping, clock skew, the server's
 *   build and features) into the LiveStore with the frame. The state is the
 *   worse of the two sockets: a person is online only when both are welcomed,
 *   and a feed socket down for {@link FEED_DOWN_NOTICE_MS} turns it to
 *   `connecting`. Ping and server identity come from the hub. It does not touch
 *   the readings: when the connection is declared lost the hub marks every
 *   held topic unknown and asks it again (POD-6945), and each reading follows
 *   its topic.
 *
 * Moved out of the old store (engine/runtime.ts and engine/wiring.ts) without
 * changing what it does.
 */

import type { ServerFeatureFacts } from '@podium/protocol'
import type { PodiumClientApi } from '../../api'
import type { LiveFrameQueue } from '../../live/frame-queue'
import type { ConnectionCondition, ConnectionState, LiveStore } from '../../live/live-store'
import {
  type FeedLink,
  type FeedSharePort,
  SharedFeedLink,
} from '../../live-connection/shared-feed'
import { hasDomWindow } from '../../platform-globals'
import type { Replica } from '../../replica/kernel/facade'
import type {
  CompanionReports,
  FeedSinkPort,
  FeedSocketHealth,
  SocketHub,
  SocketHubOptions,
} from '../../socket-transport'
import { feedSocketUrl } from '../../socket-transport/feed-socket'
import type { ConnectionHealth } from '../../socket-transport/socket-hub'
import { type CreateHub, createEngineFeedSocket, createEngineHub } from './hub'
import { domVisibility, type VisibilitySource } from './visibility'

export interface ConnectionServiceOptions {
  /** The socket endpoint, already fenced to this user (POD-6292). */
  readonly wsClientUrl: string
  readonly api: PodiumClientApi
  readonly replica: Replica
  readonly live: LiveStore
  /** The root's frame queue: the connection condition goes in with every other reading. */
  readonly frames: LiveFrameQueue
  readonly onFatalError: (message: string) => void
  readonly formatError: (error: unknown, fallback: string) => string
  /** False for a local-only boot: the hub is built but never dialled. */
  readonly networkEnabled: boolean
  /** Where visibility comes from. Default: `document.visibilityState`. */
  readonly visibility?: VisibilitySource
  /** Test seam: replaces SocketHub construction. */
  readonly createHub?: CreateHub
  /** The replica's feed sink (POD-1223), from the platform's replica assembly.
   *  Given, the service opens the feed socket next to the hub (POD-7768). */
  readonly feed?: FeedSinkPort
  /** The platform's cross-tab sharing plug (POD-7889). Given with `feed`, the
   *  tabs of one browser profile elect one leader that alone dials `/feed`. */
  readonly feedShare?: FeedSharePort
  /** Liveness ping cadence. Default: the hub's own (2.5 s). Native passes 10 s. */
  readonly heartbeatIntervalMs?: number
  /** Login carriage supplied by the authenticated platform owner. */
  readonly makeSocket?: SocketHubOptions['makeSocket']
  /** The live directory, asked before every `/client` dial (POD-9105). */
  readonly resolveLive?: SocketHubOptions['resolveLive']
}

/** How long the feed socket may be down, with the hub up, before the state says so.
 *  A Sync process restart or a single dropped socket comes back inside it. */
export const FEED_DOWN_NOTICE_MS = 3_000

/**
 * The connection condition the two sockets' readings describe. The hub's rule
 * first; then the feed socket's: not yet welcomed after the first dial, or down
 * for {@link FEED_DOWN_NOTICE_MS} after a loss, is `connecting` (the
 * reconnecting state), never better than the hub's.
 */
export function connectionStateOf(
  health: ConnectionHealth,
  connected: boolean,
  feed?: FeedSocketHealth,
  now: number = Date.now(),
): ConnectionState {
  if (health.reason === 'connection-limit' || feed?.reason === 'connection-limit') return 'offline'
  if (health.reason === 'server-too-old') return 'offline'
  // A move, or a socket closed for its rate (POD-8459): reconnecting, never an error.
  if (health.reason === 'redial-now' || health.reason === 'rate-limited') return 'connecting'
  if (health.status === 'down') return 'offline'
  // Before the first connection the hub reports `ok` with no socket: the
  // first dial, not a loss (the fatal-error page owns that messaging).
  if (!connected) return 'connecting'
  if (feed?.reason === 'redial-now' || feed?.reason === 'rate-limited') return 'connecting'
  if (feed !== undefined && feed.status === 'down') {
    if (!feed.everUp || now - feed.since >= FEED_DOWN_NOTICE_MS) return 'connecting'
  }
  return health.status === 'degraded' ? 'degraded' : 'online'
}

export class ConnectionService {
  /** The user's request socket. Read only inside the runtime root (and, until POD-6682, the old store). */
  readonly hub: SocketHub
  /** Where this client learns whether it is on screen (POD-2055 WP-C4). */
  readonly visibility: VisibilitySource

  private readonly options: ConnectionServiceOptions
  private readonly visibilityListeners = new Set<() => void>()
  private readonly reconnectListeners = new Set<() => void>()
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  /** Re-reads the condition once a feed-only loss has lasted {@link FEED_DOWN_NOTICE_MS}. */
  private feedNoticeTimer: ReturnType<typeof setTimeout> | null = null
  private feedSocketValue: FeedLink | undefined
  private offs: Array<() => void> = []
  private started = false
  /** Whether the socket and listeners were released since the last start (or construction). */
  private released = false
  private disposed = false

  constructor(options: ConnectionServiceOptions) {
    this.options = options
    this.visibility = options.visibility ?? domVisibility()
    this.hub = createEngineHub({
      wsClientUrl: options.wsClientUrl,
      api: options.api,
      replica: options.replica,
      onFatalError: (m) => options.onFatalError(m),
      createHub: options.createHub,
      makeSocket: options.makeSocket,
      ...(options.resolveLive ? { resolveLive: options.resolveLive } : {}),
      feed: options.feed,
      ...(options.feed !== undefined
        ? { companion: (reports) => this.buildFeedSocket(reports) }
        : {}),
      ...(options.heartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
        : {}),
    })
  }

  /** The user's feed link (POD-7768): its own feed socket, or the tab share
   *  (POD-7889), when the platform gave a feed sink. */
  get feedSocket(): FeedLink | undefined {
    return this.feedSocketValue
  }

  private buildFeedSocket(reports: CompanionReports): FeedLink {
    const { feed, feedShare } = this.options
    if (feed === undefined) throw new Error('a feed socket needs the replica feed sink')
    const socketOver = (sink: FeedSinkPort, onHealth: (health: FeedSocketHealth) => void) =>
      createEngineFeedSocket({
        wsClientUrl: this.options.wsClientUrl,
        feed: sink,
        reports,
        onHealth,
        ...(this.options.makeSocket ? { makeSocket: this.options.makeSocket } : {}),
        // The id comes from the request socket's directory answer (POD-9105).
        ...(this.options.resolveLive ? { awaitWorkspaceId: true } : {}),
        ...(this.options.heartbeatIntervalMs !== undefined
          ? { heartbeatIntervalMs: this.options.heartbeatIntervalMs }
          : {}),
      })
    this.feedSocketValue =
      feedShare === undefined
        ? socketOver(feed, (health) => this.onFeedHealth(health))
        : new SharedFeedLink({
            share: feedShare,
            sink: feed,
            reports,
            onHealth: (health) => this.onFeedHealth(health),
            url: feedSocketUrl(this.options.wsClientUrl),
            createSocket: socketOver,
          })
    return this.feedSocketValue
  }

  private onFeedHealth(health: FeedSocketHealth): void {
    if (this.feedNoticeTimer !== null) clearTimeout(this.feedNoticeTimer)
    this.feedNoticeTimer = null
    if (!this.started || !this.options.networkEnabled) return
    this.queueCondition()
    if (health.status === 'down' && health.everUp) {
      this.feedNoticeTimer = setTimeout(() => {
        this.feedNoticeTimer = null
        if (this.started) this.queueCondition()
      }, FEED_DOWN_NOTICE_MS)
    }
  }

  /**
   * Every visibility change, in the order listeners joined, BEFORE the service
   * reconnects on it: presence and view-state go out first, as they always have.
   */
  onVisibilityChange(listener: () => void): () => void {
    this.visibilityListeners.add(listener)
    return () => this.visibilityListeners.delete(listener)
  }

  /** The connection's health returned to `ok` from `degraded` or `down`. */
  onReconnected(listener: () => void): () => void {
    this.reconnectListeners.add(listener)
    return () => this.reconnectListeners.delete(listener)
  }

  /** Arm every listener and dial. Idempotent; re-arms after {@link stop} (StrictMode). */
  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.released = false
    const { hub } = this
    const { networkEnabled } = this.options
    const offs = this.offs

    // The connection condition follows the hub: its health rule, ping round
    // trip, clock skew and the server identity from each `welcome`. A runtime
    // without network has none, so the condition stays where it was born.
    if (networkEnabled) {
      offs.push(hub.on('connectionHealth', () => this.queueCondition()))
      offs.push(hub.on('serverIdentity', () => this.queueCondition()))
      offs.push(hub.on('clockSkew', () => this.queueCondition()))
      this.queueCondition()
    }

    // Reconnect drains the outbox: the browser 'online' event (the outbox's own
    // trigger) misses a server restart behind a healthy network, but the hub's
    // heartbeat-derived health catches both.
    let prevHealth = hub.connectionHealth().status
    offs.push(
      hub.on('connectionHealth', (h) => {
        if (h.status === 'ok' && prevHealth !== 'ok') {
          for (const listener of [...this.reconnectListeners]) listener()
        }
        prevHealth = h.status
      }),
    )

    // Presence feeds the server's smart router (skip mobile push while visible).
    // The SOURCE is injected (POD-2055 WP-C4): web reads the document, native
    // reads AppState, and only the source knows which transition just happened.
    offs.push(
      this.visibility.subscribe(() => {
        for (const listener of [...this.visibilityListeners]) listener()
        // A client that slept through its heartbeat deadline reconnects the
        // moment it is looked at again, instead of waiting out up to 10s of
        // backoff with the feed and every terminal dark.
        if (networkEnabled && this.visibility.isVisible()) hub.connectNow()
      }),
    )
    // The OS knows the network came back long before the backoff timer does.
    // Feature-detected rather than assumed: React Native defines `window` as the
    // global object, without DOM listeners on it (POD-2055 F4) — where this
    // declines, the platform's own signal is injected instead (mobile: NetInfo).
    if (networkEnabled && hasDomWindow()) {
      const dom = window
      const onOnline = (): void => hub.connectNow()
      dom.addEventListener('online', onOnline)
      offs.push(() => dom.removeEventListener('online', onOnline))
    }

    if (networkEnabled) {
      this.connectTimer = setTimeout(() => {
        this.connectTimer = null
        try {
          hub.connect()
        } catch (e) {
          this.options.onFatalError(this.options.formatError(e, 'WebSocket connection failed'))
        }
      }, 0)
    }
  }

  /** Release every listener, cancel a pending dial and close the socket.
   *  Reversible: {@link start} dials again (React StrictMode's remount). */
  stop(): void {
    if (this.released) return
    this.released = true
    this.started = false
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    if (this.feedNoticeTimer !== null) {
      clearTimeout(this.feedNoticeTimer)
      this.feedNoticeTimer = null
    }
    for (const off of this.offs.splice(0)) {
      try {
        off()
      } catch {
        // teardown is best-effort
      }
    }
    this.hub.dispose()
  }

  /** Sign-out. Nothing this service armed fires afterwards. */
  dispose(): void {
    this.stop()
    if (this.disposed) return
    this.disposed = true
    this.visibilityListeners.clear()
    this.reconnectListeners.clear()
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  private queueCondition(): void {
    const { hub } = this
    const { live } = this.options
    this.options.frames.queue('connection', () => {
      const health = hub.connectionHealth()
      const identity = hub.serverIdentity()
      const skewMs = hub.clockSkewMs()
      const feed = this.feedSocketValue?.health()
      const state = connectionStateOf(health, hub.connected, feed)
      const reason =
        health.reason === 'connection-limit' || feed?.reason === 'connection-limit'
          ? 'connection-limit'
          : (health.reason ?? feed?.reason)
      const previous = live.connection
      // A state the feed socket decided began when the feed socket changed.
      const feedDecided = feed !== undefined && state === 'connecting' && hub.connected
      const next: ConnectionCondition = {
        state,
        ...(reason !== undefined ? { reason } : {}),
        since: state === previous.state ? previous.since : feedDecided ? feed.since : health.since,
        ...(health.rttMs !== null && state !== 'offline' ? { pingMs: health.rttMs } : {}),
        ...(skewMs !== null ? { skewMs } : {}),
        ...(identity?.build !== undefined ? { serverBuild: identity.build } : {}),
        ...(identity?.features !== undefined ? { serverFeatures: identity.features } : {}),
      }
      if (sameConnection(previous, next)) return
      live.setConnection(next)
    })
  }
}

function sameConnection(a: ConnectionCondition, b: ConnectionCondition): boolean {
  return (
    a.state === b.state &&
    a.reason === b.reason &&
    a.since === b.since &&
    a.pingMs === b.pingMs &&
    a.skewMs === b.skewMs &&
    a.serverBuild === b.serverBuild &&
    sameFacts(a.serverFeatures, b.serverFeatures)
  )
}

/** The same facts: every welcome carries a fresh object, usually equal by value. */
function sameFacts(a: ServerFeatureFacts | undefined, b: ServerFeatureFacts | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return JSON.stringify(a) === JSON.stringify(b)
}
