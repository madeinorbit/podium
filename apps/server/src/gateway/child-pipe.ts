/**
 * THE CHILD PIPE: A SELF-HOSTED SERVER RELAYS SOCKETS TO ITS CHILDREN (POD-7767, POD-8168).
 *
 * A self-hosted install is one service with one public port. Its saved data is served by a Sync
 * process of its own (`sync-child.ts`), and its live traffic by a machine process of its own
 * (`machine-child.ts`); each listens on a private listener only (`private-child.ts`). So the main
 * process is the reverse proxy of its children, ONE component with two instances:
 *
 * - the Sync pipe: `/feed`;
 * - the machine pipe: `/client`, `/daemon`, `/machine`, `/desktop-stream/` and `/updates/feed/dev/`
 *   (its sockets, pages and streamed development bundles).
 *
 * A socket cannot be handed to a child: an accepted `Bun.serve` request or upgraded socket exposes
 * no raw socket, and its TLS state and negotiated compression could not move with it. So the pipe
 * joins two sockets frame by frame:
 *
 * - the CLIENT LEG: the client app's (or daemon's) socket on the main listener, compressed by
 *   today's rule;
 * - the CHILD LEG: a WebSocket from this process to the child's private listener, uncompressed.
 *
 * ONE ADMISSION, THE CHILD'S. The child leg is opened FIRST, with the request headers the upgrade
 * checks read and this process's judgement of the connection (`relay-facts.ts`): the child admits
 * it with the same code as a hosted Sync or machine process, the workspace edge, the member or
 * credential check and the Origin check included; only then is the client app upgraded. The main
 * process checks nothing itself: a refusal must read the same as from a hosted process, and only
 * the child holds the composition that decides it. A refused child leg tells this process no
 * status or body, so the pipe repeats the request to the child as a plain GET, which the child
 * answers with the refusal the upgrade got: the client reads the same 426, 401, 403, 404 or 503
 * as from a hosted process. A plain GET (a desktop stream's page) is passed the same way, its
 * answer's headers with it. While the child is not ready (starting, backing off, stalled) the
 * path is 503 `server_not_ready` at once.
 *
 * FRAMES PASS UNREAD. Text and binary frames are forwarded both ways as they are: the pipe parses
 * nothing and imports no protocol, but for the pressure frame below.
 *
 * CLOSING. Either leg closing closes the other with the same code and reason. A child leg that
 * ends without a close frame (the child died) closes the client leg with 1012 "service restart":
 * client apps and daemons reconnect with their backoff and their cursor.
 *
 * A SLOW CLIENT APP. Its leg's pressure must reach the child that sends to it, or a child that
 * never sees pressure sends at full speed and its lossy frames are never dropped:
 *
 * - The Sync pipe holds the bound the Sync process would: more than
 *   {@link FEED_SEND_QUEUE_MAX_BYTES} waiting on the client leg ends both legs.
 * - The machine pipe CARRIES THE PRESSURE BACK (POD-8168, review F5): it tells the child the
 *   client leg's buffered bytes in a PRESSURE FRAME on the child leg, a text frame that starts
 *   with {@link PIPE_PRESSURE_PREFIX}, at every change of {@link PRESSURE_REPORT_STEP_BYTES} and
 *   at every drain. The child's socket adds it to its own buffered amount
 *   (`NativeGatewaySocket`), and a report that went down is a drain: its send pump
 *   (`ordered-client-send.ts`) and `safeSendLossy` pace and drop on the client leg's pressure
 *   exactly as on a socket of their own. A client frame that starts with the prefix is dropped
 *   here (no frame of the protocol does), so only this process can say it. The bound stays as
 *   the last resort, above the child's own mark (`NATIVE_BACKPRESSURE_LIMIT_BYTES`).
 *
 *   Rejected: pausing the child leg's reads while the client leg is over its mark. Bun's client
 *   `WebSocket` cannot stop reading, and the raw socket of an accepted request cannot be had.
 *
 * LIVENESS. A child's heartbeat pings its leg, which this process's client `WebSocket` answers,
 * so it cannot see the far end. So Bun pings each client leg here ({@link CHILD_PIPE_IDLE_S}) and
 * closes one that answers nothing: the child leg closes with it, and a daemon whose link went
 * silent is detached within the daemon plane's two sweeps (`plane-liveness.ts`).
 *
 * The pipe holds no state but the two sockets and their counters, and reads no database.
 */

import { createLogger } from '@podium/logger'
import { SERVICE_RESTART_CLOSE } from '@podium/protocol'
import type { PrivateChildAddress, PrivateChildName } from '../private-child'
import { jsonRefusal } from './client-upgrade'
import type { NativeServer, NativeServerWebSocket, NativeWebSocketHandler } from './native-socket'
import { PIPE_PRESSURE_PREFIX, RELAY_SECRET_HEADER } from './relay-facts'
import { refuseOversizedMessage } from './socket-limits'
import { shouldCompressWebSocketFrame } from './ws-send'

const log = createLogger('server:child-pipe')

/** How the main process reaches a child: its Unix socket, or (Windows) port and secret. */
export type ChildPipeTarget = PrivateChildAddress

/** The close every client leg gets when the main process stops. */
export const CHILD_PIPE_GOING_AWAY_CLOSE = { code: 1001, reason: 'going_away' } as const

/** A change of the client leg's buffered bytes this large is reported to the child. */
export const PRESSURE_REPORT_STEP_BYTES = 64 * 1024

/** How long the child may take to admit a child leg before the path answers 503. */
const CHILD_OPEN_TIMEOUT_MS = 15_000

/**
 * Seconds a client leg may send nothing (no frame, no pong to Bun's ping) before Bun closes it:
 * the daemon plane's two sweeps of ten seconds, the tighter of the two planes.
 */
export const CHILD_PIPE_IDLE_S = 20

/** Response headers a plain answer does not carry over: the hop's own. */
const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
])

const SOCKET_OPEN = 1

/**
 * The request headers a child's upgrade checks read, forwarded as they came: the sign-in
 * (cookie, bearer), the Origin and Host of the Origin check, the workspace selectors and the
 * member fence. The wire version and capabilities ride in the query, which is forwarded whole.
 * Nothing else is: a header not on this list never reaches a child, so the relay headers a
 * client app sends itself cannot either.
 */
export const CHILD_PIPE_FORWARDED_HEADERS = [
  'cookie',
  'authorization',
  'origin',
  'host',
  'user-agent',
  'podium-workspace-id',
  'podium-workspace',
  'x-podium-member',
] as const

/** The machine child's plain GETs (a desktop stream's page and its files) read these too. */
export const MACHINE_PIPE_FORWARDED_HEADERS = [
  ...CHILD_PIPE_FORWARDED_HEADERS,
  // tRPC queries need the same preflighted JSON header as mutations (POD-8713).
  'content-type',
  'accept',
  'range',
  'if-none-match',
  'if-modified-since',
] as const

export interface ChildPipeOptions {
  /** Which child: names the log lines. */
  readonly name: PrivateChildName
  /** The child's address while it is ready; undefined while starting, backing off or stalled. */
  readonly target: () => ChildPipeTarget | undefined
  /** This process's judgement of the request, as the headers the child reads. */
  readonly relayHeaders: (request: Request) => Record<string, string>
  /**
   * The request headers the child's checks read, forwarded as they came: nothing else is, so the
   * relay headers a client sends itself (already stripped) cannot reach the child either.
   */
  readonly forwardedHeaders: readonly string[]
  /** Bytes waiting on a client leg before both legs end. */
  readonly sendQueueMaxBytes: number
  /** Report the client leg's pressure to the child (the machine pipe). */
  readonly reportsPressure?: boolean
  /**
   * The plane whose frame size bound this pipe holds itself (`socket-limits.ts`): the Sync pipe's
   * `/feed` is a client socket. Absent: the child holds it, as it knows the plane of each socket.
   */
  readonly frameLimit?: 'client'
  readonly openTimeoutMs?: number
}

/** The data of a client leg's native socket on the main listener. */
export interface ChildPipeSocketData {
  readonly kind: 'child-pipe'
  readonly pair: PipedConnection
}

export interface ChildPipeStatus {
  /** Client legs open now. */
  readonly sockets: number
}

export interface ChildPipe {
  /**
   * Relay a request on one of the pipe's paths: a socket is upgraded once the child admitted
   * it; a plain GET, or a refused upgrade, gets the child's own answer.
   */
  handleRequest(
    request: Request,
    server: NativeServer<ChildPipeSocketData>,
  ): Promise<Response | undefined>
  /**
   * One request of this process's own to the child, on the client's behalf: the headers the pipe
   * forwards and the connection facts of `on`, with `init`'s method and body (a tRPC call the
   * machine child answers, `machine-child-procedures.ts`). The child's answer, or 503 while it is
   * not ready.
   */
  call(on: Request, path: string, init: ChildCall): Promise<Response>
  /** End every piped connection: the client leg with `close`, the child leg after it. */
  closeAll(close: { code: number; reason: string }): void
  status(): ChildPipeStatus
}

/** A request a process makes of its child (`ChildPipe.call`). */
export interface ChildCall {
  readonly method: 'GET' | 'POST'
  readonly body?: string
  readonly signal?: AbortSignal
}

/** One piped connection: the two legs and their counters. */
class PipedConnection {
  client: NativeServerWebSocket<ChildPipeSocketData> | undefined
  /** Frames the child sent before the client leg opened. */
  early: (string | Uint8Array)[] = []
  /** The child leg's close, when it came before the client leg opened. */
  childClosed: { code: number; reason: string } | undefined
  ended = false
  bytesToClient = 0
  bytesToChild = 0
  /** The client leg's buffered bytes the child was last told. */
  reportedPressure = 0

  constructor(
    readonly child: WebSocket,
    readonly pipe: PipeState,
  ) {}
}

/** What a connection reads of the pipe it belongs to. */
interface PipeState {
  readonly name: PrivateChildName
  readonly frameLimit: 'client' | undefined
  readonly maxBytes: number
  readonly reportsPressure: boolean
  readonly pairs: Set<PipedConnection>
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

/** The 503 a relayed request gets while its child is not ready. */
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

function end(pair: PipedConnection): void {
  pair.ended = true
  pair.pipe.pairs.delete(pair)
}

/** The client leg cannot keep up, or Bun did not take a frame: end both legs. */
function overflow(pair: PipedConnection, waiting: number): void {
  if (pair.ended) return
  log.warn('a piped socket ended: the client is not reading', {
    child: pair.pipe.name,
    waitingBytes: waiting,
    bytesToClient: pair.bytesToClient,
  })
  end(pair)
  pair.client?.terminate()
  closeChild(pair.child, 1000, 'client_not_reading')
}

/** Tell the child the client leg's buffered bytes, when they moved enough to matter. */
function reportPressure(pair: PipedConnection, waiting: number, force: boolean): void {
  if (!pair.pipe.reportsPressure || pair.ended || pair.child.readyState !== SOCKET_OPEN) return
  const moved = Math.abs(waiting - pair.reportedPressure)
  if (!force && moved < PRESSURE_REPORT_STEP_BYTES && !(waiting === 0 && moved > 0)) return
  if (force && moved === 0) return
  pair.reportedPressure = waiting
  pair.child.send(`${PIPE_PRESSURE_PREFIX}${waiting}`)
}

function toClient(pair: PipedConnection, frame: string | Uint8Array): void {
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
  if (sent === 0 || waiting > pair.pipe.maxBytes) {
    overflow(pair, waiting)
    return
  }
  reportPressure(pair, waiting, false)
}

/**
 * THE CLIENT LEGS' SOCKET EVENTS, for every pipe of the process: a leg carries its pair, and the
 * pair its pipe. Routed here by {@link withChildPipes}.
 */
const childPipeSockets: Pick<
  NativeWebSocketHandler<ChildPipeSocketData>,
  'open' | 'message' | 'close' | 'drain'
> = {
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
    const limit = pair.pipe.frameLimit
    if (limit !== undefined && refuseOversizedMessage(native, message, limit)) return
    if (typeof message === 'string') {
      // Only this process may speak in a pressure frame.
      if (pair.pipe.reportsPressure && message.startsWith(PIPE_PRESSURE_PREFIX)) return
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
  // The client leg flushed: the child learns its new pressure (a drain, when it went down).
  drain(native) {
    const pair = native.data.pair
    reportPressure(pair, native.getBufferedAmount(), true)
  },
}

export function createChildPipe(options: ChildPipeOptions): ChildPipe {
  const openTimeoutMs = options.openTimeoutMs ?? CHILD_OPEN_TIMEOUT_MS
  const state: PipeState = {
    name: options.name,
    frameLimit: options.frameLimit,
    maxBytes: options.sendQueueMaxBytes,
    reportsPressure: options.reportsPressure === true,
    pairs: new Set(),
  }

  const childHeaders = (request: Request, target: ChildPipeTarget): Record<string, string> => {
    const headers: Record<string, string> = {}
    for (const name of options.forwardedHeaders) {
      const value = request.headers.get(name)
      if (value !== null) headers[name] = value
    }
    Object.assign(headers, options.relayHeaders(request))
    if ('secret' in target) headers[RELAY_SECRET_HEADER] = target.secret
    return headers
  }

  const childUrl = (target: ChildPipeTarget, path: string, scheme: 'ws' | 'http'): string =>
    'unix' in target
      ? scheme === 'ws'
        ? `ws+unix://${target.unix}:${path}`
        : `http://localhost${path}`
      : `${scheme}://127.0.0.1:${target.port}${path}`

  /** The child's answer to the request as a plain GET: a page, or the refusal its upgrade got. */
  const plainAnswer = async (
    request: Request,
    target: ChildPipeTarget,
    path: string,
    headers: Record<string, string>,
  ): Promise<Response> => {
    const method = request.method === 'HEAD' ? 'HEAD' : 'GET'
    try {
      const answer = await fetch(childUrl(target, path, 'http'), {
        method,
        headers,
        redirect: 'manual',
        ...('unix' in target ? { unix: target.unix } : {}),
      } as RequestInit)
      const responseHeaders = new Headers()
      for (const [name, value] of answer.headers) {
        // A HEAD has no body to decompress or reframe. Keep the published size
        // so an artifact probe through the parent answers as the publisher does.
        if (!HOP_HEADERS.has(name) || (method === 'HEAD' && name === 'content-length')) {
          responseHeaders.append(name, value)
        }
      }
      if (request.headers.get('upgrade')?.toLowerCase() === 'websocket')
        responseHeaders.set('connection', 'close')
      return new Response(answer.body, { status: answer.status, headers: responseHeaders })
    } catch (err) {
      log.warn('the child did not answer a relayed request', { child: state.name, err })
      return notReady()
    }
  }

  const openChild = (
    target: ChildPipeTarget,
    path: string,
    headers: Record<string, string>,
  ): Promise<WebSocket | undefined> =>
    new Promise((resolve) => {
      const child = new WebSocket(childUrl(target, path, 'ws'), { headers } as never)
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
    server: NativeServer<ChildPipeSocketData>,
  ): Promise<Response | undefined> => {
    const target = options.target()
    if (target === undefined) return notReady()
    const url = new URL(request.url)
    const path = `${url.pathname}${url.search}`
    const headers = childHeaders(request, target)
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } })
      }
      return await plainAnswer(request, target, path, headers)
    }
    const child = await openChild(target, path, headers)
    if (child === undefined) return await plainAnswer(request, target, path, headers)
    const pair = new PipedConnection(child, state)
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
    if (!server.upgrade(request, { data: { kind: 'child-pipe', pair } })) {
      closeChild(child, 1000, '')
      return new Response('WebSocket upgrade failed', { status: 400 })
    }
    state.pairs.add(pair)
    return undefined
  }

  const call = async (on: Request, path: string, init: ChildCall): Promise<Response> => {
    const target = options.target()
    if (target === undefined) return notReady()
    const headers = childHeaders(on, target)
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    try {
      return await fetch(childUrl(target, path, 'http'), {
        method: init.method,
        headers,
        redirect: 'manual',
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
        ...('unix' in target ? { unix: target.unix } : {}),
      } as RequestInit)
    } catch (err) {
      if (init.signal?.aborted) throw err
      log.warn('the child did not answer a call', { child: state.name, err })
      return notReady()
    }
  }

  return {
    handleRequest,
    call,
    closeAll(close) {
      for (const pair of [...state.pairs]) {
        end(pair)
        pair.client?.close(close.code, close.reason)
        closeChild(pair.child, 1001, close.reason)
      }
    },
    status: () => ({ sockets: state.pairs.size }),
  }
}

/**
 * The main listener's socket handler with every child pipe's client legs routed to the pipes:
 * one `Bun.serve` has one handler, and a client leg is told apart by its data's `kind`.
 */
export function withChildPipes<T extends object>(
  base: NativeWebSocketHandler<T>,
): NativeWebSocketHandler<T | ChildPipeSocketData> {
  type Socket = NativeServerWebSocket<T | ChildPipeSocketData>
  const piped = (socket: Socket): socket is NativeServerWebSocket<ChildPipeSocketData> =>
    (socket.data as { kind?: unknown }).kind === 'child-pipe'
  const baseOf = (socket: Socket) => socket as NativeServerWebSocket<T>
  return {
    ...base,
    open(socket: Socket) {
      if (piped(socket)) childPipeSockets.open(socket)
      else base.open(baseOf(socket))
    },
    message(socket: Socket, message: string | Buffer) {
      if (piped(socket)) childPipeSockets.message(socket, message)
      else base.message(baseOf(socket), message)
    },
    pong(socket: Socket) {
      if (!piped(socket)) base.pong(baseOf(socket))
    },
    drain(socket: Socket) {
      if (piped(socket)) childPipeSockets.drain(socket)
      else base.drain(baseOf(socket))
    },
    close(socket: Socket, code?: number, reason?: string) {
      if (piped(socket)) childPipeSockets.close(socket, code, reason)
      else base.close(baseOf(socket), code, reason)
    },
  } as NativeWebSocketHandler<T | ChildPipeSocketData>
}

/**
 * The main listener's socket handler when it relays sockets only (a self-hosted parent holds no
 * socket of its own): the client legs' options are the client plane's (`native-socket.ts`).
 */
export function childPipeSocketsOnly(
  options: Pick<
    NativeWebSocketHandler<ChildPipeSocketData>,
    'perMessageDeflate' | 'maxPayloadLength' | 'backpressureLimit'
  >,
): NativeWebSocketHandler<ChildPipeSocketData> {
  return {
    data: {} as ChildPipeSocketData,
    ...options,
    // Never closed by Bun for pressure: the pipe's bound ends a leg, with a log line.
    closeOnBackpressureLimit: false,
    // Bun pings each leg and closes one that answers nothing (see the LIVENESS note above).
    idleTimeout: CHILD_PIPE_IDLE_S,
    sendPings: true,
    pong() {},
    ...childPipeSockets,
  }
}
