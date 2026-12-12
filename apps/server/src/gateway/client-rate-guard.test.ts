/**
 * ONE CLIENT SOCKET'S RATE LIMITS (POD-8459, client-rate-guard.ts): frames past the socket's burst
 * are dropped with one notice a second; 30 seconds over closes it with 4431; terminal input past
 * the workspace's rate is dropped the same way.
 */
import { asWorkspaceId } from '@podium/model'
import type { RateLimitedMessage } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { DEFAULT_WORKSPACE_RATES, WorkspaceRateLimiter } from '../workspace-rates'
import { ClientRateGuard, RATE_LIMITED_CLOSE_AFTER_MS } from './client-rate-guard'

const A = asWorkspaceId('ws_guard_a')

function guarded(rates = DEFAULT_WORKSPACE_RATES) {
  const clock = { now: 0 }
  const limiter = new WorkspaceRateLimiter({ rates, now: () => clock.now })
  const notices: RateLimitedMessage[] = []
  const closes: number[] = []
  const make = () =>
    new ClientRateGuard({
      workspaceId: A,
      limiter,
      notify: (notice) => notices.push(notice),
      close: () => closes.push(clock.now),
    })
  return { clock, limiter, notices, closes, guard: make(), another: make }
}

describe('client frames over the rate (default 50 a second, burst 200)', () => {
  it('pass up to the burst, then are dropped with one notice a second', () => {
    const { clock, guard, notices, limiter } = guarded()
    let passed = 0
    for (let i = 0; i < 260; i++) if (guard.frame()) passed++
    expect(passed).toBe(200)
    expect(limiter.refused.clientFrames).toBe(60)
    expect(notices).toEqual([{ type: 'rateLimited', limit: 'clientFrames', retryAfterMs: 20 }])
    // Half a second on: 25 more pass, the rest are dropped, and no second notice yet.
    clock.now = 500
    passed = 0
    for (let i = 0; i < 40; i++) if (guard.frame()) passed++
    expect(passed).toBe(25)
    expect(notices).toHaveLength(1)
    clock.now = 1_000
    for (let i = 0; i < 40; i++) guard.frame()
    expect(notices).toHaveLength(2)
  })

  it('close the socket with 4431 once they are over for 30 seconds on end', () => {
    const { clock, guard, closes } = guarded()
    // 100 a second, twice the rate: over from the fourth second on, every second.
    for (let ms = 0; ms <= 40_000; ms += 10) {
      clock.now = ms
      guard.frame()
      if (closes.length > 0) break
    }
    expect(closes).toHaveLength(1)
    // The burst lasts 4 s at this pace; the close comes 30 s after the first drop.
    expect(closes[0]).toBeGreaterThanOrEqual(RATE_LIMITED_CLOSE_AFTER_MS)
    expect(closes[0]).toBeLessThan(RATE_LIMITED_CLOSE_AFTER_MS + 5_000)
    // Closed: nothing more passes, and it is not closed again.
    clock.now += 60_000
    expect(guard.frame()).toBe(false)
    expect(closes).toHaveLength(1)
  })

  it('never close a socket whose drops stop for a second', () => {
    const { clock, guard, closes } = guarded()
    // Bursts of 250 every 5 seconds: over at each burst's end, quiet between.
    for (let second = 0; second < 120; second += 5) {
      clock.now = second * 1_000
      for (let i = 0; i < 250; i++) guard.frame()
    }
    expect(closes).toEqual([])
  })

  it('are counted per socket: another socket of the workspace still passes', () => {
    const { guard, another } = guarded()
    for (let i = 0; i < 300; i++) guard.frame()
    expect(another().frame()).toBe(true)
  })
})

describe('terminal input over the rate (default 64 KiB a second per workspace)', () => {
  it('is dropped with a notice, for every socket of the workspace', () => {
    const { clock, guard, another, notices } = guarded()
    const second = another()
    // The burst is 4 seconds: 256 KiB.
    expect(guard.input(200 * 1024)).toBe(true)
    expect(second.input(56 * 1024)).toBe(true)
    expect(guard.input(1)).toBe(false)
    expect(second.input(1)).toBe(false)
    expect(notices).toEqual([
      { type: 'rateLimited', limit: 'terminalInput', retryAfterMs: 1_000 },
      { type: 'rateLimited', limit: 'terminalInput', retryAfterMs: 1_000 },
    ])
    clock.now = 1_000
    expect(guard.input(64 * 1024)).toBe(true)
  })
})
