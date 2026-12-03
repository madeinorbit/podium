/**
 * THE PROJECTOR-LAG WATCH (POD-7765).
 *
 * `runtime.board.v1` stopped on one event on 2026-11-30 and stayed there for
 * three and a half days. Retention is fenced on its cursor, so the event log
 * grew to 15 times its cap, and the only sign was a warn line repeated tens of
 * thousands of times among everything else. This watch reads each projector's
 * cursor against the event log every {@link PROJECTOR_LAG_CHECK_EVERY_MS} and
 * gives a verdict per projector:
 *
 *  - LAGGING when an event the projector has not applied was there at this
 *    check and the one before, and either the cursor has not moved for
 *    {@link PROJECTOR_LAG_MAX_MS} (stuck on the same event) or it is
 *    {@link PROJECTOR_LAG_MAX_EVENTS} or more ids behind the head (retention
 *    is held back that far). A working projector applies an event within
 *    milliseconds of its append; two checks apart is not a race with it.
 *  - CAUGHT UP otherwise.
 *
 * A verdict that changes becomes one maintenance command, which the server
 * turns into an inbox notice for the workspace's admins (lagging) or resolves
 * (caught up). The first check of a janitor reports every projector that is
 * not lagging as caught up, so a notice a previous process opened is closed.
 *
 * The log says it once: a warn line when a projector starts lagging, again at
 * most once per {@link REPEAT_WARN_MS} while it lasts, and an info line when
 * it catches up.
 *
 * The reads are the cursor rows (one per projector), one seek for the first
 * runtime event above each cursor and the head id: a handful of index entries,
 * in the janitor's worker thread, never on the server's event loop.
 */
import {
  PROJECTOR_LAG_CHECK_EVERY_MS,
  PROJECTOR_LAG_MAX_EVENTS,
  PROJECTOR_LAG_MAX_MS,
  type ProjectorLagObservation,
} from '@podium/protocol'

export { PROJECTOR_LAG_CHECK_EVERY_MS, PROJECTOR_LAG_MAX_EVENTS, PROJECTOR_LAG_MAX_MS }

/** The shortest gap between two warnings about one lagging projector. */
export const REPEAT_WARN_MS = 60 * 60 * 1000

/** One projector's cursor row, as stored. */
export interface ProjectionCursorRow {
  projector: string
  lastEventId: number
  updatedAt: string
}

/** What one check read: every cursor, the first event above each, and the head. */
export interface ProjectorLagFacts {
  cursors: readonly (ProjectionCursorRow & { pendingEventId: number | null })[]
  headEventId: number
}

export interface ProjectorLagLog {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
}

/** One projector's lag as the janitor's counters show it. */
export interface ProjectorLagGauge {
  /** Event ids between the cursor and the head; 0 with nothing pending. */
  behindEvents: number
  /** How long the cursor has not moved while work waited; 0 with nothing pending. */
  stalledForMs: number
  lagging: boolean
}

interface ProjectorState {
  /** The pending event at the previous check, null with none. */
  previousPending: number | null
  /** The cursor at the previous check. */
  previousLastEventId: number
  /** The verdict last sent and applied, undefined before the first. */
  reported: ProjectorLagObservation | undefined
  lastWarnAt: number | undefined
}

export class ProjectorLagWatch {
  private readonly projectors = new Map<string, ProjectorState>()
  private readonly gauges = new Map<string, ProjectorLagGauge>()
  private lastCheckAt: number | undefined

  constructor(
    private readonly log: ProjectorLagLog,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether a check is due at `nowMs`. */
  due(nowMs: number): boolean {
    return (
      this.lastCheckAt === undefined || nowMs - this.lastCheckAt >= PROJECTOR_LAG_CHECK_EVERY_MS
    )
  }

  /** The last check's gauge per projector, for health and metrics surfaces. */
  snapshot(): Record<string, ProjectorLagGauge> {
    return Object.fromEntries([...this.gauges].map(([name, gauge]) => [name, { ...gauge }]))
  }

  /** The projectors lagging at the last check. */
  lagging(): string[] {
    return [...this.gauges].filter(([, gauge]) => gauge.lagging).map(([name]) => name)
  }

  /**
   * Judge one check's facts. Returns the observations whose verdict changed;
   * the caller sends each and calls {@link applied} for the ones the server
   * applied, so a refused one is sent again at the next check.
   */
  check(facts: ProjectorLagFacts): ProjectorLagObservation[] {
    const nowMs = this.now()
    this.lastCheckAt = nowMs
    const changed: ProjectorLagObservation[] = []
    const seen = new Set<string>()
    for (const cursor of facts.cursors) {
      seen.add(cursor.projector)
      const state = this.projectors.get(cursor.projector) ?? {
        previousPending: null,
        previousLastEventId: cursor.lastEventId,
        reported: undefined,
        lastWarnAt: undefined,
      }
      this.projectors.set(cursor.projector, state)
      const pending = cursor.pendingEventId
      const behindEvents =
        pending === null ? 0 : Math.max(0, facts.headEventId - cursor.lastEventId)
      const updatedAtMs = Date.parse(cursor.updatedAt)
      const stalledForMs =
        pending === null || !Number.isFinite(updatedAtMs) ? 0 : Math.max(0, nowMs - updatedAtMs)
      const waitedTwice = pending !== null && state.previousPending !== null
      const stuck =
        waitedTwice &&
        pending === state.previousPending &&
        cursor.lastEventId === state.previousLastEventId &&
        stalledForMs >= PROJECTOR_LAG_MAX_MS
      const farBehind = waitedTwice && behindEvents >= PROJECTOR_LAG_MAX_EVENTS
      const lagging = stuck || farBehind
      state.previousPending = pending
      state.previousLastEventId = cursor.lastEventId
      this.gauges.set(cursor.projector, { behindEvents, stalledForMs, lagging })

      const observed: ProjectorLagObservation = {
        projector: cursor.projector,
        state: lagging ? 'lagging' : 'caught-up',
        lastEventId: cursor.lastEventId,
        cursorUpdatedAt: new Date(Number.isFinite(updatedAtMs) ? updatedAtMs : 0).toISOString(),
        pendingEventId: pending,
        headEventId: facts.headEventId,
      }
      const fields = {
        projector: cursor.projector,
        lastEventId: cursor.lastEventId,
        cursorUpdatedAt: cursor.updatedAt,
        pendingEventId: pending,
        headEventId: facts.headEventId,
        behindEvents,
        stalledForMs,
      }
      if (lagging) {
        if (state.lastWarnAt === undefined || nowMs - state.lastWarnAt >= REPEAT_WARN_MS) {
          state.lastWarnAt = nowMs
          this.log.warn('projector is lagging behind the event log', {
            ...fields,
            reason: stuck ? 'stuck' : 'far-behind',
          })
        }
      } else if (state.lastWarnAt !== undefined) {
        state.lastWarnAt = undefined
        this.log.info('projector caught up with the event log', fields)
      }
      if (this.changes(state.reported, observed)) changed.push(observed)
    }
    for (const name of [...this.projectors.keys()]) {
      if (seen.has(name)) continue
      this.projectors.delete(name)
      this.gauges.delete(name)
    }
    return changed
  }

  /** The server applied (or had already applied) `observed`: it is the reported verdict. */
  applied(observed: ProjectorLagObservation): void {
    const state = this.projectors.get(observed.projector)
    if (state) state.reported = observed
  }

  /**
   * A verdict is sent when it differs from the one reported. A projector that
   * moves and stops again while lagging keeps its open notice: nothing to send.
   */
  private changes(
    reported: ProjectorLagObservation | undefined,
    next: ProjectorLagObservation,
  ): boolean {
    return reported === undefined || reported.state !== next.state
  }
}
