/**
 * THE TIME OF EACH SESSION'S LAST ACTIVITY (POD-7678, POD-8052; ADR 15 D6): its last runtime event
 * or the last observation of its agent working.
 *
 * Every runtime event the daemon sends passes the one send point of `daemon.ts`; there each event
 * but `metadata` and `transcript-reset` sets the session's `sessionLastActive` value to the event's
 * time ({@link SessionLastActive.sent}). Every agent state the daemon stores passes its agent state
 * owner; a live state whose phase is `working` or `compacting` sets the value to the time it was
 * observed ({@link SessionLastActive.observed}), so an agent that works silently (a long tool
 * call, no runtime event) stays confirmed working. An idle agent polled again sets nothing, and
 * neither does replayed history (a resume or a reattach does not stamp the time). Both cut the
 * time to whole seconds. The kind keeps its values in the generic table, so an equal value stores
 * nothing, and a value that is not newer than the stored one is not set. Its smallest gap
 * (`SESSION_LAST_ACTIVE_MIN_GAP_MS`, 5 minutes) bounds what reaches the server: the first activity
 * after a quiet time goes at once, continuous activity one value per gap, the last value always.
 *
 * Each time it would set its value it tells the activity keeper the same time, the session's fine
 * activity time (`session-activity.ts`, POD-8054).
 *
 * When a session ends, is parked or retired, its value is removed: a report of it that already
 * waits is released from its smallest gap and sent in the next batch (POD-8051).
 * `host-runtime.ts` drops this and the `sessionActivity` value through one helper.
 */
import type { ObservedAgentState } from '@podium/harness'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { DaemonMessage, SessionLastActiveReport } from '@podium/protocol/daemon'
import { type ReportValue, reportValueKey } from './db'

const log = createLogger('daemon:session-last-active')

export interface SessionLastActiveDeps {
  /** The `sessionLastActive` report kind. Absent (tests without a database): nothing is reported. */
  readonly report?: Pick<
    ReportValue<SessionLastActiveReport>,
    'set' | 'remove' | 'retain' | 'values'
  >
  /** Release the final value from the sender's smallest gap before forgetting it. */
  readonly releaseGap: (valueKey: string) => void
  /**
   * The activity keeper's fine activity time (POD-8054): told each time this would set its own
   * value, with the time it sets.
   */
  readonly activity?: (sessionId: SessionId, atMs: number) => void
}

export interface SessionLastActive {
  /** A frame the daemon sends upstream: a runtime event sets its session's value. */
  sent(message: DaemonMessage): void
  /**
   * The agent state owner stored a state: a live (not `replayed`) `working` or `compacting` state
   * with an observation time sets its session's value to that time. Any other sets nothing.
   */
  observed(sessionId: SessionId, state: ObservedAgentState, replayed: boolean): void
  /** The session ended, was parked or retired: release its waiting report and remove its value. */
  drop(sessionId: SessionId): void
  /** Remove the value of every session not in `sessionIds` (the held sessions at start). */
  retain(sessionIds: ReadonlySet<string>): void
}

/** An event time cut to whole seconds, as ISO 8601; undefined for a time that does not parse. */
export function lastActiveSecond(at: string): string | undefined {
  const ms = Date.parse(at)
  if (!Number.isFinite(ms)) return undefined
  return new Date(Math.floor(ms / 1000) * 1000).toISOString()
}

export function createSessionLastActive(deps: SessionLastActiveDeps): SessionLastActive {
  const set = (sessionId: SessionId, time: string): void => {
    const at = lastActiveSecond(time)
    if (at === undefined) return
    try {
      deps.activity?.(sessionId, Date.parse(at))
    } catch (err) {
      log.warn('could not tell the activity keeper', { err, sessionId })
    }
    try {
      deps.report?.set({ sessionId, at })
    } catch (err) {
      log.warn('could not set a session last-active value', { err, sessionId })
    }
  }
  return {
    sent(message) {
      if (message.type !== 'runtimeEvent') return
      const event = message.event
      if (event.t === 'metadata' || event.t === 'transcript-reset') return
      set(message.sessionId, event.at)
    },
    observed(sessionId, state, replayed) {
      if (replayed) return
      if (state.phase !== 'working' && state.phase !== 'compacting') return
      if (state.stateObservedAt === undefined) return
      set(sessionId, state.stateObservedAt)
    },
    drop(sessionId) {
      try {
        deps.releaseGap(reportValueKey('sessionLastActive', sessionId))
        deps.report?.remove(sessionId)
      } catch (err) {
        log.warn('could not remove a session last-active value', { err, sessionId })
      }
    },
    retain(sessionIds) {
      try {
        for (const { sessionId } of deps.report?.values() ?? []) {
          if (!sessionIds.has(sessionId))
            deps.releaseGap(reportValueKey('sessionLastActive', sessionId))
        }
        deps.report?.retain(sessionIds)
      } catch (err) {
        log.warn('could not forget the last-active values of sessions no longer held', { err })
      }
    },
  }
}
