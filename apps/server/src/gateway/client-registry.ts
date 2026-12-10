/**
 * THE CLIENT CONNECTION REGISTRY — the subscription set, and the one place a
 * byte reaches a browser socket (POD-390, under POD-317's gateway).
 *
 * `ClientConn` and the map holding them used to be `SessionLifecycle.clients`:
 * one feature owned the socket set that machines, hosts, issues, conversations
 * and drafts all fan out through (`relay.ts` even hands `sessionsSvc.clients`
 * to the machines service). The record holds the SOCKET — `send` closes over a
 * `ws` — so under ADR 7 it belongs to the gateway plane, not to a feature.
 *
 * ---------------------------------------------------------------------------
 * WHAT MOVED, AND WHAT DELIBERATELY DID NOT — read this before extending it
 * ---------------------------------------------------------------------------
 * The daemon plane is 1:1. This plane is 1:many, so it stores the transport
 * endpoints chosen by the shared subscription registry and by feature-owned
 * selectors for their existing vertical behavior.
 *
 * MECHANISM moved here. SELECTION did not, and moving it would have been a
 * rewrite of the publication pipeline rather than an extraction — the exact
 * "large surprise diff" this fan-out cannot afford. The split is deliberate and
 * it is the one a scoped feed wants:
 *
 *   - the gateway owns the connection set, its identity, its lifecycle, and
 *     `deliver` / `broadcast` — every write to a client
 *     socket goes through one of the two;
 *   - the feature decides WHICH connections a given message is for, and says so
 *     by calling those methods.
 *
 * Per-principal feed and per-room stream selection now share one external
 * registry. This object remains the final transport lookup and never evaluates
 * authorization itself.
 */

import type { Geometry, SessionId, WorkspaceId } from '@podium/model'
import type { AccountEventPayload, ClientLogOrigin, ServerMessage } from '@podium/protocol'
import type { Send } from '../modules/sessions/session'
import type { ClientPrincipal } from './client-principal'
import { type SendOutcome, type SendSequenceSource, SequenceBinary } from './ordered-client-send'

/**
 * ONE `/client` connection: its transport, its authenticated principal, and the
 * subscription state that decides what it receives.
 *
 * Moved verbatim from `modules/sessions/session.ts` (POD-390) except for
 * `principal`, which is new and is the whole point — see `client-principal.ts`.
 */
export interface ClientConn {
  id: string
  /** Arrival order of this socket's composer frames; no document or session-keyed queue. */
  draftFrameTail?: Promise<void>
  /**
   * The AUTHENTICATED principal for this socket. Device-grade today
   * ({@link ClientPrincipal}); resolved by `client-socket.ts` from transport
   * facts and NEVER from a frame body.
   */
  principal: ClientPrincipal
  /**
   * The workspace this connection belongs to: the one whose gateway admitted it.
   * Its member ids mean something only inside it, so whatever this connection
   * keys by principal (the perf partitions, `modules/perf/principal.ts`) keys by
   * this too. Set by the mux from its graph, never from a frame.
   */
  readonly workspaceId: WorkspaceId
  /**
   * The member's authorization generation as this process last read it for this connection:
   * read right after admission, and moved with every access change applied to it
   * (`MemberAccessFollower`, POD-7288). Undefined until that first read.
   */
  authzGeneration?: number
  /** Socket termination on admission failure; absent for in-process sinks. */
  terminate?: () => void
  /**
   * End this socket because the member's access ended (POD-6910): a close code
   * the client reads to word its sign-in screen. Absent for in-process sinks.
   */
  endSignIn?: (close: { code: number; reason: string }) => void
  send: Send<ServerMessage>
  /**
   * Lossy stream sink. False means the frame was dropped under pressure;
   * `onDrop` hears that drop, and a later one inside the pump (POD-4912).
   */
  sendStream?: (message: ServerMessage, onDrop?: () => void) => boolean
  /** Explicit binary transport sink; absent on legacy/in-process peers. */
  sendBinary?: (bytes: Uint8Array) => void
  /** Lossy binary stream sink, reporting drops like {@link sendStream}. */
  sendBinaryStream?: (bytes: Uint8Array, onDrop?: () => void) => boolean
  /** Lazy ordered sink, pulled as the socket drains; absent on in-process peers. */
  sendSequence?: (source: SendSequenceSource<ServerMessage>) => Promise<SendOutcome>
  /** Last grid this client measured for each terminal it mounted. Geometry is
   * session-specific: split panes can have different widths, and the 80x24
   * viewport in `hello` is only a transport bootstrap default. Sharing one
   * viewport across sessions can resize the foreground PTY from another pane. */
  viewports: Map<string, Geometry>
  attached: Set<SessionId>
  /** Feature caps from the client's `hello` (e.g. CAP_METADATA_DELTA). Empty until
   *  hello arrives, so a pre-hello client is treated as legacy — it receives
   *  snapshot broadcasts, never deltas it hasn't asked for. */
  caps: Set<string>
  /**
   * The WIRE VERSION this connection negotiated (POD-1203).
   *
   * 1 until `hello` says otherwise, and the ABSENCE of the field in `hello` also
   * means 1: a pre-cutover client cannot be made to send a field it was never
   * built with, so the absence IS the advertisement. This is what the serving
   * edge resolves an adapter from; the connection itself never interprets it.
   */
  wireVersion: number
  /**
   * This connection announced a wire version outside the supported window, and
   * is served NO entity state at all (POD-1203).
   *
   * Not derivable from {@link wireVersion} here: the window is the gateway's
   * (`WireFeedEdge.support()`), and re-deriving "is this supported?" in the
   * feature that reads this flag would be a second answer to a question the edge
   * already answers. It is set once, by the mux, from the edge's own refusal.
   */
  entityServingRefused?: boolean
  /** Session ids this client subscribed to the structured transcript of. Lets
   *  detach sweep just this client's subscriptions instead of scanning every
   *  session on the host (audit P2-18). */
  transcriptSubs: Set<SessionId>
  /** Page-visibility presence — drives smart notification routing. */
  visible: boolean
  /** Sessions this client currently RENDERS on screen (from viewState). */
  viewVisible: Set<SessionId>
  /** The one session that has input focus on this client, or null. */
  focused: SessionId | null
  /**
   * How this client described ITSELF in `hello` — role, app version, machine
   * (POD-1920). The same tuple the server files this client's forwarded log
   * records under, which is what lets an operator name one client the same way
   * whether they are reading its log file or raising its level.
   *
   * Absent until hello, and absent forever from a build too old to send it. That
   * connection is simply not individually addressable; a raise aimed at
   * everything still reaches it.
   *
   * A LABEL, NEVER AN AUTHORIZATION INPUT. It comes from the payload, so it may
   * not speak for the caller — `principal` above is the only identity on this
   * record that decides anything.
   */
  origin?: ClientLogOrigin
  /** Per-session rendered mode (native terminal vs chat) this client reports for the
   *  sessions it renders (from viewState `modes`). AVAILABLE for inspection but
   *  deliberately UNUSED by output scheduling — computePriorities never reads it, so
   *  relay/coalescing stays mode-agnostic (the terminal stays warm for native bounce-back). */
  viewModes: Record<string, 'native' | 'chat'>
}

/** Live-only fan-out payload. Durable entity messages ride the write funnel's
 *  publish tail instead — the sessions service's `broadcastToClients` states
 *  that constraint in its own (narrower) type and this method inherits it. */
export type ClientBroadcastOptions = {
  /** Skip the originator (draft echo suppression). */
  exceptClientId?: string
  /**
   * The recipients, chosen by the FEATURE that broadcasts (POD-7561): only the
   * connections this answers `true` for receive the frame. The registry still
   * decides nothing itself; a frame that names one session's content passes
   * the predicate its own policy built.
   */
  to?: (conn: ClientConn) => boolean
}

/**
 * The connection set. Owned by the gateway, read by the features that select
 * recipients. Intentionally NOT a policy object: it has no notion of who may
 * see what, and adding one here would be a second authorization surface (ADR 9
 * D4 — the resolver belongs to the policy layer).
 */
export class ClientRegistry {
  private readonly conns = new Map<string, ClientConn>()
  private nextClientNum = 0

  /** Mint the next connection id. Server-side only; a client cannot choose it. */
  nextId(): string {
    return `c${this.nextClientNum++}`
  }

  add(conn: ClientConn): void {
    this.conns.set(conn.id, conn)
  }

  delete(id: string): boolean {
    return this.conns.delete(id)
  }

  get(id: string): ClientConn | undefined {
    return this.conns.get(id)
  }

  values(): IterableIterator<ClientConn> {
    return this.conns.values()
  }

  get size(): number {
    return this.conns.size
  }

  /** One message to ONE connection. The narrow waist every feature send goes
   *  through, so a later scoped feed has exactly one place to gate. */
  deliver(conn: ClientConn, msg: ServerMessage): void {
    conn.send(msg)
  }

  private accountEventRoute?: (conn: ClientConn, msg: AccountEventPayload) => boolean

  /**
   * Bind the `account.events` topic (ADR 7 Amendment 2 D26). Set once by the
   * composition root, after the topic routing exists; it answers whether it
   * took the notice.
   */
  routeAccountEvents(route: (conn: ClientConn, msg: AccountEventPayload) => boolean): void {
    this.accountEventRoute = route
  }

  /**
   * One account notice (attention, browser open, relocation, log level) to ONE
   * connection: on its `account.events` topic when it holds that key, else as
   * the pre-topics frame. POD-6680 removes the fallback.
   */
  deliverAccountEvent(conn: ClientConn, msg: AccountEventPayload): void {
    if (this.accountEventRoute?.(conn, msg) === true) return
    this.deliver(conn, msg)
  }

  /**
   * An ordered sequence to ONE connection, pulled as its socket drains
   * (POD-3931). A peer with no lazy sink is served eagerly through `deliver`,
   * which is exactly what every bootstrap was before this existed.
   */
  deliverSequence(
    conn: ClientConn,
    source: SendSequenceSource<ServerMessage>,
  ): Promise<SendOutcome> {
    if (conn.sendSequence) return conn.sendSequence(source)
    for (let msg = source.next(); msg !== undefined; msg = source.next()) {
      if (!(msg instanceof SequenceBinary)) this.deliver(conn, msg)
      else if (conn.sendBinary) conn.sendBinary(msg.bytes)
      else return Promise.resolve({ ok: false, reason: 'binary-unsupported' })
    }
    return Promise.resolve({ ok: true })
  }

  deliverStream(subscriberId: string, msg: ServerMessage): boolean {
    const conn = this.conns.get(subscriberId)
    if (!conn) return false
    if (conn.sendStream) return conn.sendStream(msg)
    conn.send(msg)
    return true
  }

  /**
   * Raw fan-out to EVERY connected client, in insertion order — the mechanism
   * behind `SessionLifecycle.broadcastToClients`, moved unchanged. No filtering
   * beyond `exceptClientId`, which is the pre-existing draft-echo suppression.
   */
  broadcast(msg: ServerMessage, opts: ClientBroadcastOptions = {}): void {
    for (const conn of this.conns.values()) {
      if (conn.id === opts.exceptClientId) continue
      if (opts.to && !opts.to(conn)) continue
      this.deliver(conn, msg)
    }
  }
}
