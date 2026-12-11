/**
 * Emitter tests.
 *
 * The behaviors under test are the promises, not the plumbing: nothing is
 * collected while a tier is off, consent is re-read at flush (so `podium telemetry
 * off` lands without a restart), and every failure mode is silent.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PodiumConfig } from '@podium/runtime/config'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOOT_FLUSH_DELAY_MS, FLUSH_INTERVAL_MS, TelemetryEmitter } from './emitter'
import { readLastSent, readQueue, readWindow } from './queue'
import { UsageReport } from './schema'

const INSTALL_ID = '3f9c1a2e-0000-4000-8000-000000000000'
const INSTALL = '/opt/podium'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'podium-telemetry-emitter-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A harness whose config is a mutable object — the point being that the
 *  emitter re-reads it, so a test can flip consent mid-run like a user would. */
function harness(initial: PodiumConfig = {}, labs?: () => readonly string[]) {
  let config: PodiumConfig = initial
  const posted: unknown[] = []
  let response: Response = new Response('', { status: 200 })
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)))
    return response
  })
  const emitter = new TelemetryEmitter({
    stateDir: dir,
    installRoot: INSTALL,
    version: '1.4.2',
    gauges: () => ({ machines: 3 }),
    env: {},
    loadConfig: () => config,
    now: () => 1_700_000_000_000,
    random: () => 0,
    fetch: fetchMock as unknown as typeof globalThis.fetch,
    platform: 'linux',
    arch: 'x64',
    ...(labs ? { labs } : {}),
  })
  return {
    emitter,
    posted,
    fetchMock,
    setConfig: (next: PodiumConfig) => {
      config = next
    },
    setResponse: (r: Response) => {
      response = r
    },
  }
}

const onUsage: PodiumConfig = {
  telemetry: { usage: 'on', installId: INSTALL_ID, since: 1_700_000_000_000 - 3 * 86_400_000 },
}
const onBoth: PodiumConfig = {
  telemetry: {
    usage: 'on',
    crash: 'on',
    installId: INSTALL_ID,
    since: 1_700_000_000_000 - 3 * 86_400_000,
  },
}

describe('no collection while a tier is off (D4)', () => {
  it('absent usage counts as ON (POD-5922): reported once an install id exists', async () => {
    const h = harness({ telemetry: { installId: INSTALL_ID, since: 1_700_000_000_000 } })
    await h.emitter.recordSession('codex')
    // A crash with a Podium frame — it WOULD be reported if the tier were on.
    const err = new TypeError('x')
    err.stack = ['TypeError: x', `    at run (${INSTALL}/apps/server/src/router.ts:9:1)`].join('\n')
    await h.emitter.recordCrash(err)
    await h.emitter.flush()
    // Absent crash is still OFF: only the usage report went out.
    expect(h.posted).toEqual([
      expect.objectContaining({ installId: INSTALL_ID, sessions: { codex: 1 } }),
    ])
  })

  it('sends NOTHING while there is no install id, even with usage on by default', async () => {
    const h = harness({})
    await h.emitter.recordSession('claude-code')
    await h.emitter.recordSession('codex')
    await h.emitter.markFeature('issues')
    await h.emitter.flush()
    expect(h.posted).toEqual([])
    expect(readQueue(dir)).toEqual([])
  })

  it('counts nothing while usage is explicitly off', async () => {
    const h = harness({ telemetry: { usage: 'off', crash: 'off' } })
    await h.emitter.recordSession('claude-code')
    await h.emitter.flush()
    expect(h.posted).toEqual([])
  })

  it('counts nothing under DO_NOT_TRACK even with consent stored', async () => {
    const config: PodiumConfig = onBoth
    const posted: unknown[] = []
    const emitter = new TelemetryEmitter({
      stateDir: dir,
      installRoot: INSTALL,
      version: '1.4.2',
      gauges: () => ({ machines: 1 }),
      env: { DO_NOT_TRACK: '1' },
      loadConfig: () => config,
      fetch: (async (_u: unknown, init?: RequestInit) => {
        posted.push(init?.body)
        return new Response('', { status: 200 })
      }) as unknown as typeof globalThis.fetch,
    })
    await emitter.recordSession('claude-code')
    await emitter.recordCrash(new TypeError('x'))
    await emitter.flush()
    expect(posted).toEqual([])
    expect(readQueue(dir)).toEqual([])
    void config
  })

  it('there is no backlog to send when a user turns usage back on — the window starts empty', async () => {
    // The explicit rejection of Go's local-collect default: turning telemetry on
    // must not ship what happened while it was off.
    const h = harness({ telemetry: { usage: 'off' } })
    await h.emitter.recordSession('claude-code')
    await h.emitter.recordSession('codex')
    h.setConfig(onUsage)
    await h.emitter.flush()
    expect(h.posted).toEqual([expect.objectContaining({ sessions: {}, features: {} })])
  })
})

describe('usage report', () => {
  it('sends the design-doc shape once a day', async () => {
    const h = harness(onUsage)
    await h.emitter.recordSession('claude-code')
    await h.emitter.recordSession('claude-code')
    await h.emitter.recordSession('codex')
    await h.emitter.markFeature('issues')
    await h.emitter.flush()
    expect(h.posted).toEqual([
      {
        schema: 1,
        installId: INSTALL_ID,
        version: '1.4.2',
        os: 'linux',
        arch: 'x64',
        installAge: '1-7d',
        machines: '2-5',
        sessions: { 'claude-code': 2, codex: 1 },
        features: { issues: true },
      },
    ])
  })

  it('resets the counters after a flush (a window is a window)', async () => {
    const h = harness(onUsage)
    await h.emitter.recordSession('claude-code')
    await h.emitter.flush()
    await h.emitter.flush()
    expect(h.posted).toHaveLength(2)
    expect(h.posted[1]).toMatchObject({ sessions: {}, features: {} })
  })

  it('records what was actually sent, for `podium telemetry show`', async () => {
    const h = harness(onUsage)
    await h.emitter.recordSession('codex')
    await h.emitter.flush()
    expect(readLastSent(dir)?.report).toMatchObject({ sessions: { codex: 1 } })
  })

  it('cannot build a report without an installId', async () => {
    const h = harness({ telemetry: { usage: 'on' } })
    expect(await h.emitter.buildUsageReport()).toBeUndefined()
  })

  it('survives a gauge that throws', async () => {
    const config: PodiumConfig = onUsage
    const emitter = new TelemetryEmitter({
      stateDir: dir,
      installRoot: INSTALL,
      version: '1.4.2',
      gauges: () => {
        throw new Error('registry is gone')
      },
      env: {},
      loadConfig: () => config,
      fetch: (async () => new Response('', { status: 200 })) as unknown as typeof globalThis.fetch,
    })
    await expect(emitter.flush()).resolves.toBeUndefined()
    void config
  })
})

describe('the window survives restarts ("one report a DAY", not per uptime)', () => {
  /** A fresh emitter over the SAME state dir = a server restart. */
  const restart = (config: PodiumConfig, now: number, posted: unknown[]) =>
    new TelemetryEmitter({
      stateDir: dir,
      installRoot: INSTALL,
      version: '1.4.2',
      gauges: () => ({ machines: 1 }),
      env: {},
      loadConfig: () => config,
      now: () => now,
      random: () => 0,
      fetch: (async (_u: unknown, init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body)))
        return new Response('', { status: 200 })
      }) as unknown as typeof globalThis.fetch,
      platform: 'linux',
      arch: 'x64',
    })

  it('counters accumulate ACROSS restarts instead of being lost', async () => {
    const posted: unknown[] = []
    await restart(onUsage, 1_000, posted).recordSession('claude-code')
    await restart(onUsage, 2_000, posted).recordSession('codex')
    await restart(onUsage, 3_000, posted).recordSession('claude-code')
    expect(await restart(onUsage, 4_000, posted).buildUsageReport()).toMatchObject({
      sessions: { 'claude-code': 2, codex: 1 },
    })
  })

  it('a restart does NOT restart the day — the flush stays due when it was due', async () => {
    const posted: unknown[] = []
    const first = restart(onUsage, 1_000, posted)
    await first.recordSession('claude-code')
    // A server that reboots more often than once a day would never flush if
    // each boot armed a fresh 24h timer. The due time is persisted, so it does.
    const dueAt = readWindow(dir)?.nextFlushAt
    expect(dueAt).toBe(1_000 + FLUSH_INTERVAL_MS)
    await restart(onUsage, 5_000, posted).recordSession('codex')
    expect(readWindow(dir)?.nextFlushAt).toBe(dueAt)
  })

  it('the window is cleared after a flush, and the next day is armed', async () => {
    const posted: unknown[] = []
    const e = restart(onUsage, 1_000, posted)
    await e.recordSession('claude-code')
    await e.flush()
    expect(readWindow(dir)).toMatchObject({
      sessions: {},
      features: [],
      nextFlushAt: 1_000 + FLUSH_INTERVAL_MS,
    })
  })

  it('leaves no window behind when usage is off at flush time', async () => {
    const posted: unknown[] = []
    const e = restart(onUsage, 1_000, posted)
    await e.recordSession('claude-code')
    const off = restart({ telemetry: { usage: 'off', installId: INSTALL_ID } }, 2_000, posted)
    await off.flush()
    // Counters gathered while it was on do not linger after it is off.
    expect(readWindow(dir)).toBeUndefined()
  })

  it('the FIRST window reports on the boot delay, not a day later', async () => {
    vi.useFakeTimers()
    try {
      const posted: unknown[] = []
      const e = restart(onUsage, 1_000, posted)
      await e.start()
      await vi.advanceTimersByTimeAsync(BOOT_FLUSH_DELAY_MS)
      e.stop()
      expect(posted).toHaveLength(1)
      expect(posted[0]).toMatchObject({ installId: INSTALL_ID })
      // The flush armed the daily clock, so the next boot honours it.
      expect(readWindow(dir)?.nextFlushAt).toBe(1_000 + FLUSH_INTERVAL_MS)
      const again = restart(onUsage, 2_000, posted)
      await again.start()
      await vi.advanceTimersByTimeAsync(BOOT_FLUSH_DELAY_MS)
      again.stop()
      expect(posted).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('no early flush without an install id — the first window is kept for a boot that has one', async () => {
    vi.useFakeTimers()
    try {
      const posted: unknown[] = []
      const e = restart({ telemetry: { usage: 'on' } }, 1_000, posted)
      await e.start()
      await vi.advanceTimersByTimeAsync(BOOT_FLUSH_DELAY_MS)
      e.stop()
      expect(posted).toHaveLength(0)
      // Still no window: the next boot, with an id, gets the early report.
      expect(readWindow(dir)).toBeUndefined()
      const withId = restart(onUsage, 2_000, posted)
      await withId.start()
      await vi.advanceTimersByTimeAsync(BOOT_FLUSH_DELAY_MS)
      withId.stop()
      expect(posted).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('no early report when usage is off', async () => {
    vi.useFakeTimers()
    try {
      const posted: unknown[] = []
      const e = restart({ telemetry: { usage: 'off', installId: INSTALL_ID } }, 1_000, posted)
      await e.start()
      await vi.advanceTimersByTimeAsync(BOOT_FLUSH_DELAY_MS)
      e.stop()
      expect(posted).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a corrupt window file rather than crashing a boot', async () => {
    mkdirSync(join(dir, 'telemetry'), { recursive: true })
    writeFileSync(join(dir, 'telemetry', 'window.json'), '{"nextFlushAt": "tomorrow"}')
    const posted: unknown[] = []
    const e = restart(onUsage, 1_000, posted)
    await expect(e.recordSession('codex')).resolves.toBeUndefined()
    expect(readWindow(dir)?.sessions).toEqual({ codex: 1 })
  })
})

describe('consent read fresh at flush (D9)', () => {
  it('turning usage off mid-run means the next flush sends nothing', async () => {
    const h = harness(onUsage)
    await h.emitter.recordSession('claude-code')
    // `podium telemetry off` while the server runs — no restart.
    h.setConfig({ telemetry: { usage: 'off', installId: INSTALL_ID } })
    await h.emitter.flush()
    expect(h.posted).toEqual([])
  })

  it('DROPS a report already queued for a tier that is now off — off means off', async () => {
    const h = harness(onUsage)
    await h.emitter.recordSession('claude-code')
    h.setResponse(new Response('', { status: 503 }))
    await h.emitter.flush() // queued, relay down (this attempt is in h.posted)
    expect(readQueue(dir)).toHaveLength(1)
    const attemptsBefore = h.posted.length

    h.setResponse(new Response('', { status: 200 }))
    h.setConfig({ telemetry: { usage: 'off', installId: INSTALL_ID } })
    await h.emitter.flush()
    // Data gathered while it was on does not get to leave after it is off: the
    // relay is healthy now, and we STILL don't send — we drop it.
    expect(h.posted).toHaveLength(attemptsBefore)
    expect(readQueue(dir)).toEqual([])
  })

  it('turning usage on mid-run starts sending with no restart', async () => {
    const h = harness({ telemetry: { usage: 'off', installId: INSTALL_ID, since: 1 } })
    await h.emitter.recordSession('claude-code') // not counted — off
    h.setConfig(onUsage)
    await h.emitter.recordSession('codex') // counted
    await h.emitter.flush()
    expect(h.posted).toEqual([expect.objectContaining({ sessions: { codex: 1 } })])
  })
})

describe('crash tier', () => {
  const crash = (line: number) => {
    const err = new TypeError('failed to read /home/alice/acme/private.key')
    err.stack = [
      'TypeError: failed to read /home/alice/acme/private.key',
      `    at handleSession (${INSTALL}/apps/server/src/router.ts:${line}:15)`,
    ].join('\n')
    return err
  }

  it('queues a scrubbed report with no message anywhere in it', async () => {
    const h = harness(onBoth)
    await h.emitter.recordCrash(crash(412))
    await h.emitter.flush()
    expect(h.posted).toContainEqual({
      schema: 1,
      installId: INSTALL_ID,
      version: '1.4.2',
      os: 'linux',
      arch: 'x64',
      errorType: 'TypeError',
      frames: [{ file: 'apps/server/src/router.ts', line: 412, fn: 'handleSession' }],
    })
    expect(JSON.stringify(h.posted)).not.toContain('private.key')
    expect(JSON.stringify(h.posted)).not.toContain('alice')
  })

  it('never records a crash while the crash tier is off, even with usage on', async () => {
    const h = harness(onUsage)
    await h.emitter.recordCrash(crash(412))
    await h.emitter.flush()
    expect(readQueue(dir).filter((r) => 'errorType' in r)).toEqual([])
  })

  it('rate-limits a crash LOOP to one report per signature', async () => {
    const h = harness(onBoth)
    for (let i = 0; i < 50; i++) await h.emitter.recordCrash(crash(412))
    await h.emitter.flush()
    expect(h.posted.filter((p) => (p as { errorType?: string }).errorType)).toHaveLength(1)
  })

  it('caps novel signatures per window too', async () => {
    const h = harness(onBoth)
    for (let i = 1; i <= 20; i++) await h.emitter.recordCrash(crash(i))
    await h.emitter.flush()
    expect(h.posted.filter((p) => (p as { errorType?: string }).errorType)).toHaveLength(5)
  })

  it('drops a crash with no Podium frames rather than sending a useless beacon', async () => {
    const h = harness(onBoth)
    const err = new TypeError('boom')
    err.stack = 'TypeError: boom\n    at userCode (/home/alice/acme/app.ts:1:1)'
    await h.emitter.recordCrash(err)
    expect(readQueue(dir)).toEqual([])
  })
})

describe('failure is silent and free', () => {
  it('a network error leaves the report queued and never throws', async () => {
    const config: PodiumConfig = onUsage
    const emitter = new TelemetryEmitter({
      stateDir: dir,
      installRoot: INSTALL,
      version: '1.4.2',
      gauges: () => ({ machines: 1 }),
      env: {},
      loadConfig: () => config,
      fetch: (async () => {
        throw new Error('ENOTFOUND pulse.podium.do/v1/u')
      }) as unknown as typeof globalThis.fetch,
    })
    await emitter.recordSession('claude-code')
    await expect(emitter.flush()).resolves.toBeUndefined()
    expect(readQueue(dir)).toHaveLength(1)
    void config
  })

  it('retries a queued report on the next flush (bounded, no storm)', async () => {
    const h = harness(onUsage)
    h.setResponse(new Response('', { status: 503 }))
    await h.emitter.recordSession('claude-code')
    await h.emitter.flush()
    expect(readQueue(dir)).toHaveLength(1)
    h.setResponse(new Response('', { status: 200 }))
    await h.emitter.flush()
    // The queue drains: the retried report plus the (empty) new window's one.
    expect(readQueue(dir)).toEqual([])
    // 3 ATTEMPTS total — the failed one, then its retry, then the new window.
    // One retry per flush, not a storm: nothing re-sends within a flush.
    expect(h.posted).toHaveLength(3)
  })

  it('does NOT re-send forever when the relay rejects the body (4xx)', async () => {
    const h = harness(onUsage)
    h.setResponse(new Response('bad request', { status: 400 }))
    await h.emitter.recordSession('claude-code')
    await h.emitter.flush()
    expect(readQueue(dir)).toEqual([])
  })

  it('a config that throws resolves to "no consent", not a crash', async () => {
    const emitter = new TelemetryEmitter({
      stateDir: dir,
      installRoot: INSTALL,
      gauges: () => ({ machines: 1 }),
      env: {},
      loadConfig: () => {
        throw new Error('config.json is corrupt')
      },
    })
    await expect(emitter.recordSession('claude-code')).resolves.toBeUndefined()
    await expect(emitter.flush()).resolves.toBeUndefined()
  })

  it('the flush timer never holds the process open', async () => {
    const h = harness(onUsage)
    await h.emitter.start()
    // unref'd: node/bun exit with this pending. stop() is still idempotent.
    h.emitter.stop()
    h.emitter.stop()
  })
})

describe('the GitHub star counters', () => {
  it('drops shows and clicks while usage sharing is off, with no backlog on opt-in', async () => {
    const h = harness({ telemetry: { usage: 'off', installId: INSTALL_ID, since: 1 } })
    await h.emitter.recordGithubStar('shown', 'finished_task')
    await h.emitter.recordGithubStar('clicked', 'new_prompt')
    h.setConfig(onUsage)
    expect(await h.emitter.buildUsageReport()).not.toHaveProperty('githubStar')
    await h.emitter.recordGithubStar('shown', 'new_prompt')
    expect((await h.emitter.buildUsageReport())?.githubStar).toEqual({
      shown: { new_prompt: 1 },
      clicked: {},
    })
  })

  it('reports shown and clicked per surface, and nothing until the card acts', async () => {
    const { emitter } = harness({ telemetry: { usage: 'on', installId: INSTALL_ID, since: 1 } })
    expect(await emitter.buildUsageReport()).not.toHaveProperty('githubStar')
    await emitter.recordGithubStar('shown', 'finished_task')
    await emitter.recordGithubStar('clicked', 'finished_task')
    await emitter.recordGithubStar('shown', 'new_prompt')
    const report = await emitter.buildUsageReport()
    expect(report?.githubStar).toEqual({
      shown: { finished_task: 1, new_prompt: 1 },
      clicked: { finished_task: 1 },
    })
    expect(UsageReport.safeParse(report).success).toBe(true)
  })

  it('stops counting at the cap, so repeat calls cannot fail the report', async () => {
    const { emitter } = harness({ telemetry: { usage: 'on', installId: INSTALL_ID, since: 1 } })
    for (let i = 0; i < 1_001; i++) await emitter.recordGithubStar('clicked', 'new_prompt')
    const report = await emitter.buildUsageReport()
    expect(report?.githubStar?.clicked.new_prompt).toBe(1_000)
    expect(UsageReport.safeParse(report).success).toBe(true)
  })
})

describe('Labs flags', () => {
  it('sends the enabled Labs flags on usage and crash reports, dropping unknown ids', async () => {
    const h = harness(onBoth, () => ['podium-development', 'not-a-flag', 'workflows'])
    const err = new TypeError('x')
    err.stack = ['TypeError: x', `    at run (${INSTALL}/apps/server/src/router.ts:9:1)`].join('\n')
    await h.emitter.recordCrash(err)
    await h.emitter.flush()
    expect(h.posted).toHaveLength(2)
    for (const report of h.posted) {
      expect(report).toMatchObject({ labs: ['workflows', 'podium-development'] })
    }
  })

  it('sends an empty list when no flag is on, and no field when the host does not say', async () => {
    expect((await harness(onUsage, () => []).emitter.buildUsageReport())?.labs).toEqual([])
    expect(await harness(onUsage).emitter.buildUsageReport()).not.toHaveProperty('labs')
  })

  it('a failing Labs read costs the field, not the report', async () => {
    const report = await harness(onUsage, () => {
      throw new Error('settings unavailable')
    }).emitter.buildUsageReport()
    expect(report).toBeDefined()
    expect(report).not.toHaveProperty('labs')
    expect(UsageReport.safeParse(report).success).toBe(true)
  })
})
