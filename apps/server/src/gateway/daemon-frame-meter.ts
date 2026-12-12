/**
 * ONE DAEMON LINK'S FRAME RATE (POD-8459, workspace-rates.ts): frames past it are HELD, in order,
 * and handled as the link's bucket refills. Never dropped: a machine's reports must not be lost.
 *
 * Bun cannot stop reading a server socket (its `ServerWebSocket` has no `pause`), so the frames
 * are held here instead of in the kernel. They are bounded: a link that runs past
 * {@link DAEMON_HELD_FRAMES_MAX_BYTES} of held frames is closed with 4431, and the frames it held
 * are not handled. That loses nothing a machine must deliver: a machine keeps every report until
 * the server answers `machineReportsSaved`, and sends the unsaved ones again on its next link
 * (`messages/machine-reports.ts`). The rest of a daemon's traffic is state it restates on a new
 * link, or terminal output, which a viewer catches up on from the session's latest screen.
 *
 * A machine that waits for `machineReportsSaved` before its next batch is slowed by the held
 * frames themselves: its batch is answered later. That is the back-pressure.
 *
 * The one timer is the release of held frames, armed only while frames are held, through the
 * clock adapter of `rate-gate.ts`.
 */

import type { TokenBucket, WorkspaceRateLimiter } from '../workspace-rates'
import type { TopicTimers } from './rate-gate'

/** The most a link may have held at once before it is closed. */
export const DAEMON_HELD_FRAMES_MAX_BYTES = 32 * 1024 * 1024

export interface DaemonFrameMeterDeps {
  readonly limiter: WorkspaceRateLimiter
  readonly timers: TopicTimers
  /** Handle one frame now, in its socket's work context. */
  readonly handle: (frame: string | Buffer) => void
  /** Too much is held: close the link. */
  readonly overflow: () => void
  readonly maxHeldBytes?: number
}

const sizeOf = (frame: string | Buffer): number =>
  typeof frame === 'string' ? frame.length : frame.byteLength

export class DaemonFrameMeter {
  private readonly bucket: TokenBucket
  /** Held frames from `head` on, oldest first: a head index, so releasing one is O(1). */
  private held: (string | Buffer)[] = []
  private head = 0
  private heldBytes = 0
  private timer: unknown
  private ended = false

  constructor(private readonly deps: DaemonFrameMeterDeps) {
    this.bucket = deps.limiter.socketBucket('daemonFrames')
  }

  /** Frames waiting for the bucket now. */
  get heldFrames(): number {
    return this.held.length - this.head
  }

  /** A frame arrived: handled now, or held behind those already held. */
  offer(frame: string | Buffer): void {
    if (this.ended) return
    if (this.heldFrames === 0 && this.bucket.take(this.deps.limiter.now())) {
      this.deps.handle(frame)
      return
    }
    this.held.push(frame)
    this.heldBytes += sizeOf(frame)
    this.deps.limiter.countRefused('daemonFrames')
    if (this.heldBytes > (this.deps.maxHeldBytes ?? DAEMON_HELD_FRAMES_MAX_BYTES)) {
      this.dispose()
      this.deps.overflow()
      return
    }
    this.arm()
  }

  private arm(): void {
    if (this.timer !== undefined || this.ended) return
    const wait = Math.max(1, this.bucket.waitMs(this.deps.limiter.now()))
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = undefined
      this.release()
    }, wait)
  }

  /** Handle what the bucket allows now, in order; wait again for the rest. */
  private release(): void {
    while (!this.ended && this.heldFrames > 0 && this.bucket.take(this.deps.limiter.now())) {
      const frame = this.held[this.head] as string | Buffer
      this.held[this.head] = ''
      this.head += 1
      this.heldBytes -= sizeOf(frame)
      this.deps.handle(frame)
    }
    if (this.heldFrames === 0) {
      this.held = []
      this.head = 0
      return
    }
    // A long hold: drop the released slots now and then, so the array stays the held frames.
    if (this.head > 1024 && this.head * 2 > this.held.length) {
      this.held = this.held.slice(this.head)
      this.head = 0
    }
    this.arm()
  }

  /** The link closed: what it held is not handled. */
  dispose(): void {
    this.ended = true
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer)
    this.timer = undefined
    this.held = []
    this.head = 0
    this.heldBytes = 0
  }
}
