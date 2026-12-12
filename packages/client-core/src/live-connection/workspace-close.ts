import {
  WORKSPACE_CONNECTION_LIMIT_CLOSE,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MOVED_CLOSE,
  WORKSPACE_RATE_LIMITED_CLOSE,
  WORKSPACE_RATE_LIMITED_RETRY_MS,
} from '@podium/protocol'

/**
 * - `redial-now`: the workspace moved; dial again at once.
 * - `connection-limit`: the workspace has all the sockets it may have; shown, retried later.
 * - `rate-limited` (POD-8459): this socket sent faster than its limit; redial after
 *   {@link WORKSPACE_RATE_LIMITED_RETRY_MS}, shown as reconnecting, never as an error.
 */
export type WorkspaceClose = 'redial-now' | 'connection-limit' | 'rate-limited'

export { WORKSPACE_RATE_LIMITED_RETRY_MS }

export const WORKSPACE_CONNECTION_LIMIT_COPY =
  'This workspace has too many open connections. Close a window and try again.'

export const WORKSPACE_MOVED_COPY = 'This workspace is moving. Try again.'

export const WORKSPACE_CONNECTION_LIMIT_RETRY_MS = 30_000

/** Workspace routing and capacity decisions never end the person's sign-in. */
export function workspaceCloseOf(
  cause: { cause: string; code?: number } | undefined,
): WorkspaceClose | undefined {
  if (cause?.cause !== 'close-event') return undefined
  switch (cause.code) {
    case WORKSPACE_MOVED_CLOSE.code:
    case WORKSPACE_HELD_ELSEWHERE_CLOSE.code:
      return 'redial-now'
    case WORKSPACE_CONNECTION_LIMIT_CLOSE.code:
      return 'connection-limit'
    case WORKSPACE_RATE_LIMITED_CLOSE.code:
      return 'rate-limited'
    default:
      return undefined
  }
}
