/**
 * THE TIME OF EACH SESSION'S LAST RUNTIME EVENT (POD-7678; ADR 15 D6).
 *
 * Every runtime event the daemon sends passes the one send point of `daemon.ts`; there each event
 * but `metadata` and `transcript-reset` sets the session's `sessionLastActive` value to the event's
 * time, cut to whole seconds. The kind keeps its values in the generic table, so an equal value
 * stores nothing, and a value that is not newer than the stored one is not set. Its smallest gap
 * (`SESSION_LAST_ACTIVE_MIN_GAP_MS`) bounds what reaches the server: the first activity after a
 * quiet time goes at once, continuous activity one value per gap, the last value always.
 *
 * When a session ends, is parked or retired, its value is removed: a report of it that already
 * waits is still sent (the same rule as the `sessionActivity` value of POD-7679; `host-runtime.ts`
 * drops both through one helper).
 */
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { DaemonMessage, SessionLastActiveReport } from '@podium/protocol/daemon'
import type { ReportValue } from './db'

const log = createLogger('daemon:session-last-active')

export interface SessionLastActiveDeps {
  /** The `sessionLastActive` report kind. Absent (tests without a database): nothing is reported. */
  readonly report?: Pick<ReportValue<SessionLastActiveReport>, 'set' | 'remove' | 'retain'>
}

export interface SessionLastActive {
  /** A frame the daemon sends upstream: a runtime event sets its session's value. */
  sent(message: DaemonMessage): void
  /** The session ended, was parked or retired: remove its value. */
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
  return {
    sent(message) {
      if (message.type !== 'runtimeEvent') return
      const event = message.event
      if (event.t === 'metadata' || event.t === 'transcript-reset') return
      const at = lastActiveSecond(event.at)
      if (at === undefined) return
      try {
        deps.report?.set({ sessionId: message.sessionId, at })
      } catch (err) {
        log.warn('could not set a session last-active value', { err, sessionId: message.sessionId })
      }
    },
    drop(sessionId) {
      try {
        deps.report?.remove(sessionId)
      } catch (err) {
        log.warn('could not remove a session last-active value', { err, sessionId })
      }
    },
    retain(sessionIds) {
      try {
        deps.report?.retain(sessionIds)
      } catch (err) {
        log.warn('could not forget the last-active values of sessions no longer held', { err })
      }
    },
  }
}
