/**
 * ONE DAEMON LINK'S FRAME RATE (POD-8459, daemon-frame-meter.ts): frames past the link's burst are
 * held in order and handled as the bucket refills, never dropped; a link holding too much is
 * closed. The end-to-end proof that no report is lost is in noisy-neighbour.core-process.bun.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_WORKSPACE_RATES, WorkspaceRateLimiter } from '../workspace-rates'
import { DaemonFrameMeter } from './daemon-frame-meter'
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
  return { timers, advance, now: () => now, pending }
}

function metered(daemonFrames: number, maxHeldBytes?: number) {
  const clock = manualClock()
  const limiter = new WorkspaceRateLimiter({
    rates: { ...DEFAULT_WORKSPACE_RATES, daemonFrames },
    now: clock.now,
  })
  const handled: string[] = []
  let overflowed = 0
  const meter = new DaemonFrameMeter({
    limiter,
    timers: clock.timers,
    handle: (frame) => handled.push(String(frame)),
    overflow: () => {
      overflowed++
    },
    ...(maxHeldBytes === undefined ? {} : { maxHeldBytes }),
  })
  return { clock, limiter, handled, meter, overflowed: () => overflowed }
}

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
