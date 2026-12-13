/** Notifications of committed workspace data, available in every process role. */

import type { LogOrigin } from '@podium/commands'
import { createLogger } from '@podium/logger'
import type { IssueId, UserId } from '@podium/model'
import { runAtRoot } from './store/executor/context'
import { afterCommit } from './store/executor/executor'
import { holdOperation } from './store/executor/operation-scope'

export interface DataEventMap {
  'auth.login': { userId: UserId; delivery: 'cookie' | 'native'; platform?: string }
  /**
   * An issue was created by the create funnel, NOT any later mutation: the twin of the
   * `issue.created` row `crud.ts` appends to the durable event log, from the same line.
   */
  'issue.created': { issueId: IssueId; title: string; ownerUserId: UserId }
  /**
   * A client crash was stored (modules/logs/service.ts). Carries the serialized error as it
   * arrived and deliberately NOT `input.snapshot`, the client's whole log ring buffer.
   */
  'client.crashed': { origin: LogOrigin; err: unknown; crashId?: string }
  /**
   * The platform's operator opened BREAK-GLASS support access (POD-8549, the operator route):
   * the notice the platform mails the workspace's admins. The reason is the operator's own.
   */
  'support.break-glass': {
    grantId: string
    staffAccountId: string
    operatorId: string
    reason: string
    expiresAt: string
  }
}

type Listener<E extends keyof DataEventMap> = (payload: DataEventMap[E]) => void | Promise<void>
const log = createLogger('server:data-events')

/** Owned by one data composition; observers cannot fail the operation that emitted. */
export class DataEvents {
  private readonly listeners = new Map<keyof DataEventMap, Set<Listener<keyof DataEventMap>>>()

  on<E extends keyof DataEventMap>(event: E, listener: Listener<E>): () => void {
    let listeners = this.listeners.get(event)
    if (!listeners) {
      listeners = new Set()
      this.listeners.set(event, listeners)
    }
    listeners.add(listener as Listener<keyof DataEventMap>)
    return () => this.listeners.get(event)?.delete(listener as Listener<keyof DataEventMap>)
  }

  emit<E extends keyof DataEventMap>(event: E, payload: DataEventMap[E]): void {
    const listeners = [...(this.listeners.get(event) ?? [])]
    afterCommit(() => {
      runAtRoot(() => {
        for (const listener of listeners) {
          try {
            holdOperation(
              Promise.resolve(listener(payload)).catch((err) => {
                log.warn('data event listener rejected', { event, err })
              }),
            )
          } catch (err) {
            log.warn('data event listener threw', { event, err })
          }
        }
      })
    }, `data-events:${event}`)
  }

  close(): void {
    this.listeners.clear()
  }
}
