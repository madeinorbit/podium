/** Notifications of committed workspace data, available in every process role. */
import { createLogger } from '@podium/logger'
import type { UserId } from '@podium/model'
import { runAtRoot } from './store/executor/context'
import { afterCommit } from './store/executor/executor'
import { holdOperation } from './store/executor/operation-scope'

export interface DataEventMap {
  'auth.login': { userId: UserId; delivery: 'cookie' | 'native'; platform?: string }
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
