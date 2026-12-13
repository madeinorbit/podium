/**
 * THE TRAFFIC RATES (POD-8459, workspace-rates.ts): the settings, the token bucket, and the
 * process's per-workspace limiter. The behaviour over each limit at its site is tested beside the
 * site (client-rate-guard, daemon-frame-meter, terminal, machine queries, machine commands).
 */
import { asWorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  bucketOf,
  DEFAULT_WORKSPACE_RATES,
  RATE_BURST_SECONDS,
  resolveWorkspaceRates,
  TokenBucket,
  WORKSPACE_RATE_SETTINGS,
  WorkspaceRateLimiter,
} from './workspace-rates'

const A = asWorkspaceId('ws_rates_a')
const B = asWorkspaceId('ws_rates_b')

describe('the settings', () => {
  it('default to the decided rates', () => {
    expect(resolveWorkspaceRates({})).toEqual({
      clientFrames: 50,
      daemonFrames: 500,
      daemonBytes: 8 * 1024 * 1024,
      daemonWorkspaceBytes: 16 * 1024 * 1024,
      daemonHandlingMs: 250,
      daemonWorkspaceHandlingMs: 400,
      terminalInputBytes: 64 * 1024,
      terminalOutputBytes: 4 * 1024 * 1024,
      machineQueries: 20,
      machineCommands: 10,
    })
    expect(resolveWorkspaceRates({})).toEqual(DEFAULT_WORKSPACE_RATES)
  })

  it('are read from their PODIUM_WORKSPACE_* setting, and a start option overrides one', () => {
    expect(WORKSPACE_RATE_SETTINGS).toEqual({
      clientFrames: 'PODIUM_WORKSPACE_CLIENT_FRAMES_PER_SECOND',
      daemonFrames: 'PODIUM_WORKSPACE_DAEMON_FRAMES_PER_SECOND',
      daemonBytes: 'PODIUM_WORKSPACE_DAEMON_BYTES_PER_SECOND',
      daemonWorkspaceBytes: 'PODIUM_WORKSPACE_DAEMON_WORKSPACE_BYTES_PER_SECOND',
      daemonHandlingMs: 'PODIUM_WORKSPACE_DAEMON_HANDLING_MS_PER_SECOND',
      daemonWorkspaceHandlingMs: 'PODIUM_WORKSPACE_DAEMON_WORKSPACE_HANDLING_MS_PER_SECOND',
      terminalInputBytes: 'PODIUM_WORKSPACE_TERMINAL_INPUT_BYTES_PER_SECOND',
      terminalOutputBytes: 'PODIUM_WORKSPACE_TERMINAL_OUTPUT_BYTES_PER_SECOND',
      machineQueries: 'PODIUM_WORKSPACE_MACHINE_QUERIES_PER_SECOND',
      machineCommands: 'PODIUM_WORKSPACE_MACHINE_COMMANDS_PER_SECOND',
    })
    const env = Object.fromEntries(
      Object.values(WORKSPACE_RATE_SETTINGS).map((name, i) => [name, ` ${i + 1} `]),
    )
    expect(resolveWorkspaceRates(env, { machineCommands: 99 })).toEqual({
      clientFrames: 1,
      daemonFrames: 2,
      daemonBytes: 3,
      daemonWorkspaceBytes: 4,
      daemonHandlingMs: 5,
      daemonWorkspaceHandlingMs: 6,
      terminalInputBytes: 7,
      terminalOutputBytes: 8,
      machineQueries: 9,
      machineCommands: 99,
    })
    expect(resolveWorkspaceRates({ PODIUM_WORKSPACE_CLIENT_FRAMES_PER_SECOND: '' })).toEqual(
      DEFAULT_WORKSPACE_RATES,
    )
  })

  it('fail the start on a malformed value, naming the setting', () => {
    for (const bad of ['0', '-1', '1.5', 'many'])
      expect(() =>
        resolveWorkspaceRates({ PODIUM_WORKSPACE_MACHINE_QUERIES_PER_SECOND: bad }),
      ).toThrow(/PODIUM_WORKSPACE_MACHINE_QUERIES_PER_SECOND must be a positive whole number/)
  })
})

describe('a token bucket', () => {
  it('lets its burst through at once, then its rate, refilled from the clock', () => {
    const bucket = bucketOf(10, 0)
    expect(bucket.burst).toBe(10 * RATE_BURST_SECONDS)
    for (let i = 0; i < 40; i++) expect(bucket.take(0)).toBe(true)
    expect(bucket.take(0)).toBe(false)
    expect(bucket.waitMs(0)).toBe(100)
    expect(bucket.take(99)).toBe(false)
    expect(bucket.take(100)).toBe(true)
    // A second refills ten, never past the burst.
    expect(bucket.full(60_000)).toBe(true)
  })

  it('lets a take larger than its burst through when full, and owes the rest', () => {
    const bucket = new TokenBucket(100, 200, 0)
    expect(bucket.take(0, 500)).toBe(true)
    // In debt by 300: 5 seconds until 200 are back.
    expect(bucket.take(1_000, 1)).toBe(false)
    expect(bucket.waitMs(1_000, 200)).toBe(4_000)
    expect(bucket.take(5_000, 200)).toBe(true)
  })

  it('is charged a cost known only after it was paid, into debt, and waits out the debt', () => {
    // 250 ms of handling a second, a burst of 1000.
    const bucket = new TokenBucket(250, 1_000, 0)
    expect(bucket.waitMs(0, 0)).toBe(0)
    bucket.charge(0, 1_500)
    // 500 in debt: two seconds until it is out.
    expect(bucket.waitMs(0, 0)).toBe(2_000)
    expect(bucket.waitMs(1_999, 0)).toBe(1)
    expect(bucket.waitMs(2_000, 0)).toBe(0)
  })
})

describe("the process's limiter", () => {
  const rates = { ...DEFAULT_WORKSPACE_RATES, machineQueries: 2 }

  it("keeps each workspace's rate apart, and counts what it refused", () => {
    let now = 0
    const limiter = new WorkspaceRateLimiter({ rates, now: () => now })
    for (let i = 0; i < 8; i++) expect(limiter.admit(A, 'machineQueries')).toBe(true)
    expect(limiter.admit(A, 'machineQueries')).toBe(false)
    // B is untouched by A's flood.
    expect(limiter.admit(B, 'machineQueries')).toBe(true)
    expect(limiter.refused.machineQueries).toBe(1)
    now += 500
    expect(limiter.admit(A, 'machineQueries')).toBe(true)
    expect(limiter.admit(A, 'machineQueries')).toBe(false)
  })

  it("never limits a workspace held permanently (a self-hosted server's one)", () => {
    const limiter = new WorkspaceRateLimiter({ rates, exempt: (id) => id === A, now: () => 0 })
    for (let i = 0; i < 1_000; i++) {
      expect(limiter.admit(A, 'machineQueries')).toBe(true)
      expect(limiter.admit(A, 'terminalOutputBytes', 1 << 20)).toBe(true)
    }
    expect(limiter.refused.machineQueries).toBe(0)
  })

  it('gives each socket a bucket of its own at the socket rates', () => {
    const limiter = new WorkspaceRateLimiter({ rates, now: () => 0 })
    expect(limiter.socketBucket('clientFrames').burst).toBe(50 * RATE_BURST_SECONDS)
    expect(limiter.socketBucket('daemonFrames').burst).toBe(500 * RATE_BURST_SECONDS)
  })
})
