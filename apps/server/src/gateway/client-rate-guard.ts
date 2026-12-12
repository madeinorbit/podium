/**
 * ONE CLIENT SOCKET'S RATE LIMITS (POD-8459, workspace-rates.ts): its frames, and its workspace's
 * terminal input bytes.
 *
 * A frame past the socket's bucket is dropped before it is parsed. Terminal input past the
 * workspace's bucket is dropped after the frame is read (the bytes are only known then). Either
 * way the socket gets one `rateLimited` notice a second at most.
 *
 * OVER FOR 30 SECONDS. A socket whose drops keep coming, with no second free of them, for
 * {@link RATE_LIMITED_CLOSE_AFTER_MS} is closed with 4431 (`WORKSPACE_RATE_LIMITED_CLOSE`), which a
 * client app reads as "redial later". It is judged when a frame arrives, never by a timer: a
 * socket that stops sending is never closed for it.
 */
import type { WorkspaceId } from '@podium/model'
import type { RateLimitedMessage } from '@podium/protocol'
import type { TokenBucket, WorkspaceRateLimiter } from '../workspace-rates'

/** At most one notice a second per socket. */
export const RATE_LIMITED_NOTICE_INTERVAL_MS = 1_000
/** Drops this far apart or more end a run of them. */
export const RATE_LIMITED_RUN_GAP_MS = 1_000
/** A run of drops this long closes the socket. */
export const RATE_LIMITED_CLOSE_AFTER_MS = 30_000

export interface ClientRateGuardDeps {
  readonly workspaceId: WorkspaceId
  readonly limiter: WorkspaceRateLimiter
  /** Send the notice on the socket. */
  readonly notify: (notice: RateLimitedMessage) => void
  /** Close the socket with 4431. */
  readonly close: () => void
}

export class ClientRateGuard {
  private readonly frames: TokenBucket
  private runStartedAt: number | undefined
  private lastDropAt = Number.NEGATIVE_INFINITY
  private lastNoticeAt = Number.NEGATIVE_INFINITY
  private closed = false

  constructor(private readonly deps: ClientRateGuardDeps) {
    this.frames = deps.limiter.socketBucket('clientFrames')
  }

  /** One frame arrived: true to handle it, false when it is dropped. */
  frame(): boolean {
    if (this.closed) return false
    const now = this.deps.limiter.now()
    if (this.frames.take(now)) return true
    this.deps.limiter.countRefused('clientFrames')
    this.dropped(now, 'clientFrames', this.frames.waitMs(now))
    return false
  }

  /** Terminal input of `bytes` arrived: true to deliver it, false when it is dropped. */
  input(bytes: number): boolean {
    if (this.closed) return false
    if (this.deps.limiter.admit(this.deps.workspaceId, 'terminalInputBytes', bytes)) return true
    this.dropped(this.deps.limiter.now(), 'terminalInput', RATE_LIMITED_NOTICE_INTERVAL_MS)
    return false
  }

  private dropped(now: number, limit: RateLimitedMessage['limit'], retryAfterMs: number): void {
    if (this.runStartedAt === undefined || now - this.lastDropAt >= RATE_LIMITED_RUN_GAP_MS)
      this.runStartedAt = now
    this.lastDropAt = now
    if (now - this.runStartedAt >= RATE_LIMITED_CLOSE_AFTER_MS) {
      this.closed = true
      this.deps.close()
      return
    }
    if (now - this.lastNoticeAt < RATE_LIMITED_NOTICE_INTERVAL_MS) return
    this.lastNoticeAt = now
    this.deps.notify({ type: 'rateLimited', limit, retryAfterMs: Math.max(0, retryAfterMs) })
  }
}
