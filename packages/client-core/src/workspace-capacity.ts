import { TRPCClientError, type TRPCLink } from '@trpc/client'
import type { AnyRouter } from '@trpc/server'
import { observable, type Unsubscribable } from '@trpc/server/observable'

export const WORKSPACE_CAPACITY_MAX_RETRIES = 8
export const WORKSPACE_CAPACITY_MAX_DELAY_MS = 5_000

function hasIdempotencyKey(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false
  const { mutationId, idempotencyKey } = input as Record<string, unknown>
  return [mutationId, idempotencyKey].some(
    (key) => typeof key === 'string' && key.trim().length > 0,
  )
}

function retryHint(error: unknown): number | undefined {
  const data = (error as { data?: Record<string, unknown> } | null)?.data
  if (
    data?.code !== 'TOO_MANY_REQUESTS' ||
    data.httpStatus !== 429 ||
    data.refusalCode !== 'workspace_http_limit'
  )
    return undefined
  const delay = data.retryAfterMs
  // Never wait without a bound, or retry earlier than a longer server cooldown.
  return typeof delay === 'number' &&
    Number.isFinite(delay) &&
    delay > 0 &&
    delay <= WORKSPACE_CAPACITY_MAX_DELAY_MS
    ? delay
    : undefined
}

/** Retry workspace admission only. A write must carry its stable deduplication key. */
export function workspaceCapacityLink<TRouter extends AnyRouter>(): TRPCLink<TRouter> {
  return () =>
    ({ op, next }) =>
      observable((observer) => {
        let stopped = false
        let retries = 0
        let timer: ReturnType<typeof setTimeout> | undefined
        let subscription: Unsubscribable | undefined
        const abort = (): void => {
          if (!stopped)
            observer.error(
              TRPCClientError.from(
                op.signal?.reason ?? new DOMException('The request was canceled.', 'AbortError'),
              ),
            )
        }
        const subscribe = (): void => {
          subscription = next(op).subscribe({
            next: (value) => observer.next(value),
            complete: () => observer.complete(),
            error: (error) => {
              const hint = retryHint(error)
              const safe =
                op.type === 'query' || (op.type === 'mutation' && hasIdempotencyKey(op.input))
              if (
                !safe ||
                hint === undefined ||
                retries >= WORKSPACE_CAPACITY_MAX_RETRIES ||
                op.signal?.aborted
              ) {
                observer.error(error)
                return
              }
              // Jitter spreads the refused burst; the hint is a minimum, including on retry one.
              const backoff = Math.min(WORKSPACE_CAPACITY_MAX_DELAY_MS, 250 * 2 ** retries++)
              const delay = Math.min(
                WORKSPACE_CAPACITY_MAX_DELAY_MS,
                Math.max(hint, backoff) + Math.random() * 250,
              )
              timer = setTimeout(() => {
                if (!stopped) subscribe()
              }, delay)
            },
          })
        }
        if (op.signal?.aborted) abort()
        else {
          op.signal?.addEventListener('abort', abort, { once: true })
          subscribe()
        }
        return () => {
          stopped = true
          clearTimeout(timer)
          op.signal?.removeEventListener('abort', abort)
          subscription?.unsubscribe()
        }
      })
}
