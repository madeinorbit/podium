/**
 * A MACHINE'S OWN HEARTBEAT ON ITS LINK TO THE SERVER (POD-9625).
 *
 * The server drops a machine that stops answering, but nobody told the machine: after a network
 * change (a laptop on another Wi-Fi) the old socket has no route back, no close arrives, and the
 * machine holds a dead link until TCP gives up, about 15 minutes. So the machine pings too. Any
 * sign from the server counts as an answer. A link that stays silent over several pings is ended
 * here, and its close goes the ordinary way: redial at once, with backoff.
 *
 * A machine that was itself stopped for a while (asleep, or its loop blocked) loses at most one
 * tick to it, because the next tick is armed only when the last one ran; what the server sent
 * meanwhile is read before the count can reach the limit.
 */

/** The server sweeps this link at the same pace (`DAEMON_PLANE_LIVENESS`). */
export const LINK_PING_INTERVAL_MS = 10_000
/** Pings in a row without any sign from the server before the link is dead. */
export const LINK_SILENT_PINGS = 3

export interface LinkHeartbeatOptions {
  /** Send one ping. A throw is no sign of life; the count goes on. */
  readonly ping: () => void
  /** The link is dead: end the socket. Called at most once, and the heartbeat has stopped. */
  readonly onSilent: () => void
  readonly timers?: {
    setTimeout(fn: () => void, ms: number): unknown
    clearTimeout(handle: never): void
  }
}

export interface LinkHeartbeat {
  /** Something arrived from the server: a frame, a ping or a pong. */
  heard(): void
  stop(): void
}

export function startLinkHeartbeat(options: LinkHeartbeatOptions): LinkHeartbeat {
  const timers = options.timers ?? {
    setTimeout: (fn: () => void, ms: number) => {
      const handle = setTimeout(fn, ms)
      handle.unref?.()
      return handle
    },
    clearTimeout: (handle: never) => clearTimeout(handle),
  }
  let unanswered = 0
  let stopped = false
  let timer: unknown
  const arm = (): void => {
    timer = timers.setTimeout(tick, LINK_PING_INTERVAL_MS)
  }
  const tick = (): void => {
    if (stopped) return
    if (unanswered >= LINK_SILENT_PINGS) {
      stopped = true
      options.onSilent()
      return
    }
    unanswered += 1
    try {
      options.ping()
    } catch {
      // A socket that cannot send is not alive; the count decides.
    }
    arm()
  }
  arm()
  return {
    heard: () => {
      unanswered = 0
    },
    stop: () => {
      if (stopped) return
      stopped = true
      timers.clearTimeout(timer as never)
    },
  }
}
