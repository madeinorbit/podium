/** The coarse last context measurement, beside the unchanged rich runtime path (POD-8046).
 * Every outgoing frame passes here. The generic value store owns time, equality and delivery;
 * this keeper owns no state or timers. */
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import {
  contextObservationFromMetadata,
  type DaemonMessage,
  type SessionContextUseReport,
} from '@podium/protocol/daemon'
import { type ReportValue, reportValueKey } from './db'

const log = createLogger('daemon:session-context-use')

export interface SessionContextUseDeps {
  readonly report?: Pick<
    ReportValue<SessionContextUseReport>,
    'set' | 'remove' | 'retain' | 'values'
  >
  readonly releaseGap: (key: string) => void
  readonly now?: () => number
}

/** The context use values: set at `daemon.ts`'s send point, dropped by the host runtime. */
export type SessionContextUse = ReturnType<typeof createSessionContextUse>

export function createSessionContextUse(deps: SessionContextUseDeps) {
  return {
    sent(message: DaemonMessage): void {
      let value: Omit<SessionContextUseReport, 'observedAt'>
      if (message.type === 'agentContext') {
        if (!Number.isFinite(message.percent)) return
        value = {
          sessionId: message.sessionId,
          usedTokens: null,
          capacityTokens: null,
          percent: Math.min(100, Math.max(0, Math.round(message.percent))),
          measuredAt: message.at ?? new Date((deps.now ?? Date.now)()).toISOString(),
        }
      } else if (message.type === 'runtimeEvent' && message.event.t === 'metadata') {
        const context = contextObservationFromMetadata(message.event)?.context
        // A count without an adapter-normalized percent cannot invent a ratio here.
        if (context?.status !== 'available' || context.occupancy.percent === undefined) return
        value = {
          sessionId: message.sessionId,
          usedTokens:
            context.occupancy.usedTokens === undefined
              ? null
              : Math.round(context.occupancy.usedTokens.value),
          capacityTokens:
            context.effectiveCapacity === undefined
              ? null
              : Math.round(context.effectiveCapacity.value),
          percent: Math.min(100, Math.max(0, Math.round(context.occupancy.percent.value))),
          measuredAt: context.sample.at,
        }
      } else return
      try {
        deps.report?.set(value)
      } catch (err) {
        log.warn('could not set a context measurement', { err, sessionId: message.sessionId })
      }
    },
    drop(sessionId: SessionId): void {
      try {
        deps.releaseGap(reportValueKey('sessionContextUse', sessionId))
        deps.report?.remove(sessionId)
      } catch (err) {
        log.warn('could not remove a context measurement', { err, sessionId })
      }
    },
    retain(sessionIds: ReadonlySet<string>): void {
      try {
        for (const { sessionId } of deps.report?.values() ?? []) {
          if (!sessionIds.has(sessionId))
            deps.releaseGap(reportValueKey('sessionContextUse', sessionId))
        }
        deps.report?.retain(sessionIds)
      } catch (err) {
        log.warn('could not forget context measurements of sessions no longer held', { err })
      }
    },
  }
}
