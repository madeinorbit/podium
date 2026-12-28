import { createLogger } from '@podium/logger'
import type {
  Geometry,
  IssueDepProjection,
  LayoutWire,
  MessageRecordWire,
  RepoProjection,
  SessionId,
  SlimIssueProjection,
} from '@podium/model'
import {
  type ActivityFeedClientMessage,
  CAP_SYNC_HTTP_V1,
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CAP_TOPICS_V1,
  CLIENT_WIRE_VERSION,
  ClientOutputBinaryMetadata,
  type ClientPtyInputMetadata,
  createDispatcher,
  decodeBinaryEnvelope,
  encode,
  encodeBinaryEnvelope,
  isTopicKind,
  MIN_CLIENT_WIRE_VERSION,
  type PendingInteractionWire,
  type PresenceIdentity,
  type PresencePayload,
  type PresenceRoomClientMessage,
  type PresenceRoomServerMessage as PresenceRoomServerFrame,
  type PtyOutputBinaryMetadata,
  parseServerMessageLenient,
  parseTopicKey,
  parseTopicPayload,
  presencePayloadWithinBudget,
  type RoomRef,
  type ServerFeatureFacts,
  type ServerMessage,
  type ServerMessageLenient,
  type SessionOpenUrlMessage,
  type SessionOpenUrlResultMessage,
  SIGN_IN_ENDED_CLOSE,
  type TerminalInputReceipt,
  type TopicClientMessage,
  type TopicKind,
  type TopicPayload,
  type TopicServerMessage,
  type TurnPreviewMessage,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_SUSPENDED_CLOSE,
} from '@podium/protocol'
import {
  LIVE_SPREAD_MAX_MS,
  type LiveAsk,
  LiveDialPolicy,
  type LiveResolution,
  liveDialUrl,
} from '@podium/runtime/workspace-target'
import {
  SERVER_TOO_OLD_RETRY_MS,
  WORKSPACE_CONNECTION_LIMIT_RETRY_MS,
  WORKSPACE_RATE_LIMITED_RETRY_MS,
  WORKSPACE_SUSPENDED_RETRY_MS,
  type WorkspaceClose,
  workspaceCloseOf,
} from '../live-connection/workspace-close'
import { applyServerLogLevel } from '../logging/level-command'
import { clientRecoveryId } from '../logging/recovery'
import type { TranscriptFollow, TranscriptFollowEvent } from '../transcript/contracts'
import { type ActivityFeedListener, ActivityFeedSubscription } from './activity-feed-subscription'
import { type EchoLatencyStats, EchoLatencyTracker } from './echo-latency'
import type { FeedServerFrame, FeedSkewDrop } from './feed-socket'
import {
  clientLogOrigin,
  closeEventCause,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  helloViewport,
  interactionNow,
  RECONNECT_MIN_MS,
  ReconnectBackoff,
  reconnectDelayMs,
  type SocketCloseCause,
  type WebSocketLike,
} from './socket-common'
import {
  type ClientSubscription,
  ClientSubscriptionRegistry,
  type TopicEntry,
  type TopicListener,
  type TopicState,
} from './subscriptions'
import { TerminalInputQueue } from './terminal-input-queue'

const log = createLogger('client-core:socket-hub').child({ clientRecoveryId })

export type { SocketCloseCause, WebSocketLike } from './socket-common'

export type TerminalOutcome = 'unauthorized' | 'unreachable' | 'unsupported'

export interface ConnectionState {
  connected: boolean
  clientId: string
  controllerId: string | null
  controllerIdentity: PresenceIdentity | null
  outcome: TerminalOutcome | null
  sessionId: SessionId
  role: 'controller' | 'spectator'
  /**
   * THE SERVER'S GRID, or `undefined` until this connection has been told one
   * (POD-3239 B2/B8).
   *
   * It used to be born at the hub's `hello` viewport — a hardcoded 80x24 that
   * had nothing to do with any session — and that birth value was emitted
   * synchronously by `requestControl` and by `welcome`, which is how a mounted
   * terminal got moved to 80x24 before the attach had said anything. There is no
   * honest number to put here before `attached`, so there is no number.
   */
  cols: number | undefined
  rows: number | undefined
  epoch: number
  /**
   * Has the PTY behind this session produced ANY output since it was spawned?
   * True as soon as a frame lands here, or when the attach reports the server's
   * durable output counter as non-zero. False therefore means one specific
   * thing: we are attached to a child that has printed NOTHING yet — which a
   * blank screen alone cannot say, because a lost replay window looks identical
   * [POD-385]. True before the first attach, and against a server too old to
   * report it, so nothing ever claims a session is silent on a guess.
   */
  outputSeen: boolean
}

/** What a viewer states about its box — the payload of
 *  {@link SessionConnection.sendViewportRequest}. Plain JSON, so it can also
 *  cross the mobile app's webview bridge unchanged. */
export interface ViewportStatement {
  geometry: Geometry
  visible: boolean
  mode: 'native' | 'chat'
  claimControl: boolean
}

export interface SessionCallbacks {
  onFrame?: (bytes: Uint8Array) => void
  onState?: (state: ConnectionState) => void
  /**
   * Compatibility with older servers: `attached.resumed: false` (or omitted)
   * clears before their output arrives. Host pictures reset through their own bytes.
   */
  onReset?: () => void
  /**
   * The server confirmed the attach (the PTY is bound and ready for input). Fires
   * on every `attached` message — independent of whether any output follows, so a
   * session sitting idle at a prompt is still recognised as ready. Use this rather
   * than the first output frame to clear a "Starting…" state, or an idle/blocked
   * child with an empty replay buffer would hang it forever.
   */
  onAttached?: () => void
  onOutcome?: (outcome: TerminalOutcome) => void
}

export interface SocketHubOptions {
  url: string
  makeSocket?: (url: string) => WebSocketLike
  /**
   * THE LIVE DIRECTORY (POD-9105, design section 6). When set, the hub asks it before EVERY
   * dial where the workspace is live, and dials the answer's base with its connect token; `url`
   * stays the public endpoint it asks about. It keeps no base or token past one dial. The
   * function carries this client app's own sign-in (cookie or bearer). Absent: the hub dials
   * `url` itself, as test doubles and the stubbed layout harness do.
   */
  resolveLive?: (ask: LiveAsk) => Promise<LiveResolution>
  /** The random source for the redial delay after a 1012 close. */
  random?: () => number
  onError?: (message: string, event?: unknown) => void
  /**
   * Hold the durable feed key in the subscription registry (its mode flag). Saved
   * data itself arrives on the feed socket (POD-7768), never on this one.
   */
  feedSubscription?: boolean
  /**
   * Subscribe to "this principal's access moved" (POD-6947), which the replica's
   * sink learns from the feed: the hub's live topics then ask the server again
   * for every key it was refused.
   */
  onAccessMoved?: (listener: () => void) => void
  /**
   * THE SECOND SOCKET (POD-7768). Built by the connection service with the
   * hub's report seam; the hub passes on its lifecycle commands, so the two come
   * and go together, and folds the companion's lost links and unreadable frames
   * into its own `link` and `wireSkew`. It never learns what the companion carries.
   */
  companion?: (reports: CompanionReports) => CompanionSocket
  /**
   * Liveness ping cadence. Default {@link HEARTBEAT_INTERVAL_MS} (2.5 s) — the
   * web value, which is deliberately fast because each ping doubles as this
   * client's latency probe.
   *
   * Mobile native passes 10 s (POD-2055 WP-C5). Its foreground is the only time
   * the hub runs at all now (see {@link SocketHub.suspend}), and on a phone the
   * pings are radio wake-ups; the cost of the slower cadence is a half-open
   * connection detected in ≤20 s rather than ≤12.5 s, which is the right trade
   * where the alternative is spending battery to notice a socket the OS is
   * about to kill anyway.
   */
  heartbeatIntervalMs?: number
}

/** The commands a companion socket follows: the hub's own lifecycle. */
export interface CompanionSocket {
  connect(): void
  connectNow(): void
  wake(): void
  suspend(): void
  retarget(origin: string): void
  /**
   * The live directory named the workspace by id (POD-9105): `/feed` sends the id from now on,
   * never a slug.
   */
  workspaceResolved?(workspaceId: string): void
  dispose(): void
}

/** What a companion socket tells the hub. */
export interface CompanionReports {
  /** A lost link or a welcome, reported on `link` with the source `feed`. */
  link(state: 'lost' | 'welcomed', cause?: SocketCloseCause): void
  /** A frame, or a row in one, it could not read: folded into `wireSkew`. */
  skew(drop: FeedSkewDrop): void
}

type InputIntent = {
  type: 'input'
  sessionId: SessionId
  data: string
  input?: TerminalInputReceipt
}
type InputWire = (InputIntent & { input: TerminalInputReceipt }) | Uint8Array

const utf8Encoder = new TextEncoder()
function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

function fromBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64)
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return `${fallback}: ${error.message}`
  return fallback
}

const PRESENCE_OUTBOUND_BUDGET_BYTES = 64 * 1024

// Liveness + recovery tuning. The heartbeat catches connections that died without a
// close event (laptop sleep leaves a half-open TCP; some proxies drop idle sockets
// silently), doubles as proxy-keepalive traffic, and — at this cadence — works as a
// latency probe: each ping's round-trip feeds the connection-health indicator, so
// the interval is seconds, not tens of seconds. Reconnect backoff is capped low:
// the common cause here is a backend redeploy that is back within seconds.

// Health thresholds. Degraded = the UI shows a yellow dot (typing will feel laggy);
// down = red (input is not reaching the agent). RTT alone never maps to "down" —
// red is reserved for pings that aren't answered at all or a dropped socket.
const DEGRADED_RTT_MS = 400
const PING_DEGRADED_AFTER_MS = 1_500
const PING_DOWN_AFTER_MS = 5_000
// A SLOW LINK IS NOT A DEAD ONE (POD-6947). An unanswered ping is declared lost
// after three of the link's own recent round trips (their median), never
// sooner than 5 s and never later than 30 s: a link that keeps answering is
// never declared down, and a fast link keeps today's 5 s. The opening
// handshake costs at least one round trip and seeds the measurement, so a link
// that is slow from its first ping is not declared down by it either.
const PING_DOWN_RTT_FACTOR = 3
const PING_DOWN_MAX_MS = 30_000
const RTT_SAMPLES = 5
// Unanswered pings older than the force-close window can't accumulate meaningfully;
// the cap just bounds the queue if pongs stop while other traffic keeps us alive.
const PING_QUEUE_CAP = 8
// Keystrokes typed while the socket is down are queued and flushed (in order) on
// reconnect, so a blip doesn't silently swallow input. Capped so a long outage
// can't replay an unbounded burst of stale typing into the agent on return.
const INPUT_QUEUE_CAP = 1_000

/** The four frame types the feed socket carries (POD-7768). */
type SavedDataType = FeedServerFrame['type']
const SAVED_DATA_TYPES: ReadonlySet<string> = new Set<SavedDataType>([
  'feedDelta',
  'feedRescope',
  'feedResyncRequired',
  'feedResume',
])
/** What this socket dispatches: every server frame but the saved-data ones. */
type RequestSocketMessage = Exclude<ServerMessageLenient, { type: SavedDataType }>
function isSavedDataFrame(
  msg: ServerMessageLenient,
): msg is Extract<ServerMessageLenient, { type: SavedDataType }> {
  return SAVED_DATA_TYPES.has(msg.type)
}
/** The same four, by their leading `type`, to drop them before parsing. */
const SAVED_DATA_FRAME =
  /^\s*\{\s*"type"\s*:\s*"(?:feedDelta|feedRescope|feedResyncRequired|feedResume)"/

export interface AttentionEvent {
  sessionId: SessionId
  title: string
  body: string
}

export type ConnectionHealthStatus = 'ok' | 'degraded' | 'down'

export interface ConnectionHealth {
  status: ConnectionHealthStatus
  reason?: WorkspaceClose
  /** Latest measured ping round-trip. Null until the first pong (or while disconnected). */
  rttMs: number | null
  /** Epoch ms when the current status began — lets the UI say "down for 12s". */
  since: number
}

/**
 * WHAT THIS BUILD COULD NOT READ (POD-1610).
 *
 * A running tally, not an event log: the UI needs one persistent "this build and
 * this server disagree" statement, and every further unreadable row is more of
 * the same fact rather than a new one.
 *
 * The distinction between the two counters is the one that decides how bad it is.
 * A QUARANTINED row is a row missing from an otherwise-applied frame — the app
 * works, minus that entity. A REFUSED frame is the whole envelope thrown away,
 * which on the bootstrap path means the app has NOTHING, and is precisely the
 * shape of the outage this type was added for: a stale bundle whose console said
 * "dropped an unparseable server message" while the user looked at an empty board.
 */
export interface WireSkew {
  /** Rows the server sent that this build could not parse, dropped from otherwise
   *  applied frames. */
  quarantined: number
  /** Whole frames refused — the envelope itself failed. The severe case. */
  refusedFrames: number
  /** The first failure's message, for the console and a bug report. Never UI copy:
   *  a ZodError path is not something to put in front of a person. */
  firstError?: string
  /** Epoch ms of the first drop, so the UI can say when the disagreement started. */
  since: number
}

/**
 * The hub's typed subscription seam: every event the hub fans
 * out, keyed by a CLOSED kind union. Payloads are tuples so multi-argument
 * legacy callbacks (`onSessionDraft`) ride the same seam without an adapter.
 * `on(kind, handler)` is the one subscription primitive; the deprecated
 * `on*`/`subscribe*` methods below are thin wrappers over it.
 */
export interface HubEvents {
  /** Full issue list after any change. */
  /** Full NORMALIZED issue list after any change [POD-796]. Fires for a hub
   *  that offered CAP_ISSUES_NORMALIZED (the authority emits unconditionally
   *  since POD-797). Carries no session data of any kind —
   *  a consumer resolves members by indexing sessions on `issueId`. Emitted
   *  ALONGSIDE `issues` during the transition, never instead of it. */
  issueProjections: [issues: SlimIssueProjection[]]
  /** Full dep-EDGE list after any change [POD-822]. Same gating as
   *  `issueProjections`; the replica joins these to derive blocked/ready/dependents. */
  issueDeps: [deps: IssueDepProjection[]]
  /** Full logical-repo list after any change [POD-822] — the `displayRef` prefix join. */
  repos: [repos: RepoProjection[]]

  /** The OPEN blocking asks after any change (POD-2020, entity kind
   *  `pendingInteraction`) — every interaction a session is stopped on, so
   *  answering from one surface clears the card on all of them. Resolving an ask
   *  removes it; the resolved history is an RPC read, not a feed kind. */
  pendingInteractions: [interactions: PendingInteractionWire[]]
  /** People's chat message records after any change (POD-4764, entity kind
   *  `message`), matched on the composite id the Authority logs. */
  messageRecords: [records: MessageRecordWire[]]
  /**
   * Per-user layout rows after any change (POD-1350, entity kind `userLayout`).
   * Feed demux only — POD-403's ui-state module is the hydrate/write owner; this
   * event lets a second device see live layout deltas without a second store.
   */
  userLayouts: [rows: LayoutWire[]]
  /** Single-issue broadcast (fires alongside the full-list `issues` event). */
  connectionHealth: [health: ConnectionHealth]
  /** The server said something this build could not read. Fires on every drop,
   *  carrying the running tally — see {@link WireSkew}. */
  wireSkew: [skew: WireSkew]
  attention: [event: AttentionEvent]
  openUrl: [request: SessionOpenUrlMessage]
  openUrlResult: [result: SessionOpenUrlResultMessage]
  /** A session's shared composer document changed. `meta` is the versioned-draft
   *  stamp (Draft Sync v2) and is ABSENT from an older server — which must stay
   *  distinguishable from rev 0, or the local arbitration reads an unstamped
   *  document as older than everything it has ever seen. */
  sessionDraft: [
    sessionId: SessionId,
    text: string,
    meta?: { rev: number; origin?: string; editedAt?: string },
  ]
  /** One event of a followed conversation (POD-9057): items, the catch-up's end, or "read
   *  again" — see followTranscript, which also holds the server-side follow these depend on. */
  transcriptFollow: [sessionId: SessionId, event: TranscriptFollowEvent]
  /** The in-progress half of a turn (POD-2293): a SNAPSHOT of everything the
   *  agent is producing right now, superseded row by row as the durable items
   *  land on the followed conversation. Frames are follower-scoped — the server
   *  sends them only to clients following that session — so this needs no
   *  subscription of its own beyond that one. */
  turnPreview: [sessionId: SessionId, frame: TurnPreviewMessage]
  presenceRoomState: [frame: Extract<PresenceRoomServerFrame, { type: 'presenceRoomState' }>]
  presenceRoomDelta: [frame: Extract<PresenceRoomServerFrame, { type: 'presenceRoomDelta' }>]
  presenceRoomClosed: [frame: Extract<PresenceRoomServerFrame, { type: 'presenceRoomClosed' }>]
  /**
   * THE LINK ITSELF, for following a moved server (POD-5921). `lost` on every
   * dial that failed and every socket that closed without being asked to —
   * including a FIRST dial, which the health indicator deliberately stays
   * quiet about; `welcomed` when the server accepted this client (its
   * `welcome`, sent only to an authenticated connection). A wake or suspend
   * is not a loss. A loss carries the socket's close cause when there was a
   * socket to close: the server's close code says why it ended the link
   * (POD-6910). `source` is `feed` for the companion feed socket's link
   * (POD-7768), absent for this socket's own.
   */
  link: [state: 'lost' | 'welcomed', cause?: SocketCloseCause, source?: 'feed']
  /** The server announced a planned move over this live socket (a transfer). */
  serverRelocation: [
    move: { publicUrl: string; transferId: string; claimToken?: string; workspaceSlug?: string },
  ]
  /**
   * What the server said about itself in this connection's `welcome`: its build
   * and the features it offers (POD-5798). Fires on EVERY welcome, so a
   * redeploy is seen on the reconnect that follows it.
   */
  serverIdentity: [identity: ServerIdentity]
  /** The clock-skew reading moved (server clock minus this one, ms; POD-5798). */
  clockSkew: [skewMs: number]
}

/** The server's own facts, from `welcome`. Both are absent from an older server. */
export interface ServerIdentity {
  readonly build?: string
  /** What its build and config say about its feature flags (POD-6677). */
  readonly features?: ServerFeatureFacts
}

export type HubEventKind = keyof HubEvents

export type HubEventHandler<K extends HubEventKind> = (...payload: HubEvents[K]) => void

/** Storage-side supertype: every HubEventHandler is assignable to it. */
type AnyHubEventHandler = (...payload: never[]) => void

/** One ws, multiplexed across N sessions. Owns the connection + server-assigned clientId. */
export class SocketHub {
  private readonly opts: SocketHubOptions
  /** Mutable because a server move deliberately changes the authority this client dials. */
  private serverUrl: string
  private readonly makeSocket: (url: string) => WebSocketLike
  private readonly subscriptionRegistry: ClientSubscriptionRegistry
  /** The activity feed of running sessions (POD-8049): one subscription per hub. */
  private readonly activityFeed = new ActivityFeedSubscription()
  /** The feed socket that follows this hub's lifecycle (POD-7768), if any. */
  private readonly companion: CompanionSocket | undefined
  private socket: WebSocketLike | undefined
  /** Sockets that violated the binary wire contract stay inert while their
   * asynchronous close handshake finishes. A WeakSet scopes the latch to the
   * offending connection, so a replacement socket starts clean. */
  private readonly invalidSockets = new WeakSet<WebSocketLike>()
  private connectedFlag = false
  private clientIdValue = ''
  /** The normalized issue list [POD-796]. Separate from `issueList` rather than
   *  replacing it: the two shapes coexist for the whole transition, and the feed
   *  carries them as two entity KINDS ('issue' / 'issueProjection') because the
   *  ledger stores one value per (kind, id). Empty unless the authority's flag
   *  is on. */
  private issueProjectionList: SlimIssueProjection[] = []
  /** The dep EDGES and the repos [POD-822] — the two kinds the replica joins the
   *  projections against to get back `blocked`/`ready`/`dependents` (edges) and
   *  `displayRef` (repo prefix). Separate lists for the same reason
   *  `issueProjectionList` is separate from `issueList`: they are separate feed
   *  kinds, because the ledger stores one value per (kind, id). Empty unless the
   *  authority's flag is on. */
  private issueDepList: IssueDepProjection[] = []
  private repoList: RepoProjection[] = []
  /** The curated issue-event window (POD-1772). Empty until the feed carries it. */

  private pendingInteractionList: PendingInteractionWire[] = []
  private messageRecordList: MessageRecordWire[] = []
  /** Per-user layout rows (POD-1350). Empty until the feed carries userLayout. */
  private userLayoutList: LayoutWire[] = []
  private intentionalClose = false
  /**
   * THE CLOSE THAT IS NOT MEANT TO COME BACK.
   *
   * `intentionalClose` says "this socket ended on purpose, do not reconnect it",
   * and since POD-2055 two different callers say it: {@link dispose} (the
   * runtime is going away) and {@link suspend} (the phone was backgrounded and
   * WILL be foregrounded). Only the second one is allowed to be undone by
   * {@link connectNow}, so the distinction gets its own flag rather than being
   * inferred. Cleared by {@link connect}, which is how a re-started runtime
   * (React StrictMode's dispose/re-arm) becomes live again.
   */
  private disposed = false
  private everConnected = false
  private readonly backoff = new ReconnectBackoff()
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  /** The directory ask in flight, by generation; a newer one or a teardown drops its answer. */
  private resolving: number | undefined
  private resolveGeneration = 0
  /** The wait/avoid table of section 6 for this socket. */
  private readonly livePolicy = new LiveDialPolicy()
  /** The slot the current socket was dialled to, for `avoid` if it fails before opening. */
  private liveSlot: string | undefined
  /** Whether the current socket opened before it ended. */
  private liveOpened = false
  /** The slot the next directory ask names as `avoid`; spent by that ask. */
  private avoidSlot: string | undefined
  /** The wait the table chose for the next attempt, spent when it is armed. */
  private liveWait: 'now' | 'spread' | undefined
  /** The jittered delay the pending reconnect timer was armed with, so the close
   *  log and the attempt log report the same number. */
  private pendingRetryMs = RECONNECT_MIN_MS
  private workspaceClose: WorkspaceClose | undefined
  private retryNotBefore = 0
  /** Whether the CURRENT socket has delivered anything. Resets per connection:
   *  it is what licenses the backoff reset (see `markAlive`). */
  private sawTraffic = false
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private heartbeatDeadline: ReturnType<typeof setTimeout> | undefined
  /** Send time of each unanswered ping, oldest first. Pongs arrive in ping order. */
  private pingQueue: number[] = []
  /** Input messages typed while offline, flushed in order on reconnect. */
  private inputWelcomed = false
  private readonly inputQueue = new TerminalInputQueue({
    ready: (id) =>
      this.connectedFlag &&
      this.inputWelcomed &&
      this.connections.get(id)?._canSendInput() === true,
    send: (msg) => this.sendRaw(this.encodeInput({ type: 'input', ...msg })),
    refused: (id) => {
      log.warn('terminal input could not be delivered', { sessionId: id })
      this.connections.get(id)?._inputRefused()
    },
  })
  /** Control messages issued while the socket is still CONNECTING (e.g. an eager
   *  requestControl on mount): sending then throws InvalidStateError — a race that
   *  only surfaces over a high-latency link (a tunnel) where onopen hasn't fired
   *  yet. Queued here and flushed, in order, once the socket opens. */
  private readonly preOpenQueue: Parameters<typeof encode>[0][] = []
  /** The current socket can carry bytes, independently of output reception. */
  private inputBinaryTransport = false
  /** The current server explicitly acknowledged binary input in `welcome`. */
  private inputBinaryAcknowledged = false
  private staleTimer: ReturnType<typeof setTimeout> | undefined
  private lastRttMs: number | null = null
  /** This socket's recent round trips, newest last; the down threshold reads them. */
  private rttSamples: number[] = []
  private health: ConnectionHealth = { status: 'ok', rttMs: null, since: Date.now() }
  /** Null until the server says something this build cannot read; never cleared —
   *  the disagreement is a property of the pair, and it does not heal by a later
   *  frame happening to parse. */
  private skew: WireSkew | null = null
  /**
   * CLOCK SKEW (POD-5798): server clock minus ours, from the pong that carried
   * `serverTime`. The estimate with the SHORTEST round-trip seen on this socket
   * wins, because its midpoint error (half the round-trip) is the smallest.
   */
  private clockSkew: { skewMs: number; rttMs: number } | null = null
  private serverIdentityValue: ServerIdentity | null = null
  private readonly connections = new Map<SessionId, SessionConnection>()
  private readonly terminalAttachDenials = new Set<SessionId>()
  // Per-session conversation follows (POD-9057). The hub is a thin forwarder:
  // it holds no items, and asks each observer for the rev it holds when it
  // follows again (a reconnect). An entry exists while an observer follows.
  private readonly transcripts = new Map<
    SessionId,
    {
      observers: Map<(event: TranscriptFollowEvent) => void, () => number>
      /** The entry's seam registration — released when the last observer leaves. */
      off: () => void
    }
  >()
  /** THE subscription seam: one handler Set per event kind (see HubEvents). */
  private readonly eventObservers = new Map<HubEventKind, Set<AnyHubEventHandler>>()
  private lastVisible = true
  private lastWindowVisibilityAt = 0
  /** Desktop/layout-derived view state. Imperative renderer leases are merged
   * over this before a frame is sent, so a mobile route cannot be overwritten
   * by the desktop layout reaction's next report. */
  private baseViewState: {
    visible: SessionId[]
    focused: SessionId | null
    modes?: Record<string, 'native' | 'chat'>
  } = {
    visible: [],
    focused: null,
  }
  /** Live renderer registrations, one per mounted/focused surface. */
  private readonly renderedSessionLeases = new Map<
    number,
    { sessionId: SessionId; mode: 'native' | 'chat'; focused: boolean }
  >()
  private nextRenderedSessionLease = 1
  private lastViewState: {
    visible: SessionId[]
    focused: SessionId | null
    modes?: Record<string, 'native' | 'chat'>
  } = {
    visible: [],
    focused: null,
  }

  constructor(opts: SocketHubOptions) {
    this.opts = opts
    this.serverUrl = opts.url
    this.subscriptionRegistry = new ClientSubscriptionRegistry(opts.feedSubscription === true)
    // A grant given or taken (POD-6947): what the server refused or revoked is
    // asked again, and it decides as it always does. It keeps no refusals.
    opts.onAccessMoved?.(() => {
      this.subscriptionRegistry.forgetClosedTopicAsks()
      this.activityFeed.accessMoved()
      this.askTopics()
    })
    this.makeSocket = opts.makeSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike)
    this.companion = opts.companion?.({
      link: (state, cause) => this.emit('link', state, cause, 'feed'),
      skew: (drop) => this.recordSkew(drop),
    })
  }

  get connected(): boolean {
    return this.connectedFlag
  }
  /** The socket URL this hub dials now. */
  get url(): string {
    return this.serverUrl
  }

  /**
   * Dial another origin from now on (POD-5921): the one way a client that
   * followed its server moves its socket. Keeps the path and the workspace
   * query, swaps scheme and host; the current socket closes on purpose (not a
   * `lost` link) and the new one opens at once.
   */
  retarget(origin: string): void {
    const target = new URL(origin)
    const endpoint = new URL(this.serverUrl)
    endpoint.protocol = target.protocol === 'https:' || target.protocol === 'wss:' ? 'wss:' : 'ws:'
    endpoint.host = target.host
    endpoint.hash = ''
    this.companion?.retarget(origin)
    if (endpoint.toString() === this.serverUrl) return
    this.serverUrl = endpoint.toString()
    // An answer for the old origin is not one for this one.
    this.resolving = undefined
    this.avoidSlot = undefined
    if (this.socket !== undefined) {
      this.intentionalClose = true
      this.forceClose({ cause: 'server-relocation' })
    }
    this.connectNow()
  }
  get clientId(): string {
    return this.clientIdValue
  }

  /** Dial this socket and its companion. */
  connect(): void {
    this.companion?.connect()
    this.dialWhenAllowed()
  }

  /** All retry and lifecycle callers honor the workspace's admission cooldown. */
  private dialWhenAllowed(): void {
    if (this.workspaceClose === 'deleted') return
    if (Date.now() < this.retryNotBefore) {
      this.scheduleReconnect()
      return
    }
    this.dial()
  }

  private dial(): void {
    if (this.socket !== undefined || this.resolving !== undefined) return
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    // The server requires the cap on `/client` in this window (until POD-7769),
    // before the upgrade as well as in `hello`.
    const attachUrl = new URL(this.serverUrl)
    attachUrl.searchParams.append('cap', CAP_SYNC_HTTP_V1)
    const resolveLive = this.opts.resolveLive
    if (!resolveLive) {
      this.open(attachUrl.href, undefined)
      return
    }
    // RESOLVE BEFORE EVERY DIAL (POD-9105 section 6): ask where the workspace is live now.
    const generation = ++this.resolveGeneration
    this.resolving = generation
    const avoid = this.avoidSlot
    this.avoidSlot = undefined
    const workspace = attachUrl.searchParams.get('workspace') ?? undefined
    const asked: Promise<LiveResolution> = (async () =>
      resolveLive({
        serverUrl: this.serverUrl,
        use: 'client',
        ...(workspace ? { workspace } : {}),
        ...(avoid ? { avoid } : {}),
      }))().catch((err: unknown) => ({
      ok: false as const,
      refusal: 'unavailable' as const,
      error: err instanceof Error ? err.message : String(err),
    }))
    void asked.then((answer) => {
      if (this.resolving !== generation) return
      this.resolving = undefined
      if (this.disposed || this.socket !== undefined) return
      if (answer.ok) {
        this.companion?.workspaceResolved?.(answer.target.workspaceId)
        this.open(liveDialUrl(attachUrl.href, answer.target), answer.target.slot)
        return
      }
      this.directoryRefused(answer)
    })
  }

  /**
   * The directory gave no address. Its refusals of the workspace or the sign-in end this attempt
   * as the matching close would, so the observers that word the screen (sign-in watch, workspace
   * notice) see the same thing; anything else is a lost link with the ordinary backoff.
   */
  private directoryRefused(answer: Extract<LiveResolution, { ok: false }>): void {
    const code =
      answer.refusal === 'deleted'
        ? WORKSPACE_DELETED_CLOSE.code
        : answer.refusal === 'suspended'
          ? WORKSPACE_SUSPENDED_CLOSE.code
          : answer.refusal === 'unauthorized'
            ? SIGN_IN_ENDED_CLOSE.signedOut.code
            : 1006
    log.info('live directory gave no address', {
      refusal: answer.refusal,
      ...(answer.status === undefined ? {} : { status: answer.status }),
      ...(answer.error ? { error: answer.error } : {}),
    })
    // A real HTTP refusal can also map to 1006. The path is up in that case.
    if (answer.status !== undefined) this.backoff.endQuickRetries()
    if (answer.retryAfterMs !== undefined)
      this.retryNotBefore = Math.max(this.retryNotBefore, Date.now() + answer.retryAfterMs)
    // A server without the directory is named on the condition (`server-too-old`), never as a
    // failed connection: the person's network is fine.
    if (!this.everConnected && code === 1006 && answer.refusal !== 'server-too-old')
      this.opts.onError?.('WebSocket connection failed')
    this.liveSlot = undefined
    this.liveOpened = false
    this.intentionalClose = false
    this.onSocketClosed({
      cause: 'close-event',
      code,
      reason: `live_directory_${answer.refusal}`,
      wasClean: false,
    })
  }

  /** Open one socket at `url`; `slot` is the directory's slot for it, when it was asked. */
  private open(url: string, slot: string | undefined): void {
    this.liveSlot = slot
    this.liveOpened = false
    // Capability acknowledgements are scoped to one socket. Clear this before
    // creating the replacement so input cannot leak a prior connection's grant.
    this.inputBinaryTransport = false
    this.inputBinaryAcknowledged = false

    let socket: WebSocketLike
    try {
      socket = this.makeSocket(url)
    } catch (err) {
      // A constructor throw before first contact is a config problem (bad URL) —
      // surface it; once we have connected successfully, retry like any other drop.
      log.warn('socket could not be opened', { err, everConnected: this.everConnected })
      this.emit('link', 'lost')
      if (this.everConnected) this.scheduleReconnect()
      else this.opts.onError?.(errorMessage(err, 'WebSocket connection failed'), err)
      return
    }

    // Browser WebSockets expose binaryType. Native bridges that omit it retain
    // the JSON/base64 fallback and do not advertise binary output.
    const acceptsBinaryOutput = 'binaryType' in socket
    const acceptsBinaryInput = acceptsBinaryOutput || typeof socket.sendBinary === 'function'
    if (acceptsBinaryOutput) socket.binaryType = 'arraybuffer'
    this.inputBinaryTransport = acceptsBinaryInput

    let opened = false
    let reportedError = false
    const dialledAt = Date.now()
    this.intentionalClose = false
    this.sawTraffic = false
    this.disposed = false
    this.socket = socket
    socket.onopen = () => {
      if (this.invalidSockets.has(socket)) return
      opened = true
      this.liveOpened = true
      // BEFORE `everConnected` moves, so the record says whether this was the
      // first connection or a recovery — which is the difference between "the
      // client started" and "the client survived something".
      log.info('socket connected', { reconnect: this.everConnected })
      this.connectedFlag = true
      this.everConnected = true
      // The backoff is NOT reset here — see `markAlive`. A TCP accept is not
      // evidence that the server works.
      this.startHeartbeat(Date.now() - dialledAt)
      this.sendRaw({
        type: 'hello',
        clientId: this.clientIdValue,
        viewport: helloViewport(),
        // TOPICS (ADR 7 Amendment 2): every hub speaks them, so `caps` is always sent.
        caps: [
          CAP_TOPICS_V1,
          CAP_SYNC_HTTP_V1,
          ...(acceptsBinaryOutput ? [CAP_TERMINAL_OUTPUT_BINARY_V1] : []),
          ...(acceptsBinaryInput ? [CAP_TERMINAL_INPUT_BINARY_V1] : []),
        ],
        // The wire version, which the server requires of every client app's
        // socket. No feed position: saved data has its own socket (POD-7768).
        wireVersion: CLIENT_WIRE_VERSION,
        wireVersionMin: MIN_CLIENT_WIRE_VERSION,
        // HOW THIS CLIENT NAMES ITSELF to an operator (POD-1920). Read from the
        // logger's process context rather than taken as a hub option, because
        // that context is what stamps the records the server files under this
        // same tuple — an option would be a second answer to "which client is
        // this?", free to disagree with the log file it is meant to match.
        // Absent before client logging is installed, which is honest: nothing
        // this connection says is being forwarded yet either.
        ...(clientLogOrigin() ?? {}),
      })
      // The legacy adapter independently decides whether and how to catch up.
      for (const sessionId of this.connections.keys()) {
        if (this.terminalAttachDenials.has(sessionId)) continue
        this.sendRaw({ type: 'attach', sessionId })
      }
      // Conversation follows survive reconnects the same way attaches do: each
      // follows again from the rev its observers hold (POD-9057), and they are
      // told first, so they take what comes as a catch-up.
      for (const sessionId of this.transcripts.keys()) this.refollowTranscript(sessionId)
      this.sendWindowVisibility()
      // Restore lossy room membership from the SAME registry as the durable feed.
      // Updates are full-state and never enter the control queue.
      for (const frame of this.subscriptionRegistry.reconnectFrames()) {
        this.sendPresenceFrame(frame)
      }
      // Topics are asked below, by the health evaluation that ends this
      // handler: a new socket owes every held key its ask (`askTopics`).
      // Re-assert per-session view state the same way: the server starts each new
      // client with empty view state, so a reconnecting client must re-declare which
      // sessions it renders / has focused for output-relay prioritization to resume.
      this.sendRaw({ type: 'viewState', ...this.lastViewState })
      // Input waits for welcome negotiation, then the attached controller reply.
      // Sending attach is not evidence that the new holder can accept bytes.
      // Flush control messages that were issued before the socket opened (e.g. an
      // eager requestControl) — after the re-attaches above so the session exists.
      for (const msg of this.preOpenQueue.splice(0)) this.sendRaw(msg)
      this.notifyConnections()
      // Publish even when the coarse health label stays `ok`: mobile reads the
      // hub's exact connected flag on this event, and an offline cold start
      // must not call a never-opened socket live. It also asks every held
      // topic key, after the feed and rooms (the reconnect order D20 defines).
      this.evaluateHealth(true)
    }
    socket.onmessage = (ev) => {
      if (this.socket !== socket || this.invalidSockets.has(socket)) return
      this.markAlive()
      if (typeof ev.data !== 'string') {
        try {
          if (!acceptsBinaryOutput || !(ev.data instanceof ArrayBuffer)) {
            throw new Error('unnegotiated or non-ArrayBuffer binary server frame')
          }
          const { metadata, payload } = decodeBinaryEnvelope(ev.data, ClientOutputBinaryMetadata)
          this.forwardBinaryOutput(metadata, payload)
        } catch (err) {
          this.rejectBinaryFrame(socket, err)
        }
        return
      }
      const raw = ev.data
      // Saved data is the feed socket's (POD-7768). Until the server stops
      // sending it here (POD-7769), it is dropped before the parse it would cost.
      if (SAVED_DATA_FRAME.test(raw)) return
      this.route(raw)
    }
    socket.onerror = (ev) => {
      reportedError = true
      // Errors after a successful first connection are transient (backend redeploy,
      // network blip): the reconnect loop handles them. Only a failure to ever
      // connect is fatal — that's a wrong address or a server that isn't running.
      if (!this.everConnected) this.opts.onError?.('WebSocket connection failed', ev)
    }
    socket.onclose = (ev) => {
      // A socket this hub already let go of (`dispose`) reports its close later,
      // as a real WebSocket does: by then a successor may be the hub's socket,
      // and this teardown would be its.
      if (this.socket !== socket) return
      const cause = closeEventCause(ev)
      if (
        !this.intentionalClose &&
        !opened &&
        !reportedError &&
        !this.everConnected &&
        workspaceCloseOf(cause) === undefined
      ) {
        this.opts.onError?.('WebSocket connection closed before connecting')
      }
      // The CloseEvent is the only place the wire says WHY it ended — a server
      // 1006 vs a clean 1000 vs a proxy 1011 are three different diagnoses.
      this.onSocketClosed(cause)
    }
  }

  /** Common teardown for any socket end: from onclose or a heartbeat force-close. */
  private onSocketClosed(cause?: SocketCloseCause): void {
    this.stopHeartbeat()
    this.connectedFlag = false
    this.socket = undefined
    this.inputBinaryTransport = false
    this.inputBinaryAcknowledged = false
    if (!this.intentionalClose) {
      this.workspaceClose = workspaceCloseOf(cause)
      if (this.workspaceClose === 'suspended')
        this.retryNotBefore = Date.now() + WORKSPACE_SUSPENDED_RETRY_MS
      if (this.workspaceClose === 'connection-limit')
        this.retryNotBefore = Date.now() + WORKSPACE_CONNECTION_LIMIT_RETRY_MS
      if (this.workspaceClose === 'rate-limited')
        this.retryNotBefore = Date.now() + WORKSPACE_RATE_LIMITED_RETRY_MS
      if (this.workspaceClose === 'server-too-old')
        this.retryNotBefore = Date.now() + SERVER_TOO_OLD_RETRY_MS
      if (this.workspaceClose === 'redial-now') this.backoff.reset()
      if (this.opts.resolveLive) this.planLiveRedial(cause)
    }
    this.notifyConnections()
    if (!this.intentionalClose) this.evaluateHealth(true)
    // A wake tears a possibly-dead socket down only to dial again at once: that
    // is not evidence the server is gone, and must not send a client to Connect.
    if (!this.intentionalClose && cause?.cause !== 'wake' && cause?.cause !== 'server-relocation') {
      this.emit('link', 'lost', cause)
    }
    if (!this.intentionalClose && this.workspaceClose !== 'deleted') {
      const retryInMs = this.scheduleReconnect(cause)
      // `warn`, so it forwards at the client's default threshold: a client that
      // keeps losing its socket is the thing an operator most wants to see from
      // the outside, and it is invisible in the server's own logs. Logged AFTER
      // scheduling so it reports the delay actually armed, jitter included.
      // The cause fields turn a reconnect storm into a one-log diagnosis:
      // heartbeat-timeout points at a wedged server loop, close code/reason at
      // the server or the path between.
      if (this.workspaceClose === 'redial-now')
        log.info('workspace moved — reconnecting', { retryInMs, ...cause })
      else if (this.workspaceClose === 'rate-limited')
        log.info('socket over its rate limit — reconnecting', { retryInMs, ...cause })
      else log.warn('socket closed — reconnecting', { retryInMs, code: null, ...cause })
    }
  }

  /** Section 6's table: the wait before the next resolve, and the slot it avoids. */
  private planLiveRedial(cause: SocketCloseCause | undefined): void {
    const plan = this.livePolicy.ended(
      cause?.cause === 'close-event'
        ? {
            opened: this.liveOpened,
            ...(cause.code ? { code: cause.code } : {}),
            ...(cause.reason ? { reason: cause.reason } : {}),
          }
        : { opened: true },
      this.liveSlot,
    )
    this.avoidSlot = plan.avoid
    this.liveWait = plan.wait === 'backoff' ? undefined : plan.wait
  }

  /** Arms the next attempt and returns the delay it will fire after (the
   *  already-pending one when a timer is armed — this is called from every close
   *  path, including a force-close that lands on top of a scheduled retry). */
  private scheduleReconnect(cause?: SocketCloseCause): number {
    if (this.reconnectTimer !== undefined) return this.pendingRetryMs
    const base = this.backoff.takeBase(cause)
    const liveWait = this.liveWait
    this.liveWait = undefined
    const jittered =
      liveWait === 'now'
        ? Math.max(0, this.retryNotBefore - Date.now())
        : liveWait === 'spread'
          ? Math.floor((this.opts.random ?? Math.random)() * LIVE_SPREAD_MAX_MS)
          : reconnectDelayMs(base, this.retryNotBefore, cause, this.opts.random)
    this.pendingRetryMs = jittered
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      // `debug`: one line per attempt is flight-recorder context, not something
      // an operator wants forwarded during an hour-long outage.
      log.debug('reconnecting', { afterMs: jittered })
      this.dialWhenAllowed()
    }, jittered)
    return jittered
  }

  /**
   * Out-of-band evidence the network is back (the browser's `online` event, an
   * app returning to the foreground): skip the remaining backoff and try now.
   *
   * The `socket !== undefined` guard is load-bearing — `connect()` while a
   * CONNECTING socket exists would otherwise be asked for a second socket, and a
   * foregrounded tab can deliver both signals within the same tick.
   *
   * The second guard is `disposed`, NOT `intentionalClose` (POD-2062): both say
   * "this socket ended on purpose", and only one of them is meant to stay ended.
   * A backgrounded phone is closed on purpose by {@link suspend} and is exactly
   * the case this must undo, so refusing every intentional close would leave it
   * offline until something else called `connect()`.
   */
  connectNow(): void {
    // First, and whatever this socket's own state: the feed socket may be the
    // one that is down.
    this.companion?.connectNow()
    if (this.socket !== undefined || this.resolving !== undefined || this.disposed) return
    if (this.workspaceClose === 'deleted') return
    if (Date.now() < this.retryNotBefore) {
      this.scheduleReconnect()
      return
    }
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.backoff.reset()
    this.dialWhenAllowed()
  }

  /** `handshakeMs`: how long the socket took to open, the link's first round trip. */
  private startHeartbeat(handshakeMs: number): void {
    this.stopHeartbeat()
    this.rttSamples = [handshakeMs]
    // First ping right away: it seeds the latency measurement on connect and, after
    // a reconnect, confirms the server is actually answering — an open socket alone
    // already cleared the indicator, and this verifies that optimism within ~1.5s.
    this.sendPing()
    this.heartbeatTimer = setInterval(() => {
      this.sendPing()
      if (this.lastVisible && Date.now() - this.lastWindowVisibilityAt >= 20_000)
        this.sendWindowVisibility()
      // The retry cadence of a `transient` topic close: a key the server shed
      // or could not decide is asked again here, never at once, so a failure
      // that persists costs one ask per heartbeat and cannot spin.
      this.askTopics()
    }, this.opts.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS)
  }

  private sendPing(): void {
    this.sendRaw({ type: 'ping' })
    if (this.pingQueue.length < PING_QUEUE_CAP) this.pingQueue.push(Date.now())
    if (this.pingQueue.length === 1) this.armStaleTimer()
    if (this.heartbeatDeadline !== undefined) return
    this.heartbeatDeadline = setTimeout(() => {
      this.heartbeatDeadline = undefined
      this.forceClose({ cause: 'heartbeat-timeout', silentForMs: HEARTBEAT_TIMEOUT_MS })
    }, HEARTBEAT_TIMEOUT_MS)
  }

  /** Two-stage alarm on the oldest unanswered ping: degraded, then down. Without
   *  this the health would only be re-checked when a message arrives — exactly what
   *  isn't happening on a stalling connection. Armed for whichever ping is oldest
   *  now, so on a link with several pings in flight it follows each one. */
  private armStaleTimer(): void {
    this.clearStaleTimer()
    const oldest = this.pingQueue[0]
    if (oldest === undefined) return
    const waitedMs = Date.now() - oldest
    const next = [PING_DEGRADED_AFTER_MS, this.pingDownAfterMs()].find((at) => at > waitedMs)
    if (next === undefined) return
    this.staleTimer = setTimeout(() => {
      this.staleTimer = undefined
      this.evaluateHealth()
      this.armStaleTimer()
    }, next - waitedMs)
  }

  /** How long a ping may go unanswered before the link is declared down. */
  private pingDownAfterMs(): number {
    const sorted = [...this.rttSamples].sort((a, b) => a - b)
    const median = sorted[Math.floor((sorted.length - 1) / 2)] ?? 0
    return Math.min(PING_DOWN_MAX_MS, Math.max(PING_DOWN_AFTER_MS, PING_DOWN_RTT_FACTOR * median))
  }

  private clearStaleTimer(): void {
    if (this.staleTimer !== undefined) clearTimeout(this.staleTimer)
    this.staleTimer = undefined
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    if (this.heartbeatDeadline !== undefined) clearTimeout(this.heartbeatDeadline)
    this.heartbeatTimer = undefined
    this.heartbeatDeadline = undefined
    this.clearStaleTimer()
    this.pingQueue = []
    this.lastRttMs = null
    this.rttSamples = []
  }

  /** Any inbound traffic proves the connection is alive; clear the ping deadline. */
  private markAlive(): void {
    if (!this.sawTraffic) {
      this.sawTraffic = true
      this.livePolicy.established()
      // THE BACKOFF RESETS HERE, not on TCP open: a server that accepts and then
      // drops — an auth bounce, a half-deployed proxy — would otherwise reset the
      // delay on every cycle and hammer it at 500ms forever. One inbound frame is
      // the cheapest evidence that the thing on the other end actually serves.
      this.backoff.established()
    }
    if (this.heartbeatDeadline === undefined) return
    clearTimeout(this.heartbeatDeadline)
    this.heartbeatDeadline = undefined
  }

  /** The heartbeat went unanswered (or a caller needs the socket gone NOW). A
   *  half-open TCP connection may not deliver a close event for minutes, so
   *  detach the handlers and run the close path immediately, carrying WHICH
   *  door forced it so the reconnect warn can say so. */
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
      // already dead — exactly the case we're cleaning up
    }
    this.onSocketClosed(cause)
  }

  /**
   * Dial again immediately after the page comes back from being hidden.
   *
   * `connect()` is a no-op while a socket object still exists. iOS Safari keeps
   * that object after backgrounding without firing `close`, so the first tap
   * would otherwise sit on a dead connection until the heartbeat (or a 60s
   * IndexedDB reopen) unsticks it. Tear the zombie down and open now. A live
   * socket takes the same path: one extra hello is cheaper than a frozen UI.
   */
  wake(): void {
    this.companion?.wake()
    if (this.socket !== undefined) this.forceClose({ cause: 'wake' })
    this.dialWhenAllowed()
  }

  /**
   * THE APP LEFT THE FOREGROUND (POD-2055 WP-C3). Stop being a client until it
   * comes back: heartbeat off, reconnect timer cleared, socket closed on
   * purpose.
   *
   * This is NOT {@link dispose}. The runtime, the replica and every
   * subscription survive; only the transport goes quiet, and {@link connectNow}
   * brings it back on foreground.
   *
   * Ordering is the caller's, and it matters: whatever the client wants the
   * server to KNOW about going away — above all `setVisible(false)`, which is
   * what un-suppresses ntfy push for this person — must be sent before
   * this runs, because this closes the socket those frames would have left on.
   */
  suspend(): void {
    this.companion?.suspend()
    this.intentionalClose = true
    this.resolving = undefined
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    // Detach-then-close-then-teardown, as `forceClose` does: a real WebSocket
    // delivers `onclose` on its own schedule, and a backgrounded process may not
    // be scheduled again for minutes. The teardown (heartbeat off, link reported
    // lost) has to be true the moment the app is backgrounded, not whenever the
    // platform gets round to it. The feed socket suspends the same way.
    this.forceClose({ cause: 'suspend' })
  }

  attach(sessionId: SessionId, cb: SessionCallbacks = {}): SessionConnection {
    let conn = this.connections.get(sessionId)
    if (conn === undefined) {
      conn = new SessionConnection(this, sessionId, cb)
      this.connections.set(sessionId, conn)
      if (this.connectedFlag) this.sendRaw({ type: 'attach', sessionId })
    } else {
      conn.setCallbacks(cb)
    }
    return conn
  }

  detach(sessionId: SessionId): void {
    this.terminalAttachDenials.delete(sessionId)
    this.inputQueue.clear(sessionId)
    if (this.connections.delete(sessionId) && this.connectedFlag) {
      this.sendRaw({ type: 'detach', sessionId })
    }
  }

  /**
   * Subscribe to a hub event (see {@link HubEvents} for the kinds + payloads).
   * The one subscription primitive — every legacy `on*`/`subscribe*` method is
   * a thin wrapper over it. Does NOT replay current state on subscribe: read
   * that from the matching getter (`sessions()`, `issues()`, `connectionHealth()`, …).
   * Returns an unsubscribe.
   */
  on<K extends HubEventKind>(kind: K, handler: HubEventHandler<K>): () => void {
    let set = this.eventObservers.get(kind)
    if (set === undefined) {
      set = new Set()
      this.eventObservers.set(kind, set)
    }
    // Erase the per-kind payload tuple for storage; emit() restores it. Safe
    // because handlers only ever receive the payload emitted under their kind.
    const stored = handler as unknown as AnyHubEventHandler
    set.add(stored)
    return () => {
      set.delete(stored)
    }
  }

  /** Fan one event out to its subscribers. Iterates the live Set — the same
   *  mid-iteration add/remove semantics as the per-kind Sets this replaced. */
  private emit<K extends HubEventKind>(kind: K, ...payload: HubEvents[K]): void {
    const set = this.eventObservers.get(kind)
    if (set === undefined) return
    // Snapshot + membership check reproduces the pre-seam per-Set semantics:
    // a handler REGISTERED during this emit starts with the NEXT event (the
    // old per-session transcript entries were captured before routing, so a
    // handoff re-subscription never saw the in-flight frame), while a handler
    // UNSUBSCRIBED during this emit is skipped (old live-Set iteration).
    for (const handler of [...set]) {
      if (!set.has(handler)) continue
      ;(handler as unknown as HubEventHandler<K>)(...payload)
    }
  }

  /**
   * HOLD ONE TOPIC KEY (ADR 7 Amendment 2 D20). Reference-counted per key per
   * hub: the first holder asks for it, the last release sends
   * `topicUnsubscribe`, and every key still held is asked again on each new
   * socket and after each declared loss (`askTopics`).
   * The listener hears the CURRENT state at once (`pending` until the first
   * snapshot), then every change. Consumers are services and stores; a React
   * component reads them, never this.
   */
  subscribeTopic<K extends TopicKind>(
    kind: K,
    id: string,
    listener: TopicListener<TopicPayload<K>>,
  ): () => void {
    const held = listener as TopicListener
    const { fresh, entry } = this.subscriptionRegistry.acquireTopic(kind, id, held)
    if (fresh) this.askTopics()
    held.onState?.(entry.state)
    let released = false
    return () => {
      if (released) return
      released = true
      if (this.subscriptionRegistry.releaseTopic(kind, id, held)) {
        this.sendTopicFrame({ type: 'topicUnsubscribe', key: entry.key })
      }
    }
  }

  /**
   * Make `listener` hold EXACTLY these ids of one kind: new ids are acquired,
   * ids no longer listed are released. For a consumer whose key set follows a
   * list (host metrics follow the machine list); what it holds is read back
   * from the registry, so the consumer keeps no subscription table of its own.
   */
  holdTopics<K extends TopicKind>(
    kind: K,
    ids: readonly string[],
    listener: TopicListener<TopicPayload<K>>,
  ): void {
    const held = listener as TopicListener
    const wanted = new Set(ids)
    for (const id of this.subscriptionRegistry.topicIdsHeldBy(kind, held)) {
      if (wanted.has(id)) {
        wanted.delete(id)
        continue
      }
      const entry = this.subscriptionRegistry.topic(kind, id)
      if (entry && this.subscriptionRegistry.releaseTopic(kind, id, held)) {
        this.sendTopicFrame({ type: 'topicUnsubscribe', key: entry.key })
      }
    }
    for (const id of wanted) {
      const { entry } = this.subscriptionRegistry.acquireTopic(kind, id, held)
      held.onState?.(entry.state)
    }
    if (wanted.size > 0) this.askTopics()
  }

  /**
   * HOLD THE ACTIVITY FEED (POD-8049): every running session this connection may see, with its
   * activity time and busy flag. Reference-counted: the first holder asks, the last release sends
   * `activityFeedUnsubscribe`; asked again on each new socket and after each declared loss, with
   * the topics. A consumer is a service (the live feed), never a component.
   */
  subscribeActivityFeed(listener: ActivityFeedListener): () => void {
    if (this.activityFeed.acquire(listener)) this.askTopics()
    let released = false
    return () => {
      if (released) return
      released = true
      if (this.activityFeed.release(listener)) {
        this.sendTopicFrame({ type: 'activityFeedUnsubscribe' })
      }
    }
  }

  /** Ask a held producer for a fresh snapshot (focus fallback, never a timer). */
  refreshTopic(kind: TopicKind, id: string): void {
    const entry = this.subscriptionRegistry.topic(kind, id)
    if (!entry) return
    this.subscriptionRegistry.forgetTopicAsk(entry)
    this.askTopics()
  }

  /** The current state of a held key, or undefined when nobody holds it. */
  topicState<K extends TopicKind>(kind: K, id: string): TopicState<TopicPayload<K>> | undefined {
    return this.subscriptionRegistry.topic(kind, id)?.state as
      | TopicState<TopicPayload<K>>
      | undefined
  }

  /** The newest `welcome`'s server facts; null before the first one. */
  serverIdentity(): ServerIdentity | null {
    return this.serverIdentityValue
  }

  /** Server clock minus ours (ms), or null before a pong carried the server's clock. */
  clockSkewMs(): number | null {
    return this.clockSkew?.skewMs ?? null
  }

  private noteClockSkew(sentAt: number, receivedAt: number, serverTime: number): void {
    const rttMs = receivedAt - sentAt
    if (this.clockSkew && rttMs >= this.clockSkew.rttMs) return
    // The server read its clock about halfway through the round-trip. Rounded
    // to 10 ms: finer than that is noise inside the round-trip's own error.
    const skewMs = Math.round((serverTime - (sentAt + rttMs / 2)) / 10) * 10
    const moved = this.clockSkew?.skewMs !== skewMs
    this.clockSkew = { skewMs, rttMs }
    if (moved) this.emit('clockSkew', skewMs)
  }

  /**
   * Seed the entity lists from a persisted local replica (hydrate-first paint,
   * docs/spec/thin-client-replica.md §2.2) and notify observers, so an offline
   * reload shows last-known data before — or without — the network answering.
   * A no-op once server truth has landed (any completed changesSince): the
   * replica is a cache and never argues with the server (spec invariant 1).
   */
  seedMetadata(seed: {
    issueProjections?: SlimIssueProjection[]
    issueDeps?: IssueDepProjection[]
    repos?: RepoProjection[]
  }): void {
    // The three POD-796/POD-822 kinds [POD-822]: seed the hub's in-memory lists
    // from the persisted replica so a warm-reload DELTA applies onto them rather
    // than onto empty lists. Optional + `?? []` so an embedder that predates them
    // seeds exactly as before.
    this.issueProjectionList = seed.issueProjections ?? []
    this.issueDepList = seed.issueDeps ?? []
    this.repoList = seed.repos ?? []
    // Emit-only-when-non-empty, unlike sessions/issues above: consumers default
    // these three kinds to empty, so an empty seed emit is a no-op — and after a
    // server-side flag rollback a stale persisted replica gets its emptying
    // event from the next delta/reconcile, not from the seed [POD-822].
    if (this.issueProjectionList.length > 0) this.emit('issueProjections', this.issueProjectionList)
    if (this.issueDepList.length > 0) this.emit('issueDeps', this.issueDepList)
    if (this.repoList.length > 0) this.emit('repos', this.repoList)
  }

  /**
   * FOLLOW A CONVERSATION FROM A POSITION (POD-9057). `fromRev` answers the rev of the session's
   * item store the observer holds; it is asked each time the hub follows: now, on every
   * reconnect, and on `refollow()`. The first observer sends `transcriptSubscribe`; the last one
   * leaving sends `transcriptUnsubscribe`.
   *
   * The observer gets `subscribing` before each follow the hub sends (what comes next is a
   * catch-up, in rev order with gaps), then `items` frames, `following` when the catch-up is
   * done, `items` pushes after it, and `reread` when the server asks for a fresh page. Several
   * observers of one session share one follow, from the lowest rev any of them holds: an item one
   * of them already has arrives again and replaces itself.
   *
   * Only `subscribing` is delivered synchronously (when connected); items always come later.
   */
  followTranscript(
    sessionId: SessionId,
    fromRev: () => number,
    listener: (event: TranscriptFollowEvent) => void,
  ): TranscriptFollow {
    let entry = this.transcripts.get(sessionId)
    if (!entry) {
      const observers = new Map<(event: TranscriptFollowEvent) => void, () => number>()
      const off = this.on('transcriptFollow', (sid, event) => {
        if (sid !== sessionId) return
        for (const observer of [...observers.keys()]) observer(event)
      })
      entry = { observers, off }
      this.transcripts.set(sessionId, entry)
    }
    entry.observers.set(listener, fromRev)
    // A new observer needs the catch-up from its own rev: follow again.
    this.refollowTranscript(sessionId)
    return {
      refollow: () => {
        if (this.transcripts.get(sessionId)?.observers.has(listener))
          this.refollowTranscript(sessionId)
      },
      close: () => {
        const current = this.transcripts.get(sessionId)
        if (!current?.observers.delete(listener)) return
        if (current.observers.size > 0) return
        current.off()
        this.transcripts.delete(sessionId)
        if (this.connectedFlag) this.sendRaw({ type: 'transcriptUnsubscribe', sessionId })
      },
    }
  }

  /** Follow the session again from the lowest rev its observers hold (when connected). */
  private refollowTranscript(sessionId: SessionId): void {
    const entry = this.transcripts.get(sessionId)
    if (!entry || !this.connectedFlag) return
    let fromRev = Number.POSITIVE_INFINITY
    for (const rev of entry.observers.values()) fromRev = Math.min(fromRev, rev())
    if (!Number.isFinite(fromRev) || fromRev < 0) fromRev = 0
    for (const observer of [...entry.observers.keys()]) observer({ kind: 'subscribing' })
    this.sendRaw({ type: 'transcriptSubscribe', sessionId, fromRev: Math.floor(fromRev) })
  }

  /**
   * Attention events (agent needs the human) — the app turns these into notifications.
   * @deprecated Use `on('attention', cb)`.
   */
  onAttention(cb: (e: AttentionEvent) => void): () => void {
    return this.on('attention', cb)
  }

  /**
   * Subscribe to draft changes broadcast by other clients/devices. Returns an unsubscribe.
   * @deprecated Use `on('sessionDraft', cb)`.
   */
  onSessionDraft(cb: (sessionId: SessionId, text: string) => void): () => void {
    return this.on('sessionDraft', cb)
  }

  /** Publish this client's in-progress draft for a session to the server. */
  sendSessionDraft(sessionId: SessionId, text: string): void {
    if (this.connectedFlag) this.sendRaw({ type: 'setSessionDraft', sessionId, text })
  }

  /**
   * Publish a VERSIONED draft edit (Draft Sync v2 wire), naming the rev it was
   * typed against so the server can arbitrate it against other replicas.
   *
   * Returns whether the frame actually went out. That return value is the whole
   * difference from `sendSessionDraft` above, and it is not a nicety: a draft
   * frame dropped on a closed socket is text the server will never hear about,
   * and the caller can only keep it dirty and re-offer it on reconnect if it is
   * TOLD. Silently returning void here is the shape POD-2045 lost text through.
   */
  sendDraftEdit(sessionId: SessionId, baseRev: number, text: string): boolean {
    if (!this.connectedFlag) return false
    this.sendRaw({ type: 'draftEdit', sessionId, baseRev, text })
    return true
  }
  /** Submit a user-pasted loopback callback to the daemon that owns the session. */
  submitOpenUrlCallback(sessionId: SessionId, requestId: string, url: string): void {
    this.sendRaw({
      type: 'sessionOpenUrlCallback',
      sessionId,
      requestId,
      url,
    })
  }

  /** Dismiss and revoke a pending browser-open request. */
  dismissOpenUrl(sessionId: SessionId, requestId: string): void {
    this.sendRaw({
      type: 'sessionOpenUrlDismiss',
      sessionId,
      requestId,
    })
  }

  subscriptionSnapshot(): readonly ClientSubscription[] {
    return this.subscriptionRegistry.snapshot()
  }

  subscribeRoom(room: RoomRef, payload?: PresencePayload): () => void {
    const fresh = this.subscriptionRegistry.subscribeRoom(room, payload, this.lastVisible)
    if (fresh && this.connectedFlag) this.sendPresenceFrame({ type: 'presenceSubscribe', room })
    if (this.connectedFlag) {
      this.sendPresenceFrame({
        type: 'presenceUpdate',
        room,
        ...(payload !== undefined ? { payload } : {}),
        visible: this.lastVisible,
      })
    }
    return () => {
      if (!this.subscriptionRegistry.unsubscribeRoom(room)) return
      if (this.connectedFlag) this.sendPresenceFrame({ type: 'presenceUnsubscribe', room })
    }
  }

  publishPresence(room: RoomRef, payload: PresencePayload): boolean {
    if (!presencePayloadWithinBudget(payload)) return false
    if (!this.subscriptionRegistry.updateRoom(room, payload, this.lastVisible)) return false
    return this.sendPresenceFrame({
      type: 'presenceUpdate',
      room,
      payload,
      visible: this.lastVisible,
    })
  }

  /** Report page visibility; the server's smart router skips mobile push while visible. */
  setVisible(visible: boolean): void {
    this.lastVisible = visible
    this.sendWindowVisibility()
    this.subscriptionRegistry.updateVisibility(visible)
    for (const subscription of this.subscriptionRegistry.snapshot()) {
      if (subscription.room === undefined) continue
      this.sendPresenceFrame({
        type: 'presenceUpdate',
        room: subscription.room,
        ...(subscription.payload !== undefined ? { payload: subscription.payload } : {}),
        visible,
      })
    }
  }

  /** Check every 20 seconds; the server renews only in the lease's last 30 seconds. */
  private sendWindowVisibility(): void {
    if (!this.connectedFlag) return
    this.lastWindowVisibilityAt = Date.now()
    this.sendRaw({ type: 'presence', visible: this.lastVisible })
  }

  /**
   * Report which sessions this client renders (`visible`) and which one has input
   * focus (`focused`). The server unions this across clients to prioritize PTY output
   * relay (focused/visible live; the rest coalesced). Stored and re-asserted on reconnect.
   *
   * `modes` (optional) maps each visible session to its rendered mode (native terminal
   * vs chat). It's wired through so the server has the signal; it does NOT change
   * relay/coalescing behavior.
   */
  setViewState(
    visible: SessionId[],
    focused: SessionId | null,
    modes?: Record<string, 'native' | 'chat'>,
  ): void {
    this.baseViewState = modes ? { visible, focused, modes } : { visible, focused }
    this.publishViewState()
  }

  /**
   * Register one actively rendered session independently of the desktop layout
   * store. The returned release is idempotent. This is a live lease: callers
   * release it on blur/background/unmount, and reconnect reasserts only leases
   * that are still held.
   */
  registerRenderedSession(
    sessionId: SessionId,
    options: { mode: 'native' | 'chat'; focused?: boolean },
  ): () => void {
    const leaseId = this.nextRenderedSessionLease++
    this.renderedSessionLeases.set(leaseId, {
      sessionId,
      mode: options.mode,
      focused: options.focused ?? false,
    })
    this.publishViewState()
    let released = false
    return () => {
      if (released) return
      released = true
      this.renderedSessionLeases.delete(leaseId)
      this.publishViewState()
    }
  }

  private publishViewState(): void {
    const visible = [...this.baseViewState.visible]
    let focused = this.baseViewState.focused
    let modes = this.baseViewState.modes ? { ...this.baseViewState.modes } : undefined

    for (const lease of this.renderedSessionLeases.values()) {
      if (!visible.includes(lease.sessionId)) visible.push(lease.sessionId)
      modes ??= {}
      // A live native renderer is geometry-relevant and therefore wins over a
      // simultaneous chat projection for the same session.
      if (lease.mode === 'native' || modes[lease.sessionId] === undefined) {
        modes[lease.sessionId] = lease.mode
      }
      if (lease.focused) focused = lease.sessionId
    }

    // Omit `modes` entirely when neither source supplied one so the legacy wire
    // shape remains byte-identical for old callers.
    this.lastViewState = modes ? { visible, focused, modes } : { visible, focused }
    if (this.connectedFlag) this.sendRaw({ type: 'viewState', ...this.lastViewState })
  }

  /**
   * TAB RELEASE (POD-4435): report that this client closed its last tab for
   * the session, so the server can run the shell lifetime policy on it.
   * Fire-and-forget and never re-asserted: a release is an edge, not state —
   * replaying it on reconnect could kill a shell the operator reopened while
   * offline. Dropped while offline for the same reason.
   */
  reportTabRelease(sessionId: SessionId): void {
    if (this.connectedFlag) this.sendRaw({ type: 'tabRelease', sessionId })
  }

  connectionHealth(): ConnectionHealth {
    return this.health
  }

  /** @deprecated Use `on('connectionHealth', cb)` (no replay — read `connectionHealth()`). */
  onConnectionHealth(cb: (h: ConnectionHealth) => void): () => void {
    const off = this.on('connectionHealth', cb)
    cb(this.health)
    return off
  }

  private evaluateHealth(publishUnchanged = false): void {
    const next = this.computeHealth()
    if (
      !publishUnchanged &&
      next.status === this.health.status &&
      next.rttMs === this.health.rttMs &&
      next.reason === this.health.reason
    )
      return
    // A status that merely re-confirms keeps its start time — `since` marks the
    // transition, not the latest re-evaluation.
    const wentDown = next.status === 'down' && this.health.status !== 'down'
    this.health = next.status === this.health.status ? { ...next, since: this.health.since } : next
    // THE CONNECTION WAS DECLARED LOST (D20): by the health rule, on a closed
    // socket or an open one whose pongs ran late. Every held value goes
    // unknown, keeping its last value for "last seen", and every key is owed a
    // new ask: the hub is the one place that marks them, and so the one place
    // that asks again.
    if (wentDown) {
      for (const entry of this.subscriptionRegistry.markTopicsUnknown(this.health.since)) {
        this.notifyTopic(entry)
      }
      this.activityFeed.lost()
    }
    this.askTopics()
    this.emit('connectionHealth', this.health)
  }

  private computeHealth(): ConnectionHealth {
    const since = Date.now()
    if (this.workspaceClose !== undefined)
      return { status: 'down', rttMs: null, since, reason: this.workspaceClose }
    if (!this.connectedFlag) {
      // Before the first connection the fatal-error page owns the messaging; a red
      // dot on top of it (or during the initial load) would be noise.
      return { status: this.everConnected ? 'down' : 'ok', rttMs: null, since }
    }
    const oldest = this.pingQueue[0]
    if (oldest !== undefined) {
      const waitedMs = Date.now() - oldest
      if (waitedMs >= this.pingDownAfterMs())
        return { status: 'down', rttMs: this.lastRttMs, since }
      if (waitedMs >= PING_DEGRADED_AFTER_MS)
        return { status: 'degraded', rttMs: this.lastRttMs, since }
    }
    if (this.lastRttMs !== null && this.lastRttMs >= DEGRADED_RTT_MS) {
      return { status: 'degraded', rttMs: this.lastRttMs, since }
    }
    return { status: 'ok', rttMs: this.lastRttMs, since }
  }

  /** @internal Used by SessionConnection to send its sessionId-tagged messages. */
  _send(msg: Parameters<typeof encode>[0]): void {
    this.sendRaw(msg)
  }

  /** @internal Input path: send now if connected, else queue for flush on
   *  reconnect so a blip doesn't silently drop keystrokes. */
  _sendInput(msg: InputIntent): void {
    this.inputQueue.push(msg.sessionId, msg.data)
    if (this.connections.get(msg.sessionId)?._isInputSpectator())
      this.inputQueue.refuse(msg.sessionId)
  }

  /** @internal An attach or controller reply can release waiting input. */
  _flushInput(): void {
    this.inputQueue.flush()
  }
  _refuseInput(sessionId: SessionId): void {
    this.inputQueue.refuse(sessionId)
  }

  private encodeInput(msg: InputIntent & { input: TerminalInputReceipt }): InputWire {
    const payload = utf8Encoder.encode(msg.data)
    if (this.inputBinaryTransport && this.inputBinaryAcknowledged) {
      const metadata: ClientPtyInputMetadata = {
        v: 1,
        type: 'ptyInput',
        sessionId: msg.sessionId,
        input: msg.input,
      }
      return encodeBinaryEnvelope(metadata, payload)
    }
    return { ...msg, data: bytesToBase64(payload) }
  }

  /**
   * Principal rebinding seam. This instance is terminal after release: callers
   * construct a fresh hub after authentication changes, so no room, attach,
   * input, transcript cursor or transport-derived identity can cross users.
   */
  releasePrincipal(): void {
    this.subscriptionRegistry.clearForPrincipalChange()
    for (const entry of this.transcripts.values()) entry.off()
    this.transcripts.clear()
    this.connections.clear()
    this.terminalAttachDenials.clear()
    this.clientIdValue = ''
    this.preOpenQueue.length = 0
    this.dispose()
  }

  dispose(): void {
    this.intentionalClose = true
    this.disposed = true
    this.resolving = undefined
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.stopHeartbeat()
    this.socket?.close()
    this.socket = undefined
    this.companion?.dispose()
    this.connectedFlag = false
    this.inputBinaryTransport = false
    this.inputBinaryAcknowledged = false
    this.inputQueue.clear()
    this.preOpenQueue.length = 0
    this.notifyConnections()
  }

  private rejectBinaryFrame(socket: WebSocketLike, err: unknown): void {
    log.warn('closing a socket after a binary protocol violation', { err })
    this.recordSkew({ refusedFrames: 1, error: err })
    this.invalidSockets.add(socket)
    this.connectedFlag = false
    this.inputBinaryAcknowledged = false
    this.stopHeartbeat()
    socket.close()
  }

  private route(raw: string): void {
    let msg: ServerMessageLenient | null
    try {
      // Lenient parse: for the collection-bearing messages, one poisoned element
      // (e.g. a session with an out-of-enum agentKind) is quarantined instead of
      // failing the whole batch — otherwise a single bad row blanks an entire list.
      const result = parseServerMessageLenient(raw)
      msg = result.message
      if (result.dropped > 0) {
        // Never silent: a swallowed drop here was what turned a one-row data bug into
        // an invisible, blank-UI outage. Make every quarantine observable.
        log.warn('quarantined invalid item(s) in a server message', {
          dropped: result.dropped,
          type: msg?.type ?? '?',
        })
        this.recordSkew({ quarantined: result.dropped })
      }
      if (!msg) return
      // Saved data is the feed socket's (POD-7768): one that slipped past
      // `SAVED_DATA_FRAME` (other spacing) is dropped here, parsed but unapplied.
      if (isSavedDataFrame(msg)) return
      this.dispatchServerMessage(msg, { dropped: result.dropped })
    } catch (err) {
      // A REFUSED frame — the envelope, not a row. On the bootstrap path this is
      // the whole world, so it goes on the record as well as into the console:
      // POD-1610 is the incident where the console line was the only trace and
      // the user's evidence was a blank screen. `warn` deliberately: it is the
      // client console sink's default threshold, so the visibility that incident
      // bought survives the move off `console`.
      log.warn('dropped an unparseable server message', { err })
      this.recordSkew({ refusedFrames: 1, error: err })
      return
    }
  }

  /**
   * Fold one drop into the running tally and tell anyone watching.
   *
   * Emits on EVERY drop rather than only on the first: a UI that shows a count
   * needs it to move, and a subscriber that mounts late (the banner renders after
   * the first bootstrap fails, which is exactly when this fires) would otherwise
   * see nothing until a second, unrelated failure.
   */
  private recordSkew(drop: {
    quarantined?: number
    refusedFrames?: number
    error?: unknown
  }): void {
    const prior = this.skew
    this.skew = {
      quarantined: (prior?.quarantined ?? 0) + (drop.quarantined ?? 0),
      refusedFrames: (prior?.refusedFrames ?? 0) + (drop.refusedFrames ?? 0),
      firstError: prior?.firstError ?? (drop.error === undefined ? undefined : String(drop.error)),
      since: prior?.since ?? Date.now(),
    }
    this.emit('wireSkew', this.skew)
  }

  /** The running tally of what this build could not read, or null if it has read
   *  everything the server has sent. */
  wireSkew(): WireSkew | null {
    return this.skew
  }

  /** Subscribe to {@link wireSkew}, replaying the current tally if there is one —
   *  a banner that mounts after the failure must still show it. */
  onWireSkew(cb: (skew: WireSkew) => void): () => void {
    if (this.skew) cb(this.skew)
    return this.on('wireSkew', cb)
  }

  /**
   * Total dispatch over the parsed ServerMessage union: the
   * handler table is a mapped type over `ServerMessage['type']`, so adding a
   * message type to the protocol breaks compilation HERE until it is handled —
   * the hand-written if-ladder this replaces could silently ignore one.
   */
  private readonly dispatchServerMessage = createDispatcher<
    RequestSocketMessage,
    { dropped: number }
  >({
    pong: (msg) => {
      // Liveness was already recorded in onmessage; here the pong closes out the
      // oldest in-flight ping to yield a round-trip sample.
      const sentAt = this.pingQueue.shift()
      if (sentAt !== undefined) {
        const receivedAt = Date.now()
        this.lastRttMs = receivedAt - sentAt
        this.rttSamples = [...this.rttSamples, this.lastRttMs].slice(-RTT_SAMPLES)
        if (typeof msg.serverTime === 'number')
          this.noteClockSkew(sentAt, receivedAt, msg.serverTime)
        this.armStaleTimer()
        this.evaluateHealth()
      }
    },
    // POD-8459: the server dropped frames past this socket's rate (at most one notice a second).
    // Advisory: a socket that stays over is closed with 4431 and redials after a pause.
    rateLimited: (msg) => {
      log.info('the server dropped frames over this socket’s rate limit', {
        limit: msg.limit,
        retryAfterMs: msg.retryAfterMs,
      })
    },
    welcome: (msg) => {
      this.workspaceClose = undefined
      this.retryNotBefore = 0
      this.evaluateHealth(true)
      this.clientIdValue = msg.clientId
      this.inputWelcomed = true
      this.inputBinaryAcknowledged =
        this.inputBinaryTransport && msg.caps?.includes(CAP_TERMINAL_INPUT_BINARY_V1) === true
      this.inputQueue.transport('ready')
      if (msg.caps?.includes(CAP_TOPICS_V1) === true && msg.accountUser !== undefined) {
        this.holdAccountEvents(msg.accountUser)
      }
      if (msg.serverBuild !== undefined || msg.serverFeatures !== undefined) {
        this.serverIdentityValue = {
          ...(msg.serverBuild !== undefined ? { build: msg.serverBuild } : {}),
          ...(msg.serverFeatures !== undefined ? { features: msg.serverFeatures } : {}),
        }
        this.emit('serverIdentity', this.serverIdentityValue)
      }
      this.notifyConnections()
      this.emit('link', 'welcomed')
    },
    terminalInputResult: (msg) => {
      if (msg.outcome === 'accepted') this.connections.get(msg.sessionId)?._reached()
      this.inputQueue.result(msg)
    },
    // POD-1081: attach/requestControl refusal. Unauthorized is sticky so we do
    // not retry a principal that cannot see the session or use its machine.
    terminalOutcome: (msg) => {
      if (msg.outcome === 'unauthorized') {
        this.inputQueue.clear(msg.sessionId)
        this.terminalAttachDenials.add(msg.sessionId)
      }
      this.connections.get(msg.sessionId)?._outcome(msg.outcome)
    },
    presenceRoomState: (msg) => {
      this.emit('presenceRoomState', msg)
    },
    presenceRoomDelta: (msg) => {
      this.emit('presenceRoomDelta', msg)
    },
    presenceRoomClosed: (msg) => {
      this.emit('presenceRoomClosed', msg)
    },
    // PRE-TOPICS FRAME (POD-6680 removes it). The server sends it to a client
    // with topics.v1 only as the pre-hello bootstrap; host metrics arrive on
    // `machine.metrics:<id>` topics, so there is nothing to keep from it.
    hostMetricsChanged: () => {},
    topicSnapshot: (msg) => this.applyTopicFrame(msg),
    topicUpdate: (msg) => this.applyTopicFrame(msg),
    topicEvent: (msg) => this.applyTopicFrame(msg),
    topicClosed: (msg) => this.applyTopicFrame(msg),
    // The activity feed (POD-8049): applied here, on the control path, like topic frames.
    activityFeedSnapshot: (msg) => this.activityFeed.apply(msg),
    activityFeedUpdate: (msg) => this.activityFeed.apply(msg),
    activityFeedClosed: (msg) => this.activityFeed.apply(msg),
    attentionEvent: (msg) => {
      this.emit('attention', { sessionId: msg.sessionId, title: msg.title, body: msg.body })
    },
    serverRelocation: (msg) => {
      // Every client follows through its one adopt (POD-5921): `followHub` listens
      // here. There is no built-in rewrite any more — dialling the target without
      // the client's credentials is how a phone used to lose its login.
      if (!this.eventObservers.get('serverRelocation')?.size) {
        log.warn('server announced a move, but nothing here follows it', {
          transferId: msg.transferId,
        })
        return
      }
      this.emit('serverRelocation', {
        publicUrl: msg.publicUrl,
        transferId: msg.transferId,
        ...(msg.claimToken ? { claimToken: msg.claimToken } : {}),
        ...(msg.workspaceSlug ? { workspaceSlug: msg.workspaceSlug } : {}),
      })
    },
    setLogLevel: (msg) => {
      // APPLIED HERE, not emitted for an app to wire (POD-1920). Every client
      // that speaks this protocol runs this hub, and a per-app subscription is
      // one composition root away from a feature that ships inert on the
      // platform whose author forgot it — which for a diagnostic knob would
      // mean an operator raising a phone that never hears them, with nothing
      // failing to say so. `applyServerLogLevel` is a no-op before client
      // logging is installed.
      applyServerLogLevel({ level: msg.level, ...(msg.ttlMs ? { ttlMs: msg.ttlMs } : {}) })
    },
    sessionOpenUrl: (msg) => {
      this.emit('openUrl', msg)
    },
    sessionOpenUrlResult: (msg) => {
      this.emit('openUrlResult', msg)
    },
    turnPreview: (msg) => {
      // A pure forward: no cursor to track and nothing to accumulate, because
      // every frame is the whole preview. The consumer applies newest-wins.
      this.emit('turnPreview', msg.sessionId, msg)
    },
    transcriptItems: (msg) => {
      this.emit('transcriptFollow', msg.sessionId, { kind: 'items', items: msg.items })
    },
    transcriptFollowing: (msg) => {
      this.emit('transcriptFollow', msg.sessionId, { kind: 'following', rev: msg.rev })
    },
    transcriptReread: (msg) => {
      this.emit('transcriptFollow', msg.sessionId, { kind: 'reread' })
    },
    sessionDraftChanged: (msg) => {
      // Forward the stamp only when the server actually made one. `rev` is the
      // load-bearing field; origin/editedAt ride along for diagnostics.
      if (msg.rev === undefined) {
        this.emit('sessionDraft', msg.sessionId, msg.text)
        return
      }
      this.emit('sessionDraft', msg.sessionId, msg.text, {
        rev: msg.rev,
        ...(msg.origin !== undefined ? { origin: msg.origin } : {}),
        ...(msg.editedAt !== undefined ? { editedAt: msg.editedAt } : {}),
      })
    },
    // Session-scoped terminal stream: forwarded to the matching SessionConnection
    // (or dropped when no view is attached — same as the old fall-through arm).
    attached: (msg) => this.forwardToSession(msg),
    outputFrame: (msg) => this.forwardToSession(msg),
    controllerChanged: (msg) => this.forwardToSession(msg),
    geometry: (msg) => this.forwardToSession(msg),
    agentExit: (msg) => this.forwardToSession(msg),
  })

  private forwardToSession(msg: SessionScopedServerMessage): void {
    this.connections.get(msg.sessionId)?._ingest(msg)
  }

  private forwardBinaryOutput(metadata: PtyOutputBinaryMetadata, payload: Uint8Array): void {
    // A missing/detached session is session-level state, not a framing error.
    this.connections.get(metadata.sessionId)?._ingestBinaryOutput(metadata, payload)
  }

  /**
   * THE ONE TOPIC ASK (POD-6945). Every held key remembers the socket it was
   * last asked on; this sends `topicSubscribe` for each one not asked on the
   * current socket, whenever that socket is open and the connection is not
   * declared lost. Nothing else asks. Every event that can make a key miss or
   * distrust its value only makes it unasked: a new socket (the server forgot
   * the old one's keys), a declared loss (`markTopicsUnknown`), a `transient`
   * close (asked on the next heartbeat), an access move for every closed key
   * (`onAccessMoved`), a fresh holder, a `refreshTopic`. Each is answered.
   */
  private askTopics(): void {
    const socket = this.socket
    if (!this.connectedFlag || socket === undefined || this.invalidSockets.has(socket)) return
    if (this.health.status === 'down') return
    for (const frame of this.subscriptionRegistry.topicsToAsk(socket)) {
      socket.send(JSON.stringify(frame))
    }
    const feed = this.activityFeed.toAsk(socket)
    if (feed) socket.send(JSON.stringify(feed))
  }

  /**
   * A topic release goes out only on an open socket and is never queued: a
   * socket that never carried the key holds nothing to release.
   */
  private sendTopicFrame(frame: TopicClientMessage | ActivityFeedClientMessage): void {
    const socket = this.socket
    if (!this.connectedFlag || socket === undefined || this.invalidSockets.has(socket)) return
    socket.send(JSON.stringify(frame))
  }

  /**
   * Topic frames are applied HERE, synchronously, on the control path: they
   * never wait behind the feed's yielding task queue (D20).
   */
  private applyTopicFrame(msg: TopicServerMessage): void {
    const ref = parseTopicKey(msg.key)
    if (!ref || !isTopicKind(ref.kind)) return
    const entry = this.subscriptionRegistry.topic(ref.kind, ref.id)
    // A frame for a key nobody holds any more: the release is already on its way.
    if (!entry) return
    switch (msg.type) {
      case 'topicSnapshot': {
        const payload = this.topicPayload(entry, msg.payload)
        this.subscriptionRegistry.applyTopicSnapshot(entry, msg.position, payload, msg)
        this.notifyTopic(entry)
        return
      }
      case 'topicUpdate': {
        const payload = this.topicPayload(entry, msg.payload)
        if (this.subscriptionRegistry.applyTopicUpdate(entry, msg.position, payload, msg)) {
          this.notifyTopic(entry)
        }
        return
      }
      case 'topicEvent': {
        const payload = this.topicPayload(entry, msg.payload)
        if (payload === undefined) return
        for (const listener of [...entry.listeners]) listener.onEvent?.(payload)
        return
      }
      case 'topicClosed':
        if (msg.reason === 'transient') {
          // The server shed this key under pressure, or could not decide it: it
          // is owed a new ask, sent by the next heartbeat (`startHeartbeat`).
          this.subscriptionRegistry.forgetTopicAsk(entry)
          return
        }
        this.subscriptionRegistry.closeTopic(entry, msg.reason)
        this.notifyTopic(entry)
        return
      default:
        msg satisfies never
    }
  }

  /** A payload that does not match its kind is treated as unknown, never applied. */
  private topicPayload(entry: TopicEntry, payload: unknown): unknown {
    if (payload === undefined) return undefined
    const parsed = parseTopicPayload(entry.kind, payload)
    if (parsed === undefined)
      log.warn('dropped a topic payload that does not match its kind', { key: entry.key })
    return parsed
  }

  private notifyTopic(entry: TopicEntry): void {
    for (const listener of [...entry.listeners]) listener.onState?.(entry.state)
  }

  /**
   * `account.events:<self>` for this hub's lifetime (D26). Each notice is the
   * pre-topics frame it replaces, so it goes through the same handler.
   */
  private accountEventsHeld = false
  private holdAccountEvents(user: string): void {
    if (this.accountEventsHeld) return
    this.accountEventsHeld = true
    this.subscribeTopic('account.events', user, {
      onEvent: (event) => {
        this.dispatchServerMessage(event, { dropped: 0 })
      },
    })
  }

  private sendPresenceFrame(frame: PresenceRoomClientMessage): boolean {
    const socket = this.socket
    if (!this.connectedFlag || socket === undefined || this.invalidSockets.has(socket)) return false
    if ((socket.bufferedAmount ?? 0) >= PRESENCE_OUTBOUND_BUDGET_BYTES) return false
    socket.send(JSON.stringify(frame))
    return true
  }

  private notifyConnections(): void {
    if (!this.connectedFlag) {
      this.inputWelcomed = false
      this.inputQueue.transport('pending')
    }
    for (const c of this.connections.values()) c._notifyHubChange()
  }

  private sendRaw(msg: Parameters<typeof encode>[0] | Uint8Array): void {
    const currentSocket = this.socket
    if (currentSocket !== undefined && this.invalidSockets.has(currentSocket)) {
      if (!(msg instanceof Uint8Array) && this.preOpenQueue.length < INPUT_QUEUE_CAP)
        this.preOpenQueue.push(msg)
      return
    }
    if (msg instanceof Uint8Array) {
      const socket = currentSocket
      if (!this.connectedFlag || socket === undefined) return
      if (typeof socket.sendBinary === 'function') {
        socket.sendBinary(msg)
      } else {
        ;(socket.send as unknown as (data: Uint8Array) => void).call(socket, msg)
      }
      return
    }
    // Only send on an OPEN socket. connectedFlag is true exactly between onopen and
    // close, so a send issued while the socket is still CONNECTING (or already
    // closing) is queued instead of throwing InvalidStateError — the crash that
    // otherwise tears down the whole connection over a slow link. onopen flushes it.
    if (this.connectedFlag) {
      this.socket?.send(encode(msg))
    } else if (this.socket && this.preOpenQueue.length < INPUT_QUEUE_CAP) {
      this.preOpenQueue.push(msg)
    }
  }
}

/** The ServerMessage members addressed to a single session's terminal stream —
 *  the subset the hub forwards into SessionConnection._ingest. */
export type SessionScopedServerMessage = Extract<
  ServerMessage,
  { type: 'attached' | 'outputFrame' | 'controllerChanged' | 'geometry' | 'agentExit' }
>

/** A per-session view of the hub: tagged sends + the session's authoritative state. */
export class SessionConnection {
  readonly sessionId: SessionId
  private readonly hub: SocketHub
  private cb: SessionCallbacks
  private inputAttached = false
  private restoreControl = false
  /**
   * A claim for control is on its way and the server has not answered it
   * (POD-9256). Input typed behind it is sent, not judged by the controller this
   * client still knows: the server handles one socket's frames in order, so it
   * settles the claim first and then accepts or rejects that input.
   */
  private claiming = false
  private controllerId: string | null = null
  private controllerIdentity: PresenceIdentity | null = null
  private outcome: TerminalOutcome | null = null
  private cols: number | undefined
  private rows: number | undefined
  private epoch = 0
  /** What the last attach said about the session's durable output counter. An
   *  older server omits the flag; that reads as "already produced", so the
   *  silent-startup affordance stays off rather than firing on no evidence. */
  private attachOutputSeen = true
  /** A frame that draws something has landed on THIS connection (a picture of an
   *  empty grid does not: the PTY printed nothing). Latched separately from
   *  the attach flag so a later attach can never un-see output we rendered. */
  private frameSeen = false
  private readonly echo = new EchoLatencyTracker()

  constructor(hub: SocketHub, sessionId: SessionId, cb: SessionCallbacks) {
    this.hub = hub
    this.sessionId = sessionId
    this.cb = cb
  }

  setCallbacks(cb: SessionCallbacks): void {
    this.cb = cb
  }

  sendInput(bytes: string, inputEventAt?: number): void {
    if (this.echo.enabled()) this.echo.onInput(inputEventAt ?? interactionNow())
    this.hub._sendInput({ type: 'input', sessionId: this.sessionId, data: bytes })
  }

  /** Enable/disable and reset the opt-in input→paint collector. */
  setEchoLatencyEnabled(enabled: boolean): void {
    this.echo.setEnabled(enabled)
  }

  /** Whether the next xterm render needs a browser-paint confirmation. */
  echoPaintPending(): boolean {
    return this.echo.awaitingPaint()
  }

  /** Close pending samples after xterm rendered and the browser crossed paint. */
  markEchoPaint(): void {
    this.echo.onPaint(interactionNow())
  }

  /** Input-event→paint latency over the last 30s — see {@link EchoLatencyTracker}. */
  echoLatency(): EchoLatencyStats {
    return this.echo.stats(interactionNow())
  }

  /**
   * THE ONE MESSAGE A VIEWER SENDS ABOUT SIZE (POD-3239 B4; POD-3190 rev 3).
   *
   * A statement of this viewer's measured box, optionally with a control claim.
   * It changes nothing here: the grid in {@link state} moves only when the
   * server says so, and there is nothing pending to publish, because an ask the
   * host refuses is never answered. No `seq` either — one ordered socket needs
   * no watermark.
   */
  sendViewportRequest(request: ViewportStatement): void {
    if (request.claimControl) this.noteClaim()
    this.hub._send({
      type: 'viewportRequest',
      sessionId: this.sessionId,
      geometry: { ...request.geometry },
      visible: request.visible,
      mode: request.mode,
      claimControl: request.claimControl,
    })
  }

  /** Claim control without stating a box (the desktop's "take control"). */
  requestControl(): void {
    this.noteClaim()
    this.hub._send({ type: 'requestControl', sessionId: this.sessionId })
  }

  /** The controller's own claim changes nothing, so the server never answers it. */
  private noteClaim(): void {
    if (this.state().role === 'spectator') this.claiming = true
  }

  redraw(): void {
    this.hub._send({ type: 'redrawRequest', sessionId: this.sessionId })
  }

  state(): ConnectionState {
    const clientId = this.hub.clientId
    return {
      connected: this.hub.connected,
      clientId,
      controllerId: this.controllerId,
      controllerIdentity: this.controllerIdentity,
      outcome: this.outcome,
      sessionId: this.sessionId,
      role: clientId !== '' && clientId === this.controllerId ? 'controller' : 'spectator',
      cols: this.cols,
      rows: this.rows,
      epoch: this.epoch,
      outputSeen: this.attachOutputSeen || this.frameSeen,
    }
  }

  /** @internal Hub-internal: apply a session-scoped server message. */
  _ingest(msg: SessionScopedServerMessage): void {
    this.dispatchSessionMessage(msg, undefined)
  }

  /** @internal Hub-internal: apply validated binary PTY output metadata + bytes. */
  _ingestBinaryOutput(metadata: PtyOutputBinaryMetadata, payload: Uint8Array): void {
    this.ingestOutput(metadata.epoch, payload)
  }

  /** Total dispatch over the session-scoped subunion — the same
   *  compile-checked exhaustiveness as the hub's table, replacing the switch. */
  private readonly dispatchSessionMessage = createDispatcher<SessionScopedServerMessage>({
    attached: (msg) => {
      this.inputAttached = true
      this.outcome = null
      this.controllerId = msg.controllerId
      this.controllerIdentity = msg.controllerIdentity ?? null
      this.cols = msg.geometry.cols
      this.rows = msg.geometry.rows
      this.epoch = msg.epoch
      this.attachOutputSeen = msg.outputSeen !== false
      if (this.controllerId === this.hub.clientId) this.claiming = false
      // A claim older than this answer may never have been sent, or came too early to count.
      const claimedEarly = this.claiming
      // Older servers need this reset; host pictures carry RIS in the stream.
      if (msg.resumed !== true) this.cb.onReset?.()
      this.emit()
      this.cb.onAttached?.()
      // Not a new claim: input replayed after a reconnect waits until control is confirmed.
      if (claimedEarly || (this.restoreControl && this.controllerId === null))
        this.hub._send({ type: 'requestControl', sessionId: this.sessionId })
      if (this._isInputSpectator()) this.hub._refuseInput(this.sessionId)
      this.hub._flushInput()
    },
    outputFrame: (msg) => {
      this.ingestOutput(msg.epoch, fromBase64Bytes(msg.data))
    },
    controllerChanged: (msg) => {
      this.controllerId = msg.controllerId
      this.controllerIdentity = msg.controllerIdentity ?? null
      this.cols = msg.geometry.cols
      this.rows = msg.geometry.rows
      this.restoreControl = false
      if (this.controllerId === this.hub.clientId) {
        this.claiming = false
        this._reached()
      }
      if (this._isInputSpectator()) this.hub._refuseInput(this.sessionId)
      this.emit()
      this.hub._flushInput()
    },
    geometry: (msg) => {
      this.cols = msg.cols
      this.rows = msg.rows
      this.emit()
    },
    agentExit: () => {
      this.hub._refuseInput(this.sessionId)
      this.inputAttached = false
      this.claiming = false
      this.emit()
    },
  })

  private ingestOutput(epoch: number, bytes: Uint8Array): void {
    this.epoch = epoch
    this._reached()
    if (this.echo.enabled()) this.echo.onOutput(interactionNow())
    // Latch before emit so the state accompanying the first real bytes is current.
    if (!this.frameSeen) this.frameSeen = drawsSomething(bytes)
    this.emit()
    this.cb.onFrame?.(bytes)
  }

  /** @internal Transport outcome for this session. */
  _outcome(outcome: TerminalOutcome): void {
    this.outcome = outcome
    this.emit()
    this.cb.onOutcome?.(outcome)
  }

  /**
   * @internal Input of this session was given up. Losing it because another
   * device holds control says nothing about the terminal, and the role already
   * says who drives. A refused claim, or a refusal of the controller's own
   * input, means these bytes reached no terminal.
   */
  _inputRefused(): void {
    const claimRefused = this.claiming
    this.claiming = false
    if (!claimRefused && this._isInputSpectator()) return
    this._outcome('unreachable')
  }

  /** @internal The terminal answered, so an earlier 'unreachable' is over. The
   *  server's own refusals ('unauthorized', 'unsupported') stay. */
  _reached(): void {
    if (this.outcome !== 'unreachable') return
    this.outcome = null
    this.emit()
  }

  /** @internal Another device drives, and this one has not asked to. */
  _isInputSpectator(): boolean {
    return (
      this.inputAttached &&
      !this.claiming &&
      this.controllerId !== null &&
      this.controllerId !== this.hub.clientId
    )
  }

  _canSendInput(): boolean {
    return (
      this.inputAttached &&
      this.hub.clientId !== '' &&
      (this.claiming || this.controllerId === this.hub.clientId)
    )
  }

  /** @internal Hub-internal: connection/clientId changed → recompute role. */
  _notifyHubChange(): void {
    if (!this.hub.connected) {
      if (this.controllerId === this.hub.clientId && this.hub.clientId !== '')
        this.restoreControl = true
      this.inputAttached = false
      // The answer died with the socket. Another device may drive by the time a new one opens.
      this.claiming = false
    }
    this.emit()
  }

  private emit(): void {
    this.cb.onState?.(this.state())
  }
}

const CONTROLS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal control sequences.
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[ -/]*[0-~]|[\x00-\x20\x7f]/g
/** A foreground or underline colour's own numbers, which are no attributes. */
const COLOUR_VALUES = /[345]8(?:;5;\d+|;2;\d+;\d+;\d+|:[\d:]*)/g
/** Reverse video or a background: blank cells drawn with it can be seen. */
const PAINTS_BLANKS = /[[;](?:7|4[0-8]|10[0-7])(?=[;m])/

/**
 * Whether these bytes put anything on the screen: a character, or colour behind
 * blank cells. Any byte that is not plainly control counts, so a sequence cut
 * between two frames may count early but never hides what was printed.
 */
function drawsSomething(bytes: Uint8Array): boolean {
  let raw = ''
  for (const byte of bytes) raw += String.fromCharCode(byte)
  let painted = false
  const rest = raw.replace(CONTROLS, (control) => {
    if (control.endsWith('m') && control.startsWith('\x1b[')) {
      const attributes = control.replace(COLOUR_VALUES, (value) => (value[0] === '4' ? '48' : ''))
      painted ||= PAINTS_BLANKS.test(attributes)
    }
    return ''
  })
  return painted || rest !== ''
}
