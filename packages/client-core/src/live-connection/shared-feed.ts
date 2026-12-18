/**
 * ONE FEED SOCKET PER BROWSER PROFILE (POD-7889).
 *
 * Every tab of one person used to dial its own `/feed`, so five tabs held five
 * feed sockets on the Sync process. Here the tabs elect one LEADER with a Web
 * Lock. The leader alone dials `/feed` and posts each frame it hands its own
 * replica on a BroadcastChannel; every other tab is a FOLLOWER that has no feed
 * socket and lives off that relay.
 *
 * - The leader's feed socket is the ordinary {@link FeedSocket}: its hello
 *   presents the leader's own cursor, it resumes, backs off and heartbeats as
 *   before. Its sink is wrapped so `feedDelta` and `feedRescope` reach the
 *   channel in the order they reach the leader's replica. `feedResume` and
 *   `feedResyncRequired` answer the leader's own hello and stay local.
 * - The leader posts its link (up or down, with the welcome's kind tokens) on
 *   every change, on a follower's ask and every {@link LEADER_BEACON_MS}.
 * - A follower mirrors that link into its own sink: up is `connected` (its
 *   replica heals from its OWN cursor over HTTP, the request every tab made
 *   after its own socket's resume), down is `disconnected` (stale, visible).
 *   Relayed frames go to its sink only while it follows an up link, and only
 *   from the leader it follows; a gap is healed by the replica's own rung.
 * - Handover: a closed or crashed tab drops its lock and the browser grants it
 *   to the next waiting tab. The new leader posts down before it dials and up
 *   after its welcome, so every follower heals across the frames nobody relayed.
 *   A leader also resigns on `pagehide` and `freeze`. A follower that hears
 *   nothing for {@link LEADER_SILENT_MS} while it follows an up link asks the
 *   leader; with no answer in {@link LEADER_ASK_MS} it marks the link down and,
 *   when it is on screen, steals the lock.
 *
 * The request socket (`/client`) stays one per tab: it carries that tab's
 * terminals, presence, topics and views. A platform without Web Locks or
 * BroadcastChannel gets no share port and every tab dials its own feed socket.
 */

import { createLogger } from '@podium/logger'
import { CLIENT_WIRE_VERSION, type SyncKindTokens } from '@podium/protocol'
import type {
  CompanionReports,
  CompanionSocket,
  FeedServerFrame,
  FeedSinkPort,
  FeedSocket,
  FeedSocketHealth,
} from '../socket-transport'
import type { FeedBroadcastChannel, FeedBroadcastChannelFactory } from './feed-relay'

const log = createLogger('client-core:shared-feed')

/** How often a leader repeats its link when nothing else was posted. */
export const LEADER_BEACON_MS = 5_000
/** A follower that heard nothing from its leader this long asks it whether it is there. */
export const LEADER_SILENT_MS = 30_000
/**
 * How long a silent leader has to answer that ask before the follower marks the feed down
 * and, on screen, takes the lock. A hidden leader's timers are throttled (Chrome: about once a
 * minute), so its beacon goes quiet while the tab is fine; its channel handler is not
 * throttled and answers at once. Only a frozen or dead page misses this.
 */
export const LEADER_ASK_MS = 5_000

/** The part of the Web Locks API this uses (`navigator.locks`). */
export interface FeedLockManager {
  request(
    name: string,
    options: { mode: 'exclusive'; signal?: AbortSignal; steal?: boolean },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<void>
}

/** Page lifecycle events that end or pause a leader: `pagehide`, `pageshow`, `freeze`, `resume`. */
export interface PageLifecycleSource {
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

/** The platform's sharing plug. Web supplies it; native supplies none. */
export interface FeedSharePort {
  /** Who shares: one database and one principal. Different keys never share a leader. */
  readonly key: string
  readonly locks: FeedLockManager
  readonly createChannel: FeedBroadcastChannelFactory
  /** Where `pagehide`/`freeze` are heard. Default: none. */
  readonly lifecycle?: PageLifecycleSource
  /** Whether this tab is on screen; only a visible follower steals the lock. */
  readonly isVisible?: () => boolean
}

/** The browser's share port, or undefined where a tab must dial its own feed. */
export function browserFeedShare(key: string): FeedSharePort | undefined {
  const locks = (globalThis.navigator as { locks?: FeedLockManager } | undefined)?.locks
  if (typeof locks?.request !== 'function') return undefined
  if (typeof globalThis.BroadcastChannel !== 'function') return undefined
  const doc = (globalThis as { document?: Document }).document
  const win = (globalThis as { window?: PageLifecycleSource }).window
  return {
    key,
    locks,
    createChannel: (name) => new globalThis.BroadcastChannel(name),
    ...(doc !== undefined && win !== undefined
      ? {
          lifecycle: {
            // `freeze`/`resume` fire on the document, `pagehide`/`pageshow` on the window.
            addEventListener: (type, listener) =>
              (type === 'freeze' || type === 'resume' ? doc : win).addEventListener(type, listener),
            removeEventListener: (type, listener) =>
              (type === 'freeze' || type === 'resume' ? doc : win).removeEventListener(
                type,
                listener,
              ),
          },
          isVisible: () => doc.visibilityState !== 'hidden',
        }
      : {}),
  }
}

/** What the connection service reads of its feed link, socket or share. */
export interface FeedLink extends CompanionSocket {
  readonly connected: boolean
  readonly url: string
  health(): FeedSocketHealth
}

type ShareMessage =
  | { type: 'ask' }
  | {
      type: 'link'
      leader: LeaderTerm
      health: FeedSocketHealth
      kindTokens?: SyncKindTokens
    }
  | { type: 'frame'; leader: LeaderTerm; frame: RelayedFrame }

/** One tab's one spell as leader: when it began, then which tab. A later term
 *  replaces an earlier one; an earlier one still posting is a leader that has
 *  not yet heard it lost the lock, and is ignored. */
interface LeaderTerm {
  readonly since: number
  readonly tab: string
}

function compareTerms(a: LeaderTerm, b: LeaderTerm): number {
  if (a.since !== b.since) return a.since - b.since
  return a.tab < b.tab ? -1 : a.tab > b.tab ? 1 : 0
}

type RelayedFrame = Extract<FeedServerFrame, { type: 'feedDelta' | 'feedRescope' }>

interface Envelope {
  readonly kind: 'podium-feed-share'
  readonly version: 2
  readonly key: string
  readonly message: ShareMessage
}

function isEnvelope(value: unknown, key: string): value is Envelope {
  if (value === null || typeof value !== 'object') return false
  const envelope = value as Partial<Envelope>
  return (
    envelope.kind === 'podium-feed-share' &&
    envelope.version === 2 &&
    envelope.key === key &&
    envelope.message !== null &&
    typeof envelope.message === 'object'
  )
}

/** The lock and channel name: one leader per key and per wire version, so an
 *  older build never relays frames to a newer one. */
export function sharedFeedName(key: string): string {
  return `podium.feed-share.v2:w${CLIENT_WIRE_VERSION}:${key}`
}

function newTabId(): string {
  const random = globalThis.crypto?.randomUUID?.()
  return random ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export interface SharedFeedLinkOptions {
  readonly share: FeedSharePort
  /** This tab's replica sink. */
  readonly sink: FeedSinkPort
  readonly reports: CompanionReports
  readonly onHealth: (health: FeedSocketHealth) => void
  /** The `/feed` endpoint. */
  readonly url: string
  /** Builds the leader's feed socket over the given sink (reports and health wired by the caller). */
  readonly createSocket: (
    sink: FeedSinkPort,
    onHealth: (health: FeedSocketHealth) => void,
  ) => FeedSocket
}

type Role = 'idle' | 'follower' | 'leader'

/**
 * The hub's feed companion when the platform shares: a {@link FeedSocket} while
 * this tab leads, the relay while it follows. Like the socket, {@link dispose}
 * is reversible: React StrictMode connects the same runtime again.
 */
export class SharedFeedLink implements FeedLink {
  private readonly opts: SharedFeedLinkOptions
  private readonly name: string
  private readonly tabId = newTabId()
  private roleValue: Role = 'idle'
  /** Started and not disposed or suspended. */
  private active = false
  private suspended = false
  /** Bumped on every stop: a late lock grant or abort from an older start is ignored. */
  private generation = 0
  private channel: FeedBroadcastChannel | undefined
  private lockAbort: AbortController | undefined
  private releaseLock: (() => void) | undefined
  private socket: FeedSocket | undefined
  private retargetOrigin: string | undefined
  private workspaceId: string | undefined
  private beaconTimer: ReturnType<typeof setInterval> | undefined
  private silenceTimer: ReturnType<typeof setInterval> | undefined
  private askTimer: ReturnType<typeof setTimeout> | undefined
  private lastHeardAt = 0
  /** Messages heard from the followed leader: an ask is answered when this moves. */
  private heard = 0
  private heardAtAsk: number | undefined
  private askedAt = 0
  private offLifecycle: (() => void) | undefined
  /** The leader's welcome kind tokens, posted with its link. */
  private leaderKindTokens: SyncKindTokens | undefined
  /** This tab's term while it leads. */
  private term: LeaderTerm | undefined
  /** As a follower: the newest leader term heard, and whether its link is up. */
  private newest: LeaderTerm | undefined
  private following = false
  private healthValue: FeedSocketHealth = { status: 'down', since: Date.now(), everUp: false }

  constructor(opts: SharedFeedLinkOptions) {
    this.opts = opts
    this.name = sharedFeedName(opts.share.key)
  }

  get role(): Role {
    return this.roleValue
  }

  get connected(): boolean {
    return this.health().status === 'up'
  }

  get url(): string {
    return this.socket?.url ?? this.opts.url
  }

  health(): FeedSocketHealth {
    return this.roleValue === 'leader' && this.socket !== undefined
      ? this.carried(this.socket.health())
      : this.healthValue
  }

  /** A tab that followed an up feed and now leads has had a feed: its own new
   *  socket's first dial is a reconnect, not a first connection. */
  private carried(health: FeedSocketHealth): FeedSocketHealth {
    return health.everUp || !this.healthValue.everUp ? health : { ...health, everUp: true }
  }

  connect(): void {
    if (this.active) {
      if (this.roleValue === 'leader') this.socket?.connect()
      return
    }
    this.start()
  }

  connectNow(): void {
    if (!this.active) {
      if (this.suspended) this.start()
      return
    }
    if (this.roleValue === 'leader') this.socket?.connectNow()
    else this.post({ type: 'ask' })
  }

  wake(): void {
    if (!this.active) return
    if (this.roleValue === 'leader') this.socket?.wake()
    else this.post({ type: 'ask' })
  }

  /** The app left the foreground (native only): give the feed up until {@link connectNow}. */
  suspend(): void {
    if (!this.active) return
    this.stop()
    this.suspended = true
  }

  retarget(origin: string): void {
    this.retargetOrigin = origin
    if (this.roleValue === 'leader') this.socket?.retarget(origin)
  }

  /** The workspace's id, for the feed socket this tab dials when it leads (POD-9105). */
  workspaceResolved(workspaceId: string): void {
    this.workspaceId = workspaceId
    if (this.roleValue === 'leader') this.socket?.workspaceResolved(workspaceId)
  }

  dispose(): void {
    this.suspended = false
    if (this.active) this.stop()
  }

  // ─── Lifecycle ────────────────────────────────────────────────────────────

  private start(): void {
    this.active = true
    this.suspended = false
    this.roleValue = 'follower'
    const channel = this.opts.share.createChannel(this.name)
    channel.onmessage = (event) => {
      if (isEnvelope(event.data, this.opts.share.key)) this.onMessage(event.data.message)
    }
    this.channel = channel
    this.listenToLifecycle()
    this.requestLock(false)
    this.post({ type: 'ask' })
  }

  private stop(): void {
    this.generation += 1
    if (this.roleValue === 'leader') this.resign()
    else this.unfollow()
    this.lockAbort?.abort()
    this.lockAbort = undefined
    this.offLifecycle?.()
    this.offLifecycle = undefined
    if (this.channel !== undefined) {
      this.channel.onmessage = null
      this.channel.close()
      this.channel = undefined
    }
    this.clearSilence()
    this.newest = undefined
    this.roleValue = 'idle'
    this.active = false
  }

  private listenToLifecycle(): void {
    const lifecycle = this.opts.share.lifecycle
    if (lifecycle === undefined) return
    // A page going away or frozen cannot relay: let the next tab lead now
    // rather than after the browser notices.
    const leave = (): void => {
      if (this.active && this.roleValue === 'leader') {
        log.info('feed leader leaving the page; handing the feed over')
        this.resign()
        this.roleValue = 'follower'
      }
    }
    const back = (): void => {
      if (this.active && this.roleValue === 'follower' && this.lockAbort === undefined)
        this.requestLock(false)
    }
    lifecycle.addEventListener('pagehide', leave)
    lifecycle.addEventListener('freeze', leave)
    lifecycle.addEventListener('pageshow', back)
    lifecycle.addEventListener('resume', back)
    this.offLifecycle = () => {
      lifecycle.removeEventListener('pagehide', leave)
      lifecycle.removeEventListener('freeze', leave)
      lifecycle.removeEventListener('pageshow', back)
      lifecycle.removeEventListener('resume', back)
    }
  }

  // ─── Election ─────────────────────────────────────────────────────────────

  private requestLock(steal: boolean): void {
    const generation = this.generation
    this.lockAbort?.abort()
    // `steal` cannot carry a signal; it is granted at once, so nothing waits.
    const abort = steal ? undefined : new AbortController()
    this.lockAbort = abort
    let held = false
    this.opts.share.locks
      .request(
        this.name,
        steal ? { mode: 'exclusive', steal: true } : { mode: 'exclusive', signal: abort?.signal },
        () => {
          if (generation !== this.generation || !this.active || this.roleValue === 'leader')
            return Promise.resolve()
          held = true
          return new Promise<void>((release) => {
            this.releaseLock = release
            this.lead()
          })
        },
      )
      .catch((error: unknown) => {
        // Our own abort of a waiting request, or the lock taken from under us.
        if (generation !== this.generation || !held) return
        log.info('feed leadership taken by another tab', { error })
        this.releaseLock = undefined
        if (this.roleValue === 'leader') {
          this.resign()
          this.roleValue = 'follower'
        }
        this.requestLock(false)
      })
      .finally(() => {
        if (this.lockAbort === abort) this.lockAbort = undefined
      })
  }

  private lead(): void {
    this.lockAbort = undefined
    this.clearSilence()
    // What this tab followed is over: its own socket starts from its own cursor.
    if (this.following) {
      this.following = false
      this.opts.sink.disconnected()
    }
    // Later than every term this tab heard, even within one millisecond or
    // across a clock step back: followers must never take it for an old one.
    this.term = { since: Math.max(Date.now(), (this.newest?.since ?? 0) + 1), tab: this.tabId }
    this.newest = undefined
    this.roleValue = 'leader'
    log.info('this tab leads the feed')
    const socket =
      this.socket ?? this.opts.createSocket(this.leaderSink(), (h) => this.onLeaderHealth(h))
    this.socket = socket
    // Tell every follower the old link is gone before this one dials.
    this.postLink(socket.health())
    // A retarget to the URL it already dials returns without dialling.
    if (this.retargetOrigin !== undefined) socket.retarget(this.retargetOrigin)
    if (this.workspaceId !== undefined) socket.workspaceResolved(this.workspaceId)
    socket.connect()
    this.beaconTimer = setInterval(() => this.postLink(socket.health()), LEADER_BEACON_MS)
  }

  /** Stop leading: close the socket, say the link is down, free the lock. */
  private resign(): void {
    if (this.beaconTimer !== undefined) clearInterval(this.beaconTimer)
    this.beaconTimer = undefined
    const socket = this.socket
    socket?.dispose()
    if (socket !== undefined) {
      this.healthValue = {
        status: 'down',
        since: Date.now(),
        everUp: this.carried(socket.health()).everUp,
      }
      this.postLink(this.healthValue)
    }
    this.term = undefined
    this.releaseLock?.()
    this.releaseLock = undefined
  }

  // ─── Leader ───────────────────────────────────────────────────────────────

  private leaderSink(): FeedSinkPort {
    const sink = this.opts.sink
    return {
      syncHttp: sink.syncHttp,
      kindTokens: (tokens) => {
        this.leaderKindTokens = tokens
        sink.kindTokens(tokens)
      },
      requestRebootstrap: (reason) => sink.requestRebootstrap?.(reason),
      helloFields: () => sink.helloFields(),
      connected: (worldPromised) => sink.connected(worldPromised),
      disconnected: () => sink.disconnected(),
      frame: (frame) => {
        sink.frame(frame)
        if (this.term !== undefined && (frame.type === 'feedDelta' || frame.type === 'feedRescope'))
          this.post({ type: 'frame', leader: this.term, frame })
      },
      onAccessMoved: (listener) => sink.onAccessMoved?.(listener),
    }
  }

  private onLeaderHealth(health: FeedSocketHealth): void {
    this.opts.onHealth(this.carried(health))
    if (this.term !== undefined) this.postLink(health)
  }

  private postLink(health: FeedSocketHealth): void {
    if (this.term === undefined) return
    this.post({
      type: 'link',
      leader: this.term,
      health,
      ...(health.status === 'up' && this.leaderKindTokens !== undefined
        ? { kindTokens: this.leaderKindTokens }
        : {}),
    })
  }

  // ─── Follower ─────────────────────────────────────────────────────────────

  private onMessage(message: ShareMessage): void {
    if (!this.active) return
    if (message.type === 'ask') {
      if (this.roleValue === 'leader' && this.socket !== undefined)
        this.postLink(this.socket.health())
      return
    }
    if (this.roleValue !== 'follower') return
    // An older term is a leader that has not yet heard it lost the lock.
    if (this.newest !== undefined && compareTerms(message.leader, this.newest) < 0) return
    const newer = this.newest === undefined || compareTerms(message.leader, this.newest) > 0
    if (newer) {
      // A new leader: whatever the old one relayed is over.
      this.newest = message.leader
      if (this.following) {
        this.unfollow()
        this.opts.reports.link('lost')
      }
    }
    this.lastHeardAt = Date.now()
    this.heard += 1
    if (message.type === 'link') {
      if (message.health.status === 'up') this.follow(message.kindTokens)
      else {
        if (this.following) {
          this.unfollow()
          if (message.health.reason === undefined) this.opts.reports.link('lost')
        }
        this.setHealth('down', message.health.reason)
      }
      return
    }
    // Frames only while following an up link: before that the replica heals
    // what it missed itself.
    if (this.following) this.opts.sink.frame(message.frame)
  }

  private follow(kindTokens: SyncKindTokens | undefined): void {
    if (this.following) return
    this.following = true
    if (kindTokens !== undefined) this.opts.sink.kindTokens(kindTokens)
    this.setHealth('up')
    this.opts.sink.connected(false)
    this.opts.reports.link('welcomed')
    this.silenceTimer ??= setInterval(() => this.checkSilence(), LEADER_BEACON_MS)
  }

  /** Stop following: the feed this tab heard is down. */
  private unfollow(): void {
    this.clearSilence()
    if (!this.following) return
    this.following = false
    this.setHealth('down')
    this.opts.sink.disconnected()
  }

  private setHealth(status: 'up' | 'down', reason?: FeedSocketHealth['reason']): void {
    if (this.healthValue.status === status && this.healthValue.reason === reason) return
    this.healthValue = {
      status,
      since: Date.now(),
      everUp: this.healthValue.everUp || status === 'up',
      ...(reason !== undefined ? { reason } : {}),
    }
    this.opts.onHealth(this.healthValue)
  }

  private clearSilence(): void {
    if (this.silenceTimer !== undefined) clearInterval(this.silenceTimer)
    if (this.askTimer !== undefined) clearTimeout(this.askTimer)
    this.silenceTimer = undefined
    this.askTimer = undefined
    this.heardAtAsk = undefined
  }

  private checkSilence(): void {
    if (!this.active || this.roleValue !== 'follower' || !this.following) return
    if (this.heardAtAsk !== undefined) {
      if (this.heard > this.heardAtAsk) {
        // Answered: a hidden leader whose timers are throttled, not a gone one.
        this.heardAtAsk = undefined
        return
      }
      if (Date.now() - this.askedAt < LEADER_ASK_MS) return
      const silentForMs = Date.now() - this.lastHeardAt
      log.warn('feed leader did not answer; marking the feed down', { silentForMs })
      this.unfollow()
      this.opts.reports.link('lost')
      // A tab on screen takes the feed over; a hidden one waits its turn.
      if (this.opts.share.isVisible?.() !== false) this.requestLock(true)
      return
    }
    if (Date.now() - this.lastHeardAt < LEADER_SILENT_MS) return
    this.heardAtAsk = this.heard
    this.askedAt = Date.now()
    this.post({ type: 'ask' })
    this.askTimer = setTimeout(() => {
      this.askTimer = undefined
      this.checkSilence()
    }, LEADER_ASK_MS)
  }

  private post(message: ShareMessage): void {
    try {
      this.channel?.postMessage({
        kind: 'podium-feed-share',
        version: 2,
        key: this.opts.share.key,
        message,
      } satisfies Envelope)
    } catch (error) {
      log.debug('feed share post failed', { error })
    }
  }
}
