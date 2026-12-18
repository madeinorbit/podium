import {
  WORKSPACE_CONNECTION_LIMIT_CLOSE,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MOVED_CLOSE,
  WORKSPACE_RATE_LIMITED_CLOSE,
  WORKSPACE_RATE_LIMITED_RETRY_MS,
  WORKSPACE_SUSPENDED_CLOSE,
} from '@podium/protocol'
import { LIVE_SERVER_TOO_OLD_RETRY_MS } from '@podium/runtime/workspace-target'

/**
 * - `redial-now`: the workspace moved; dial again at once.
 * - `connection-limit`: the workspace has all the sockets it may have; shown, retried later.
 * - `rate-limited` (POD-8459): this socket sent faster than its limit; redial after
 *   {@link WORKSPACE_RATE_LIMITED_RETRY_MS}, shown as reconnecting, never as an error.
 * - `server-too-old` (POD-9107): the server has no live directory, so it is older than this app
 *   (a phone or desktop app pointed at a self-hosted server); shown, asked again every
 *   {@link SERVER_TOO_OLD_RETRY_MS}. Never a generic "cannot reach": the network is fine.
 */
export type WorkspaceClose =
  | 'redial-now'
  | 'connection-limit'
  | 'rate-limited'
  | 'server-too-old'
  | 'suspended'
  | 'deleted'

export { WORKSPACE_RATE_LIMITED_RETRY_MS }

export const WORKSPACE_CONNECTION_LIMIT_COPY =
  'This workspace has too many open connections. Close a window and try again.'

export const WORKSPACE_MOVED_COPY = 'This workspace is moving. Try again.'

export const WORKSPACE_CONNECTION_LIMIT_RETRY_MS = 30_000

export const SERVER_TOO_OLD_COPY =
  'This server is older than this app. Update the server to connect.'

export const SERVER_TOO_OLD_RETRY_MS = LIVE_SERVER_TOO_OLD_RETRY_MS

/** The reason of the lost link the hub reports when the live directory is missing. */
export const SERVER_TOO_OLD_CLOSE_REASON = 'live_directory_server-too-old'

/** Workspace routing and capacity decisions never end the person's sign-in. */
export function workspaceCloseOf(
  cause: { cause: string; code?: number; reason?: string } | undefined,
): WorkspaceClose | undefined {
  if (cause?.cause !== 'close-event') return undefined
  if (cause.reason === SERVER_TOO_OLD_CLOSE_REASON) return 'server-too-old'
  switch (cause.code) {
    case WORKSPACE_SUSPENDED_CLOSE.code:
      return 'suspended'
    case WORKSPACE_DELETED_CLOSE.code:
      return 'deleted'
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

export const WORKSPACE_SUSPENDED_RETRY_MS = 60_000

export type WorkspaceRefusal =
  | { kind: 'deleted' }
  | { kind: 'suspended'; reason?: 'billing' | 'abuse' | 'deletion'; message?: string }

/** Only the exact member answers qualify. A plan limit or a plain 403 stays with its caller. */
export function workspaceRefusalOf(status: number, body: unknown): WorkspaceRefusal | undefined {
  if (!body || typeof body !== 'object' || !('error' in body)) return
  if (status === 410 && body.error === WORKSPACE_DELETED_CLOSE.reason) return { kind: 'deleted' }
  if (status !== 403 || body.error !== WORKSPACE_SUSPENDED_CLOSE.reason) return
  const reason = 'reason' in body ? body.reason : undefined
  return {
    kind: 'suspended',
    ...(reason === 'billing' || reason === 'abuse' || reason === 'deletion' ? { reason } : {}),
    ...('message' in body && typeof body.message === 'string' ? { message: body.message } : {}),
  }
}

export function workspaceNotice(refusal: WorkspaceRefusal) {
  if (refusal.kind === 'deleted') return { title: 'This workspace was deleted.' }
  return {
    title: 'This workspace is suspended.',
    detail:
      refusal.reason &&
      {
        billing: 'Payment is overdue.',
        abuse: 'Podium suspended this workspace. Please contact support.',
        deletion: 'This workspace is scheduled for deletion.',
      }[refusal.reason],
    message: refusal.message,
    retry: 'Podium checks again every minute.',
  }
}

export async function workspaceRefusalFromResponse(response: Response) {
  if (response.status !== 403 && response.status !== 410) return
  try {
    return workspaceRefusalOf(response.status, await response.clone().json())
  } catch {
    return undefined
  }
}
