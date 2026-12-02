import {
  CLIENT_WIRE_VERSION,
  MIN_CLIENT_WIRE_VERSION,
  negotiateVersion,
  type WireVersionOffer,
} from '@podium/protocol'
import type { MobileClientVersions } from './mobile-client-versions'
/**
 * THE CLIENT SOCKET MUX (POD-390, under POD-317's gateway).
 *
 * `attachClient`, `detachClient` and `onClientMessage` used to be methods on the
 * SESSIONS SERVICE. That made one feature the multiplexer for every other
 * feature's client traffic — and, worse than on the daemon side, the owner of
 * the SOCKET SET that machines, hosts, issues, conversations and drafts all fan
 * out through. They live here now. The sessions service keeps the session half
 * (what a client is owed, what its frames mean) and holds no socket.
 *
 * WHAT THIS MODULE OWNS: the connection lifecycle, the connection's principal,
 * and the routing table. Nothing else. The daemon mirror is `daemon-mux.ts`;
 * where this file deviates from it, the deviation is called out below.
 *
 * ---------------------------------------------------------------------------
 * THE PRINCIPAL
 * ---------------------------------------------------------------------------
 * Every routed frame carries a principal resolved from the AUTHENTICATED
 * TRANSPORT (ADR 3 D7 / ADR 5 D5), never from a payload. On this plane that
 * principal is `(user, device, capability)`: the accepted client-session cookie
 * supplies the user and role, the server-minted connection supplies the device,
 * and the capability remains opaque to this router. See `client-principal.ts`.
 *
 * The forgery vector this plane actually has is `hello.clientId`: a PAYLOAD
 * field naming another connection, used by the reconnect reclaim to move
 * controller roles. It is a real payload identity and it is deliberately NOT the
 * routing identity — `routeClientFrame` looks the connection up by the
 * SOCKET-derived id and hands the port that connection's principal, so a frame
 * claiming to be someone else is still delivered as itself. `client-mux.test.ts`
 * pins that with a forged frame.
 *
 * ---------------------------------------------------------------------------
 * FAN-OUT: THE ONE PLACE THIS IS NOT THE DAEMON MIRROR
 * ---------------------------------------------------------------------------
 * The daemon plane is 1:1. This one is 1:many, and WHO RECEIVES WHAT is decided
 * by the shared subscription registry. Durable feed delivery and lossy room
 * delivery share its routing keys; the plane ports own their differing policy.
 */

import { createLogger } from '@podium/logger'
import type { SessionId, UserId, UserRole, WorkspaceId } from '@podium/model'
import {
  CAP_METADATA_DELTA,
  CAP_SYNC_HTTP_V1,
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TOPICS_V1,
  type ClientMessage,
  type FeedCursorField,
  type PresenceRoomClientMessage,
  type ServerFeatureFacts,
  type SyncKindTokens,
  type TopicClientMessage,
} from '@podium/protocol'
import type { MemberAccessChange } from '../hot-path-ports'
import {
  type ClientPortId,
  clientPlaneClassFor,
  clientPortsFor,
  type SessionsClientFrame,
} from './client-frame-routing'
import type { ClientFeaturePorts } from './client-ports'
import type { ClientPrincipal } from './client-principal'
import { feedPrincipalOf, userClientPrincipal } from './client-principal'
import type { ClientConn, ClientRegistry } from './client-registry'
import { traceFeedPeer } from './feed-peer-trace'
import type { FeedServing } from './feed-serving'
import type { PresenceRouting } from './presence-routing'
import type { TopicRouting } from './topic-routing'

const log = createLogger('server:gateway')

/**
 * Per-frame dispatch, TOTAL over `ClientMessage` by construction: the value is a
 * function per type, and `satisfies` makes a missing type a compile error. There
 * is no string-built method name and no `any` — a reviewer reads the owner of
 * every frame off one table.
 */
type Dispatcher = {
  [K in ClientMessage['type']]: (
    mux: ClientMux,
    conn: ClientConn,
    msg: Extract<ClientMessage, { type: K }>,
  ) => void | Promise<void>
}

const toSessions = (mux: ClientMux, conn: ClientConn, msg: SessionsClientFrame): Promise<void> =>
  mux.enqueueSessionWork(conn, () =>
    mux.ports.sessions.onSessionClientFrame(conn.principal, conn, msg),
  )

const toPresence = (
  mux: ClientMux,
  conn: ClientConn,
  msg: PresenceRoomClientMessage,
): Promise<void> =>
  mux.enqueueSessionWork(conn, async () => {
    const joined = await mux.presence.route(conn, msg)
    if (joined) mux.ports.sessions.onRoomJoined(conn, joined)
  })

/** Topics are subscription bookkeeping, like rooms: ordered per connection, never session work. */
const toTopics = (mux: ClientMux, conn: ClientConn, msg: TopicClientMessage): Promise<void> =>
  mux.enqueueSessionWork(conn, async () => {
    await mux.topics.route(conn, msg)
  })

const DISPATCH: Dispatcher = {
  // ---- sessions ----
  hello: toSessions,
  attach: toSessions,
  detach: toSessions,
  input: toSessions,
  resize: toSessions,
  requestControl: toSessions,
  viewportRequest: toSessions,
  redrawRequest: toSessions,
  tabRelease: toSessions,
  transcriptSubscribe: toSessions,
  transcriptUnsubscribe: toSessions,
  presence: (mux, conn, msg) => mux.presence.setVisible(conn, msg.visible),
  viewState: toSessions,
  setSessionDraft: toSessions,
  draftEdit: toSessions,
  sessionOpenUrlCallback: toSessions,
  sessionOpenUrlDismiss: toSessions,

  // ---- stream rooms ----
  presenceSubscribe: toPresence,
  presenceUnsubscribe: toPresence,
  presenceUpdate: toPresence,

  // ---- stream topics (ADR 7 Amendment 2) ----
  topicSubscribe: toTopics,
  topicUnsubscribe: toTopics,

  // ---- transport: the gateway answers its own liveness echo ----
  // The server's clock rides the pong: with the round-trip the client measures,
  // that is its clock-skew reading (POD-5798).
  ping: (mux, conn) => mux.registry.deliver(conn, { type: 'pong', serverTime: mux.now() }),
}

/** What a socket hands the mux when it attaches. Transport facts only. */
export interface ClientTransport {
  /** End a failed admission; omitted only by in-process peers. */
  terminate?: () => void
  /** Close because the member's access ended, with a code the client reads (POD-6910). */
  endSignIn?: ClientConn['endSignIn']
  /** Authenticated account stamped by the websocket upgrade. */
  userId?: UserId
  userRole?: UserRole
  /** Outbound sink for this socket (backpressure-guarded by the caller). */
  send: ClientConn['send']
  /** Lower-budget lossy sink for stream.live room fan-out. */
  sendStream?: ClientConn['sendStream']
  /** Explicit binary sink for negotiated terminal output. */
  sendBinary?: ClientConn['sendBinary']
  /** Lower-budget binary sink for live terminal output. */
  sendBinaryStream?: ClientConn['sendBinaryStream']
  /** Lazy ordered sink for long transfers (the bootstrap). */
  sendSequence?: ClientConn['sendSequence']
}

/**
 * Either a transport record (the socket path) or a bare sink — the IN-PROCESS
 * form used by the oracle harness and the test fixtures, the client-plane mirror
 * of `DaemonPeer`'s bare machine id. A sink can carry no publication authority
 * and no socket, so nothing admitted through it can widen what a connection is.
 */
export type ClientPeer = ClientTransport | ClientConn['send']

const transportOf = (peer: ClientPeer): ClientTransport =>
  typeof peer === 'function' ? { send: peer } : peer

export interface ClientMuxDeps {
  /** Release observation only; never an admission or authorization input. */
  readonly mobileVersions?: Pick<MobileClientVersions, 'connected' | 'disconnected'>
  readonly ports: ClientFeaturePorts
  readonly registry: ClientRegistry
  /** The workspace whose gateway this is: every connection it admits is that workspace's. */
  readonly workspaceId: WorkspaceId
  /**
   * THE SERVING EDGE (POD-1203) — where entity truth leaves this server.
   *
   * A gateway object and not a feature port: it owns the connection's WIRE
   * VERSION, which is a transport fact, and it is the mux that knows when a
   * connection appears, announces itself, and goes away. Entity frames leave through
   * the gateway registry`s single per-connection sink.
   */
  readonly feed: FeedServing
  readonly presence: PresenceRouting
  readonly topics: TopicRouting
  /** Non-session bootstrap assembled after every contributing feature exists. */
  readonly bootstrap: (conn: ClientConn) => Promise<void>
  /**
   * A connection was registered (POD-7288): the member-access follower reads the member's
   * row for it, so a change made between the upgrade's read and now is not missed.
   */
  readonly admitted?: (conn: ClientConn) => void
  /**
   * The build this server runs, sent in every `welcome` (POD-5798): a client
   * sees a redeploy on its reconnect instead of polling `/version` for it.
   */
  readonly serverBuild?: () => string
  /** What this build and its config say about its feature flags, sent in every
   *  `welcome` beside the build (POD-6677). */
  readonly serverFeatures?: () => ServerFeatureFacts
  readonly syncKindTokens: () => Promise<SyncKindTokens>
  /** The clock `pong` reports, for the client's skew reading. */
  readonly now?: () => number
}

/** The facts as the `welcome` schema spells them (its arrays are mutable). */
const wireFacts = (facts: ServerFeatureFacts) => ({ ...facts, flags: [...facts.flags] })

export class ClientMux {
  private readonly attachedAtByPeer = new Map<string, number>()

  constructor(private readonly deps: ClientMuxDeps) {}

  get ports(): ClientFeaturePorts {
    return this.deps.ports
  }

  /** The clock `pong` carries. */
  now(): number {
    return (this.deps.now ?? Date.now)()
  }

  get registry(): ClientRegistry {
    return this.deps.registry
  }

  get presence(): PresenceRouting {
    return this.deps.presence
  }

  get topics(): TopicRouting {
    return this.deps.topics
  }

  /**
   * A client socket connected. Mint its id and principal, register it, then
   * hand it to the feature ports for their non-entity bootstrap. The hello
   * reply delivers its server-issued id and shape tokens together.
   *
   * Registration is synchronous, before either bootstrap starts.
   * The session hook, non-session bootstrap and feed admission start in that
   * order, but complete independently. Feed owns entity bootstrap/publication;
   * its completion is not a barrier for drafts, machines, approvals or hosts.
   */
  attachClient(peer: ClientPeer): string {
    const transport = transportOf(peer)
    const id = this.deps.registry.nextId()
    if (transport.userId === undefined || transport.userRole === undefined) {
      throw new Error('authenticated client identity is unavailable')
    }
    const principal = userClientPrincipal(id, transport.userId, transport.userRole)
    const conn: ClientConn = {
      id,
      // TRANSPORT-DERIVED, always. The connection id is minted above and is the
      // only input; nothing a client can send participates.
      principal,
      workspaceId: this.deps.workspaceId,
      send: transport.send,
      ...(transport.terminate ? { terminate: transport.terminate } : {}),
      ...(transport.endSignIn ? { endSignIn: transport.endSignIn } : {}),
      ...(transport.sendBinary ? { sendBinary: transport.sendBinary } : {}),
      ...(transport.sendBinaryStream ? { sendBinaryStream: transport.sendBinaryStream } : {}),
      ...(transport.sendSequence ? { sendSequence: transport.sendSequence } : {}),
      sendStream:
        transport.sendStream ??
        ((message) => {
          transport.send(message)
          return true
        }),
      viewports: new Map(),
      attached: new Set(),
      // Capabilities are negotiated by hello before feed admission.
      caps: new Set(),
      // Wire 1 until `hello` says otherwise — see `renegotiate`.
      wireVersion: 1,
      transcriptSubs: new Set(),
      // Fail-safe toward notifying: a client counts as NOT watching until it
      // tells us otherwise (every browser client sends `presence` right after
      // connecting). Defaulting to visible:true let one stale/non-browser client
      // silently suppress all mobile push forever.
      visible: false,
      // View-state defaults to "renders nothing, focuses nothing" until the client
      // sends its first `viewState`. A session reads as unwatched (tier 3) until then.
      viewVisible: new Set(),
      focused: null,
      // Rendered-mode map (native/chat) per session. Stored from viewState but NOT
      // consulted by scheduling — see ClientConn.viewModes.
      viewModes: {},
    }
    this.deps.registry.add(conn)
    this.attachedAtByPeer.set(id, performance.now())
    this.deps.admitted?.(conn)
    traceFeedPeer({
      event: 'attach',
      peerId: id,
      wireVersion: conn.wireVersion,
    })
    // Deliberately NOT awaited (rule 51 case 2 / rule 57): wireClientSocket
    // needs the id in this turn to install message/close handlers. These are
    // independent streams, not a global bootstrap-complete barrier: SocketHub
    // stores machines, approvals and hosts separately from feed entities and
    // dispatches drafts by session id. Their frames may arrive after feed data.
    // Each task owns its rejection; failure must not prevent feed admission.
    void this.deps.ports.sessions.onClientAttached(conn.principal, conn).catch((error: unknown) => {
      log.error('client session bootstrap failed', { clientId: id, error })
    })
    void this.deps.bootstrap(conn).catch((error: unknown) => {
      log.error('client non-session bootstrap failed', { clientId: id, error })
    })
    // Feed admission waits for a capability-bearing hello. Even an unscoped
    // authority must not push a world before the capability has been checked.
    return id
  }

  /**
   * That client's socket closed.
   *
   * The registry entry is removed BEFORE the port sweep, which is a deliberate
   * (and behaviour-identical) reordering of the pre-extraction body: the sweep
   * reads the CONNECTION's own `attached` / `transcriptSubs` sets and the
   * per-session client maps, never the registry, and everything the old code ran
   * after its `this.clients.delete(id)` — priority recompute, session broadcast —
   * runs inside the port call. Deleting first means no re-entrant fan-out can
   * reach a socket that is already gone.
   */
  detachClient(
    id: string,
    cause: 'socket-close' | 'reclaim' | 'access-revoked' = 'socket-close',
  ): void {
    const conn = this.deps.registry.get(id)
    if (!conn) return
    this.deps.mobileVersions?.disconnected(id)
    // TOPICS FIRST. Presence forgets EVERY registry key this subscriber holds,
    // topic keys included, without running the topic producer rule; releasing
    // the topic keys first is what stops a daemon sampler nobody watches.
    this.deps.topics.disconnect(conn)
    this.deps.presence.disconnect(conn)
    this.deps.registry.delete(id)
    const attachedAt = this.attachedAtByPeer.get(id)
    this.attachedAtByPeer.delete(id)
    traceFeedPeer({
      event: 'detach',
      peerId: id,
      cause,
      ageMs: attachedAt === undefined ? null : performance.now() - attachedAt,
    })
    this.deps.feed.detach(id)
    this.enqueueSessionWork(
      conn,
      () => this.deps.ports.sessions.onClientDetached(conn.principal, conn),
      true,
    )
  }

  private readonly sessionWork = new WeakMap<ClientConn, Promise<void>>()

  /** Socket callbacks cannot await. Preserve wire order across authorization reads. */
  enqueueSessionWork(conn: ClientConn, work: () => Promise<void>, detached = false): Promise<void> {
    const run = (): Promise<void> => {
      if (!detached && this.deps.registry.get(conn.id) !== conn) return Promise.resolve()
      return work()
    }
    const prior = this.sessionWork.get(conn)
    // Start the first frame synchronously: hello capability negotiation is immediate.
    const pending = (prior ? prior.then(run) : Promise.resolve(run())).catch((error: unknown) => {
      log.error('session client operation failed', { clientId: conn.id, err: error })
    })
    this.sessionWork.set(conn, pending)
    void pending.then(() => {
      if (this.sessionWork.get(conn) === pending) this.sessionWork.delete(conn)
    })
    return pending
  }

  acceptsClientInputBinary(id: string): boolean {
    return this.deps.registry.get(id)?.caps.has(CAP_TERMINAL_INPUT_BINARY_V1) ?? false
  }

  /** Route canonical PTY bytes under the socket-derived client principal. */
  routeClientInputBytes(id: string, sessionId: SessionId, bytes: Uint8Array): Promise<void> {
    const conn = this.deps.registry.get(id)
    if (!conn?.caps.has(CAP_TERMINAL_INPUT_BINARY_V1) || bytes.byteLength === 0)
      return Promise.resolve()
    return this.enqueueSessionWork(conn, () =>
      this.deps.ports.sessions.onSessionClientInput(conn.principal, conn, sessionId, bytes),
    )
  }

  /**
   * Route ONE inbound client frame to the port that owns it.
   *
   * An unknown type is DROPPED, never guessed at: a gateway that cannot classify
   * a frame must refuse it (POD-317's no-local-reclassification rule). Both
   * lookups have to answer — the ADR 7 plane inventory AND the owner table — so a
   * frame classified in one and forgotten in the other cannot slip through as a
   * default. A frame for an unknown connection is likewise dropped: there is no
   * principal to route it under.
   */
  routeClientFrame(id: string, msg: ClientMessage): Promise<void> {
    const conn = this.deps.registry.get(id)
    if (!conn) return Promise.resolve()
    if (msg.type === 'hello') this.deps.mobileVersions?.connected(id, msg.origin)
    if (msg.type === 'hello' && !msg.caps?.includes(CAP_SYNC_HTTP_V1)) {
      // The attach URL already returned 426 to ordinary old clients. Refuse a
      // peer that advertised the cap there but omits it from the actual hello.
      this.deps.feed.detach(conn.id)
      conn.entityServingRefused = true
      conn.terminate?.()
      return Promise.resolve()
    }
    if (clientPlaneClassFor(msg.type) === null || clientPortsFor(msg.type) === null) {
      log.warn('refused an unclassified client frame', { frameType: msg.type })
      return Promise.resolve()
    }
    const dispatch = DISPATCH[msg.type] as (
      mux: ClientMux,
      conn: ClientConn,
      msg: ClientMessage,
    ) => void | Promise<void>
    const completion = dispatch(this, conn, msg)
    if (msg.type === 'hello') {
      const attachedAt = this.attachedAtByPeer.get(id)
      traceFeedPeer({
        event: 'hello',
        peerId: id,
        ...(msg.clientId ? { claimedPeerId: msg.clientId } : {}),
        wireVersion: conn.wireVersion,
        acceptsDelta: conn.caps.has(CAP_METADATA_DELTA),
        ageMs: attachedAt === undefined ? 0 : performance.now() - attachedAt,
      })
    }
    if (msg.type === 'hello' && msg.clientId && msg.clientId !== conn.id) {
      this.reclaim(msg.clientId, conn)
    }
    // NEGOTIATION, AFTER THE PORT AND ONLY FOR `hello`. The port is what applies
    // `hello.caps` to the connection, so reading them before it ran would
    // renegotiate against the previous state. This is the ONLY frame the gateway
    // acts on for itself beyond the routing table, and it acts on the two
    // transport facts `hello` carries: the wire version and the delta capability.
    if (msg.type === 'hello') {
      this.renegotiate(
        conn,
        { min: msg.wireVersionMin ?? msg.wireVersion ?? 1, max: msg.wireVersion ?? 1 },
        msg.feedCursor,
      )
      if (conn.entityServingRefused) return Promise.resolve(completion)
      const welcome = {
        type: 'welcome' as const,
        wireVersion: conn.wireVersion,
        clientId: conn.id,
        caps: [
          ...(conn.caps.has(CAP_TERMINAL_INPUT_BINARY_V1) ? [CAP_TERMINAL_INPUT_BINARY_V1] : []),
          ...(conn.caps.has(CAP_TOPICS_V1) ? [CAP_TOPICS_V1] : []),
        ],
        // Topics: the account whose `account.events` this client may hold (D26).
        ...(conn.caps.has(CAP_TOPICS_V1) ? { accountUser: conn.principal.user } : {}),
        ...(this.deps.serverBuild ? { serverBuild: this.deps.serverBuild() } : {}),
        ...(this.deps.serverFeatures
          ? { serverFeatures: wireFacts(this.deps.serverFeatures()) }
          : {}),
      }
      const delivered = this.deps.syncKindTokens().then((kindTokens) => {
        if (this.deps.registry.get(conn.id) === conn && !conn.entityServingRefused)
          this.deps.registry.deliver(conn, { ...welcome, kindTokens })
      })
      return Promise.all([completion, delivered]).then(() => undefined)
    }
    return Promise.resolve(completion)
  }

  /**
   * Move a connection to the wire version its `hello` announced, or refuse it.
   *
   * REFUSAL IS SILENCE ON THE ENTITY PLANE, deliberately. There is no `426`
   * ServerMessage to send — the browser's own guard already polls `/version` and
   * hard-reloads a bundle outside the window (`apps/web/.../version-guard.ts`),
   * which is the working half of the backstop. What this must not do is serve a
   * peer frames it cannot parse, so a refused peer is left registered (its
   * control-plane traffic still works) and receives no entity frames at all
   * until it reloads into a supported build.
   */
  private renegotiate(
    conn: ClientConn,
    announced: WireVersionOffer | undefined,
    feedCursor: FeedCursorField | undefined,
  ): void {
    // ABSENT MEANS 1. A pre-cutover client cannot send a field it was never built
    // with, so the absence is the advertisement.
    const version = negotiateVersion(announced ?? 1, {
      wire: CLIENT_WIRE_VERSION,
      min: MIN_CLIENT_WIRE_VERSION,
    })
    if (!version.ok) {
      this.deps.feed.detach(conn.id)
      conn.entityServingRefused = true
      conn.terminate?.()
      return
    }
    conn.wireVersion = version.agreed
    // FORWARDED, NEVER INTERPRETED (POD-2061). Whether a position can be resumed
    // from is a question about the change log's retention and the feed's
    // identity, and both live in `FeedServing`; a gateway that pre-screened it
    // here would be a second answer to a question with one. What this layer does
    // is what it does for every other `hello` field — hand it to the port that
    // owns it. An absent cursor is a client that wants a world, which is exactly
    // the pre-POD-2061 behaviour of every client.
    const refusal = this.deps.feed.renegotiate(
      this.peerOf(conn),
      feedPrincipalOf(conn.principal),
      conn.principal,
      feedCursor,
    )
    if (refusal === null) return
    // DROPPED FROM THE SERVING SET, not merely un-resolvable. Until `hello` a
    // socket is admitted at wire 1 — the only honest reading of silence — so a
    // beyond-window peer has already been served a v1 world and holds a framing
    // position. Leaving it there would keep the publisher certifying ranges for a
    // connection nothing can translate for, and the first adapter that DID cover
    // its version would start mid-stream.
    this.deps.feed.detach(conn.id)
    conn.entityServingRefused = true
    log.warn('client is outside the supported wire window — not serving the feed', {
      client: conn.id,
      refusal,
    })
  }
  private reclaim(priorId: string, next: ClientConn): void {
    const prior = this.deps.registry.get(priorId)
    if (!prior || prior.id === next.id) return
    if (prior.principal.user !== next.principal.user) {
      log.warn('refused a cross-user client reconnect reclaim', {
        prior: prior.id,
        next: next.id,
      })
      return
    }
    this.deps.ports.sessions.onClientReclaim(prior, next)
    const priorAttachedAt = this.attachedAtByPeer.get(prior.id)
    traceFeedPeer({
      event: 'reclaim',
      peerId: next.id,
      priorPeerId: prior.id,
      priorAgeMs: priorAttachedAt === undefined ? null : performance.now() - priorAttachedAt,
    })
    this.detachClient(prior.id, 'reclaim')
  }

  /**
   * The connection, as the serving edge sees it: an id, a version, whether it
   * takes deltas, and a sink.
   *
   * Built fresh per call rather than stored, because every field is read off the
   * connection — a cached peer is a second copy of a connection's negotiated
   * state, and the two would drift at exactly the moment one of them changed.
   */
  private peerOf(conn: ClientConn) {
    return {
      id: conn.id,
      ...(conn.terminate ? { terminate: conn.terminate } : {}),
      wireVersion: conn.wireVersion,
      acceptsDelta: conn.caps.has(CAP_METADATA_DELTA),
      syncHttp: conn.caps.has(CAP_SYNC_HTTP_V1),
      send: (msg: Parameters<ClientRegistry['deliver']>[1]) =>
        this.deps.registry.deliver(conn, msg),
      sendSequence: (source: Parameters<ClientRegistry['deliverSequence']>[1]) =>
        this.deps.registry.deliverSequence(conn, source),
    }
  }

  /**
   * A MEMBER'S AUTHORITY CHANGED, AND THE CHANGE COMMITTED (POD-6293; design
   * §4.5). Called from that commit's publication, so nothing the member had
   * open outlives it by a heartbeat.
   *
   * - `revoked` (disabled, removed, signed out everywhere): every connection of
   *   theirs is closed and detached now. Detaching leaves the feed, so no frame
   *   queued for it reaches the socket; the reconnect is refused at the upgrade,
   *   because the member's credentials went in the same commit.
   * - `rescoped` (role change): the connections stay and carry the new role from
   *   the next frame on. Feed visibility does not depend on the role (design
   *   §4.1: an admin sees no more task or session data than a member), so the
   *   role-dependent parts are what the caller re-sends.
   *
   * The change may come from this process's commit (`UsersRepository.onAccessChange`) or
   * from another process's, read back from the member's row (`MemberAccessFollower`,
   * POD-7288). Either way each connection remembers the generation it was applied at, so
   * the follower does not apply the same change again.
   *
   * Returns the connections it changed.
   */
  applyAccessChange(change: MemberAccessChange): ClientConn[] {
    const touched: ClientConn[] = []
    for (const conn of [...this.deps.registry.values()]) {
      if (conn.principal.user !== change.memberId) continue
      // Already at a later generation: this change is older than what the connection holds.
      if (conn.authzGeneration !== undefined && conn.authzGeneration > change.generation) continue
      touched.push(conn)
      if (change.effect === 'revoked' || change.role === null) {
        conn.terminate?.()
        this.detachClient(conn.id, 'access-revoked')
      } else {
        conn.principal = userClientPrincipal(conn.id, conn.principal.user, change.role)
        conn.authzGeneration = change.generation
      }
    }
    return touched
  }

  /** The principal a connection routes under — exposed for the routing audit. */
  principalOf(id: string): ClientPrincipal | undefined {
    return this.deps.registry.get(id)?.principal
  }

  /** Which port(s) own a frame type — exposed for the routing audit. */
  static portsFor(type: string): readonly ClientPortId[] | null {
    return clientPortsFor(type)
  }
}
