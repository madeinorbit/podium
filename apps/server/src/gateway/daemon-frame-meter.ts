/**
 * ONE DAEMON LINK'S BUDGET (POD-8459, POD-8714, workspace-rates.ts): what a link may make this
 * process do. Frames past it are HELD, in order, and handled as the budget allows. Never dropped
 * while the link stays: a machine's reports must not be lost.
 *
 * A frame is handed to its handler only when all of these allow it:
 * - the link's FRAME rate;
 * - its BYTE rate, and its workspace's, in bytes after inflate. permessage-deflate makes a 1 MiB
 *   frame of repeated text about a kilobyte on the wire, and it still parses as a megabyte;
 * - its HANDLING-TIME rate, and its workspace's: the milliseconds of this process's loop each
 *   frame took, parse and synchronous handling, measured and charged once it ran. A frame that is
 *   small but slow to parse costs what it cost, and the link waits out the debt;
 * - the WORK IN FLIGHT: a frame's handler that returned a promise holds its frame until it
 *   settles. A link has at most {@link DAEMON_IN_FLIGHT_MAX_FRAMES} frames and
 *   {@link DAEMON_IN_FLIGHT_MAX_BYTES} in flight, and its workspace and the process have their own
 *   budgets in the ledger (daemon-link-ledger.ts).
 *
 * Bun cannot stop reading a server socket (its `ServerWebSocket` has no `pause`), so the frames
 * are held here instead of in the kernel, and they are bounded. The link is CLOSED with 4431, and
 * what it held is not handled, when:
 * - it holds past {@link DAEMON_HELD_FRAMES_MAX_BYTES};
 * - it has been held back by a RATE, with frames held and no break, for
 *   {@link DAEMON_THROTTLED_CLOSE_MS}: a link over its rates for that long is not catching up. Time
 *   a frame waits only for work in flight (a slow store) does not count: an honest daemon behind
 *   a slow store is not closed for it, its held frames are bounded by the byte bound alone;
 * - it is the largest link of a workspace, or of the process, holding past its budget (the ledger).
 *
 * That loses nothing a machine must deliver: a machine keeps every report until the server answers
 * `machineReportsSaved`, and sends the unsaved ones again on its next link
 * (`messages/machine-reports.ts`). The rest of a daemon's traffic is state it restates on a new
 * link, or terminal output, which a viewer catches up on from the session's latest screen.
 *
 * A machine that waits for `machineReportsSaved` before its next batch is slowed by the held
 * frames themselves: its batch is answered later. That is the back-pressure.
 *
 * The one timer is the release of held frames, armed only while frames are held, through the
 * clock adapter of `rate-gate.ts`.
 */

import type { WorkspaceId } from '@podium/model'
import type { RateLimitKind, TokenBucket, WorkspaceRateLimiter } from '../workspace-rates'
import type { DaemonLinkLedger, DaemonLinkOverflow, LedgerLink } from './daemon-link-ledger'
import type { TopicTimers } from './rate-gate'

/** The most a link may have held at once before it is closed. */
export const DAEMON_HELD_FRAMES_MAX_BYTES = 32 * 1024 * 1024
/** The most frames, and bytes, one link may have handed to handlers that have not settled. */
export const DAEMON_IN_FLIGHT_MAX_FRAMES = 64
export const DAEMON_IN_FLIGHT_MAX_BYTES = 16 * 1024 * 1024
/** A link holding frames without a break for this long is closed. */
export const DAEMON_THROTTLED_CLOSE_MS = 30_000

export interface DaemonFrameMeterDeps {
  readonly limiter: WorkspaceRateLimiter
  readonly ledger: DaemonLinkLedger
  readonly workspaceId: WorkspaceId | string
  readonly timers: TopicTimers
  /**
   * Handle one frame now, in its socket's work context. A promise holds the frame in flight
   * until it settles; a rejection is the handler's own to report.
   */
  readonly handle: (frame: string | Buffer) => unknown
  /** Over a budget: close the link. */
  readonly overflow: (why: DaemonLinkOverflow) => void
  readonly maxHeldBytes?: number
  /** The clock a frame's handling time is read from, in milliseconds. */
  readonly elapsed?: () => number
}

const sizeOf = (frame: string | Buffer): number =>
  typeof frame === 'string' ? Buffer.byteLength(frame) : frame.byteLength

interface Held {
  readonly frame: string | Buffer
  readonly bytes: number
}

/** What stops the next frame now: a rate and how long until it allows it, or the work in flight. */
type Blocked =
  | { readonly kind: RateLimitKind; readonly waitMs: number }
  | { readonly kind: 'inFlight' }

export class DaemonFrameMeter implements LedgerLink {
  private readonly frames: TokenBucket
  private readonly bytes: TokenBucket
  private readonly handling: TokenBucket
  private readonly elapsed: () => number
  /** Held frames from `head` on, oldest first: a head index, so releasing one is O(1). */
  private held: Held[] = []
  private head = 0
  heldBytes = 0
  inFlightFrames = 0
  inFlightBytes = 0
  /** Since when a rate has held frames back, with frames held without a break since. */
  private throttledSince: number | undefined
  /** What held the last frame back, for the refusal counts. */
  private lastBlocked: RateLimitKind = 'daemonFrames'
  private timer: unknown
  private releasing = false
  private ended = false

  constructor(private readonly deps: DaemonFrameMeterDeps) {
    this.frames = deps.limiter.socketBucket('daemonFrames')
    this.bytes = deps.limiter.socketBucket('daemonBytes')
    this.handling = deps.limiter.socketBucket('daemonHandlingMs')
    this.elapsed = deps.elapsed ?? (() => performance.now())
    deps.ledger.join(this)
  }

  get workspaceId(): string {
    return this.deps.workspaceId
  }

  /** Frames waiting for the budget now. */
  get heldFrames(): number {
    return this.held.length - this.head
  }

  /** A frame arrived: handled now, or held behind those already held. */
  offer(frame: string | Buffer): void {
    if (this.ended) return
    const bytes = sizeOf(frame)
    if (this.heldFrames === 0) {
      const blocked = this.blocked(bytes)
      if (blocked === undefined) {
        this.dispatch(frame, bytes)
        return
      }
      if (blocked.kind !== 'inFlight') {
        this.lastBlocked = blocked.kind
        this.throttledSince ??= this.deps.limiter.now()
      }
    }
    this.held.push({ frame, bytes })
    this.heldBytes += bytes
    this.deps.limiter.countRefused(this.lastBlocked)
    const now = this.deps.limiter.now()
    // It may close this link, or the largest of another workspace.
    this.deps.ledger.addHeld(this, bytes)
    if (this.ended) return
    if (this.heldBytes > (this.deps.maxHeldBytes ?? DAEMON_HELD_FRAMES_MAX_BYTES)) {
      this.evict('held')
      return
    }
    if (
      this.throttledSince !== undefined &&
      now - this.throttledSince > DAEMON_THROTTLED_CLOSE_MS
    ) {
      this.evict('throttled')
      return
    }
    // The first frame held: wait for what held it back.
    if (this.heldFrames === 1) this.release()
  }

  /** Close the link for what it held or sent. */
  evict(why: DaemonLinkOverflow): void {
    if (this.ended) return
    this.dispose()
    this.deps.overflow(why)
  }

  /** Frames in flight settled elsewhere in the workspace or process: look again soon. */
  wake(): void {
    if (this.ended || this.heldFrames === 0) return
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer)
    this.timer = undefined
    this.arm(0)
  }

  /** What holds back a frame of `bytes` now; undefined: nothing, and its budget is taken. */
  private blocked(bytes: number): Blocked | undefined {
    if (
      this.inFlightFrames >= DAEMON_IN_FLIGHT_MAX_FRAMES ||
      (this.inFlightFrames > 0 && this.inFlightBytes + bytes > DAEMON_IN_FLIGHT_MAX_BYTES)
    )
      return { kind: 'inFlight' }
    const { limiter } = this.deps
    const now = limiter.now()
    const workspaceBytes = limiter.workspaceBucket(this.deps.workspaceId, 'daemonWorkspaceBytes')
    const workspaceHandling = limiter.workspaceBucket(
      this.deps.workspaceId,
      'daemonWorkspaceHandlingMs',
    )
    let worst: Blocked | undefined
    const check = (kind: RateLimitKind, bucket: TokenBucket | undefined, n: number) => {
      const waitMs = bucket?.waitMs(now, n) ?? 0
      if (waitMs > 0 && (worst === undefined || ('waitMs' in worst && waitMs > worst.waitMs)))
        worst = { kind, waitMs }
    }
    check('daemonFrames', this.frames, 1)
    check('daemonBytes', this.bytes, bytes)
    check('daemonWorkspaceBytes', workspaceBytes, bytes)
    // Time is charged after the frame ran: wait only while in debt.
    check('daemonHandlingMs', this.handling, 0)
    check('daemonWorkspaceHandlingMs', workspaceHandling, 0)
    if (worst !== undefined) return worst
    if (!this.deps.ledger.admitInFlight(this, bytes)) return { kind: 'inFlight' }
    this.frames.take(now, 1)
    this.bytes.take(now, bytes)
    workspaceBytes?.take(now, bytes)
    return undefined
  }

  /** Hand one frame to its handler, charge the time it took, and hold it until it settles. */
  private dispatch(frame: string | Buffer, bytes: number): void {
    const { ledger, limiter, workspaceId } = this.deps
    this.inFlightFrames += 1
    this.inFlightBytes += bytes
    ledger.addInFlight(workspaceId, bytes)
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      this.inFlightFrames -= 1
      this.inFlightBytes -= bytes
      ledger.removeInFlight(workspaceId, bytes)
      if (!this.ended && this.heldFrames > 0 && !this.releasing) this.release()
    }
    const startedAt = this.elapsed()
    let result: unknown
    try {
      result = this.deps.handle(frame)
    } catch (error) {
      done()
      throw error
    } finally {
      const spent = this.elapsed() - startedAt
      const now = limiter.now()
      this.handling.charge(now, spent)
      limiter.workspaceBucket(workspaceId, 'daemonWorkspaceHandlingMs')?.charge(now, spent)
    }
    if (result instanceof Promise) result.then(done, done)
    else done()
  }

  private arm(waitMs: number): void {
    if (this.timer !== undefined || this.ended) return
    this.timer = this.deps.timers.setTimeout(
      () => {
        this.timer = undefined
        this.release()
      },
      Math.max(1, waitMs),
    )
  }

  /** Handle what the budget allows now, in order; wait again for the rest. */
  private release(): void {
    if (this.releasing) return
    this.releasing = true
    let blocked: Blocked | undefined
    try {
      while (!this.ended && this.heldFrames > 0) {
        const next = this.held[this.head] as Held
        blocked = this.blocked(next.bytes)
        if (blocked !== undefined) break
        this.held[this.head] = { frame: '', bytes: 0 }
        this.head += 1
        this.heldBytes -= next.bytes
        this.deps.ledger.removeHeld(this.deps.workspaceId, next.bytes)
        this.dispatch(next.frame, next.bytes)
      }
    } finally {
      this.releasing = false
    }
    if (this.ended) return
    if (this.heldFrames === 0) {
      this.held = []
      this.head = 0
      this.throttledSince = undefined
      return
    }
    if (blocked !== undefined && blocked.kind !== 'inFlight')
      this.throttledSince ??= this.deps.limiter.now()
    if (
      this.throttledSince !== undefined &&
      this.deps.limiter.now() - this.throttledSince > DAEMON_THROTTLED_CLOSE_MS
    ) {
      this.evict('throttled')
      return
    }
    // A long hold: drop the released slots now and then, so the array stays the held frames.
    if (this.head > 1024 && this.head * 2 > this.held.length) {
      this.held = this.held.slice(this.head)
      this.head = 0
    }
    // Waiting on a rate: a timer. Waiting on work in flight: its settle, or the ledger's wake.
    if (blocked !== undefined && blocked.kind !== 'inFlight') {
      this.lastBlocked = blocked.kind
      this.arm(blocked.waitMs)
    } else if (this.inFlightFrames === 0) {
      // Nothing of this link's own will settle: the ledger wakes it, and a timer looks again
      // in case the frames it waits on settle in a link that is gone.
      this.arm(250)
    }
  }

  /** The link closed: what it held is not handled. What is in flight settles as it will. */
  dispose(): void {
    if (this.ended) return
    this.ended = true
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer)
    this.timer = undefined
    this.deps.ledger.removeHeld(this.deps.workspaceId, this.heldBytes)
    this.deps.ledger.leave(this)
    this.held = []
    this.head = 0
    this.heldBytes = 0
  }
}
