/**
 * QUARANTINED BINDINGS ARE CLEANED UP ON THE DAEMON'S OWN TIMER (POD-7673;
 * ADR 15 D1, D4).
 *
 * A quarantined binding the server confirmed closed is deleted once no process
 * of its session runs. Both facts are local, so the daemon does this without
 * being asked and with the link down. It used to ride every host-metrics
 * sample, which only runs while someone watches the machine.
 *
 * THE TIMER, NOT AN EXIT EVENT. A session's process can be its terminal, its
 * driver's handle, a journalled server process or a durable host; the last two
 * are found by probing a pid and the host, and their end raises no event in this
 * daemon. So liveness is polled, every {@link BINDING_REAP_INTERVAL_MS}, and only
 * while something is quarantined. The events the host runtime does see (the
 * inventory at start, a connect's confirmation, the end of recovery, an
 * `agentExit`) only ARM the timer.
 *
 * One clean-up runs at a time: a trigger that arrives while one runs is
 * dropped, as before (the running pass reads the same store). After `close`
 * nothing runs and nothing is armed.
 */

/** Same cadence the clean-up had while a metrics watch was held. */
export const BINDING_REAP_INTERVAL_MS = 15_000

export interface BindingReaper {
  /** One clean-up now; resolves at once when one is already running or after close. */
  reap(): Promise<void>
  /**
   * Bring the timer in line with the count: a clean-up due within one interval
   * while anything is quarantined, no pending timer when nothing is.
   */
  arm(): void
  /** Whether a timed clean-up is pending (tests and diagnostics). */
  readonly armed: boolean
  close(): void
}

export function createBindingReaper(deps: {
  readonly quarantinedCount: () => number
  /** One pass over the store. */
  readonly clean: () => Promise<void>
  /** After every pass, failed or not: the count may have changed. */
  readonly cleaned: () => void
  /** A timed pass failed; the timer keeps running while anything is quarantined. */
  readonly failed: (err: unknown) => void
  readonly intervalMs?: number
}): BindingReaper {
  const intervalMs = deps.intervalMs ?? BINDING_REAP_INTERVAL_MS
  let running = false
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  /** A timed pass is running; it re-arms when it ends. */
  let ticking = false

  const reap = async (): Promise<void> => {
    if (running || closed) return
    running = true
    try {
      await deps.clean()
    } finally {
      running = false
      deps.cleaned()
      // Any pass, timed or not, leaves the timer matching the count.
      arm()
    }
  }

  const disarm = (): void => {
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  const arm = (): void => {
    if (closed) return
    if (deps.quarantinedCount() === 0) {
      disarm()
      return
    }
    if (timer || ticking) return
    timer = setTimeout(() => {
      timer = undefined
      ticking = true
      void reap()
        .catch((err) => deps.failed(err))
        .finally(() => {
          ticking = false
          arm()
        })
    }, intervalMs)
    // Nothing here is worth keeping a stopping daemon alive for.
    timer.unref?.()
  }

  return {
    reap,
    arm,
    get armed() {
      return timer !== undefined || ticking
    },
    close() {
      closed = true
      disarm()
    },
  }
}
