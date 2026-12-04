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
 *  - LAGGING when runtime events it has not applied were waiting at this check
 *    and the one before, and either the oldest has waited
 *    {@link PROJECTOR_LAG_MAX_MS} or there are {@link PROJECTOR_LAG_MAX_ROWS}
 *    or more. The wait runs from the later of the event's own time and the
 *    cursor's last move (see `PROJECTOR_LAG_MAX_MS` in the protocol); an idle
 *    workspace has nothing waiting and is never lagging. Two checks, because a
 *    working projector applies an event within milliseconds of its append: a
 *    check that lands between the two is not a stall.
 *  - CAUGHT UP otherwise.
 *
 * A changed verdict opens or resolves an admin inbox notice in the job's final
 * transaction. Its two-sample state lives in that job row, so a process restart
 * neither loses a sample nor repeats an applied verdict.
 *
 * The log says it once: a warn line when a projector starts lagging, again at
 * most once per {@link REPEAT_WARN_MS} while it lasts, and an info line when
 * it catches up.
 *
 * The reads are the cursor rows (one per projector) and, per cursor, one seek
 * for the oldest runtime event above it and a walk of at most
 * {@link PROJECTOR_LAG_MAX_ROWS} + 1 index entries. Notice delivery is a separate
 * durable reaction, so both jobs run on workers without machine links.
 */
import {
  PROJECTOR_LAG_CHECK_EVERY_MS,
  PROJECTOR_LAG_MAX_MS,
  PROJECTOR_LAG_MAX_ROWS,
  ProjectorLagObservation,
} from '@podium/protocol'
import { z } from 'zod'
import type { JobKindRef } from '../jobs/kinds'

export { PROJECTOR_LAG_CHECK_EVERY_MS, PROJECTOR_LAG_MAX_MS, PROJECTOR_LAG_MAX_ROWS }

/** The shortest gap between two warnings about one lagging projector. */
export const REPEAT_WARN_MS = 60 * 60 * 1000

/** One projector's cursor row, as stored. */
export interface ProjectionCursorRow {
  projector: string
  lastEventId: number
  updatedAt: string
}

/** The oldest runtime event above a cursor. */
export interface PendingEventRow {
  id: number
  ts: string
}

/** What one check read: every cursor, the oldest event above each and how many wait. */
export interface ProjectorLagFacts {
  cursors: readonly (ProjectionCursorRow & {
    pending: PendingEventRow | null
    /** Counted up to {@link PROJECTOR_LAG_MAX_ROWS} + 1. */
    unprojectedRows: number
  })[]
}

export interface ProjectorLagLog {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
}

/** One projector's lag at this observation. */
export interface ProjectorLagGauge {
  /** Unprojected runtime events, counted up to {@link PROJECTOR_LAG_MAX_ROWS} + 1. */
  unprojectedRows: number
  /** How long the oldest of them has waited; 0 with none. */
  waitedMs: number
  lagging: boolean
}

interface ProjectorState {
  /** Whether work waited at the previous check. */
  previousWaiting: boolean
  /** The verdict last sent and applied, undefined before the first. */
  reported: ProjectorLagObservation | undefined
  lastWarnAt: number | undefined
}

export const ProjectorLagState = z
  .object({
    lastCheckAt: z.number().finite().optional(),
    projectors: z.array(
      z.object({
        projector: z.string().max(128),
        previousWaiting: z.boolean(),
        reported: ProjectorLagObservation.optional(),
        lastWarnAt: z.number().finite().optional(),
      }),
    ),
  })
  .default({ projectors: [] })
export type ProjectorLagState = z.infer<typeof ProjectorLagState>
export const PROJECTOR_LAG_JOB: JobKindRef<ProjectorLagState> = {
  kind: 'housekeeping.projector-lag',
  lane: 'worker',
  payload: ProjectorLagState,
}

const later = (a: number, b: number): number =>
  Number.isFinite(a) ? (Number.isFinite(b) ? Math.max(a, b) : a) : b

export class ProjectorLagWatch {
  private readonly projectors = new Map<string, ProjectorState>()
  private readonly gauges = new Map<string, ProjectorLagGauge>()
  private lastCheckAt: number | undefined

  constructor(
    private readonly log: ProjectorLagLog,
    private readonly now: () => number = Date.now,
    saved?: ProjectorLagState,
  ) {
    this.lastCheckAt = saved?.lastCheckAt
    for (const { projector, ...state } of saved?.projectors ?? [])
      this.projectors.set(projector, {
        ...state,
        reported: state.reported && { ...state.reported },
        lastWarnAt: state.lastWarnAt,
      })
  }

  /** The next run restores only this committed job payload, never a process cache. */
  serialize(): ProjectorLagState {
    return {
      lastCheckAt: this.lastCheckAt,
      projectors: [...this.projectors].map(([projector, state]) => ({
        projector,
        ...state,
        reported: state.reported && { ...state.reported },
      })),
    }
  }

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
        previousWaiting: false,
        reported: undefined,
        lastWarnAt: undefined,
      }
      this.projectors.set(cursor.projector, state)
      const pending = cursor.pending
      const waiting = pending !== null
      const sinceMs = waiting ? later(Date.parse(pending.ts), Date.parse(cursor.updatedAt)) : NaN
      const waitedMs = Number.isFinite(sinceMs) ? Math.max(0, nowMs - sinceMs) : 0
      const unprojectedRows = waiting ? cursor.unprojectedRows : 0
      const waitedTwice = waiting && state.previousWaiting
      const stuck = waitedTwice && waitedMs >= PROJECTOR_LAG_MAX_MS
      const farBehind = waitedTwice && unprojectedRows >= PROJECTOR_LAG_MAX_ROWS
      const lagging = stuck || farBehind
      state.previousWaiting = waiting
      this.gauges.set(cursor.projector, { unprojectedRows, waitedMs, lagging })

      const updatedAtMs = Date.parse(cursor.updatedAt)
      const observed: ProjectorLagObservation = {
        projector: cursor.projector,
        state: lagging ? 'lagging' : 'caught-up',
        lastEventId: cursor.lastEventId,
        cursorUpdatedAt: new Date(Number.isFinite(updatedAtMs) ? updatedAtMs : 0).toISOString(),
        pendingEventId: pending?.id ?? null,
        pendingSince: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null,
        unprojectedRows: Math.min(unprojectedRows, PROJECTOR_LAG_MAX_ROWS + 1),
      }
      const fields = {
        projector: cursor.projector,
        lastEventId: cursor.lastEventId,
        cursorUpdatedAt: cursor.updatedAt,
        pendingEventId: pending?.id ?? null,
        unprojectedRows,
        waitedMs,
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
