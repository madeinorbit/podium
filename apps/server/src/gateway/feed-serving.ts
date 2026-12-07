/** Live WebSocket feed admission and publication. Snapshots and catch-up are HTTP reads. */

import { createLogger } from '@podium/logger'
import type { ChangeProvenanceFields, WorkspaceId } from '@podium/model'
import {
  asSubscriberId,
  type FeedChange,
  type FeedCursorField,
  type FeedDeltaMessage,
  type FeedRescopeMessage,
  type FeedResumeMessage,
  type FeedResyncRequiredMessage,
  type Principal,
  principalRoutingId,
  principalRoutingKeyFromId,
  type RoutingKey,
  type SubscriptionRegistry,
  type UpgradeRequired,
} from '@podium/protocol'
import type {
  AuthorityPort,
  FeedConnection,
  FeedIdentityRegistry,
  FeedRetentionPort,
  ScopedChange,
  ScopedDelivery,
  ServerFrame,
} from '@podium/sync'
import { extendBatch, FeedPublisher } from '@podium/sync'
import { perfPrincipal } from '../modules/perf/principal'
import { perf } from '../modules/perf/registry'
import { runAtRoot, withReadScope } from '../publication-scope'
import type { WorkspaceWakeUps } from '../store/workspace-wake-up'
import type { DeltaCollapse } from '../sync/delta-collapse'
import type { GapCutoff } from '../sync/gap-cutoff'
import { feedPeerTraceEnabled, traceFeedPeer } from './feed-peer-trace'
import { type FeedAccessMovesPort, FeedPosition } from './feed-position'
import { FEED_SEND_QUEUE_MAX_BYTES } from './feed-send-budget'
import { FeedTail } from './feed-tail'
import { type EdgePeer, type FeedFrame, WireFeedEdge } from './wire-feed-edge'

const log = createLogger('server:gateway')

/**
 * The minimum wire version a resume grant may be given at (POD-2061).
 *
 * A cursor is wire-v2 vocabulary and `feedResume` is a wire-v2 frame; v1's
 * adapter can only answer it with silence. A v1 `hello` carrying a cursor is
 * therefore a peer asking for something its own wire cannot express, and the
 * honest answer is the world — which is also what it would have received before
 * anyone thought to ask.
 */
const MIN_RESUME_WIRE_VERSION = 2
/** POD-7979 — a resume refused by the gap cutoff: the `feedResyncRequired` reason. */
export const GAP_TOO_LARGE = 'gap-too-large'
/**
 * POD-7981 — a resume granted, but framed from the head: the gap is past the cutoff and
 * inside the collapsed delta's scan bound, so the client heals it over the collapsed HTTP
 * delta instead of being handed it uncollapsed over the socket. Never on the wire.
 */
const HEAL_OVER_HTTP = Symbol('heal-over-http')

/** POD-7552 — the reason a refused resume is answered as a rescope. */
export const ACCESS_MOVED_IN_GAP = 'access-moved-in-gap'

// The socket-less answers live in `feed-position.ts` (POD-7766); their names stay importable here.
export {
  ACCESS_MOVE_MARK_WAIT_MS,
  ACCESS_MOVES_TRAILING_LOG_MS,
  type FeedAccessMovesPort,
} from './feed-position'

/** One admitted client, as this module needs it. */
export interface FeedPeer extends EdgePeer {
  readonly syncHttp?: boolean
  /** End a failed admission's transport; absent for in-process sinks. */
  terminate?(): void
}

/**
 * Run one pending publication on the next microtask, so the deliveries a log-tail pass hands
 * on in one turn leave together. A writing process could wait for its store to go idle; no
 * process that serves sockets writes (POD-7769).
 */
export function scheduleFeedFlush(flush: () => void | Promise<void>): () => void {
  let cancelled = false
  queueMicrotask(() => {
    if (cancelled) return
    cancelled = true
    try {
      void Promise.resolve(runAtRoot(flush)).catch((err) => {
        log.warn('coalesced feed publication failed', { err })
      })
    } catch (err) {
      log.warn('coalesced feed publication failed', { err })
    }
  })
  return () => {
    cancelled = true
  }
}

export interface FeedServingDeps {
  /** The workspace this feed serves: its perf partitions are keyed by it. */
  readonly workspaceId: WorkspaceId
  /** The kernel role. Both reads come from it, which is the whole point. */
  readonly authority: AuthorityPort
  /**
   * POD-7288 — "tell me when this workspace has new log rows". Live deliveries come from
   * the log tail this signal wakes ({@link FeedTail}), whichever process wrote the rows.
   */
  readonly wakeUps: Pick<WorkspaceWakeUps, 'subscribe'>

  /**
   * POD-7766 (design 9) — where the feed stands, the unit the HTTP catch-up and the write
   * receipt use too, so a frame and a reply cannot disagree. Absent: built here from
   * {@link identity}, {@link retention} and {@link accessMoves}.
   */
  readonly position?: FeedPosition
  /** Persisted `(feedId, epoch)` — ADR 2 D1. Read when {@link position} is absent. */
  readonly identity?: FeedIdentityRegistry
  /** ADR 2 D5's floor, read live per frame. Read when {@link position} is absent. */
  readonly retention?: FeedRetentionPort
  /**
   * POD-7552 — each human's last access move. Absent, a refused resume is
   * always `feedResyncRequired` and a reload never reports a move.
   */
  readonly accessMoves?: FeedAccessMovesPort
  /**
   * POD-7766 (design 8) — how a refused resume asks whether access moved in the gap.
   * `recorded-mark` (default): this process records the moves and waits for its mark
   * ({@link FeedPosition.accessMovedAfter}); `durable-rows`: a process that writes nothing (the
   * Sync process) reads the rows alone ({@link FeedPosition.accessMoveVerdict}) and rescopes
   * only on a recorded move; where the rows cannot tell, the peer is sent
   * `feedResyncRequired` and its HTTP reload asks the writing process.
   */
  readonly accessAnswer?: 'recorded-mark' | 'durable-rows'
  /** The gateway's ONE routing table, shared with room presence. */
  readonly subscriptions: SubscriptionRegistry
  /**
   * POD-7979 — the delta gap cutoff (`sync/gap-cutoff.ts`). The first socket of a workspace
   * in a process starts the log tail at its own cursor and is handed the whole gap over the
   * socket, so the bound `/sync/delta` keeps must hold at resume too: a resume behind by
   * more changes than the threshold, with the switch on, is answered as a resync. Absent:
   * never.
   */
  readonly gapCutoff?: GapCutoff
  /**
   * POD-7981 — the collapsed delta switch (`sync/delta-collapse.ts`). On, a resume behind by
   * more changes than the gap cutoff's threshold and at most the collapse scan bound is
   * granted but framed from the head, so the gap is healed by one collapsed `/sync/delta`;
   * one behind by more than the scan bound is answered `gap-too-large`, as that delta would
   * be. Absent or off: the cutoff alone decides, as POD-7979 left it.
   */
  readonly deltaCollapse?: DeltaCollapse

  /**
   * A delivery moves someone's access (a rescope, or a batch with a visibility edge for the
   * principal). Awaited before its frame leaves: the Sync process reads its sockets' member
   * rows again here, so a member the commit removed gets no frame of it. Rooms and topics
   * are not this process's: the writer's member signal reaches the process that holds them
   * (POD-7769).
   */
  beforeAccessMove?(): void | Promise<void>
}

export class FeedServing {
  /** Where the feed stands (POD-7766): identity, floor, access moves. */
  readonly position: FeedPosition
  private readonly publisher: FeedPublisher
  private readonly edge: WireFeedEdge
  private readonly peers = new Map<string, FeedPeer>()
  private readonly connections = new Map<string, FeedConnection>()
  /**
   * EXCLUSION: the admission that currently speaks for a peer (POD-3523).
   *
   * A peer is in here from the moment {@link defer} starts its admission until
   * that admission settles; it is in {@link connections} only once the admission
   * has installed a position, which is the LAST thing resume admission does.
   * Between the flip and POD-3523 `connections` was the whole guard, so it
   * answered "not yet admitted" for the entire duration of an async world read
   * and a second entry in that window started a second admission.
   *
   * CLEARED BY {@link detach}, so a re-attach on a new socket is never refused by
   * a slot whose admission has been abandoned.
   */
  private readonly admissions = new Map<string, Promise<void>>()
  /**
   * OBSERVATION: every admission still running, whether or not it still speaks
   * for a peer.
   *
   * SEPARATE FROM {@link admissions} because `detach` clears that one, and an
   * observer that read it would stop waiting the moment a peer detached — which
   * is precisely the window {@link abandoned} exists to get right, so a test
   * built on it would pass without ever reaching the code it means to pin.
   */
  private readonly inFlight = new Set<Promise<void>>()
  /** The wire version each connection's WORLD was expressed in. */
  private readonly servedVersion = new Map<string, number>()
  private readonly feedKeyByPeer = new Map<string, RoutingKey>()
  /**
   * POD-7288 — the principals with a socket here, by routing key, with their peers. The log
   * tail scopes each batch for exactly these, and follows the log while there is one.
   */
  private readonly principalsByKey = new Map<
    RoutingKey,
    { readonly principal: Principal; readonly peers: Set<string> }
  >()
  /** POD-7288 — this process's tail of the workspace's log. See `feed-tail.ts`. */
  private readonly tail: FeedTail
  private readonly pendingByPrincipal = new Map<
    string,
    { principal: Principal; deliveries: ScopedDelivery[] }
  >()
  private cancelScheduledFlush: (() => void) | undefined
  private pendingFlush: Promise<void> = Promise.resolve()
  /** Every publication runs behind this, so a principal's ranges leave in order. */
  private publishTail: Promise<void> = Promise.resolve()
  /** What a failed publication still owes each principal, oldest first. */
  private readonly owed = new Map<string, OwedPublication>()

  constructor(private readonly deps: FeedServingDeps) {
    this.position = deps.position ?? positionOf(deps)
    this.publisher = new FeedPublisher({
      identity: this.position.registry,
      retention: this.position.retention,
      sendQueue: {
        maxBytes: FEED_SEND_QUEUE_MAX_BYTES,
        sizeOf: (frame) => JSON.stringify(frame).length,
      },
    })
    this.edge = new WireFeedEdge({
      // Straight through to the Authority, which delegates to the policy object
      // it was constructed with. No value is stored anywhere on this path, so
      // there is nothing that can go stale (POD-376).
      visibilityGrade: () => deps.authority.visibilityGrade(),
    })
    this.tail = new FeedTail({
      workspaceId: deps.workspaceId,
      wakeUps: deps.wakeUps,
      authority: deps.authority,
      principals: () => [...this.principalsByKey.values()].map(({ principal }) => principal),
      deliver: (principal, delivery) => this.queue(principal, delivery),
    })
  }

  /**
   * POD-7288 — whether this process follows the workspace's log: while, and only while, a
   * socket of the workspace is admitted here. Telemetry and tests.
   */
  followsLog(): boolean {
    return this.tail.isFollowing()
  }

  /** POD-7288 — the log tail's reads since boot, and its pass in flight. Tests. */
  logTail(): Pick<FeedTail, 'reads' | 'position' | 'settled'> {
    return this.tail
  }

  /**
   * Admit a connection and serve it its world. Returns a 426 instead when the
   * version it announced is outside the supported window.
   *
   * Null means the version was accepted, not that a world or resume has been
   * delivered. Admission continues asynchronously under {@link defer}; failure
   * removes feed registration and terminates the transport so the client can retry.
   *
   * Idempotent per peer id: a re-attach at a NEW version keeps the connection's
   * position (see {@link renegotiate}); nothing here re-reads the world for a
   * connection that already has one.
   */
  attach(
    peer: FeedPeer,
    principal: Principal,
    routingPrincipal: Principal,
    resumeFrom?: FeedCursorField,
  ): UpgradeRequired | null {
    const refusal = this.edge.attach(peer)
    if (refusal !== null) return refusal
    this.peers.set(peer.id, peer)
    if (this.connections.has(peer.id)) return null
    this.defer(peer.id, () => this.admit(peer, principal, routingPrincipal, resumeFrom))
    return null
  }

  /**
   * Did this peer go away while its admission was reading the world?
   *
   * BY ID, NOT BY OBJECT IDENTITY: `ClientMux.peerOf` mints a fresh peer object on
   * every call, so a `hello` following an attach legitimately replaces the entry
   * with an equal-but-different object, and an identity test would abandon a live
   * admission. {@link detach} deleting the id is the only signal that means gone.
   *
   * Checked AFTER the read and BEFORE anything is published or installed, which is
   * the only window that exists: a detach any earlier never started an admission,
   * and one any later is `detach`'s own business. Without it a socket that closed
   * during the read was still sent its whole world and still had a `FeedConnection`
   * and a retained principal installed for it — a publisher framing forever for a
   * peer nothing can deliver to (measured on the tip, POD-3523).
   */
  private abandoned(peer: FeedPeer): boolean {
    if (this.peers.has(peer.id)) return false
    log.debug('a peer detached while its admission was reading — nothing served', {
      peer: peer.id,
    })
    return true
  }

  /**
   * Start an admission WITHOUT waiting for it, and own the promise instead of
   * dropping it (POD-3523).
   *
   * THE DEFERRAL IS A CONTRACT, NOT AN OMISSION — rule 57's requirement, applied
   * to a rule 51 case-2 site. {@link attach} and {@link renegotiate} are reached
   * only from `websocket.open` and `websocket.message`, Bun handlers whose return
   * value the runtime discards; `ClientMux.attachClient` must return the minted
   * connection id synchronously and `ClientMux.renegotiate` reads the refusal
   * synchronously, so there is no frame between here and the socket that could
   * await. Widening these entry points to return a promise would force that
   * handler async and let frame N+1 begin before frame N finished — the wall
   * POD-3499 hit with `runStep` and POD-3505 hit with `apply()`.
   *
   * The await cannot move EARLIER either: the admission is keyed by the principal
   * minted inside `attachClient`, and §3.5 requires it to be read inside this
   * admission's scope, not before it.
   *
   * So the promise is deferred — and everything that made the dropped version a
   * defect is answered here rather than left implicit:
   *
   *   OBSERVABLE   the promise is retained, and {@link admissionSettled} awaits it.
   *   REPORTED     a rejection is logged and the owning peer is detached and
   *                its transport terminated. It was an unhandled rejection before,
   *                so a world that failed to be read was a client waiting forever
   *                for a bootstrap and nothing anywhere saying why.
   *   EXCLUSIVE    the slot IS the "in flight" flag {@link spokenFor} reads, so a
   *                second entry cannot race the first.
   */
  private defer(peerId: string, start: () => Promise<void>): void {
    // THE ONE PLACE A SECOND ADMISSION IS REFUSED, for all three entry points.
    // Deliberately not duplicated into the callers: a guard stated twice cannot be
    // mutation-tested, because removing either copy leaves the other working.
    if (this.admissions.has(peerId)) return
    const admission: Promise<void> = start()
      .catch((error: unknown) => {
        log.error('a feed admission failed', { peer: peerId, error })
        // A detached admission must not evict a replacement using the same id.
        if (this.admissions.get(peerId) !== admission) return
        const peer = this.peers.get(peerId)
        this.detach(peerId)
        // Transport failure must not turn the rejection handler into another
        // unhandled rejection. Feed registration has already been removed.
        try {
          peer?.terminate?.()
        } catch (error) {
          log.error('failed to terminate a rejected feed peer', { peer: peerId, error })
        }
      })
      .then(() => {
        // Only the admission that OWNS the slot may clear it: a detach-and-
        // reattach inside the window puts a newer one there, and a late settle
        // from the abandoned one must not free the new peer's exclusion.
        if (this.admissions.get(peerId) === admission) this.admissions.delete(peerId)
        this.inFlight.delete(admission)
      })
    this.admissions.set(peerId, admission)
    this.inFlight.add(admission)
  }

  /**
   * Wait for every admission still in flight. FOR OBSERVERS ONLY — no production
   * path calls it, and none can (see {@link defer}).
   *
   * It exists because {@link defer}'s contract is otherwise unfalsifiable: a
   * deferral nobody can wait on is indistinguishable from a promise on the floor,
   * which is exactly the state POD-3523 found. Loops because settling one
   * admission may start another (a `hello` re-serving at a new wire version).
   */
  async admissionSettled(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight])
  }

  /**
   * Give a connection its position — by resuming the one it brought, or by
   * granting the current head for independent HTTP bootstrap.
   *
   * THE ONE PLACE THE CHOICE IS MADE, and it is made where the world would
   * otherwise have been read. Both entry points ({@link attach} and {@link
   * renegotiate}) route through here, so a cursor cannot be honoured on one path
   * and forgotten on the other — which matters more than it reads: on a
   * per-principal server the pre-`hello` attach is refused outright and EVERY
   * world is served from `renegotiate`, so a check placed only on the attach path
   * would be dead code that looks live.
   */
  private admit(
    peer: FeedPeer,
    principal: Principal,
    routingPrincipal: Principal,
    resumeFrom: FeedCursorField | undefined,
  ): Promise<void> {
    // Capture the resume decision and install publication position in one read scope.
    return withReadScope(async () => {
      const decision =
        resumeFrom === undefined ? undefined : await this.resumeRefusal(peer, resumeFrom)
      if (resumeFrom !== undefined && decision === undefined) {
        await this.serveResume(peer, principal, routingPrincipal, resumeFrom)
        return
      }
      await this.position.registry.resolve()
      if (this.abandoned(peer)) return
      const cursor = {
        ...this.position.registry.current(),
        seq: await this.deps.authority.cursor(),
      }
      // POD-7552: the rows that would show an access move in the gap are pruned,
      // so the log cannot tell; the access-move log can.
      // POD-7979: a gap past the cutoff is not handed on either, so it is asked the same.
      // POD-7981: nor is one healed over HTTP from the head: an access move rescopes it.
      const rescope =
        (decision === 'compacted-or-unknown' ||
          decision === GAP_TOO_LARGE ||
          decision === HEAL_OVER_HTTP) &&
        resumeFrom !== undefined &&
        (await this.movedInGap(principal, resumeFrom.seq, cursor.seq))
      if (decision === HEAL_OVER_HTTP && resumeFrom !== undefined && !rescope) {
        // Resumed at the client's own cursor and framed from the head, as a socket that
        // joins a tail already past its cursor is: its first frame starts above the cursor,
        // and the client heals `(cursor, head]` over the collapsed `/sync/delta` by cursor.
        await this.serveResume(
          peer,
          principal,
          routingPrincipal,
          resumeFrom,
          undefined,
          false,
          cursor.seq,
        )
        return
      }
      const refusal = decision === HEAL_OVER_HTTP ? GAP_TOO_LARGE : decision
      await this.serveResume(peer, principal, routingPrincipal, cursor, refusal, rescope)
    })
  }

  /** See {@link FeedPosition.accessMovedAfter}. */
  async accessMovedAfter(principal: Principal, seq: number, head?: number): Promise<boolean> {
    return await this.position.accessMovedAfter(principal, seq, head)
  }

  /** POD-7585 — refusals answered as moved because the mark trailed. Telemetry and tests. */
  get accessMovesTrailingAnswers(): number {
    return this.position.accessMovesTrailingAnswers
  }

  /**
   * A refused resume's question, as this process can answer it (POD-7766, design 8): a writing
   * process waits for its recorded-through mark; a process that writes nothing rescopes only on
   * a move the durable rows hold, and answers anything else as a resync.
   */
  private async movedInGap(principal: Principal, seq: number, head: number): Promise<boolean> {
    if (this.deps.accessAnswer !== 'durable-rows') {
      return await this.position.accessMovedAfter(principal, seq, head)
    }
    return (await this.position.accessMoveVerdict(principal, seq, head)) === 'moved'
  }

  /**
   * May this connection be framed from the position it presented?
   *
   * Two questions, and both have to be answered here rather than downstream: the
   * publisher will frame from any seq it is given, and a range the log cannot
   * serve is a gap the replica would discover one frame later, having already
   * been told it was resumed.
   */
  private async resumeRefusal(
    peer: FeedPeer,
    cursor: FeedCursorField,
  ): Promise<string | typeof HEAL_OVER_HTTP | undefined> {
    if (peer.wireVersion < MIN_RESUME_WIRE_VERSION) return 'cursor-rejected'
    // IDENTITY FIRST (ADR 2 D1). A seq from another feed, or one presented against
    // an epoch this server has rolled past, is not a smaller number — it is a
    // position in a sequence that no longer exists.
    await this.position.registry.resolve()
    const identity = this.position.registry.current()
    if (cursor.feedId !== identity.feedId || cursor.epoch !== identity.epoch)
      return 'feed-identity-mismatch'
    // A cursor from the FUTURE is not resumable either: the replica claims to hold
    // rows this authority has not written, which on a restored/reset database is
    // exactly what happens.
    const head = await this.deps.authority.cursor()
    if (cursor.seq > head) return 'future-cursor'
    // RETENTION, in `change-log.ts`'s exact spelling: the log can serve a cursor
    // iff every change in `(cursor, max]` is retained, i.e. iff
    // `cursor + 1 >= minAvailableSeq`. ADR 2 D7 rung 2's shorthand
    // (`cursor < minAvailableSeq`) is the same rule off by one and costs a
    // needless world at exactly `cursor === min - 1`; both are safe, and the
    // exact form is free. The floor is total (POD-7593): a fully pruned log reads
    // `head + 1`, so only a cursor at the head resumes.
    if (cursor.seq + 1 < (await this.position.retention.minAvailableSeq()))
      return 'compacted-or-unknown'
    // POD-7979: the head was read above, so the gap costs nothing; the switch (a settings
    // read) is asked only when the gap is over the threshold. A switch that cannot be read
    // resumes, as before it existed.
    const gap = head - cursor.seq
    const cutoff = this.deps.gapCutoff
    // POD-7981: with the collapsed delta on, its scan bound is the bound, and a gap past the
    // cutoff's threshold is healed over HTTP, collapsed. Asked only for a gap over either.
    const collapse = this.deps.deltaCollapse
    if (
      collapse !== undefined &&
      (gap > collapse.scanBound() || (cutoff !== undefined && gap > cutoff.threshold())) &&
      (await collapse.enabled().catch(() => false))
    )
      return gap > collapse.scanBound() ? GAP_TOO_LARGE : HEAL_OVER_HTTP
    if (
      cutoff !== undefined &&
      gap > cutoff.threshold() &&
      (await cutoff.enabled().catch(() => false))
    )
      return GAP_TOO_LARGE
    return undefined
  }

  /**
   * Grant the resume: one small frame, and a publisher positioned at the client's
   * own cursor.
   *
   * NO WORLD, AND NO GAP FILL EITHER. The rows in `(cursor, head]` are not
   * streamed here, and that is the division of labour this whole path is for: the
   * replica heals that range over `/sync/delta` — the rung-1 read it
   * already performs on every reconnect — while this server does the one thing
   * only it can do, which is to start framing live deliveries from a position the
   * replica can chain onto.
   *
   * FRAMED FROM `cursor.seq` WHEN THE LOG TAIL CAN SERVE IT, NOT FROM THE HEAD
   * (POD-7288). When this connection starts the process's log tail, the tail
   * starts at `cursor.seq` and its first read hands this connection `(cursor.seq,
   * head]`: the socket alone carries the replica forward, and the HTTP catch-up is
   * a shortcut. When the tail is already past `cursor.seq`, the connection is
   * framed from the tail's position instead: the tail has handed `(cursor.seq,
   * position]` on before this connection existed, so a frame from `cursor.seq`
   * would certify rows it never carried. The first frame then starts above the
   * replica's cursor, which is a gap the replica heals by cursor over HTTP.
   */
  private async serveResume(
    peer: FeedPeer,
    principal: Principal,
    routingPrincipal: Principal,
    cursor: FeedCursorField,
    resyncReason?: string,
    rescope = false,
    /** POD-7981 — frame the connection from here, above the cursor it is resumed at. */
    framedFrom: number = cursor.seq,
  ): Promise<void> {
    const t0 = performance.now()
    const perfKey = perfPrincipal(this.deps.workspaceId, principal)
    await this.position.registry.resolve()
    if (this.abandoned(peer)) return
    const identity = this.position.registry.current()
    const resume: FeedResumeMessage = {
      type: 'feedResume',
      feedId: identity.feedId,
      epoch: identity.epoch,
      seq: cursor.seq,
    }
    this.edge.publishTo(
      peer,
      resyncReason === undefined
        ? resume
        : rescope
          ? {
              type: 'feedRescope',
              feedId: identity.feedId,
              epoch: identity.epoch,
              seq: cursor.seq,
              cause: 'rights-changed',
              reason: ACCESS_MOVED_IN_GAP,
            }
          : {
              type: 'feedResyncRequired',
              feedId: identity.feedId,
              epoch: identity.epoch,
              cause: 'authority-shed-load',
              reason: resyncReason,
            },
    )
    this.servedVersion.set(peer.id, peer.wireVersion)
    // POD-7288: framed from the later of its own position and this process's log tail, in
    // the same turn as the tail is told: below the tail it would be certified a range the
    // tail handed on before it arrived (`feed-tail.ts`).
    const position = this.retainPrincipal(peer.id, principal, routingPrincipal, framedFrom)
    this.connections.set(peer.id, this.publisher.connect(peer.id, position, principal))
    const durationMs = performance.now() - t0
    // The counterpart of `feedBootstrap.total`, under its own name: a resumed
    // admission that showed up as a bootstrap would make the bootstrap numbers
    // improve for the wrong reason.
    perf.record('phase', 'feedResume.total', durationMs, perfKey)
    // The head is read for the trace only: every admission paid a statement
    // for a log line that is off by default [POD-6227].
    if (feedPeerTraceEnabled()) {
      traceFeedPeer({
        event: 'resume',
        peerId: peer.id,
        wireVersion: peer.wireVersion,
        fromSeq: cursor.seq,
        headSeq: await this.deps.authority.cursor(),
        durationMs,
      })
    }
  }

  /**
   * Hold the peer's principal for the log tail, and return the position the peer is framed
   * from (see {@link FeedTail.attach}).
   */
  private retainPrincipal(
    peerId: string,
    principal: Principal,
    routingPrincipal: Principal,
    from: number,
  ): number {
    const key = principalRoutingKeyFromId(principalRoutingId(principal))
    if (this.feedKeyByPeer.get(peerId) === key) return this.tail.attach(from)
    this.releasePrincipal(peerId)
    this.deps.subscriptions.subscribe(key, {
      subscriberId: asSubscriberId(peerId),
      principal: routingPrincipal,
    })
    let held = this.principalsByKey.get(key)
    if (held === undefined) {
      held = { principal, peers: new Set() }
      this.principalsByKey.set(key, held)
    }
    held.peers.add(peerId)
    this.feedKeyByPeer.set(peerId, key)
    // The first socket of the workspace on this process starts its log tail (POD-7288).
    return this.tail.attach(from)
  }

  private releasePrincipal(peerId: string): void {
    const key = this.feedKeyByPeer.get(peerId)
    if (!key) return
    this.feedKeyByPeer.delete(peerId)
    this.deps.subscriptions.unsubscribe(key, asSubscriberId(peerId))
    const held = this.principalsByKey.get(key)
    held?.peers.delete(peerId)
    if (held !== undefined && held.peers.size === 0) this.principalsByKey.delete(key)
    // The last socket of the workspace left this process: stop reading its log (POD-7288).
    if (this.principalsByKey.size === 0) this.tail.unfollow()
  }

  /**
   * The peer told us who it is (`hello`): move it to the version and capabilities
   * it announced.
   *
   * NO RE-BOOTSTRAP. Its position is already correct, and re-sending the world
   * would be the second serving path arriving through a side door — a client
   * would apply one world, then another, and the two could differ by anything
   * committed in between. What changes is only which adapter frames the NEXT
   * frame, which is a translation decision and nothing else.
   */
  renegotiate(
    peer: FeedPeer,
    principal: Principal,
    routingPrincipal: Principal,
    resumeFrom?: FeedCursorField,
  ): UpgradeRequired | null {
    const refusal = this.edge.attach(peer)
    if (refusal !== null) return refusal
    this.peers.set(peer.id, peer)
    if (!this.connections.has(peer.id)) {
      // THE PATH EVERY PRODUCTION ADMISSION TAKES — see this file's header: the
      // pre-`hello` attach is refused on a per-principal server, so this is where
      // a reconnecting replica's cursor is honoured (POD-2061).
      //
      // The `connections` miss this branch tested is NOT sufficient on its own — a
      // client that sends two `hello` frames (a retry, a reclaim) arrives here
      // twice and the second lands inside the first's world read. {@link defer} is
      // where that is refused, for every entry point at once.
      this.defer(peer.id, () => this.admit(peer, principal, routingPrincipal, resumeFrom))
      return null
    }
    if (this.servedVersion.get(peer.id) === peer.wireVersion) return null
    this.connections.get(peer.id)?.disconnect()
    this.connections.delete(peer.id)
    this.releasePrincipal(peer.id)
    this.defer(peer.id, () => this.admit(peer, principal, routingPrincipal, resumeFrom))
    return null
  }

  detach(peerId: string): void {
    this.releasePrincipal(peerId)
    this.edge.detach(peerId)
    // BEFORE the `peers` delete reads as arbitrary and is not: `peers` is what
    // {@link abandoned} tests, so clearing the slot first means a re-attach in
    // the same tick is never refused by a slot its own admission no longer owns.
    this.admissions.delete(peerId)
    this.peers.delete(peerId)
    this.servedVersion.delete(peerId)
    this.connections.get(peerId)?.disconnect()
    this.connections.delete(peerId)
  }

  private queue(principal: Principal, delivery: ScopedDelivery): void {
    const key = principalRoutingId(principal)
    const pending = this.pendingByPrincipal.get(key) ?? { principal, deliveries: [] }
    pending.deliveries.push(delivery)
    this.pendingByPrincipal.set(key, pending)
    if (this.cancelScheduledFlush) return
    this.cancelScheduledFlush = scheduleFeedFlush(() => this.flushPending())
  }

  /**
   * Flush every principal independently, preserving certified range order.
   *
   * THE PUBLISH FLUSH IS A FAN-OUT PASS, AND IT GETS ONE READ SCOPE [POD-3261,
   * spec §3.6]. It is O(principals x deliveries), and every delivery resolves
   * rows — the owning issue of every session it admits, the account behind every
   * principal — which is the pass POD-1931 measured at 5,163 `getIssue` calls
   * and 13 s of CPU in a single frame. Those repeat reads are answered from the
   * caches in `store/issues.ts` and `store/users.ts`, and the scope is what
   * those caches now live in: today it is one synchronous turn either way, and
   * after the flip it is the only thing that keeps them alive at all.
   */
  flushPending(): Promise<void> {
    this.cancelScheduledFlush?.()
    this.cancelScheduledFlush = undefined
    const pending = [...this.pendingByPrincipal.values()]
    this.pendingByPrincipal.clear()
    // An earlier flush may still be framing asynchronously. Preserve batch order
    // and give advisories a barrier that includes work already taken off the queue.
    // At the root: a flush requested from inside a write transaction must not
    // read through that transaction once it has closed (POD-6779).
    const flush = this.pendingFlush.then(() =>
      runAtRoot(() =>
        withReadScope(async () => {
          for (const { principal, deliveries } of pending) {
            for (const delivery of coalesceScopedDeliveries(deliveries)) {
              await this.publishInOrder(principal, delivery)
            }
          }
        }),
      ),
    )
    this.pendingFlush = flush.catch((err) => {
      log.warn('coalesced feed publication failed', { err })
    })
    return flush
  }

  /**
   * ONE evaluated slice → every connection of that principal.
   *
   * Framing and delivery are one call because the publisher's queue is a hold,
   * not a schedule: a frame left in it is a frame a connection has not been told
   * about, and there is no other tick in this server that would come back for it.
   */
  publish(principal: Principal, delivery: ScopedDelivery): Promise<void> {
    // A publication never belongs to its caller's transaction. A caller that
    // asks from a continuation of a write that has since closed would otherwise
    // send the frame's reads to that dead transaction (POD-6779).
    return runAtRoot(() => this.publishInOrder(principal, delivery))
  }

  /**
   * One publication at a time, and what an earlier one still owes goes first.
   *
   * A FAILED PUBLICATION IS OWED, NEVER DROPPED (POD-6779). A frame certifies
   * the whole range from the connection's position to `throughSeq`. If the rows
   * of a failed delivery were dropped, the next frame would certify their range
   * without them: the client would hold a cursor past rows it never received,
   * and retire an optimistic write whose truth it does not have. So the rows
   * stay here and leave ahead of anything newer, on the next publication for
   * that principal or on a timer.
   *
   * Recovery is loud on purpose. It hides nothing: every failure is an error
   * record with the cause and the range, because a publication that fails is a
   * defect somewhere else.
   */
  private publishInOrder(principal: Principal, delivery?: ScopedDelivery): Promise<void> {
    const run = this.publishTail.then(() => this.publishOwedThen(principal, delivery))
    this.publishTail = run.catch(() => {})
    return run
  }

  private async publishOwedThen(principal: Principal, delivery?: ScopedDelivery): Promise<void> {
    const key = principalRoutingId(principal)
    const owed = this.owed.get(key)
    const queued = [...(owed?.deliveries ?? []), ...(delivery ? [delivery] : [])]
    const deliveries = owed ? coalesceScopedDeliveries(queued) : queued
    for (let index = 0; index < deliveries.length; index += 1) {
      const next = deliveries[index]
      if (next === undefined) continue
      try {
        await this.publishOnce(principal, next)
      } catch (err) {
        this.owe(key, principal, deliveries.slice(index), (owed?.attempts ?? 0) + 1, err)
        return
      }
    }
    if (!owed) return
    clearTimeout(owed.retry)
    this.owed.delete(key)
    log.warn('owed feed publication delivered', {
      principal: key,
      attempts: owed.attempts,
      throughSeq: deliveries.at(-1)?.throughSeq,
    })
  }

  private owe(
    key: string,
    principal: Principal,
    deliveries: readonly ScopedDelivery[],
    attempts: number,
    err: unknown,
  ): void {
    const previous = this.owed.get(key)
    if (previous) clearTimeout(previous.retry)
    const throughSeq = deliveries.at(-1)?.throughSeq ?? 0
    const changes = deliveries.reduce(
      (count, delivery) => count + (delivery.kind === 'batch' ? delivery.changes.length : 0),
      0,
    )
    // Bounded: past the limit the rows are not kept, the connections are told to
    // fetch the truth themselves, which covers the same range.
    const kept: readonly ScopedDelivery[] =
      changes > OWED_CHANGE_LIMIT
        ? [{ kind: 'rescope', throughSeq, reason: 'publication-recovery' }]
        : deliveries
    const retryInMs = Math.min(OWED_RETRY_BASE_MS * 2 ** (attempts - 1), OWED_RETRY_MAX_MS)
    const retry = setTimeout(() => {
      void runAtRoot(() => this.publishInOrder(principal))
    }, retryInMs)
    retry.unref?.()
    this.owed.set(key, { deliveries: kept, attempts, retry })
    log.error('feed publication failed; its rows are owed and will be republished', {
      err,
      principal: key,
      attempt: attempts,
      deliveries: deliveries.length,
      changes,
      throughSeq,
      retryInMs,
    })
  }

  private async publishOnce(principal: Principal, delivery: ScopedDelivery): Promise<void> {
    const totalStartedAt = performance.now()
    const perfKey = perfPrincipal(this.deps.workspaceId, principal)
    // Scoping has already been evaluated by Authority for this principal. Record
    // the handoff under that same principal so bootstrap and publication remain
    // comparable after per-user transport authentication.
    perf.record('phase', 'feedPublish.scope', 0, perfKey)
    // THE RE-POINTED SWITCH PHASES [POD-736]. `sessionsBroadcast.stringify` and
    // `.fanout` named the two halves of the deleted snapshot pipeline —
    // serialize the payload, then walk the connections. The same two halves are
    // here, doing the same work over the feed: FRAME (per-connection `fromSeq`,
    // watermark coalescing, the bounded queue) and FANOUT (drain each
    // connection's certified frames through its version adapter). The names
    // changed because the pipeline they named is gone; `PHASE_MIGRATION` in
    // `@podium/protocol` is the map a recorded baseline resolves through.
    const t0 = performance.now()
    const key = principalRoutingKeyFromId(principalRoutingId(principal))
    const subscribers = this.deps.subscriptions.subscribers(key)
    const targets = subscribers.map((sub) => String(sub.subscriberId))
    // THE ACCESS MOVE IS ONE FACT (POD-6947): a rescope, or a batch whose
    // range names this principal in a visibility edge, granted or taken. The
    // frame carries it to the client, which asks again for what it was refused.
    if (delivery.kind === 'rescope' || delivery.access === true) {
      await this.deps.beforeAccessMove?.()
    }
    await this.publisher.publishTo(targets, principal, delivery)
    const tFramed = performance.now()
    perf.record('phase', 'feedPublish.frame', tFramed - t0, perfKey)
    await this.flush(delivery.throughSeq, targets)
    perf.record('phase', 'feedPublish.fanout', performance.now() - tFramed, perfKey)
    perf.record('phase', 'feedPublish.total', performance.now() - totalStartedAt, perfKey)
  }

  /**
   * Roll the epoch and demote every connection to a re-bootstrap (D1 → D7 r4).
   *
   * NO PRODUCTION CALLER (POD-7766). A first caller must also tell every Sync process: each
   * reads the identity once per workspace composition and frames with it until the
   * composition is dropped, so a roll made here alone leaves their sockets on the old epoch.
   */
  async bumpEpoch(cause: Parameters<FeedPublisher['bumpEpoch']>[0]): Promise<void> {
    await this.publisher.bumpEpoch(cause)
    await this.flush(await this.deps.authority.cursor())
  }

  /** The persisted `(feedId, epoch)` this server is serving (ADR 2 D1); {@link FeedPosition}. */
  async identity(): Promise<{ readonly feedId: string; readonly epoch: string }> {
    return await this.position.identity()
  }

  /** ADR 2 D5's retention floor, read live; {@link FeedPosition.retentionFloor}. */
  async retentionFloor(): Promise<number> {
    return await this.position.retentionFloor()
  }

  /** Connections the publisher is framing for. Telemetry and tests. */
  connectionCount(): number {
    return this.connections.size
  }

  private async flush(
    atSeq: number,
    targetIds: Iterable<string> = this.connections.keys(),
  ): Promise<void> {
    for (const id of targetIds) {
      const connection = this.connections.get(id)
      if (!connection) continue
      const peer = this.peers.get(id)
      if (peer === undefined) continue
      for (const frame of (await connection.drain()) as readonly ServerFrame[]) {
        this.edge.publishTo(peer, toWireFrame(frame, atSeq))
        // HTTP recovery keeps this socket. Resume bounded live framing from the
        // shed range; the in-flight snapshot covers it or heals the gap at install.
        if (frame.kind === 'resync-required' || frame.kind === 'rescope') {
          connection.rearm(atSeq)
        }
      }
    }
  }
}

interface OwedPublication {
  readonly deliveries: readonly ScopedDelivery[]
  readonly attempts: number
  readonly retry: ReturnType<typeof setTimeout>
}

const OWED_RETRY_BASE_MS = 100
const OWED_RETRY_MAX_MS = 5_000
/** Owed rows kept per principal before recovery falls back to a rescope. */
const OWED_CHANGE_LIMIT = 10_000

function coalesceScopedDeliveries(deliveries: readonly ScopedDelivery[]): ScopedDelivery[] {
  const coalesced: ScopedDelivery[] = []
  for (const delivery of deliveries) {
    const previous = coalesced.at(-1)
    if (delivery.kind === 'batch' && previous?.kind === 'batch') {
      coalesced[coalesced.length - 1] = extendBatch(previous, delivery)
    } else {
      coalesced.push(delivery)
    }
  }
  return coalesced
}

/**
 * Kernel frame → wire frame.
 *
 * A MAPPING and not a re-statement: every field comes from the frame the
 * publisher certified, so this cannot widen a range, drop a floor, or invent an
 * identity. The one value it supplies is `seq` on the two control frames, which
 * the kernel's shapes do not carry and the wire requires — see below.
 */
function toWireFrame(frame: ServerFrame, atSeq: number): FeedFrame {
  if (frame.kind === 'delta') {
    const delta: FeedDeltaMessage = {
      type: 'feedDelta',
      feedId: frame.feedId,
      epoch: frame.epoch,
      fromSeq: frame.fromSeq,
      seq: frame.seq,
      minAvailableSeq: frame.minAvailableSeq,
      changes: frame.changes.map((change) => ({
        seq: change.seq,
        entity: change.entity,
        entityId: change.entityId,
        op: change.op,
        ...(change.op === 'upsert' ? { value: change.payload } : {}),
        ...provenanceOf(change),
      })) as FeedDeltaMessage['changes'],
      ...(frame.access ? { access: true } : {}),
    }
    return delta
  }
  // `feedRescope` carries the seq the rights change occupies (D14.3); the kernel's
  // control frames carry no seq of their own, so it comes from the head of the
  // batch being delivered, which is what the caller passes. Taking it from the
  // connection's own position would name a cursor the frame is telling the
  // replica to abandon. `feedResyncRequired` has no seq FIELD at all, and that is
  // right: "I shed load" says nothing about where you are.
  if (frame.kind === 'rescope') {
    const rescope: FeedRescopeMessage = {
      type: 'feedRescope',
      feedId: frame.feedId,
      epoch: frame.epoch,
      seq: atSeq,
      cause: 'rights-changed',
      ...(frame.reason === undefined ? {} : { reason: frame.reason }),
    }
    return rescope
  }
  const resync: FeedResyncRequiredMessage = {
    type: 'feedResyncRequired',
    feedId: frame.feedId,
    epoch: frame.epoch,
    cause: 'authority-shed-load',
    ...(frame.reason === undefined ? {} : { reason: frame.reason }),
  }
  return resync
}

/**
 * A bootstrap row, in the wire's spelling.
 *
 * SHARED WITH THE CATCH-UP READ (POD-376). `HTTP delta production` maps
 * its rows through this same function, so a row served over HTTP and the same row
 * pushed as a frame cannot differ — which is not hypothetical: the first draft of
 * that read used the V1 mapper and shipped every healed row with an undefined
 * target id.
 *
 * BOTH SIDES DERIVED, never restated: the input is the kernel's `ScopedChange`
 * and the output is one element of the frame's own `changes` array. A hand-written
 * field list here would be a third definition of a change row — invisible to
 * every golden fixture, because a restatement is byte-identical on the wire — and
 * `rearch-audit`'s `change-row-typings` item counts exactly that mistake.
 */
export function toFeedChange(change: ScopedChange): FeedChange {
  const base = { seq: change.seq, entity: change.entity, entityId: change.entityId }
  return (
    change.op === 'upsert'
      ? { ...base, op: 'upsert', value: change.value, ...provenanceOf(change) }
      : { ...base, op: change.op, ...provenanceOf(change) }
  ) as FeedChange
}

/**
 * The command that caused a row (ADR 2 D8, POD-6274), in the wire's key order
 * after `value`. Only DEFINED fields are written: an `undefined` key would make a
 * row the Authority made on its own behalf differ from the same row before this
 * change, and JSON would drop it anyway, so the two paths would disagree on what
 * a frame contains.
 */
function provenanceOf(change: ChangeProvenanceFields): ChangeProvenanceFields {
  return {
    ...(change.originId === undefined ? {} : { originId: change.originId }),
    ...(change.causationId === undefined ? {} : { causationId: change.causationId }),
    ...(change.mutationId === undefined ? {} : { mutationId: change.mutationId }),
  }
}

/** The position of a feed built from its parts, when none was handed in. */
function positionOf(deps: FeedServingDeps): FeedPosition {
  if (deps.identity === undefined || deps.retention === undefined) {
    throw new Error('a feed needs its position, or its identity and retention to build one')
  }
  return new FeedPosition({
    authority: deps.authority,
    identity: deps.identity,
    retention: deps.retention,
    ...(deps.accessMoves === undefined ? {} : { accessMoves: deps.accessMoves }),
  })
}
