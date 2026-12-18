import { type LiveAsk, type LiveResolution, resolveLive } from '@podium/runtime/workspace-target'
import type { AccountCredentials } from '../accounts/storage'
import type { SocketHubOptions, WebSocketLike } from '../socket-transport'

export interface NativeSocketOptions {
  headers?: Record<string, string>
  [key: string]: unknown
}
export type SocketConstructor = new (
  url: string,
  protocols?: string | string[],
  options?: NativeSocketOptions,
) => WebSocketLike

/** The client app's two socket endpoints (POD-7768): requests and saved data. */
const LOGIN_SOCKET_PATHS: ReadonlySet<string> = new Set(['/client', '/feed'])

/**
 * The request socket at a live base (POD-9105): `<base>/client`, where the base is opaque and
 * may carry a path (`/live/<slot>`). Still this authority's own endpoint, so it takes the bearer.
 */
function isLoginSocketPath(pathname: string): boolean {
  return LOGIN_SOCKET_PATHS.has(pathname) || pathname.endsWith('/client')
}

/** A bearer belongs to one HTTP authority's /client and /feed endpoints, including
 * scheme. Keep this check shared with the transitional native constructor decorator. */
export function socketLoginOptions(
  url: string,
  httpOrigin: string | null,
  bearer: string | null,
  options?: NativeSocketOptions,
): NativeSocketOptions | undefined {
  if (!bearer || !httpOrigin) return options
  let matches = false
  try {
    const socket = new URL(url)
    const origin = new URL(httpOrigin)
    matches =
      socket.protocol === (origin.protocol === 'https:' ? 'wss:' : 'ws:') &&
      isLoginSocketPath(socket.pathname) &&
      socket.hostname === origin.hostname &&
      socket.port === origin.port
  } catch {
    /* Invalid URLs never receive a credential. */
  }
  return matches
    ? { ...options, headers: { ...options?.headers, Authorization: `Bearer ${bearer}` } }
    : options
}

/** Consume the account owner's storage policy and already-released credential.
 * Socket construction is synchronous; it must never read or release a keychain
 * credential itself. Each runtime closes over its own owner, not ambient state. */
export function createSocketLogin(options: {
  credentials: AccountCredentials
  httpOrigin: string
  bearer: () => string | null
  Socket?: SocketConstructor
}): NonNullable<SocketHubOptions['makeSocket']> {
  return (url) => {
    const Socket = options.Socket ?? (globalThis.WebSocket as unknown as SocketConstructor)
    if (options.credentials.delivery === 'browser') return new Socket(url)
    return new Socket(url, undefined, socketLoginOptions(url, options.httpOrigin, options.bearer()))
  }
}

/**
 * THE LIVE DIRECTORY WITH THIS CLIENT APP'S SIGN-IN (POD-9105). The directory is a member route
 * on the public origin: a browser sends its cookie, a native app its bearer, exactly as its
 * other requests do. Asked before every `/client` dial; nothing it answers is kept.
 */
export function createLiveResolve(options: {
  credentials: AccountCredentials
  httpOrigin: string
  bearer: () => string | null
  fetch?: (url: string, init: RequestInit) => Promise<Response>
}): NonNullable<SocketHubOptions['resolveLive']> {
  return (ask: LiveAsk): Promise<LiveResolution> => {
    const browser = options.credentials.delivery === 'browser'
    const bearer = browser ? null : options.bearer()
    let sameOrigin = false
    try {
      sameOrigin = new URL(ask.serverUrl).host === new URL(options.httpOrigin).host
    } catch {
      /* An unreadable address never receives a credential. */
    }
    return resolveLive(ask, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      init: { credentials: browser ? 'include' : 'omit' },
      headers: (): Record<string, string> =>
        bearer && sameOrigin ? { Authorization: `Bearer ${bearer}` } : {},
    })
  }
}
