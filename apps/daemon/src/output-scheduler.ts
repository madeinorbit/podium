import { Buffer } from 'node:buffer'
import type { SessionId } from '@podium/model'
import type { DaemonPtyOutputBatch } from '@podium/protocol'
export type Tier = 0 | 1 | 2 | 3

export interface OutputSchedulerDeps {
  /** Send one typed, coalesced output batch for a session. */
  flush: (batch: DaemonPtyOutputBatch) => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (h: unknown) => void
  scheduleImmediate?: (fn: () => void) => void
  coalesceMs?: number
  coalesceMaxBytes?: number
}

/** A picture as the scheduler forwards it: the host's, or the last screen of an end. */
export interface ScheduledPicture {
  reason: 'reset' | 'cut' | 'end'
  cols: number
  rows: number
  bytes: Uint8Array
}

interface Pending {
  frames: Uint8Array[]
  bytes: number
  tier: Tier
  /** A device has this session's terminal attached (the server's `attached`). */
  watched: boolean
  timer: unknown
  immediate: boolean
}

/**
 * Per-session PTY-frame relay scheduler. Collapses many per-frame sends into one
 * batched send: P0/P1 (focused/visible) flush on the next tick (≈immediate, kills
 * the per-frame encode+send overhead with ~0 added latency); P2/P3 (attached/
 * unwatched) coalesce on a timer or a byte cap so a background flood never hitches
 * the loop carrying the focused session's echo.
 *
 * ONLY A WATCHED SESSION SENDS (POD-7760, ADR 15 D6). A session is watched
 * while the server's `sessionPriority` says `attached: true`: a device has its
 * terminal attached. Output and pictures of any other session are dropped at
 * once — nothing is held and no timer starts — and a session this scheduler
 * was never told about is not watched. That frame is the only input: the tier
 * orders a watched session's sends, it never starts or stops them. The
 * daemon's screen model and observers are fed before the scheduler, so they
 * still see every byte.
 */
export class OutputScheduler {
  private readonly pending = new Map<SessionId, Pending>()
  private readonly setTimer: NonNullable<OutputSchedulerDeps['setTimer']>
  private readonly clearTimer: NonNullable<OutputSchedulerDeps['clearTimer']>
  private readonly scheduleImmediate: NonNullable<OutputSchedulerDeps['scheduleImmediate']>
  private readonly coalesceMs: number
  private readonly coalesceMaxBytes: number

  constructor(private readonly deps: OutputSchedulerDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
    this.scheduleImmediate = deps.scheduleImmediate ?? ((fn) => queueMicrotask(fn))
    this.coalesceMs = deps.coalesceMs ?? 75
    this.coalesceMaxBytes = deps.coalesceMaxBytes ?? 64 * 1024
  }

  private state(sessionId: SessionId): Pending {
    let p = this.pending.get(sessionId)
    if (!p) {
      p = { frames: [], bytes: 0, tier: 1, watched: false, timer: undefined, immediate: false }
      this.pending.set(sessionId, p)
    }
    return p
  }

  /** Whether this session's output goes to the server now. */
  isWatched(sessionId: SessionId): boolean {
    return this.pending.get(sessionId)?.watched === true
  }

  enqueue(sessionId: SessionId, data: Uint8Array): void {
    const p = this.pending.get(sessionId)
    // Not watched, or never told: dropped here, before anything is held.
    if (!p?.watched) return
    p.frames.push(data)
    p.bytes += data.byteLength
    if (p.tier <= 1) {
      if (!p.immediate) {
        p.immediate = true
        this.scheduleImmediate(() => this.flush(sessionId))
      }
      return
    }
    if (p.bytes >= this.coalesceMaxBytes) {
      this.flush(sessionId)
      return
    }
    if (p.timer === undefined) p.timer = this.setTimer(() => this.flush(sessionId), this.coalesceMs)
  }

  /**
   * A PICTURE from the host (POD-4912): the whole screen at this point of the
   * stream. Whatever DATA this session holds was produced before it, so it
   * leaves first; then the picture leaves on its own, at once, whatever the
   * tier — it is never coalesced into data, and never waits for a timer.
   */
  enqueuePicture(sessionId: SessionId, picture: ScheduledPicture): void {
    if (!this.isWatched(sessionId)) return
    this.send(sessionId, picture)
  }

  /**
   * THE LAST SCREEN OF AN END (POD-7760): a session with a screen host whose
   * program ended while nobody watched sends exactly this one picture, right
   * before its end. It is the only picture that leaves for a session that is
   * not watched.
   */
  sendEndPicture(sessionId: SessionId, picture: Omit<ScheduledPicture, 'reason'>): void {
    this.send(sessionId, { ...picture, reason: 'end' })
  }

  private send(sessionId: SessionId, picture: ScheduledPicture): void {
    this.flush(sessionId)
    this.deps.flush({
      type: 'ptyPicture',
      sessionId,
      reason: picture.reason,
      cols: picture.cols,
      rows: picture.rows,
      bytes: picture.bytes,
    })
  }

  priorityOf(sessionId: SessionId): Tier {
    return this.state(sessionId).tier
  }

  /**
   * The server's `sessionPriority`: the tier, and whether a device watches the
   * terminal. A session that stops being watched loses what it held, unsent.
   */
  setPriority(sessionId: SessionId, tier: Tier, watched: boolean): void {
    const p = this.state(sessionId)
    p.watched = watched
    if (!watched) {
      p.tier = tier
      this.discard(p)
      return
    }
    if (p.tier === tier) return
    p.tier = tier
    if (p.frames.length > 0) this.flush(sessionId) // don't strand buffered output across a tier change
  }

  /** Drop what a session holds, with its timer: nobody watches it any more. */
  private discard(p: Pending): void {
    if (p.timer !== undefined) {
      this.clearTimer(p.timer)
      p.timer = undefined
    }
    p.frames = []
    p.bytes = 0
  }

  /**
   * Send whatever this session is holding, right now.
   *
   * The resize path calls this before it dispatches (POD-3239 B7): bytes the
   * scheduler is sitting on were produced at the OLD grid, so they have to leave
   * ahead of the report that announces the new one. Without it a P2/P3 session
   * can hold up to `coalesceMs` of old-grid output and deliver it AFTER the
   * viewer has already resized its buffer, which is the shredded-frame transient
   * the model calls unacceptable on the daemon-held side of the boundary.
   *
   * Idempotent and cheap: a session holding nothing does nothing.
   */
  flushNow(sessionId: SessionId): void {
    this.flush(sessionId)
  }

  private flush(sessionId: SessionId): void {
    const p = this.pending.get(sessionId)
    if (!p) return
    if (p.timer !== undefined) {
      this.clearTimer(p.timer)
      p.timer = undefined
    }
    p.immediate = false
    if (p.frames.length === 0) return
    const sourceFrames = p.frames.length
    const bytes = sourceFrames === 1 ? p.frames[0]! : Buffer.concat(p.frames, p.bytes)
    p.frames = []
    p.bytes = 0
    this.deps.flush({ sessionId, sourceFrames, bytes })
  }

  /**
   * The session's terminal went away: send what it holds, then forget it, its
   * watched state with it. The server states it again at the next terminal's
   * bind or birth (POD-7760).
   */
  remove(sessionId: SessionId): void {
    this.flush(sessionId) // flush already clears+nulls the timer
    this.pending.delete(sessionId)
  }

  stop(): void {
    for (const sid of [...this.pending.keys()]) this.remove(sid)
  }
}
