/**
 * THE FEED SOCKET (POD-7768): the client app's second connection, to `/feed`.
 *
 * It carries saved data and nothing else. The request socket (`SocketHub`,
 * `/client`) keeps terminals, presence, topics, drafts and views; this one
 * presents the replica's position in `hello`, hears `welcome`'s kind tokens,
 * and hands the four feed frames to the replica's sink in arrival order. It
 * knows nothing of terminals, topics or presence, and nothing of what a feed
 * position is: the sink names and fills its `hello` fields, and this class
 * spreads them unread (`boundary.test.ts`).
 *
 * The connection service builds one per signed-in person, next to the hub, and
 * the hub passes on its lifecycle commands (connect, wake, suspend, retarget,
 * dispose), so the two sockets come and go together. Liveness, backoff and the
 * close causes follow the hub's rules (`socket-common.ts`).
 */
import { createLogger } from '@podium/logger'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  encode,
  MIN_CLIENT_WIRE_VERSION,
  parseServerMessageLenient,
  type ServerMessageLenient,
  type SyncKindTokens,
} from '@podium/protocol'
import {
  WORKSPACE_CONNECTION_LIMIT_RETRY_MS,
  WORKSPACE_RATE_LIMITED_RETRY_MS,
  WORKSPACE_SUSPENDED_RETRY_MS,
  type WorkspaceClose,
  workspaceCloseOf,
} from '../live-connection/workspace-close'
import { clientRecoveryId } from '../logging/recovery'
import type { FeedHelloFields } from './feed-hello'
import { createFeedTaskScheduler, type FeedTaskScheduler } from './feed-scheduler'
import {
  clientLogOrigin,
  closeEventCause,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  helloViewport,
  interactionNow,
  nextReconnectBase,
  RECONNECT_MIN_MS,
  reconnectDelayMs,
  type SocketCloseCause,
  type WebSocketLike,
} from './socket-common'

const log = createLogger('client-core:feed-socket').child({ clientRecoveryId })

/** The frames the feed carries. Narrowed off the parsed union rather than
 *  restated, so a new member of the family is a compile error here — and off the
 *  LENIENT union since POD-1610, because the rows that reach a sink may include
 *  kinds this build has no arm for (ignored downstream) and must no longer cost
 *  the whole frame. */
export type FeedServerFrame = Extract<
  ServerMessageLenient,
  { type: 'feedDelta' | 'feedRescope' | 'feedResyncRequired' | 'feedResume' }
>

/** Main-thread budgets for the safe, pre-worker feed boundary. */
export const FEED_TASK_BUDGET_MS = 16.7
export const FEED_INTERACTABILITY_BUDGET_MS = 50

/** Beyond this live-delta backlog, ask the kernel for one HTTP snapshot.
 * The existing socket stays connected and can resume live framing after install. */
export const FEED_DELTA_RESYNC_QUEUE_DEPTH = 256

export interface FeedTaskTiming {
  kind: FeedServerFrame['type']
  durationMs: number
  /** Feed frames still waiting after this task was dequeued. */
  queuedFrames: number
  yielded: true
  overTaskBudget: boolean
  overInteractabilityBudget: boolean
}

export interface FeedBudgetSnapshot {
  tasks: number
  yieldedTasks: number
  maxTaskMs: number
  overTaskBudget: number
  overInteractabilityBudget: number
  maxQueueDepth: number
  /** Times the delta backlog crossed {@link FEED_DELTA_RESYNC_QUEUE_DEPTH} and
   *  the queue was traded for a snapshot resync. Non-zero means the client fell
   *  terminally behind and recovered — worth knowing, never silent. */
  backlogResyncs: number
}

/**
 * Scheduling hint only — `parseServerMessageLenient` remains authoritative.
 * The canonical encoder writes `type` first, which lets this avoid JSON.parse
 * before yielding the expensive feed path. A malformed or hand-written frame
 * simply falls through to the synchronous parser.
 */
function feedFrameTypeHint(raw: string): FeedServerFrame['type'] | null {
  const match =
    /^\s*\{\s*"type"\s*:\s*"(feedDelta|feedRescope|feedResyncRequired|feedResume)"/.exec(raw)
  return (match?.[1] as FeedServerFrame['type'] | undefined) ?? null
}

/**
 * Where feed frames go. Implemented by the kernel Replica's client-side consumer
 * (`@podium/client-core/replica/feed`); the transport knows nothing about
 * replicas, feed positions or storage.
 *
 * The two lifecycle calls are here rather than left to the embedder because the
 * transport is the only thing that knows when the socket is up: the kernel
 * Replica's `stale` posture — "visible, never blank" — is entered on
 * {@link disconnected} and resumed by the replica on {@link connected}; an embedder
 * polling the socket would enter it late, at a different moment than frames stop.
 */
export interface FeedSinkPort {
  /**
   * The sink's own `hello` fields, or null when it holds no resumable position
   * (POD-2061). Read ONCE per connection, immediately before `hello` is sent.
   *
   * AN OPAQUE FRAGMENT, AND THAT IS THE LAYERING. The transport must not learn
   * what a feed position is — `boundary.test.ts` asserts that as a source
   * property, and it is the same rule the two lifecycle calls below already
   * obey. So the sink names the wire field and fills it; the socket only spreads
   * what it gets.
   */
  readonly syncHttp?: boolean
  kindTokens(tokens: SyncKindTokens): void
  requestRebootstrap?(reason?: string): void
  helloFields(): FeedHelloFields | null
  /**
   * The socket is open and `hello` has advertised the wire version.
   *
   * `worldPromised` is what this connection's `hello` bought: true when no
   * position was presented, which is the pre-POD-2061 contract — the server
   * serves every such connection one initial world, and a walk may wait for it.
   * False when a position WAS presented: the server may answer with a resume
   * grant instead, so nothing here may promise a world that is not coming.
   */
  connected(worldPromised: boolean): void
  /** The socket ended. The replica holds its last-known slice, marked stale. */
  disconnected(): void
  /** One frame, in arrival order. Order IS the correctness property (ADR 2 D9). */
  frame(frame: FeedServerFrame): void
  /**
   * The sink calls `listener` each time a frame it applied says this
   * principal's access moved (POD-6947). The connection service hands that to
   * the request socket, whose live topics ask the server again for every key it
   * was refused. A sink without it leaves those keys to the next socket.
   */
  onAccessMoved?(listener: () => void): void
}

/**
 * The feed socket's own state, for the visible connection state: `up` from its
 * `welcome` until its socket ends. `since` marks the last change; `everUp`
 * tells a first connection (still connecting) from a loss.
 */
export interface FeedSocketHealth {
  readonly status: 'up' | 'down'
  readonly since: number
  readonly everUp: boolean
  readonly reason?: WorkspaceClose
}

/** What one unreadable frame cost: a quarantined row or a refused frame. */
export interface FeedSkewDrop {
  quarantined?: number
  refusedFrames?: number
  error?: unknown
}

export interface FeedSocketOptions {
  /** The `/feed` endpoint, derived from the request socket's (`feedSocketUrl`). */
  url: string
  sink: FeedSinkPort
  makeSocket?: (url: string) => WebSocketLike
  /**
   * Schedule one feed envelope. Production uses a macrotask so the browser can
   * service input and paint between bootstrap chunks; tests may inject a
   * deterministic scheduler.
   *
   * The default is NOT a timer — see {@link createFeedTaskScheduler}. A hidden
   * tab clamps `setTimeout` to ≥1 s, which used to throttle this whole queue to
   * one frame per second (POD-2058 F6).
   */
  scheduleFeedTask?: (task: () => void) => void
  /** Liveness ping cadence; the request socket's value (native: 10 s). */
  heartbeatIntervalMs?: number
  /** Every lost link and every welcome, as the request socket reports its own. */
  onLink?: (state: 'lost' | 'welcomed', cause?: SocketCloseCause) => void
  /** A frame, or a row in one, this build could not read. */
  onSkew?: (drop: FeedSkewDrop) => void
  /** {@link FeedSocket.health} moved. */
  onHealth?: (health: FeedSocketHealth) => void
  /** One yielded feed task, for long-task and interactability budget telemetry. */
  onFeedTask?: (timing: FeedTaskTiming) => void
  /** The random source of the redial delay after a 1012 close (tests inject one). */
  random?: () => number
  /**
   * The request socket asks the live directory (POD-9105): while `url` names the workspace by a
   * slug, this socket waits for {@link FeedSocket.workspaceResolved} before its first dial, since
   * the Sync process takes the id only.
   */
  awaitWorkspaceId?: boolean
}

/**
 * The `/feed` endpoint for a request socket's `/client` endpoint: the same
 * scheme, authority and query (the member fence included), path `/feed` in
 * place of `/client` (under the same prefix, behind a proxy that adds one). A
 * URL with no `/client` path (a harness's placeholder) gets `/feed` appended,
 * never its own path, so the two sockets cannot dial the same endpoint.
 * Derived rather than configured: every client app's config names one socket
 * endpoint, and the two must never point at different servers.
 */
export function feedSocketUrl(clientUrl: string): string {
  const url = new URL(clientUrl)
  url.pathname = /\/client$/.test(url.pathname)
    ? url.pathname.replace(/\/client$/, '/feed')
    : `${url.pathname.replace(/\/$/, '')}/feed`
  return url.toString()
}

export class FeedSocket {
  private readonly opts: FeedSocketOptions
  private serverUrl: string
  private readonly makeSocket: (url: string) => WebSocketLike
  private readonly scheduleFeedTask: (task: () => void) => void
  /** Only set when this socket built its own scheduler — an injected one belongs
   *  to the caller and is not this class's to tear down. */
  private ownFeedScheduler: FeedTaskScheduler | undefined
  private readonly feedIngressQueue: Array<{
    raw: string
    socket: WebSocketLike
    kind: FeedServerFrame['type']
  }> = []
  private feedIngressScheduled = false
  private feedIngressGeneration = 0
  /** Running count of `feedDelta` entries in `feedIngressQueue` — the number the
   *  resync bound compares, kept as a counter because computing it would scan the
   *  queue on every enqueue. */
  private feedDeltaQueueDepth = 0
  private readonly feedBudgetStats: FeedBudgetSnapshot = {
    tasks: 0,
    yieldedTasks: 0,
    maxTaskMs: 0,
    overTaskBudget: 0,
    overInteractabilityBudget: 0,
    maxQueueDepth: 0,
    backlogResyncs: 0,
  }
  private socket: WebSocketLike | undefined
  private welcomedFlag = false
  private healthValue: FeedSocketHealth = { status: 'down', since: Date.now(), everUp: false }
  /** This socket ended on purpose: do not reconnect it (see the hub's twin). */
  private intentionalClose = false
  /** No dial until the workspace's id is known (see {@link FeedSocketOptions.awaitWorkspaceId}). */
  private awaitingWorkspaceId: boolean
  /** Disposed, as opposed to suspended: only a suspend is undone by {@link connectNow}. */
  private disposed = false
  private everConnected = false
  private reconnectDelay = RECONNECT_MIN_MS
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private pendingRetryMs = RECONNECT_MIN_MS
  private workspaceClose: WorkspaceClose | undefined
  private retryNotBefore = 0
  /** Whether the CURRENT socket has delivered anything: what licenses the backoff reset. */
  private sawTraffic = false
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private heartbeatDeadline: ReturnType<typeof setTimeout> | undefined

  constructor(opts: FeedSocketOptions) {
    this.opts = opts
    this.serverUrl = opts.url
    const selected = new URL(opts.url).searchParams.get('workspace')
    this.awaitingWorkspaceId =
      opts.awaitWorkspaceId === true && selected !== null && !selected.startsWith('ws_')
    this.makeSocket = opts.makeSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike)
    if (opts.scheduleFeedTask !== undefined) {
      this.ownFeedScheduler = undefined
      this.scheduleFeedTask = opts.scheduleFeedTask
    } else {
      // Runtime dispose is reversible: React StrictMode starts the SAME runtime
      // again after its probe cleanup. Resolve the owned scheduler at every
      // enqueue so dispose can release its MessageChannel and the replacement
      // socket can lazily receive a fresh one.
      this.scheduleFeedTask = (task) => {
        this.ownFeedScheduler ??= createFeedTaskScheduler()
        this.ownFeedScheduler.schedule(task)
      }
    }
  }

  /** The socket URL this dials now. */
  get url(): string {
    return this.serverUrl
  }

  /** Welcomed on the current socket. */
  get connected(): boolean {
    return this.welcomedFlag
  }

  health(): FeedSocketHealth {
    return this.healthValue
  }

  /** Running feed-task budget counters for diagnostics and acceptance probes. */
  feedBudget(): FeedBudgetSnapshot {
    return { ...this.feedBudgetStats }
  }

  /** Dial another origin from now on: the path and query stay, scheme and host move. */
  retarget(origin: string): void {
    const target = new URL(origin)
    const endpoint = new URL(this.serverUrl)
    endpoint.protocol = target.protocol === 'https:' || target.protocol === 'wss:' ? 'wss:' : 'ws:'
    endpoint.host = target.host
    endpoint.hash = ''
    if (endpoint.toString() === this.serverUrl) return
    this.serverUrl = endpoint.toString()
    if (this.socket !== undefined) {
      this.intentionalClose = true
      this.forceClose({ cause: 'server-relocation' })
    }
    this.connectNow()
  }

  /**
   * Name the workspace by its id on every dial from now on (POD-9105, design section 8): the
   * Sync process takes the id only. A socket that works stays; one that is down dials now.
   */
  workspaceResolved(workspaceId: string): void {
    const endpoint = new URL(this.serverUrl)
    const selected = endpoint.searchParams.get('workspace')
    if (selected === null || selected === workspaceId) return
    endpoint.searchParams.set('workspace', workspaceId)
    this.serverUrl = endpoint.toString()
    this.awaitingWorkspaceId = false
    if (this.socket === undefined && !this.intentionalClose) this.connectNow()
  }

  connect(): void {
    if (this.socket !== undefined) return
    if (this.workspaceClose === 'deleted') return
    if (this.awaitingWorkspaceId) return
    if (Date.now() < this.retryNotBefore) {
      this.scheduleReconnect()
      return
    }
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    let socket: WebSocketLike
    try {
      // The cap is asked before the upgrade as well as in `hello`: a 426 cannot
      // be answered once the socket has been accepted.
      const feedUrl = new URL(this.serverUrl)
      feedUrl.searchParams.append('cap', CAP_SYNC_HTTP_V1)
      socket = this.makeSocket(feedUrl.href)
    } catch (err) {
      log.warn('feed socket could not be opened', { err, everConnected: this.everConnected })
      this.opts.sink.disconnected()
      this.opts.onLink?.('lost')
      this.scheduleReconnect()
      return
    }
    const dialledAt = Date.now()
    this.intentionalClose = false
    this.sawTraffic = false
    this.disposed = false
    this.socket = socket
    socket.onopen = () => {
      if (this.socket !== socket) return
      log.info('feed socket connected', {
        reconnect: this.everConnected,
        openMs: Date.now() - dialledAt,
      })
      this.everConnected = true
      this.startHeartbeat()
      // WHAT THIS CONNECTION ASKS FOR, decided before `hello` is built and used
      // twice below: once as the fields it carries, once as what the sink is told
      // it bought. Read the opaque fields once for a consistent hello.
      const helloFields = this.opts.sink.helloFields()
      this.sendRaw({
        type: 'hello',
        clientId: '',
        viewport: helloViewport(),
        caps: [CAP_SYNC_HTTP_V1],
        wireVersion: CLIENT_WIRE_VERSION,
        wireVersionMin: MIN_CLIENT_WIRE_VERSION,
        // WHERE THIS REPLICA STANDS (POD-2061), filled by the sink and spread
        // unread — see `FeedSinkPort.helloFields`.
        ...(helloFields ?? {}),
        ...(clientLogOrigin() ?? {}),
      })
      // A world is promised iff this connection presented nothing to resume from.
      this.opts.sink.connected(!this.opts.sink.syncHttp && helloFields === null)
    }
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return
      this.markAlive()
      if (typeof ev.data !== 'string') {
        log.warn('feed socket received a binary frame; ignored')
        return
      }
      const raw = ev.data
      const kind = feedFrameTypeHint(raw)
      if (kind !== null) {
        this.enqueueFeedFrame(raw, socket, kind)
        return
      }
      this.route(raw)
    }
    socket.onerror = () => {
      // The close that follows is what reconnects; a browser says nothing more here.
    }
    socket.onclose = (ev) => {
      if (this.socket !== socket) return
      this.onSocketClosed(closeEventCause(ev))
    }
  }

  /** Skip the remaining backoff and dial now (the network or the screen came back). */
  connectNow(): void {
    if (this.socket !== undefined || this.disposed) return
    if (this.workspaceClose === 'deleted') return
    if (Date.now() < this.retryNotBefore) {
      this.scheduleReconnect()
      return
    }
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.reconnectDelay = RECONNECT_MIN_MS
    this.connect()
  }

  /** Tear a possibly dead socket down and dial again at once (a page shown again). */
  wake(): void {
    if (this.socket !== undefined) this.forceClose({ cause: 'wake' })
    this.connect()
  }

  /** The app left the foreground: close on purpose until {@link connectNow}. */
  suspend(): void {
    this.intentionalClose = true
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.forceClose({ cause: 'suspend' })
  }

  dispose(): void {
    this.intentionalClose = true
    this.disposed = true
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.stopHeartbeat()
    const socket = this.socket
    this.socket = undefined
    socket?.close()
    this.clearFeedIngress()
    // The MessageChannel this socket owns (POD-2058) closes with it. Not inside
    // `clearFeedIngress`: the backlog resync clears the queue and keeps draining.
    this.ownFeedScheduler?.dispose()
    this.ownFeedScheduler = undefined
    if (socket !== undefined) this.opts.sink.disconnected()
    this.setWelcomed(false)
  }

  private onSocketClosed(cause: SocketCloseCause): void {
    this.stopHeartbeat()
    this.socket = undefined
    // Frames from a closed socket cannot be installed after a replacement
    // socket starts a new feed identity/stream.
    this.clearFeedIngress()
    // D7 stale-visible: told here, at the instant the frames stop.
    this.opts.sink.disconnected()
    if (!this.intentionalClose) {
      this.workspaceClose = workspaceCloseOf(cause)
      if (this.workspaceClose === 'suspended')
        this.retryNotBefore = Date.now() + WORKSPACE_SUSPENDED_RETRY_MS
      if (this.workspaceClose === 'connection-limit')
        this.retryNotBefore = Date.now() + WORKSPACE_CONNECTION_LIMIT_RETRY_MS
      if (this.workspaceClose === 'rate-limited')
        this.retryNotBefore = Date.now() + WORKSPACE_RATE_LIMITED_RETRY_MS
      if (this.workspaceClose === 'redial-now') this.reconnectDelay = RECONNECT_MIN_MS
    }
    this.setWelcomed(false)
    if (this.intentionalClose) return
    if (cause.cause !== 'wake' && cause.cause !== 'server-relocation') {
      this.opts.onLink?.('lost', cause)
    }
    if (this.workspaceClose === 'deleted') return
    const retryInMs = this.scheduleReconnect(cause)
    if (this.workspaceClose === 'redial-now')
      log.info('workspace moved — reconnecting feed', { retryInMs, ...cause })
    else log.warn('feed socket closed — reconnecting', { retryInMs, ...cause })
  }

  private scheduleReconnect(cause?: SocketCloseCause): number {
    if (this.reconnectTimer !== undefined) return this.pendingRetryMs
    const jittered = reconnectDelayMs(
      this.reconnectDelay,
      this.retryNotBefore,
      cause,
      this.opts.random,
    )
    this.pendingRetryMs = jittered
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      log.debug('feed socket reconnecting', { afterMs: jittered })
      this.connect()
    }, jittered)
    this.reconnectDelay = nextReconnectBase(this.reconnectDelay)
    return jittered
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.sendPing()
    this.heartbeatTimer = setInterval(
      () => this.sendPing(),
      this.opts.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
    )
  }

  private sendPing(): void {
    this.sendRaw({ type: 'ping' })
    if (this.heartbeatDeadline !== undefined) return
    this.heartbeatDeadline = setTimeout(() => {
      this.heartbeatDeadline = undefined
      this.forceClose({ cause: 'heartbeat-timeout', silentForMs: HEARTBEAT_TIMEOUT_MS })
    }, HEARTBEAT_TIMEOUT_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    if (this.heartbeatDeadline !== undefined) clearTimeout(this.heartbeatDeadline)
    this.heartbeatTimer = undefined
    this.heartbeatDeadline = undefined
  }

  /** Any inbound traffic proves the connection is alive; clear the ping deadline. */
  private markAlive(): void {
    if (!this.sawTraffic) {
      this.sawTraffic = true
      // THE BACKOFF RESETS HERE, not on TCP open: a server that accepts and then
      // drops would otherwise be hammered at the shortest delay forever.
      this.reconnectDelay = RECONNECT_MIN_MS
    }
    if (this.heartbeatDeadline === undefined) return
    clearTimeout(this.heartbeatDeadline)
    this.heartbeatDeadline = undefined
  }

  /** Detach the handlers and run the close path now: a half-open TCP connection
   *  may not deliver a close event for minutes. */
  private forceClose(cause: SocketCloseCause): void {
    const socket = this.socket
    if (socket === undefined) return
    socket.onopen = null
    socket.onmessage = null
    socket.onclose = null
    if (socket.onerror !== undefined) socket.onerror = null
    try {
      socket.close()
    } catch {
      // already dead — exactly the case being cleaned up
    }
    this.onSocketClosed(cause)
  }

  private setWelcomed(welcomed: boolean): void {
    if (welcomed) {
      this.workspaceClose = undefined
      this.retryNotBefore = 0
    }
    if (this.welcomedFlag === welcomed && this.healthValue.reason === this.workspaceClose) return
    this.welcomedFlag = welcomed
    this.healthValue = {
      status: welcomed ? 'up' : 'down',
      since: Date.now(),
      everUp: this.healthValue.everUp || welcomed,
      ...(this.workspaceClose !== undefined ? { reason: this.workspaceClose } : {}),
    }
    this.opts.onHealth?.(this.healthValue)
  }

  private enqueueFeedFrame(
    raw: string,
    socket: WebSocketLike,
    kind: FeedServerFrame['type'],
  ): void {
    this.feedIngressQueue.push({ raw, socket, kind })
    if (kind === 'feedDelta') this.feedDeltaQueueDepth += 1
    this.feedBudgetStats.maxQueueDepth = Math.max(
      this.feedBudgetStats.maxQueueDepth,
      this.feedIngressQueue.length,
    )
    // A backlog past the bound is terminal under replay (see the constant's
    // header): drop it and let an HTTP snapshot replace it with one install.
    if (this.feedDeltaQueueDepth > FEED_DELTA_RESYNC_QUEUE_DEPTH) {
      this.feedBudgetStats.backlogResyncs += 1
      log.warn('feed delta backlog exceeded the replay bound — resyncing from a snapshot', {
        recoveryReason: 'backlog-bound',
        queuedDeltas: this.feedDeltaQueueDepth,
        queuedFrames: this.feedIngressQueue.length,
        bound: FEED_DELTA_RESYNC_QUEUE_DEPTH,
      })
      this.clearFeedIngress()
      this.opts.sink.requestRebootstrap?.('backlog-bound')
      return
    }
    if (this.feedIngressScheduled) return
    this.feedIngressScheduled = true
    const generation = this.feedIngressGeneration
    this.scheduleFeedTask(() => this.drainFeedIngress(generation))
  }

  /** Drop the queued feed frames and invalidate any drain already scheduled. */
  private clearFeedIngress(): void {
    this.feedIngressQueue.length = 0
    this.feedDeltaQueueDepth = 0
    this.feedIngressScheduled = false
    this.feedIngressGeneration += 1
  }

  /**
   * Process exactly one feed envelope per scheduled task. This is the first
   * cooperative boundary: a later worker can take over the same queue without
   * changing the Replica's ordering, quarantine or atomic-install rules.
   */
  private drainFeedIngress(generation: number): void {
    if (generation !== this.feedIngressGeneration) return
    this.feedIngressScheduled = false
    const entry = this.feedIngressQueue.shift()
    if (entry === undefined) return
    if (entry.kind === 'feedDelta') this.feedDeltaQueueDepth -= 1

    if (this.socket === entry.socket) {
      const startedAt = interactionNow()
      try {
        this.route(entry.raw)
      } finally {
        const durationMs = Math.max(0, interactionNow() - startedAt)
        const overTaskBudget = durationMs > FEED_TASK_BUDGET_MS
        const overInteractabilityBudget = durationMs > FEED_INTERACTABILITY_BUDGET_MS
        this.feedBudgetStats.tasks += 1
        this.feedBudgetStats.yieldedTasks += 1
        this.feedBudgetStats.maxTaskMs = Math.max(this.feedBudgetStats.maxTaskMs, durationMs)
        if (overTaskBudget) this.feedBudgetStats.overTaskBudget += 1
        if (overInteractabilityBudget) this.feedBudgetStats.overInteractabilityBudget += 1
        this.opts.onFeedTask?.({
          kind: entry.kind,
          durationMs,
          queuedFrames: this.feedIngressQueue.length,
          yielded: true,
          overTaskBudget,
          overInteractabilityBudget,
        })
      }
    }

    if (this.feedIngressQueue.length > 0 && !this.feedIngressScheduled) {
      this.feedIngressScheduled = true
      this.scheduleFeedTask(() => this.drainFeedIngress(generation))
    }
  }

  /**
   * One frame off the feed. FORWARDED RAW, IN ARRIVAL ORDER, AND NOTHING ELSE
   * HAPPENS HERE: no cursor bookkeeping, no gap detection, no heal — every one
   * of those is the kernel Replica's.
   */
  private route(raw: string): void {
    let msg: ServerMessageLenient | null
    try {
      const result = parseServerMessageLenient(raw)
      msg = result.message
      if (result.dropped > 0) {
        log.warn('quarantined invalid item(s) in a feed frame', {
          dropped: result.dropped,
          type: msg?.type ?? '?',
        })
        this.opts.onSkew?.({ quarantined: result.dropped })
      }
    } catch (err) {
      log.warn('dropped an unparseable feed frame', { err })
      this.opts.onSkew?.({ refusedFrames: 1, error: err })
      return
    }
    if (!msg) return
    switch (msg.type) {
      case 'welcome':
        // The Sync process's welcome always carries them; only `/client`'s has none.
        if (msg.kindTokens !== undefined) this.opts.sink.kindTokens(msg.kindTokens)
        this.setWelcomed(true)
        this.opts.onLink?.('welcomed')
        return
      case 'pong':
        return
      case 'feedDelta':
      case 'feedRescope':
      case 'feedResyncRequired':
      case 'feedResume':
        this.opts.sink.frame(msg)
        return
      default:
        log.debug('ignored a frame the feed does not carry', { type: msg.type })
    }
  }

  private sendRaw(msg: Parameters<typeof encode>[0]): void {
    const socket = this.socket
    if (socket === undefined) return
    try {
      socket.send(encode(msg))
    } catch (err) {
      log.debug('feed socket send failed', { err })
    }
  }
}
