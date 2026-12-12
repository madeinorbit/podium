/**
 * THE SYNC PIPE: A SELF-HOSTED SERVER RELAYS `/feed` TO ITS SYNC CHILD (POD-7767).
 *
 * A self-hosted install is one service with one public port. Its saved data is served by a Sync
 * process of its own (`sync-child.ts`), which listens on a private Unix socket only. So the main
 * process is that child's reverse proxy for ONE path, `/feed`, the ordinary shape of a proxy that
 * routes one path to a push server on a local socket. A socket cannot be handed to the child: an
 * accepted `Bun.serve` request or upgraded socket exposes no raw socket, and its TLS state and
 * negotiated compression could not move with it. So the pipe joins two sockets frame by frame:
 *
 * - the CLIENT LEG: the client app's socket on the main listener, compressed by today's rule;
 * - the CHILD LEG: a WebSocket from this process to the child's private listener, uncompressed.
 *
 * ONE ADMISSION, THE CHILD'S. The child leg is opened FIRST, with the client app's request
 * headers the upgrade checks read and the three connection facts this process worked out at its
 * trust boundary (`relay-facts.ts`). The child admits it with the same code as a hosted Sync
 * process; only then is the client app upgraded. A refused child leg tells this process no
 * status or body, so the pipe repeats the request to the child as a plain GET, which the Sync
 * process answers with the refusal the upgrade got: the client app reads the same 426, 401, 403,
 * 404 or 503 as from a hosted Sync process. While the child is not ready (starting, backing off,
 * stalled) `/feed` is 503 `server_not_ready` at once.
 *
 * FRAMES PASS UNREAD. Text and binary frames are forwarded both ways as they are: the pipe parses
 * nothing and imports no protocol. `ping` and `pong` are ordinary frames, so the child's heartbeat
 * and the client app's liveness check work end to end; the pipe adds no liveness of its own.
 *
 * CLOSING. Either leg closing closes the other with the same code and reason. A child leg that
 * ends without a close frame (the child died) closes the client leg with 1012 "service restart":
 * client apps reconnect with their backoff and their cursor.
 *
 * A SLOW CLIENT APP. The child cannot see one, because its leg drains here at once, so the pipe
 * holds the bound the Sync process would: more than {@link FEED_SEND_QUEUE_MAX_BYTES} waiting on
 * the client leg, or a frame Bun did not take, ends both legs (a frame must never go missing
 * silently). The pipe holds no state but the two sockets and two byte counters, and reads no
 * database.
 */

import type { ConnectionFacts } from '@podium/identity'
import { createLogger } from '@podium/logger'
import { SERVICE_RESTART_CLOSE } from '@podium/protocol'
import { jsonRefusal } from './client-upgrade'
import { FEED_SEND_QUEUE_MAX_BYTES } from './feed-send-budget'
import type { NativeServer, NativeServerWebSocket, NativeWebSocketHandler } from './native-socket'
import { RELAY_SECRET_HEADER, relayFactHeaders } from './relay-facts'
import { CLIENT_MESSAGE_BYTES, refuseOversizedMessage } from './socket-limits'
import { shouldCompressWebSocketFrame } from './ws-send'

const log = createLogger('server:sync-pipe')

/** How the main process reaches its Sync child: its Unix socket, or (Windows) port and secret. */
export type SyncPipeTarget =
  | { readonly unix: string }
  | { readonly port: number; readonly secret: string }

/** The close every client leg gets when the main process stops. */
export const SYNC_PIPE_GOING_AWAY_CLOSE = { code: 1001, reason: 'going_away' } as const

/** How long the child may take to admit a child leg before `/feed` answers 503. */
const CHILD_OPEN_TIMEOUT_MS = 15_000

/**
 * The client app's request headers the upgrade checks read, forwarded to the child: the
 * sign-in (cookie, bearer), the Origin and Host of the Origin check, the workspace selectors
 * and the member fence. The wire version and capabilities ride in the query, which is
 * forwarded whole. Nothing else is: a header not on this list never reaches the child, so the
 * connection-fact headers a client app sends itself cannot either.
 */
const FORWARDED_HEADERS = [
  'cookie',
  'authorization',
  'origin',
  'host',
  'user-agent',
  'podium-workspace-id',
  'podium-workspace',
  'x-podium-member',
] as const

const SOCKET_OPEN = 1

export interface SyncPipeOptions {
  /** The child's address while it is ready; undefined while starting, backing off or stalled. */
  readonly target: () => SyncPipeTarget | undefined
  /** The client app's connection facts, as this process's trust boundary judges them. */
  readonly factsOf: (request: Request) => ConnectionFacts
  /** Bytes waiting on a client leg before both legs end. Default 8 MiB. */
  readonly sendQueueMaxBytes?: number
  readonly openTimeoutMs?: number
}

/** The data of a client leg's native socket on the main listener. */
export interface SyncPipeSocketData {
  readonly kind: 'sync-pipe'
  readonly pair: PipedConnection
}

export interface SyncPipeStatus {
  /** Client legs open now. */
  readonly sockets: number
}

export interface SyncPipe {
  /** Relay a `/feed` request: upgrade it once the child admitted it, or answer the refusal. */
  handleRequest(
    request: Request,
    server: NativeServer<SyncPipeSocketData>,
  ): Promise<Response | undefined>
  /** The client legs' socket events, routed here by {@link withSyncPipe}. */
  readonly websocket: Pick<
    NativeWebSocketHandler<SyncPipeSocketData>,
    'open' | 'message' | 'close' | 'drain' | 'pong'
  >
  /** End every piped connection: the client leg with `close`, the child leg after it. */
  closeAll(close: { code: number; reason: string }): void
  status(): SyncPipeStatus
}

/** One piped connection: the two legs and a byte counter for each direction. */
class PipedConnection {
  client: NativeServerWebSocket<SyncPipeSocketData> | undefined
  /** Frames the child sent before the client leg opened. */
  early: (string | Uint8Array)[] = []
  /** The child leg's close, when it came before the client leg opened. */
  childClosed: { code: number; reason: string } | undefined
  ended = false
  bytesToClient = 0
  bytesToChild = 0

  constructor(readonly child: WebSocket) {}
}

/** The client leg's close for the child leg's close event. */
function clientCloseFor(code: number, reason: string): { code: number; reason: string } {
  // 1005: closed without a code; 1006 and 1015: no close frame at all (the child died).
  if (code === 1005) return { code: 1000, reason }
  if (code === 1006 || code === 1015) return SERVICE_RESTART_CLOSE
  return { code, reason }
}

/** The child leg's close for the client leg's close. */
function closeChild(child: WebSocket, code: number | undefined, reason: string | undefined): void {
  if (child.readyState >= 2) return
  try {
    if (code === undefined || code === 1005 || code === 1006 || code === 1015) child.close(1000)
    else child.close(code, reason ?? '')
  } catch {
    child.close()
  }
}

function frameBytes(frame: string | Uint8Array): number {
  return typeof frame === 'string' ? Buffer.byteLength(frame) : frame.byteLength
}

/** The 503 a `/feed` request gets while the Sync child is not ready. */
function notReady(): Response {
  return jsonRefusal(503, {
    error: 'server_not_ready',
    readiness: {
      state: 'degraded',
      reason: null,
      dataPlane: 'blocked',
      controlPlane: 'available',
    },
  })
}

export function createSyncPipe(options: SyncPipeOptions): SyncPipe {
  const maxBytes = options.sendQueueMaxBytes ?? FEED_SEND_QUEUE_MAX_BYTES
  const openTimeoutMs = options.openTimeoutMs ?? CHILD_OPEN_TIMEOUT_MS
  const pairs = new Set<PipedConnection>()

  const childHeaders = (request: Request, target: SyncPipeTarget): Record<string, string> => {
    const headers: Record<string, string> = {}
    for (const name of FORWARDED_HEADERS) {
      const value = request.headers.get(name)
      if (value !== null) headers[name] = value
    }
    Object.assign(headers, relayFactHeaders(options.factsOf(request)))
    if ('secret' in target) headers[RELAY_SECRET_HEADER] = target.secret
    return headers
  }

  const childUrl = (target: SyncPipeTarget, search: string, scheme: 'ws' | 'http'): string =>
    'unix' in target
      ? scheme === 'ws'
        ? `ws+unix://${target.unix}:/feed${search}`
        : `http://localhost/feed${search}`
      : `${scheme}://127.0.0.1:${target.port}/feed${search}`

  /** The child's answer to the request as a plain GET: the refusal its upgrade got. */
  const plainAnswer = async (
    target: SyncPipeTarget,
    search: string,
    headers: Record<string, string>,
  ): Promise<Response> => {
    try {
      const answer = await fetch(childUrl(target, search, 'http'), {
        headers,
        ...('unix' in target ? { unix: target.unix } : {}),
      } as RequestInit)
      const responseHeaders: Record<string, string> = { connection: 'close' }
      const type = answer.headers.get('content-type')
      if (type) responseHeaders['content-type'] = type
      return new Response(await answer.arrayBuffer(), {
        status: answer.status,
        headers: responseHeaders,
      })
    } catch (err) {
      log.warn('the Sync child did not answer a refused feed socket', { err })
      return notReady()
    }
  }

  const end = (pair: PipedConnection): void => {
    pair.ended = true
    pairs.delete(pair)
  }

  /** The client leg cannot keep up, or Bun did not take a frame: end both legs. */
  const overflow = (pair: PipedConnection, waiting: number): void => {
    if (pair.ended) return
    log.warn('a feed socket ended: the client app is not reading', {
      waitingBytes: waiting,
      bytesToClient: pair.bytesToClient,
    })
    end(pair)
    pair.client?.terminate()
    closeChild(pair.child, 1000, 'client_not_reading')
  }

  const toClient = (pair: PipedConnection, frame: string | Uint8Array): void => {
    const client = pair.client
    if (client === undefined) {
      pair.early.push(frame)
      return
    }
    if (pair.ended) return
    const compress = shouldCompressWebSocketFrame(frame)
    const sent =
      typeof frame === 'string'
        ? client.sendText(frame, compress)
        : client.sendBinary(frame, compress)
    pair.bytesToClient += frameBytes(frame)
    const waiting = client.getBufferedAmount()
    if (sent === 0 || waiting > maxBytes) overflow(pair, waiting)
  }

  const openChild = (
    target: SyncPipeTarget,
    search: string,
    headers: Record<string, string>,
  ): Promise<WebSocket | undefined> =>
    new Promise((resolve) => {
      const child = new WebSocket(childUrl(target, search, 'ws'), { headers } as never)
      child.binaryType = 'arraybuffer'
      let settled = false
      const settle = (open: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.onopen = null
        child.onerror = null
        child.onclose = null
        if (!open) closeChild(child, 1000, '')
        resolve(open ? child : undefined)
      }
      const timer = setTimeout(() => settle(false), openTimeoutMs)
      child.onopen = () => settle(true)
      child.onerror = () => settle(false)
      child.onclose = () => settle(false)
    })

  const handleRequest = async (
    request: Request,
    server: NativeServer<SyncPipeSocketData>,
  ): Promise<Response | undefined> => {
    const target = options.target()
    if (target === undefined) return notReady()
    const search = new URL(request.url).search
    const headers = childHeaders(request, target)
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return await plainAnswer(target, search, headers)
    }
    const child = await openChild(target, search, headers)
    if (child === undefined) return await plainAnswer(target, search, headers)
    const pair = new PipedConnection(child)
    child.onmessage = (event: MessageEvent) => {
      const data = event.data as string | ArrayBuffer
      toClient(pair, typeof data === 'string' ? data : new Uint8Array(data))
    }
    child.onclose = (event: CloseEvent) => {
      const close = clientCloseFor(event.code, event.reason)
      if (pair.client === undefined) {
        pair.childClosed = close
        return
      }
      if (pair.ended) return
      end(pair)
      pair.client.close(close.code, close.reason)
    }
    if (!server.upgrade(request, { data: { kind: 'sync-pipe', pair } })) {
      closeChild(child, 1000, '')
      return new Response('WebSocket upgrade failed', { status: 400 })
    }
    pairs.add(pair)
    return undefined
  }

  const websocket: SyncPipe['websocket'] = {
    open(native) {
      const pair = native.data.pair
      pair.client = native
      const early = pair.early
      pair.early = []
      for (const frame of early) toClient(pair, frame)
      if (pair.childClosed && !pair.ended) {
        end(pair)
        native.close(pair.childClosed.code, pair.childClosed.reason)
      }
    },
    message(native, message) {
      const pair = native.data.pair
      if (pair.ended || pair.child.readyState !== SOCKET_OPEN) return
      if (refuseOversizedMessage(native, message, CLIENT_MESSAGE_BYTES)) return
      if (typeof message === 'string') {
        pair.bytesToChild += Buffer.byteLength(message)
        pair.child.send(message)
        return
      }
      pair.bytesToChild += message.byteLength
      // The frame's own bytes, no copy. A Bun Buffer is never backed by a SharedArrayBuffer.
      pair.child.send(
        new Uint8Array(message.buffer as ArrayBuffer, message.byteOffset, message.byteLength),
      )
    },
    close(native, code, reason) {
      const pair = native.data.pair
      if (!pair.ended) end(pair)
      closeChild(pair.child, code, reason)
    },
    // The child leg drains at once and the client leg's bound is checked on every send.
    drain() {},
    // The pipe sends no pings: liveness is the child's and the client app's, end to end.
    pong() {},
  }

  return {
    handleRequest,
    websocket,
    closeAll(close) {
      for (const pair of [...pairs]) {
        end(pair)
        pair.client?.close(close.code, close.reason)
        closeChild(pair.child, 1001, close.reason)
      }
    },
    status: () => ({ sockets: pairs.size }),
  }
}

/**
 * The main listener's socket handler with the pipe's client legs routed to the pipe: one
 * `Bun.serve` has one handler, and a client leg is told apart by its data's `kind`.
 */
export function withSyncPipe<T extends object>(
  base: NativeWebSocketHandler<T>,
  pipe: SyncPipe,
): NativeWebSocketHandler<T | SyncPipeSocketData> {
  type Socket = NativeServerWebSocket<T | SyncPipeSocketData>
  const piped = (socket: Socket): socket is NativeServerWebSocket<SyncPipeSocketData> =>
    (socket.data as { kind?: unknown }).kind === 'sync-pipe'
  const baseOf = (socket: Socket) => socket as NativeServerWebSocket<T>
  return {
    ...base,
    open(socket: Socket) {
      if (piped(socket)) pipe.websocket.open(socket)
      else base.open(baseOf(socket))
    },
    message(socket: Socket, message: string | Buffer) {
      if (piped(socket)) pipe.websocket.message(socket, message)
      else base.message(baseOf(socket), message)
    },
    pong(socket: Socket) {
      if (piped(socket)) pipe.websocket.pong(socket)
      else base.pong(baseOf(socket))
    },
    drain(socket: Socket) {
      if (piped(socket)) pipe.websocket.drain(socket)
      else base.drain(baseOf(socket))
    },
    close(socket: Socket, code?: number, reason?: string) {
      if (piped(socket)) pipe.websocket.close(socket, code, reason)
      else base.close(baseOf(socket), code, reason)
    },
  } as NativeWebSocketHandler<T | SyncPipeSocketData>
}
