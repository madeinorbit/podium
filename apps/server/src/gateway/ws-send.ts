/**
 * THE OUTBOUND CHOKEPOINT (POD-389; moved verbatim from `wsServer.ts`).
 *
 * Every server→client and server→daemon frame funnels through {@link safeSend}.
 * It (a) never throws — a dead/closing socket's `send` raising must not abort a
 * broadcast loop or, from a timer/microtask context, take down the whole process
 * (there is no uncaughtException net); and (b) applies backpressure — a socket
 * whose buffered bytes exceed `limit` isn't draining, so we terminate it rather
 * than grow this process's memory unbounded. Exported for deterministic unit
 * testing.
 */

import { createLogger } from '@podium/logger'
import {
  encodeDaemonMessage as encode,
  type encodeDaemonMessage as encodeFn,
} from '@podium/protocol/daemon'

const log = createLogger('server:gateway')

/**
 * Bun's answer to one `send` (POD-3931): positive is bytes written, `-1` is
 * accepted into Bun's own buffer (stop until `drain`), `0` is NOT accepted.
 * A socket adapter that cannot report (an in-process fake) returns a positive
 * number so the pump treats it as written.
 */
export type SendStatus = number

/** Minimal slice of a gateway socket {@link safeSend} needs (kept tiny for tests). */
export interface SendSocket {
  readyState: number
  bufferedAmount: number
  send(data: string, compress?: boolean): SendStatus
  sendBinary?(data: Uint8Array, compress?: boolean): SendStatus
  terminate(): void
  /**
   * Close with a code and reason the client can read (POD-6910), where the
   * socket can. Inbound frames that arrive after it are dropped. A socket
   * without it is terminated instead.
   */
  end?(code: number, reason: string): void
  /**
   * Native `drain` for THIS socket: Bun's buffer shrank, another send may be
   * attempted. Not an acknowledgement of anything the client read. Absent on a
   * socket that cannot push back, which then never pauses.
   */
  onDrain?(listener: () => void): () => void
}

/**
 * How a socket ended, when the transport knows (POD-7994). `heartbeat` is true
 * when the server's liveness sweep terminated it after two unanswered pings;
 * otherwise `code` and `reason` are the WebSocket close the peer or the server sent
 * (1006 when the connection dropped without one).
 */
export interface SocketClose {
  code?: number
  reason?: string
  heartbeat: boolean
}

export interface GatewaySocket extends SendSocket {
  ping(): void
  on(event: 'message', listener: (raw: string | Buffer) => void): this
  on(event: 'close', listener: (close?: SocketClose) => void): this
  on(event: 'pong', listener: () => void): this
}

export const WS_COMPRESSION_MIN_BYTES = 1024
/** Bun deflates synchronously inside send(); keep that event-loop work small. */
export const WS_COMPRESSION_MAX_BYTES = 256 * 1024
export const WS_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024

const PRECOMPRESSED_MIME =
  /^(?:image\/(?!svg\+xml)|audio\/|video\/|font\/|application\/(?:gzip|zip|x-7z-compressed|x-rar-compressed|pdf|wasm))\b/i

function mustStayIdentity(msg: unknown): boolean {
  if (!msg || typeof msg !== 'object') return false
  const frame = msg as { type?: unknown; contentType?: unknown }
  if (frame.type === 'imageUploadRequest') return true
  return (
    frame.type === 'fileAssetResult' &&
    typeof frame.contentType === 'string' &&
    PRECOMPRESSED_MIME.test(frame.contentType)
  )
}

export function shouldCompressWebSocketFrame(
  bytes: string | ArrayBufferView,
  msg?: unknown,
): boolean {
  if (mustStayIdentity(msg)) return false
  const byteLength = typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.byteLength
  return byteLength >= WS_COMPRESSION_MIN_BYTES && byteLength <= WS_COMPRESSION_MAX_BYTES
}

export function safeSend(ws: SendSocket, msg: Parameters<typeof encodeFn>[0], limit: number): void {
  const bytes = encode(msg)
  safeSendEncoded(ws, bytes, limit, shouldCompressWebSocketFrame(bytes, msg))
}

/** Lossy stream send: pressure drops this frame and NEVER terminates the socket. */
export function safeSendLossy(
  ws: SendSocket,
  msg: Parameters<typeof encodeFn>[0],
  limit: number,
): boolean {
  if (ws.readyState !== 1 /* OPEN */ || ws.bufferedAmount > limit) return false
  try {
    const bytes = encode(msg)
    ws.send(bytes, shouldCompressWebSocketFrame(bytes, msg))
    return true
  } catch {
    return false
  }
}

/** Binary counterpart of {@link safeSendEncoded}: same cap and containment. */
export function safeSendBinary(ws: SendSocket, bytes: Uint8Array, limit: number): void {
  if (ws.readyState !== 1 /* OPEN */) return
  if (ws.bufferedAmount > limit) {
    ws.terminate()
    return
  }
  if (!ws.sendBinary) {
    ws.terminate()
    return
  }
  try {
    ws.sendBinary(bytes, shouldCompressWebSocketFrame(bytes))
  } catch {
    // The socket disappeared between the checks and send; the heartbeat reaps it.
  }
}

/** Lossy binary stream send: pressure drops this frame and never terminates. */
export function safeSendBinaryLossy(ws: SendSocket, bytes: Uint8Array, limit: number): boolean {
  if (ws.readyState !== 1 /* OPEN */ || ws.bufferedAmount > limit || ws.sendBinary === undefined) {
    return false
  }
  try {
    ws.sendBinary(bytes, shouldCompressWebSocketFrame(bytes))
    return true
  } catch {
    return false
  }
}

/** Same backpressure/dead-socket gate for bytes already encoded in the worker. */
export function safeSendEncoded(
  ws: SendSocket,
  bytes: string,
  limit: number,
  compress = shouldCompressWebSocketFrame(bytes),
): void {
  if (ws.readyState !== 1 /* OPEN */) return
  if (ws.bufferedAmount > limit) {
    ws.terminate()
    return
  }
  try {
    ws.send(bytes, compress)
  } catch {
    // Socket went away between the readyState check and the send — drop the frame;
    // the heartbeat sweep (or this same gate next time) reaps it.
  }
}

// A malformed frame is dropped so it can't wedge the connection — but the drop is
// logged (never silent), throttled so a misbehaving peer can't flood the journal.
const FRAME_WARN_THROTTLE_MS = 1_000
const lastFrameWarnAt: Record<'client' | 'daemon' | 'machine', number> = {
  client: 0,
  daemon: 0,
  machine: 0,
}

export function warnDroppedFrame(kind: 'client' | 'daemon' | 'machine', err: unknown): void {
  const now = Date.now()
  if (now - lastFrameWarnAt[kind] < FRAME_WARN_THROTTLE_MS) return
  lastFrameWarnAt[kind] = now
  log.warn('dropped a malformed frame', { kind, err })
}

/**
 * The same drop, for a frame whose type can carry a secret (credential
 * management §8, "Never logged"): named by its type only, never by an error
 * that may quote its fields.
 */
export function warnDroppedSecretFrame(kind: 'client' | 'daemon' | 'machine', type: string): void {
  const now = Date.now()
  if (now - lastFrameWarnAt[kind] < FRAME_WARN_THROTTLE_MS) return
  lastFrameWarnAt[kind] = now
  log.warn('dropped a malformed frame', { kind, frameType: type })
}

/** The `type` of a raw text frame, read without the schema that refused it. */
export function frameEnvelopeType(raw: string | Buffer): string | undefined {
  try {
    const parsed = JSON.parse(raw.toString()) as { type?: unknown } | null
    return typeof parsed?.type === 'string' ? parsed.type : undefined
  } catch {
    return undefined
  }
}
