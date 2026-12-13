/**
 * THE RATE LIMIT OF ONE OUTGOING STREAM, newest wins (ADR 7 Amendment 2 D20; POD-8049).
 *
 * At most one send per interval. Leading (a topic key): a change that comes when the last send
 * is older than the interval goes at once; one that comes sooner waits, with every change after
 * it, for the one send when the interval ends. Trailing (the activity feed): every change waits,
 * and the first one opens the interval, so a burst inside one interval is one send. The caller keeps what waits (a payload, a set of ids) and sends it
 * from `release`; the gate keeps only the time of the last send and the one timer.
 *
 * A topic key's updates (`TopicRouting`) and the activity feed's batches (`ActivityFeed`) both
 * go through it.
 */

/** The clock seam: tests drive rate and resend timers deterministically. */
export interface TopicTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const realTimers: TopicTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export interface RateGateDeps {
  readonly timers: TopicTimers
  readonly now: () => number
  /** The shortest time between two sends; 0 never waits. */
  readonly minIntervalMs: number
  /** False: every change waits for the interval its first one opened. Default true. */
  readonly leading?: boolean
  /** The interval a waiting change held for ended: send what waits now. */
  readonly release: () => void
}

export class RateGate {
  private lastSentAt: number | undefined
  private timer: unknown

  constructor(private readonly deps: RateGateDeps) {}

  /**
   * A change is to go out. True: send it now, and call {@link sent}. False: it waits, and
   * `release` runs once when the interval ends. While a release is pending every change waits
   * for it, even one that lands exactly as the interval ends (two sends in one instant otherwise).
   */
  admit(): boolean {
    if (this.timer !== undefined) return false
    const { minIntervalMs } = this.deps
    if (minIntervalMs <= 0) return true
    let wait = minIntervalMs
    if (this.deps.leading !== false) {
      const now = this.deps.now()
      if (this.lastSentAt === undefined || now - this.lastSentAt >= minIntervalMs) return true
      wait = this.lastSentAt + minIntervalMs - now
    }
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = undefined
      this.deps.release()
    }, wait)
    return false
  }

  /** What waited went out early (a caller that sends on its own): no release is owed. */
  cancel(): void {
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer)
    this.timer = undefined
  }

  /** A send went out now: the interval starts again. */
  sent(): void {
    this.lastSentAt = this.deps.now()
  }

  /** The stream ended: a pending release is dropped, and the next stream starts fresh. */
  dispose(): void {
    this.cancel()
    this.lastSentAt = undefined
  }
}
