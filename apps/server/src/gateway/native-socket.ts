/**
 * Bun's native server sockets, adapted to the gateway's evented socket (POD-3931). Shared by
 * the request socket's server (`ws-server.ts`) and the Sync process's `/feed` server
 * (`sync-process.ts`, POD-7766), which must not load the relay.
 */

import { createLogger } from '@podium/logger'
import { CLIENT_ERROR_DIAGNOSTICS } from '../client-error-diagnostics'
import { CLIENT_PLANE_LIVENESS } from './plane-liveness'
import { PIPE_PRESSURE_PREFIX } from './relay-facts'
import { HELLO_TIMEOUT_MS } from './socket-limits'
import {
  type GatewaySocket,
  type SocketClose,
  shouldCompressWebSocketFrame,
  WS_MAX_PAYLOAD_BYTES,
} from './ws-send'

const log = createLogger('server:gateway:ws')

export interface NativeServer<T> {
  readonly port: number
  upgrade(request: Request, options: { data: T }): boolean
  requestIP?(request: Request): { address: string } | null
  stop(closeActiveConnections?: boolean): void | Promise<void>
}

export interface NativeServerWebSocket<T> {
  data: T
  readonly readyState: number
  getBufferedAmount(): number
  /** Bun's send status: positive bytes written, -1 buffered, 0 not accepted. */
  sendText(data: string, compress?: boolean): number
  sendBinary(data: Uint8Array, compress?: boolean): number
  ping(): number
  terminate(): void
  close(code?: number, reason?: string): void
}

export interface NativeWebSocketHandler<T> {
  data: T
  /** `false` on the Sync child's private listener: its one peer is the main process (POD-7767). */
  perMessageDeflate: { compress: '3KB'; decompress: '3KB' } | false
  maxPayloadLength: number
  backpressureLimit: number
  closeOnBackpressureLimit: boolean
  idleTimeout: number
  sendPings: boolean
  open(socket: NativeServerWebSocket<T>): void
  message(socket: NativeServerWebSocket<T>, message: string | Buffer): void
  pong(socket: NativeServerWebSocket<T>): void
  /** Bun's buffer for this socket shrank; a paused sender may try again. */
  drain(socket: NativeServerWebSocket<T>): void
  close(socket: NativeServerWebSocket<T>, code?: number, reason?: string): void
}

/**
 * HOW LONG AN HTTP CONNECTION MAY MOVE NO DATA BEFORE BUN CLOSES IT (POD-6240).
 *
 * Bun's default is ten seconds, and it counts a response the client is not
 * reading fast enough as idle. A fleet machine downloading the ~264 MB update
 * artifact over a tailnet link that paused for ten seconds had its connection
 * closed mid-body ("The socket connection was closed unexpectedly"), which
 * failed the whole update. Measured on Bun 1.4.2: a 15 s reader pause is cut at
 * the default; with 120 s a 30 s pause completes. Per-request
 * `server.timeout(request, n)` does NOT extend the response phase, so this is
 * the server-wide value.
 *
 * Kept above the daemon's own no-data deadline (`DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS`,
 * 60 s) so a really dead transfer is named by the machine first.
 */
export const HTTP_IDLE_TIMEOUT_S = 120

export interface NativeServeOptions<T> {
  port?: number
  hostname?: string
  /** A Unix socket path to listen on instead of a port (the Sync child's private listener). */
  unix?: string
  /** Seconds; see {@link HTTP_IDLE_TIMEOUT_S}. Bun's maximum is 255. */
  idleTimeout?: number
  maxRequestBodySize?: number
  tls?: { key: string; cert: string }
  /** Absent in a server process without the `sync` role (POD-7332): it upgrades nothing. */
  websocket?: NativeWebSocketHandler<T>
  fetch(
    request: Request,
    server: NativeServer<T>,
  ): Response | undefined | Promise<Response | undefined>
  /** Bun's development mode; {@link CLIENT_ERROR_DIAGNOSTICS} when absent. */
  development?: boolean
}

/** What Bun.serve itself receives: the options plus the error handler below. */
interface BunServeOptions<T> extends NativeServeOptions<T> {
  development: boolean
  error(error: Error): Response
}

/**
 * Bun.serve, with its error answer fixed (POD-7615).
 *
 * A throw that escapes `fetch` (the websocket upgrade's database reads, a
 * plugin) never reaches Hono's `onError`; Bun answers it. Left to itself Bun
 * picks its HTML error page, with the message, stack and source excerpts,
 * whenever `development` is on, and `development` defaults from NODE_ENV, which
 * an installed service does not set. So the mode follows the same production
 * rule as the tRPC shapes, and every such throw is logged in full here and
 * answered with one plain sentence, in either mode: the log is where a stack
 * belongs, and the upgrade path is reached before any credential is checked.
 */
export function serveNative<T>(options: NativeServeOptions<T>): NativeServer<T> {
  const runtime = globalThis as typeof globalThis & {
    Bun: { serve<U>(options: BunServeOptions<U>): NativeServer<U> }
  }
  return runtime.Bun.serve({
    ...options,
    development: options.development ?? CLIENT_ERROR_DIAGNOSTICS,
    error(error) {
      log.warn('request failed outside the router', { err: error })
      return new Response('Internal Server Error', {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    },
  })
}

/** Bun's own buffer limit: the application mark plus the largest single frame. */
export const NATIVE_BACKPRESSURE_LIMIT_BYTES =
  CLIENT_PLANE_LIVENESS.sendBufferLimitBytes + WS_MAX_PAYLOAD_BYTES

type SocketEvent = 'message' | 'close' | 'pong' | 'drain'
type SocketListener = (...args: never[]) => void

/**
 * The evented adapter over one native Bun socket. Exported for the real
 * transport test, which drives it through a genuine `Bun.serve` (POD-3931).
 */
export class NativeGatewaySocket implements GatewaySocket {
  private readonly listeners = new Map<SocketEvent, SocketListener[]>()
  /** Set by {@link end}: nothing the client sends after it is handled. */
  private ended = false
  private helloTimer?: ReturnType<typeof setTimeout> | undefined

  /** One absolute deadline per transport, including admission and challenge/response. */
  expectHello(): void {
    this.helloTimer = setTimeout(() => this.end(1008, 'hello timeout'), HELLO_TIMEOUT_MS)
    this.helloTimer.unref?.()
  }

  helloComplete(): void {
    if (this.helloTimer !== undefined) clearTimeout(this.helloTimer)
    this.helloTimer = undefined
  }
  /** The client leg's buffered bytes, as the parent's pipe last reported them (POD-8168). */
  private relayed = 0

  constructor(
    private readonly native: NativeServerWebSocket<unknown>,
    private readonly options: {
      /**
       * The socket is a machine child's, piped by its parent (`child-pipe.ts`): its pressure is
       * the client leg's too, which the parent reports in pressure frames.
       */
      readonly relayedPressure?: boolean
    } = {},
  ) {}

  get readyState(): number {
    return this.native.readyState
  }

  /** What waits on this socket: Bun's buffer, plus the client leg's behind a pipe. */
  get bufferedAmount(): number {
    return this.native.getBufferedAmount() + this.relayed
  }

  /**
   * A PRESSURE FRAME of the parent's pipe (POD-8168): the client leg's buffered bytes. Taken
   * here, never handled as the client's: true when `message` was one. A report that went down
   * is a drain: a paused sender looks again, as on Bun's own `drain`.
   */
  takePressureFrame(message: string | Buffer): boolean {
    if (this.options.relayedPressure !== true || typeof message !== 'string') return false
    if (!message.startsWith(PIPE_PRESSURE_PREFIX)) return false
    const bytes = Number(message.slice(PIPE_PRESSURE_PREFIX.length))
    if (!Number.isSafeInteger(bytes) || bytes < 0) return true
    const drained = bytes < this.relayed
    this.relayed = bytes
    if (drained) void this.emit('drain')
    return true
  }

  send(data: string, compress = shouldCompressWebSocketFrame(data)): number {
    return this.native.sendText(data, compress)
  }

  /** The native `drain` for THIS socket, routed by the handler below. */
  onDrain(listener: () => void): () => void {
    this.on('drain', listener)
    return () => {
      const current = this.listeners.get('drain')
      if (!current) return
      const index = current.indexOf(listener)
      if (index !== -1) current.splice(index, 1)
    }
  }

  sendBinary(data: Uint8Array, compress = shouldCompressWebSocketFrame(data)): number {
    return this.native.sendBinary(data, compress)
  }

  ping(): void {
    this.native.ping()
  }

  terminate(): void {
    this.native.terminate()
  }

  /**
   * A closing handshake with a code the client can read, instead of a dropped
   * connection (POD-6910). Bun shuts the socket down after sending the close
   * frame; a frame the client sends meanwhile is not handled.
   */
  end(code: number, reason: string): void {
    this.ended = true
    this.native.close(code, reason)
  }

  on(event: 'message', listener: (raw: string | Buffer) => void): this
  on(event: 'close', listener: (close?: SocketClose) => void): this
  on(event: 'pong', listener: () => void): this
  on(event: 'drain', listener: () => void): this
  on(event: SocketEvent, listener: SocketListener): this {
    const current = this.listeners.get(event)
    if (current) current.push(listener)
    else this.listeners.set(event, [listener])
    return this
  }

  /**
   * Call the event's listeners. A listener that returns a promise (a frame handler that awaits)
   * makes `emit` return one that settles when they all did, so the socket plane can count a
   * frame's wall time to its settle (POD-8104); otherwise undefined. Rejections are not caught.
   */
  emit(event: SocketEvent, ...args: unknown[]): Promise<unknown> | undefined {
    if (event === 'close') this.helloComplete()
    if (this.ended && event === 'message') return undefined
    const pending: Promise<unknown>[] = []
    for (const listener of this.listeners.get(event) ?? []) {
      const result: unknown = (listener as (...all: unknown[]) => unknown)(...args)
      if (result instanceof Promise) pending.push(result)
    }
    if (pending.length === 0) return undefined
    return pending.length === 1 ? pending[0] : Promise.all(pending)
  }
}
