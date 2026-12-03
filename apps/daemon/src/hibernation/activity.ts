/**
 * WHAT THE DAEMON ITSELF KNOWS OF EACH SESSION'S ACTIVITY (POD-7681; ADR 15 D1).
 *
 * The hibernation decider's quiet clocks, kept in memory: the last start or wake and the last
 * agent-state change. The last input and the last output are the activity keeper's
 * (`session-activity.ts`, POD-7679): one clock, read here, not kept twice. After a daemon restart
 * a clock that has not moved starts at the held row's `lastActiveAt` (which the recovery's bind
 * sets), so a restart never makes a session look older than it is; that floor is the decider's
 * own and is never reported. "Was ever typed into" and the purpose are stored with the held row.
 *
 * Also the two viewer clocks the shell table reads: when native view last went away (the
 * attach-TUI warm-park row) and when a device last held the session (the unheld grace, row 6).
 * The second starts when the daemon sees `heldByDevice` turn false; never seen held, it is
 * absent, which disables row 6 as a server restart did.
 */
import type { SessionId } from '@podium/model'
import type { ActivityTimes } from '../session-activity'

interface Clocks {
  lastResumedAtMs?: number
  lastStateAtMs?: number
  watched: boolean
  lastUnwatchedAtMs?: number
  held?: boolean
  lastHeldAtMs?: number
}

/** One session's activity facts, as the decider reads them. */
export interface ActivityFacts {
  readonly lastInputAtMs: number
  readonly lastOutputAtMs: number
  readonly lastResumedAtMs: number
  /** The later of the last start or wake and the last agent-state change. */
  readonly lastActiveAtMs: number
  readonly watched: boolean
  readonly lastUnwatchedAtMs: number | undefined
  readonly lastHeldAtMs: number | undefined
}

export class SessionActivity {
  private readonly clocks = new Map<SessionId, Clocks>()

  constructor(
    /** The real last input and output, from the activity keeper. */
    private readonly times: (sessionId: SessionId) => ActivityTimes = () => ({
      lastInputAtMs: undefined,
      lastOutputAtMs: undefined,
    }),
    private readonly now: () => number = Date.now,
  ) {}

  private of(sessionId: SessionId): Clocks {
    let clocks = this.clocks.get(sessionId)
    if (!clocks) {
      clocks = { watched: false }
      this.clocks.set(sessionId, clocks)
    }
    return clocks
  }

  /** A start, a wake or a recovery bound the session. */
  started(sessionId: SessionId): void {
    this.of(sessionId).lastResumedAtMs = this.now()
  }

  stateChanged(sessionId: SessionId): void {
    this.of(sessionId).lastStateAtMs = this.now()
  }

  /** `sessionPriority.nativeView`: a viewer renders the session's native surface. */
  nativeView(sessionId: SessionId, watched: boolean): void {
    const clocks = this.of(sessionId)
    if (clocks.watched && !watched) clocks.lastUnwatchedAtMs = this.now()
    // Watched again: the next unwatch starts a fresh warm window.
    if (watched) delete clocks.lastUnwatchedAtMs
    clocks.watched = watched
  }

  /** The parking fact `heldByDevice` as the server last sent it. */
  held(sessionId: SessionId, held: boolean): void {
    const clocks = this.of(sessionId)
    if (clocks.held === true && !held) clocks.lastHeldAtMs = this.now()
    clocks.held = held
  }

  /** The latest of every activity stamp; `fallback` for a session with none yet. */
  lastActivityAt(sessionId: SessionId, fallback: number): number {
    const c = this.clocks.get(sessionId)
    const t = this.times(sessionId)
    return Math.max(
      fallback,
      t.lastInputAtMs ?? 0,
      t.lastOutputAtMs ?? 0,
      c?.lastResumedAtMs ?? 0,
      c?.lastStateAtMs ?? 0,
    )
  }

  /** The session's facts; a clock the daemon has not seen move starts at `sinceMs`. */
  facts(sessionId: SessionId, sinceMs: number): ActivityFacts {
    const c = this.clocks.get(sessionId)
    const t = this.times(sessionId)
    const resumed = c?.lastResumedAtMs ?? sinceMs
    return {
      lastInputAtMs: t.lastInputAtMs ?? sinceMs,
      lastOutputAtMs: t.lastOutputAtMs ?? sinceMs,
      lastResumedAtMs: resumed,
      lastActiveAtMs: Math.max(resumed, c?.lastStateAtMs ?? sinceMs),
      watched: c?.watched ?? false,
      lastUnwatchedAtMs: c?.lastUnwatchedAtMs,
      lastHeldAtMs: c?.held === true ? this.now() : c?.lastHeldAtMs,
    }
  }

  /** Keep only these sessions' clocks. */
  retain(sessionIds: ReadonlySet<string>): void {
    for (const id of this.clocks.keys()) if (!sessionIds.has(id)) this.clocks.delete(id)
  }

  forget(sessionId: SessionId): void {
    this.clocks.delete(sessionId)
  }
}
