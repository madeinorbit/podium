import {
  WORKSPACE_CONNECTION_LIMIT_CLOSE,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MOVED_CLOSE,
} from '@podium/protocol'
import type { SocketCloseCause } from '../socket-transport/socket-common'

export type WorkspaceClose = 'redial-now' | 'connection-limit'

export const WORKSPACE_CONNECTION_LIMIT_COPY =
  'This workspace has too many open connections. Close a window and try again.'

export const WORKSPACE_MOVED_COPY = 'This workspace is moving. Try again.'

export const WORKSPACE_CONNECTION_LIMIT_RETRY_MS = 30_000

/** Workspace routing and capacity decisions never end the person's sign-in. */
export function workspaceCloseOf(cause: SocketCloseCause | undefined): WorkspaceClose | undefined {
  if (cause?.cause !== 'close-event') return undefined
  switch (cause.code) {
    case WORKSPACE_MOVED_CLOSE.code:
    case WORKSPACE_HELD_ELSEWHERE_CLOSE.code:
      return 'redial-now'
    case WORKSPACE_CONNECTION_LIMIT_CLOSE.code:
      return 'connection-limit'
    default:
      return undefined
  }
}
