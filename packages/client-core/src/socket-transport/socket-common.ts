/**
 * WHAT THE CLIENT APP'S TWO SOCKETS SHARE (POD-7768): the request socket
 * (`SocketHub`, `/client`) and the feed socket (`FeedSocket`, `/feed`) name
 * themselves, time their liveness and back off the same way. Each keeps its own
 * state; only the rules live here, so the two cannot drift apart.
 */
import { getProcessContext } from '@podium/logger'
import { asMachineId, type MachineId } from '@podium/model'
import { SERVICE_RESTART_CLOSE, SERVICE_RESTART_REDIAL_MAX_MS } from '@podium/protocol'

export interface WebSocketLike {
  /** Browser sockets expose this; native bridges may omit it and stay on base64. */
  binaryType?: 'blob' | 'arraybuffer'
  /** Native bridges may expose an explicit binary sink instead of browser send(). */
  sendBinary?(data: Uint8Array): void
  send(data: string): void
  close(): void
  readonly bufferedAmount?: number
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: unknown) => void) | null
  onerror?: ((ev: unknown) => void) | null
}

/**
 * WHY a socket ended — observability only, threaded into the reconnect warn.
 * Four reconnects in 30s used to be undiagnosable from client logs: a server
 * 1006, a heartbeat timeout against a wedged event loop and a network drop all
 * printed the identical 'socket closed — reconnecting'. The teardown path is
 * shared, so the cause rides in from whichever door the close came through.
 */
export type SocketCloseCause =
  | { cause: 'close-event'; code: number; reason: string; wasClean: boolean }
  | { cause: 'heartbeat-timeout'; silentForMs: number }
  | { cause: 'wake' }
  | { cause: 'server-relocation' }
  | { cause: 'suspend' }

/** Best-effort read of the CloseEvent fields off the seam's `unknown` event —
 *  non-browser socket doubles may deliver nothing at all. */
export function closeEventCause(ev: unknown): SocketCloseCause {
  const event = (typeof ev === 'object' && ev !== null ? ev : {}) as {
    code?: unknown
    reason?: unknown
    wasClean?: unknown
  }
  return {
    cause: 'close-event',
    code: typeof event.code === 'number' ? event.code : 0,
    reason: typeof event.reason === 'string' ? event.reason : '',
    wasClean: event.wasClean === true,
  }
}

/**
 * This client's `hello.origin`, derived from the logger's process context
 * (POD-1920). Returns the wrapper object so an absent role sends NO field at
 * all: `origin: undefined` and a missing key are the same on the wire, but only
 * the second is what an older build would have sent, and the server's reading of
 * "absent means not individually addressable" is written against that.
 *
 * `v` can legitimately be missing here while appearing on the same client's
 * records: the browser resolves its build stamp asynchronously after boot, and
 * hello is sent once per connection. Role and machine — the two an operator
 * selects on — are set before the socket opens.
 */
export function clientLogOrigin(): {
  origin: { role: string; v?: string; machineId?: MachineId }
} | null {
  const { role, v, machineId } = getProcessContext()
  if (typeof role !== 'string' || role === '') return null
  return {
    origin: {
      role,
      ...(typeof v === 'string' ? { v } : {}),
      // The logger's process context is an untyped bag, so the brand is asserted
      // on the way OUT of it rather than re-validated: the value was put there by
      // `installClientLogging`, which takes a `MachineId`.
      ...(typeof machineId === 'string' ? { machineId: asMachineId(machineId) } : {}),
    },
  }
}

/**
 * THE `hello` FRAME'S VIEWPORT FIELD, and nothing else.
 *
 * It is required by the wire schema and read by no server code. It once seeded
 * every `SessionConnection`'s birth grid, which is what put a hardcoded 80x24
 * inside a terminal that had never asked for one (POD-3239 B8). It no longer
 * does, so a fixed transport bootstrap is the honest value: there is no session
 * here to have a size.
 */
export function helloViewport(): { cols: number; rows: number; dpr: number } {
  return { cols: 80, rows: 24, dpr: globalThis.devicePixelRatio ?? 1 }
}

// Liveness + recovery tuning. The heartbeat catches connections that died without a
// close event (laptop sleep leaves a half-open TCP; some proxies drop idle sockets
// silently), doubles as proxy-keepalive traffic, and — at this cadence — works as a
// latency probe on the request socket: each ping's round-trip feeds the
// connection-health indicator, so the interval is seconds, not tens of seconds.
// Reconnect backoff is capped low: the common cause here is a backend redeploy
// that is back within seconds.
export const HEARTBEAT_INTERVAL_MS = 2_500
export const HEARTBEAT_TIMEOUT_MS = 10_000
export const RECONNECT_MIN_MS = 500
export const RECONNECT_MAX_MS = 10_000

/**
 * The next reconnect delay for a backoff step `base`: [base/2, base). A fleet
 * that lost the same server in the same second must not come back in lockstep —
 * the same reason the log forwarder jitters its retries
 * (`logging/forward-sink.ts`). Without this a server restart brings every
 * client back at 0.5/1/2/4/8/10s together, each paying a hello, an attach
 * fan-out and a catch-up.
 */
export function jitteredReconnectMs(base: number): number {
  return Math.floor(base / 2 + Math.random() * (base / 2))
}

/** A stopping router or Sync process releases sockets in batches. Spread each batch's redials. */
export function reconnectDelayMs(
  base: number,
  retryNotBefore: number,
  cause?: SocketCloseCause,
  random = Math.random,
): number {
  if (cause?.cause === 'close-event' && cause.code === SERVICE_RESTART_CLOSE.code)
    return Math.floor(random() * SERVICE_RESTART_REDIAL_MAX_MS)
  return Math.max(0, retryNotBefore - Date.now()) || jitteredReconnectMs(base)
}

/**
 * A dropped link can recover without a browser online event. After a working
 * connection, keep six more retries within 375–749 ms (about four seconds of
 * coverage including the first retry). Only inbound traffic renews the budget.
 * A server close or a longer outage returns to ordinary exponential backoff.
 */
export class ReconnectBackoff {
  private base = RECONNECT_MIN_MS
  private quickRetries = 0

  reset(): void {
    this.base = RECONNECT_MIN_MS
    this.quickRetries = 0
  }

  established(): void {
    this.base = RECONNECT_MIN_MS
    this.quickRetries = 6
  }

  endQuickRetries(): void {
    this.quickRetries = 0
  }

  takeBase(cause?: SocketCloseCause): number {
    const lostLink =
      cause?.cause === 'heartbeat-timeout' ||
      (cause?.cause === 'close-event' && cause.code === 1006)
    const current = this.base
    if (lostLink && this.quickRetries > 0) {
      this.quickRetries -= 1
      this.base = 750
    } else {
      this.quickRetries = 0
      this.base = Math.min(current * 2, RECONNECT_MAX_MS)
    }
    return current
  }
}

export const interactionNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
