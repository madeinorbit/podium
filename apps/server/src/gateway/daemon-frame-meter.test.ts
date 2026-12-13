/**
 * ONE DAEMON LINK'S BUDGET (POD-8459, POD-8714, daemon-frame-meter.ts): frames past the link's
 * frame, byte or handling-time rate, or its work in flight, are held in order and handled as the
 * budget allows, never dropped; a link holding too much, or over its budget for too long, is
 * closed, and the process's ledger closes the largest link of the workspace sending the most. The
 * end-to-end proof that no report is lost is in noisy-neighbour.core-process.bun.test.ts.
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_WORKSPACE_RATES,
  WorkspaceRateLimiter,
  type WorkspaceRates,
} from '../workspace-rates'
import {
  DAEMON_IN_FLIGHT_MAX_FRAMES,
  DAEMON_THROTTLED_CLOSE_MS,
  DaemonFrameMeter,
} from './daemon-frame-meter'
import { DaemonLinkLedger, type DaemonLinkOverflow } from './daemon-link-ledger'
import type { TopicTimers } from './rate-gate'

/** A clock and timers the test advances by hand. */
function manualClock() {
  let now = 0
  const pending: { at: number; fn: () => void; id: number }[] = []
  let ids = 0
  const timers: TopicTimers = {
    setTimeout: (fn, ms) => {
      const id = ++ids
      pending.push({ at: now + ms, fn, id })
      return id
    },
    clearTimeout: (handle) => {
      const at = pending.findIndex((timer) => timer.id === handle)
      if (at >= 0) pending.splice(at, 1)
    },
  }
  const advance = (ms: number) => {
    const until = now + ms
    for (;;) {
      pending.sort((a, b) => a.at - b.at)
      const next = pending[0]
      if (!next || next.at > until) break
      pending.shift()
      now = next.at
      next.fn()
    }
    now = until
  }
  /** Time that passes inside a frame's handler, as the loop spends it: no timer fires. */
  const spend = (ms: number) => {
    now += ms
  }
  return { timers, advance, spend, now: () => now, pending }
}

interface MeterOptions {
  readonly rates?: Partial<WorkspaceRates>
  readonly maxHeldBytes?: number
  readonly ledger?: DaemonLinkLedger
  readonly limiter?: WorkspaceRateLimiter
  readonly clock?: ReturnType<typeof manualClock>
  readonly workspaceId?: string
  /** What handling a frame does; by default it records the frame and settles at once. */
  readonly handle?: (frame: string, handled: string[]) => unknown
}

function metered(daemonFrames: number, maxHeldBytes?: number) {
  return meterWith({
    rates: { daemonFrames },
    ...(maxHeldBytes === undefined ? {} : { maxHeldBytes }),
  })
}

function meterWith(options: MeterOptions = {}) {
  const clock = options.clock ?? manualClock()
  const limiter =
    options.limiter ??
    new WorkspaceRateLimiter({
      rates: { ...DEFAULT_WORKSPACE_RATES, ...options.rates },
      now: clock.now,
    })
  const ledger = options.ledger ?? limiter.links
  const handled: string[] = []
  const closed: DaemonLinkOverflow[] = []
  const meter = new DaemonFrameMeter({
    limiter,
    ledger,
    workspaceId: options.workspaceId ?? 'ws_meter_a',
    timers: clock.timers,
    handle: (frame) => {
      if (options.handle) return options.handle(String(frame), handled)
      handled.push(String(frame))
      return undefined
    },
    overflow: (why) => {
      closed.push(why)
    },
    elapsed: clock.now,
    ...(options.maxHeldBytes === undefined ? {} : { maxHeldBytes: options.maxHeldBytes }),
  })
  return { clock, limiter, ledger, handled, meter, closed, overflowed: () => closed.length }
}

/** A promise settled by hand. */
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const MIB = 1024 * 1024
describe('daemon frames over the rate', () => {
  it('are held in order and all handled as the bucket refills, none dropped', () => {
    // 10 a second, burst 40.
    const { clock, handled, meter, limiter } = metered(10)
    const sent = Array.from({ length: 100 }, (_, i) => `report-${i}`)
    for (const frame of sent) meter.offer(frame)
    expect(handled).toEqual(sent.slice(0, 40))
    expect(meter.heldFrames).toBe(60)
    expect(limiter.refused.daemonFrames).toBe(60)
    // A frame that arrives now waits behind those held: order is kept.
    meter.offer('late')
    clock.advance(1_000)
    expect(handled.length).toBe(50)
    clock.advance(6_000)
    expect(handled).toEqual([...sent, 'late'])
    expect(meter.heldFrames).toBe(0)
    expect(clock.pending).toHaveLength(0)
  })

  it('a link holding past the bound is closed, and nothing it held is handled after', () => {
    const { clock, handled, meter, overflowed } = metered(1, 100)
    for (let i = 0; i < 4; i++) meter.offer(`f${i}`)
    expect(handled).toEqual(['f0', 'f1', 'f2', 'f3'])
    meter.offer('x'.repeat(60))
    expect(overflowed()).toBe(0)
    meter.offer('y'.repeat(60))
    expect(overflowed()).toBe(1)
    expect(meter.heldBytes).toBe(0)
    clock.advance(60_000)
    expect(handled).toEqual(['f0', 'f1', 'f2', 'f3'])
  })

  it('a closed link drops its held frames and its timer', () => {
    const { clock, handled, meter } = metered(1)
    for (let i = 0; i < 10; i++) meter.offer(`f${i}`)
    meter.dispose()
    expect(clock.pending).toHaveLength(0)
    clock.advance(60_000)
    meter.offer('after')
    expect(handled).toEqual(['f0', 'f1', 'f2', 'f3'])
  })
})

describe('daemon bytes after inflate (POD-8714)', () => {
  it('a link is handled at its byte rate, however few frames it sends', () => {
    // 1 MiB a second, a burst of 4 MiB: twenty 1 MiB frames are 4 at once, then one a second.
    const { clock, handled, meter, limiter } = meterWith({
      rates: { daemonBytes: MIB, daemonWorkspaceBytes: 64 * MIB },
    })
    const frame = (i: number) => `${i}`.padEnd(MIB, 'x')
    for (let i = 0; i < 20; i++) meter.offer(frame(i))
    expect(handled).toHaveLength(4)
    expect(limiter.refused.daemonBytes).toBe(16)
    clock.advance(1_000)
    expect(handled).toHaveLength(5)
    clock.advance(15_000)
    expect(handled).toHaveLength(20)
    expect(handled.map((text) => text.slice(0, 2).replace(/x/g, ''))).toEqual(
      Array.from({ length: 20 }, (_, i) => `${i}`),
    )
  })

  it("a workspace's links share its byte rate; another workspace keeps its own", () => {
    const clock = manualClock()
    const limiter = new WorkspaceRateLimiter({
      rates: { ...DEFAULT_WORKSPACE_RATES, daemonBytes: 64 * MIB, daemonWorkspaceBytes: MIB },
      now: clock.now,
    })
    const links = ['ws_a', 'ws_a', 'ws_a', 'ws_b'].map((workspaceId) =>
      meterWith({ clock, limiter, workspaceId }),
    )
    for (const link of links) for (let i = 0; i < 4; i++) link.meter.offer('x'.repeat(MIB / 2))
    // A's three links share 4 MiB: eight half-MiB frames. B has its own.
    const [a1, a2, a3, b] = links as [
      (typeof links)[0],
      (typeof links)[0],
      (typeof links)[0],
      (typeof links)[0],
    ]
    expect(a1.handled.length + a2.handled.length + a3.handled.length).toBe(8)
    expect(b.handled).toHaveLength(4)
  })

  it('a single frame larger than the burst is let through when the bucket is full, never refused', () => {
    const { handled, meter } = meterWith({ rates: { daemonBytes: 256 * 1024 } })
    meter.offer('x'.repeat(2 * MIB))
    expect(handled).toHaveLength(1)
  })
})

describe('daemon handling time (POD-8714)', () => {
  it('a frame that took long to handle is charged after, and the link waits out the debt', () => {
    // 100 ms a second, a burst of 400: each frame takes 300 ms of the loop.
    const clock = manualClock()
    const { handled, meter, limiter } = meterWith({
      clock,
      rates: { daemonHandlingMs: 100, daemonWorkspaceHandlingMs: 10_000 },
      handle: (frame, handled) => {
        handled.push(frame)
        clock.spend(300)
      },
    })
    for (let i = 0; i < 4; i++) meter.offer(`slow-${i}`)
    // 400 in hand: the first two run, the second into debt by 170 (30 came back meanwhile), and
    // the rest wait the 1.7 s the debt takes to repay.
    expect(handled).toEqual(['slow-0', 'slow-1'])
    expect(limiter.refused.daemonHandlingMs).toBe(2)
    clock.advance(1_699)
    expect(handled).toHaveLength(2)
    clock.advance(1)
    expect(handled).toEqual(['slow-0', 'slow-1', 'slow-2'])
  })

  it("a workspace's links share its handling time", () => {
    const clock = manualClock()
    const limiter = new WorkspaceRateLimiter({
      rates: {
        ...DEFAULT_WORKSPACE_RATES,
        daemonHandlingMs: 10_000,
        daemonWorkspaceHandlingMs: 100,
      },
      now: clock.now,
    })
    const slow = (frame: string, handled: string[]) => {
      handled.push(frame)
      clock.spend(250)
    }
    const a1 = meterWith({ clock, limiter, workspaceId: 'ws_a', handle: slow })
    const a2 = meterWith({ clock, limiter, workspaceId: 'ws_a', handle: slow })
    const b = meterWith({ clock, limiter, workspaceId: 'ws_b', handle: slow })
    for (let i = 0; i < 3; i++) {
      a1.meter.offer(`a1-${i}`)
      a2.meter.offer(`a2-${i}`)
      b.meter.offer(`b-${i}`)
    }
    // A's 400 ms: one frame of each link, the second into debt; B: its own two.
    expect(a1.handled.length + a2.handled.length).toBe(2)
    expect(b.handled).toHaveLength(2)
  })
})

describe('daemon work in flight (POD-8714)', () => {
  it('a link hands on no more frames while too many of its handlers have not settled', async () => {
    const pending: ReturnType<typeof deferred>[] = []
    const { handled, meter } = meterWith({
      handle: (frame, handled) => {
        handled.push(frame)
        const settle = deferred()
        pending.push(settle)
        return settle.promise
      },
    })
    for (let i = 0; i < DAEMON_IN_FLIGHT_MAX_FRAMES + 10; i++) meter.offer(`f${i}`)
    expect(handled).toHaveLength(DAEMON_IN_FLIGHT_MAX_FRAMES)
    expect(meter.inFlightFrames).toBe(DAEMON_IN_FLIGHT_MAX_FRAMES)
    expect(meter.heldFrames).toBe(10)
    // One settles: one more goes, in order.
    pending[0]?.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(handled).toHaveLength(DAEMON_IN_FLIGHT_MAX_FRAMES + 1)
    expect(handled.at(-1)).toBe(`f${DAEMON_IN_FLIGHT_MAX_FRAMES}`)
  })

  it("a workspace's bytes in flight wait for each other; another workspace's do not", async () => {
    const clock = manualClock()
    const ledger = new DaemonLinkLedger({
      processBytes: 1024 * MIB,
      workspaceInFlightBytes: 2 * MIB,
    })
    const limiter = new WorkspaceRateLimiter({
      rates: DEFAULT_WORKSPACE_RATES,
      now: clock.now,
    })
    const pending: ReturnType<typeof deferred>[] = []
    const stuck = (frame: string, handled: string[]) => {
      handled.push(frame)
      const settle = deferred()
      pending.push(settle)
      return settle.promise
    }
    const a1 = meterWith({ clock, limiter, ledger, workspaceId: 'ws_a', handle: stuck })
    const a2 = meterWith({ clock, limiter, ledger, workspaceId: 'ws_a', handle: stuck })
    const b = meterWith({ clock, limiter, ledger, workspaceId: 'ws_b', handle: stuck })
    a1.meter.offer('x'.repeat(MIB))
    a1.meter.offer('y'.repeat(MIB))
    a2.meter.offer('z'.repeat(MIB))
    b.meter.offer('b'.repeat(MIB))
    b.meter.offer('c'.repeat(MIB))
    expect(a1.handled).toHaveLength(2)
    expect(a2.handled).toHaveLength(0)
    expect(b.handled).toHaveLength(2)
    expect(ledger.workspaceTotals('ws_a')).toEqual({ held: MIB, inFlight: 2 * MIB })
    // One of A's settles: its other link is woken, by a timer in its own work context.
    pending[0]?.resolve()
    await Promise.resolve()
    await Promise.resolve()
    clock.advance(1)
    expect(a2.handled).toHaveLength(1)
  })
})

describe('closing a link over its budget (POD-8714)', () => {
  it('a link over its rate without a break for the close time is closed', () => {
    const { clock, meter, closed, handled } = meterWith({ rates: { daemonFrames: 1 } })
    let sent = 0
    // Two frames a second against one: it never catches up.
    for (let t = 0; t <= DAEMON_THROTTLED_CLOSE_MS + 10_000 && closed.length === 0; t += 500) {
      meter.offer(`f${sent++}`)
      clock.advance(500)
    }
    expect(closed).toEqual(['throttled'])
    expect(meter.heldFrames).toBe(0)
    const before = handled.length
    clock.advance(60_000)
    expect(handled).toHaveLength(before)
  })

  it('a link that catches up between bursts is not closed', () => {
    const { clock, meter, closed, handled } = meterWith({ rates: { daemonFrames: 10 } })
    for (let second = 0; second < 90; second++) {
      // Fifty at once every five seconds: within the burst of 40 and the refill.
      if (second % 5 === 0) for (let i = 0; i < 50; i++) meter.offer(`s${second}-${i}`)
      clock.advance(1_000)
    }
    expect(closed).toEqual([])
    expect(handled).toHaveLength(18 * 50)
  })
})

describe("the process's ledger (POD-8714)", () => {
  /** Links that hold everything they are sent: every rate at one frame a second. */
  function holdingLinks(ledger: DaemonLinkLedger, workspaces: string[]) {
    const clock = manualClock()
    const limiter = new WorkspaceRateLimiter({
      rates: { ...DEFAULT_WORKSPACE_RATES, daemonFrames: 1 },
      now: clock.now,
    })
    return workspaces.map((workspaceId) =>
      meterWith({ clock, limiter, ledger, workspaceId, maxHeldBytes: 1024 * MIB }),
    )
  }
  const fill = (link: ReturnType<typeof meterWith>, mib: number) => {
    // The first four frames are handled at once (the burst): fill past them.
    for (let i = 0; i < 4; i++) link.meter.offer('-')
    for (let i = 0; i < mib; i++) link.meter.offer('x'.repeat(MIB))
  }

  it('a workspace holding past its budget loses its largest link, and only that one', () => {
    const ledger = new DaemonLinkLedger({ processBytes: 1024 * MIB, workspaceHeldBytes: 8 * MIB })
    const [small, large, other] = holdingLinks(ledger, ['ws_a', 'ws_a', 'ws_b']) as [
      ReturnType<typeof meterWith>,
      ReturnType<typeof meterWith>,
      ReturnType<typeof meterWith>,
    ]
    fill(other, 6)
    fill(small, 2)
    fill(large, 7)
    expect(large.closed).toEqual(['workspace'])
    expect(small.closed).toEqual([])
    expect(other.closed).toEqual([])
    expect(ledger.workspaceTotals('ws_a').held).toBe(2 * MIB)
    expect(ledger.evicted.workspace).toBe(1)
  })

  it('the process holding past its budget closes the largest link of the largest workspace', () => {
    const ledger = new DaemonLinkLedger({
      processBytes: 2 * 12 * MIB,
      workspaceHeldBytes: 64 * MIB,
    })
    const [a1, a2, b, c] = holdingLinks(ledger, ['ws_a', 'ws_a', 'ws_b', 'ws_c']) as [
      ReturnType<typeof meterWith>,
      ReturnType<typeof meterWith>,
      ReturnType<typeof meterWith>,
      ReturnType<typeof meterWith>,
    ]
    fill(b, 3)
    fill(c, 1)
    fill(a1, 3)
    fill(a2, 4)
    // 11 MiB held; two more MiB from B, the newest sender, pass 12: A is the largest workspace
    // and a2 its largest link, so a2 is closed, not B.
    b.meter.offer('x'.repeat(MIB))
    b.meter.offer('x'.repeat(MIB))
    expect(a2.closed).toEqual(['process'])
    expect([a1.closed, b.closed, c.closed]).toEqual([[], [], []])
    expect(ledger.totals.held).toBe(9 * MIB)
  })

  it('a closed link leaves the ledger once its frames in flight settle', async () => {
    const ledger = new DaemonLinkLedger({ processBytes: 1024 * MIB })
    const settle = deferred()
    const link = meterWith({ ledger, handle: () => settle.promise })
    link.meter.offer('x'.repeat(MIB))
    link.meter.dispose()
    expect(ledger.totals).toEqual({ held: 0, inFlight: MIB, workspaces: 1 })
    settle.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(ledger.totals).toEqual({ held: 0, inFlight: 0, workspaces: 0 })
  })
})

describe('an honest link behind a slow store (POD-8714)', () => {
  const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve()
  }

  it('reaches a steady state and is never closed: waiting on work in flight is not a rate', async () => {
    const clock = manualClock()
    let storeMs = 1_000
    // Each frame's handler waits for the store: 64 in flight at 1 s each is 64 a second, and the
    // daemon sends 100 a second within every rate.
    const { meter, closed, handled } = meterWith({
      clock,
      handle: (frame, handled) =>
        new Promise<void>((resolve) => {
          clock.timers.setTimeout(() => {
            handled.push(frame)
            resolve()
          }, storeMs)
        }),
    })
    let sent = 0
    let maxHeld = 0
    for (let ms = 0; ms < 120_000; ms += 10) {
      meter.offer(`delta-${sent++}`)
      clock.advance(10)
      await flush()
      maxHeld = Math.max(maxHeld, meter.heldBytes)
    }
    // Two minutes behind the store: frames wait, none is dropped, the link stays.
    expect(closed).toEqual([])
    expect(meter.heldFrames).toBeGreaterThan(0)
    expect(maxHeld).toBeLessThan(1024 * 1024)
    // The store recovers: the link drains and holds nothing.
    storeMs = 5
    for (let ms = 0; ms < 60_000 && (meter.heldFrames > 0 || meter.inFlightFrames > 0); ms += 10) {
      clock.advance(10)
      await flush()
    }
    expect(meter.heldFrames).toBe(0)
    // Every frame handled once (those dispatched before the store recovered finish last).
    expect(new Set(handled).size).toBe(sent)
    expect(handled).toHaveLength(sent)
    expect(closed).toEqual([])
  })
})
