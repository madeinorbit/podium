import { asMachineId, type UpdateChannel } from '@podium/model'
import type { UpdateTarget } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { updatesWithTargets } from '../../test-support/updates-service'
import type { UpdateRecoverySnapshot } from './recovery-store'
import {
  initialRefreshDelayMs,
  REFRESH_FAILURE_INTERVALS_MS,
  REFRESH_INITIAL_JITTER_MS,
  REFRESH_INITIAL_MIN_MS,
  REFRESH_INTERVAL_MS,
  REFRESH_RETRY_INTERVAL_MS,
  refreshTargetsOnBoot,
  startTargetRefresh,
  type TargetRefreshResult,
} from './target-refresh'
import type { WaveMachine } from './wave'

/**
 * The schedule is DRIVEN, not waited on: the test holds the armed callback and
 * fires it. A `setTimeout` before an assertion is a bug in this lane, and a
 * 24-hour cadence is not something a clock can be asked to reach.
 */
function fakeSchedule() {
  let now = 0
  const armed: { run: () => void; ms: number; canceled: boolean }[] = []
  const schedule = (run: () => void, ms: number): (() => void) => {
    const entry = { run, ms, canceled: false }
    armed.push(entry)
    return () => {
      entry.canceled = true
    }
  }
  return {
    now: () => now,
    schedule,
    armed,
    /** Fire the most recently armed callback and settle its async work. */
    fire: async (): Promise<void> => {
      const entry = armed.at(-1)
      if (!entry) throw new Error('nothing armed')
      if (entry.canceled) throw new Error('the armed callback was canceled')
      const before = armed.length
      now += entry.ms
      entry.run()
      // Yield through a MACROTASK, not `await Promise.resolve()`. The armed
      // callback is `() => { void tick() }` -- production cannot hand a timer a
      // promise to await -- so the only way to observe the re-arm is to let the
      // chain run. A microtask yield advances the chain by exactly one link, so
      // a fixed count of them is really an assertion about how many awaits `tick`
      // contains, and it broke the moment `operationActive` became genuinely
      // async. Draining to empty each round makes the number of links irrelevant.
      for (let turn = 0; turn < 50 && armed.length === before; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve))
      }
      if (armed.length === before) throw new Error('the scheduled callback did not settle')
    },
  }
}

describe('startTargetRefresh', () => {
  const build = (
    opts: {
      refresh?: (channel: UpdateChannel) => Promise<TargetRefreshResult>
      operationActive?: (channel: UpdateChannel) => Promise<boolean>
    } = {},
  ) => {
    const clock = fakeSchedule()
    const refreshed: UpdateChannel[] = []
    const handle = startTargetRefresh({
      refresh: async (channel) => {
        refreshed.push(channel)
        return opts.refresh?.(channel)
      },
      operationActive: opts.operationActive ?? (async () => false),
      schedule: clock.schedule,
      now: clock.now,
      initialDelayMs: 120_000,
    })
    return { ...clock, refreshed, handle }
  }

  it('arms the first tick a few minutes after boot rather than refreshing immediately', () => {
    const { armed, refreshed } = build()
    expect(refreshed).toEqual([])
    expect(armed).toHaveLength(1)
    expect(armed[0]?.ms).toBe(120_000)
  })

  it('refreshes EVERY channel on a tick and re-arms for a day later', async () => {
    const { fire, armed, refreshed } = build()

    await fire()

    // `dev` is in this list now (spec §1): it is a pulled feed like the other
    // two, so excluding it would leave the one channel exercised many times a
    // day as the one channel whose refresh path nothing ran.
    expect(refreshed).toEqual(['dev', 'edge', 'stable'])
    expect(armed).toHaveLength(2)
    expect(armed[1]?.ms).toBe(REFRESH_INTERVAL_MS)
  })

  it('keeps refreshing day after day', async () => {
    const { fire, refreshed } = build()

    await fire()
    await fire()
    await fire()

    expect(refreshed).toEqual([
      'dev',
      'edge',
      'stable',
      'dev',
      'edge',
      'stable',
      'dev',
      'edge',
      'stable',
    ])
  })

  /** Never yank a target out from under a machine that is mid-grant on it. */
  it('skips a channel with a wave in flight and still refreshes the other', async () => {
    const { fire, refreshed } = build({ operationActive: async (channel) => channel === 'dev' })

    await fire()

    // The dev channel obeys the same skip rule as the other two, which is what
    // keeps a mid-operation publish from being spliced into a running wave:
    // it is queued as `nextTarget` and picked up on the retry cadence instead.
    expect(refreshed).toEqual(['edge', 'stable'])
  })

  it('re-arms after a skipped tick, so a wave does not end the schedule', async () => {
    const { fire, armed } = build({ operationActive: async () => true })

    await fire()

    expect(armed).toHaveLength(2)
    expect(armed[1]?.ms).toBe(REFRESH_RETRY_INTERVAL_MS)
  })

  it('retries soon when a publication is temporarily incomplete', async () => {
    let incomplete = true
    const { fire, armed } = build({
      refresh: async (channel) => (channel === 'edge' && incomplete ? 'incomplete' : true),
    })

    await fire()
    expect(armed.at(-1)?.ms).toBe(REFRESH_RETRY_INTERVAL_MS)

    incomplete = false
    await fire()
    // Other healthy channels retain their earlier daily deadline.
    expect(armed.at(-1)?.ms).toBe(REFRESH_INTERVAL_MS - REFRESH_RETRY_INTERVAL_MS)
  })

  /**
   * A rejected refresh must not leave the loop unarmed: a schedule that dies on
   * one bad day is the exact failure this module was written to remove.
   */
  it('survives a refresh that rejects and still re-arms', async () => {
    const { fire, armed, refreshed } = build({
      refresh: async (channel) => {
        if (channel === 'edge') throw new Error('feed exploded')
      },
    })

    await fire()

    expect(refreshed).toEqual(['dev', 'edge', 'stable'])
    expect(armed).toHaveLength(2)
    expect(armed[1]?.ms).toBe(REFRESH_RETRY_INTERVAL_MS)
  })

  it('backs off a failing feed at 2 min, 10 min, then at most once per hour', async () => {
    const { fire, armed, refreshed } = build({ refresh: async (channel) => channel !== 'edge' })
    for (const delay of [...REFRESH_FAILURE_INTERVALS_MS, 60 * 60_000, 60 * 60_000]) {
      await fire()
      expect(armed.at(-1)?.ms).toBe(delay)
    }
    expect(refreshed.filter((channel) => channel === 'stable')).toHaveLength(1)
    expect(refreshed.filter((channel) => channel === 'dev')).toHaveLength(1)
    expect(refreshed.filter((channel) => channel === 'edge')).toHaveLength(5)
  })

  it('resets the back-off after the feed answers and waits a day', async () => {
    const clock = fakeSchedule()
    let result: TargetRefreshResult = false
    startTargetRefresh({
      channels: ['edge'],
      refresh: async () => result,
      operationActive: async () => false,
      schedule: clock.schedule,
      now: clock.now,
      initialDelayMs: 0,
    })
    await clock.fire()
    await clock.fire()
    expect(clock.armed.at(-1)?.ms).toBe(10 * 60_000)
    result = true
    await clock.fire()
    expect(clock.armed.at(-1)?.ms).toBe(REFRESH_INTERVAL_MS)
    result = false
    await clock.fire()
    expect(clock.armed.at(-1)?.ms).toBe(REFRESH_RETRY_INTERVAL_MS)
  })

  it('seeds the schedule from boot, avoiding another healthy check after two minutes', async () => {
    const clock = fakeSchedule()
    const refresh = vi.fn(async () => true)
    const initialResults = await refreshTargetsOnBoot({ refresh, channels: ['edge', 'stable'] })
    startTargetRefresh({
      refresh,
      channels: ['edge', 'stable'],
      initialResults,
      operationActive: async () => false,
      schedule: clock.schedule,
      now: clock.now,
    })
    expect(clock.armed.at(-1)?.ms).toBe(REFRESH_INTERVAL_MS)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('counts a failed boot check as the first back-off attempt', async () => {
    const clock = fakeSchedule()
    startTargetRefresh({
      refresh: async () => false,
      channels: ['edge'],
      initialResults: { edge: false },
      operationActive: async () => false,
      schedule: clock.schedule,
      now: clock.now,
      random: () => 0,
    })
    expect(clock.armed.at(-1)?.ms).toBe(2 * 60_000)
    await clock.fire()
    expect(clock.armed.at(-1)?.ms).toBe(10 * 60_000)
  })

  it('disables boot and scheduled reads only when explicitly configured', async () => {
    const clock = fakeSchedule()
    const refresh = vi.fn(async () => true)
    expect(await refreshTargetsOnBoot({ refresh, enabled: false })).toEqual({})
    startTargetRefresh({
      refresh,
      enabled: false,
      operationActive: async () => false,
      schedule: clock.schedule,
    })
    expect(clock.armed).toHaveLength(0)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('stop() cancels the armed tick and arms nothing further', async () => {
    const { fire, armed, handle, refreshed } = build()
    await fire()
    handle.stop()

    expect(armed.at(-1)?.canceled).toBe(true)
    expect(refreshed).toEqual(['dev', 'edge', 'stable'])
  })

  it('stop() is idempotent', () => {
    const { handle } = build()
    handle.stop()
    expect(() => handle.stop()).not.toThrow()
  })

  it('jitters the first delay across the stated window so restarted fleets do not synchronise', () => {
    expect(initialRefreshDelayMs(() => 0)).toBe(REFRESH_INITIAL_MIN_MS)
    expect(initialRefreshDelayMs(() => 0.5)).toBe(
      REFRESH_INITIAL_MIN_MS + REFRESH_INITIAL_JITTER_MS / 2,
    )
    // `Math.random()` is exclusive of 1, so the delay stays inside the window.
    expect(initialRefreshDelayMs(() => 0.999_999)).toBeLessThan(
      REFRESH_INITIAL_MIN_MS + REFRESH_INITIAL_JITTER_MS,
    )
  })

  it('uses the jittered delay when none is stated', () => {
    const clock = fakeSchedule()
    startTargetRefresh({
      refresh: vi.fn(async () => {}),
      operationActive: async () => false,
      schedule: clock.schedule,
      now: clock.now,
      random: () => 0,
    })
    expect(clock.armed[0]?.ms).toBe(REFRESH_INITIAL_MIN_MS)
  })
})

describe('scheduled refresh after supervised completion', () => {
  it.each([
    'unconfirmed',
    'unprojected',
    'completed',
    'publication-replaced',
    'approval-replaced',
  ] as const)('classifies %s execution before and after restart without losing replay proof', async (phase) => {
    const target: UpdateTarget = {
      version: '0.4.2',
      critical: false,
      artifacts: { headless: { delivery: 'feed', platforms: {} } },
    }
    const fleet: WaveMachine[] = [
      {
        id: 'a',
        version: '0.4.1',
        state: 'current',
        online: true,
        busy: false,
        channel: 'dev',
        presenceSource: 'supervisor',
        deliveryCaps: ['update.delivery.feed'],
      },
    ]
    let saved: UpdateRecoverySnapshot | undefined
    const recovery = {
      read: () => saved && structuredClone(saved),
      write: (snapshot: () => UpdateRecoverySnapshot) => {
        saved = structuredClone(snapshot())
      },
    }
    let approved = target
    const resolve = vi.fn(async () => target)
    const send = vi.fn()
    const construct = () =>
      updatesWithTargets({
        machines: async () => fleet,
        recovery,
        approvedTarget: async () => approved,
        resolveTarget: resolve,
        send,
        now: () => 1000,
        nextGrantId: () => 'g1',
        concurrency: 1,
        fleetChannel: () => 'dev',
      })
    let service = construct()
    await service.targets.setTarget('dev', target)
    await service.authorize()
    expect(send).toHaveBeenCalledTimes(1)
    fleet[0]!.version = target.version
    const report = {
      type: 'updateStatus' as const,
      state: 'current' as const,
      version: target.version,
      targetVersion: target.version,
      grantId: 'g1',
      phaseDetail: 'current',
    }
    if (phase !== 'unconfirmed') await service.onStatus(asMachineId('a'), report)
    if (phase !== 'unconfirmed' && phase !== 'unprojected') {
      await service.fleet()
      service.withdrawAuthorization()
      await service.releaseInFlightGrants()
      expect(recovery.read()?.grants).toHaveLength(1)
    }
    if (phase === 'publication-replaced')
      await service.targets.setTarget('dev', { ...target, critical: true })
    if (phase === 'approval-replaced') approved = { ...target, critical: true }

    for (const reboot of [false, true]) {
      if (reboot) service = construct()
      expect(await service.operationActive('dev')).toBe(phase !== 'completed')
      if (phase === 'completed') {
        await service.onStatus(asMachineId('a'), report)
        expect(await service.operationActive('dev')).toBe(false)
        expect(recovery.read()?.grants[0]?.[1].grantId).toBe('g1')
      }
      resolve.mockClear()
      const clock = fakeSchedule()
      const handle = startTargetRefresh({
        channels: ['dev'],
        schedule: clock.schedule,
        now: clock.now,
        operationActive: async (channel) => await service.operationActive(channel),
        refresh: (channel) => service.targets.refreshTarget(channel),
      })
      try {
        await clock.fire()
        expect(resolve).toHaveBeenCalledTimes(phase === 'completed' ? 1 : 0)
        expect(clock.armed.at(-1)?.ms).toBe(
          phase === 'completed' ? REFRESH_INTERVAL_MS : REFRESH_RETRY_INTERVAL_MS,
        )
        expect(send).toHaveBeenCalledTimes(1)
      } finally {
        handle.stop()
      }
    }
  })
})
