import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import type { VirtualDesktop } from './desktop'
import type { DesktopHomes } from './home'
import { DesktopManager, TAKEOVER_GRACE_MS } from './manager'

const SESSION = 'session-1'

/** A stand-in desktop: records what it was asked, captures a 2x2 screen. */
function fakeDesktop() {
  const calls: string[] = []
  let pixels = new Uint8Array(16)
  const desktop = {
    alive: true,
    display: 91,
    xauthority: '/tmp/x/Xauthority',
    width: 1280,
    height: 800,
    startedAt: 1,
    folder: '/tmp/x',
    launchEnv: undefined as unknown,
    onExit: (_reason: string) => {},
    screenshot: async () => {
      calls.push('screenshot')
      return { path: '/tmp/x/shot.png', width: 1280, height: 800 }
    },
    click: async (x: number, y: number) => void calls.push(`click ${x} ${y}`),
    move: async () => void calls.push('move'),
    drag: async () => void calls.push('drag'),
    type: async (text: string) => void calls.push(`type ${text}`),
    keys: async (chord: string) => void calls.push(`key ${chord}`),
    scroll: async () => void calls.push('scroll'),
    input: async () => void calls.push('input'),
    releaseAll: async () => void calls.push('releaseAll'),
    open: (command: string) => {
      calls.push(`open ${command}`)
      return { pid: 42, log: '/tmp/x/apps.log' }
    },
    capture: async () => ({
      width: 2,
      height: 2,
      stride: 8,
      data: pixels,
      order: { r: 2, g: 1, b: 0 },
    }),
    pointer: async () => ({ x: 3, y: 4 }),
    stop: async () => {
      calls.push('stop')
      desktop.alive = false
    },
    paint: (value: number) => {
      pixels = new Uint8Array(16).fill(value)
    },
  }
  return { desktop, calls }
}

function manager(options: { xvfb?: string; platform?: NodeJS.Platform; now?: () => number } = {}) {
  const sent: DaemonMessage[] = []
  const { desktop, calls } = fakeDesktop()
  const start = vi.fn(async (_options: unknown) => desktop as unknown as VirtualDesktop)
  const m = new DesktopManager({
    send: (frame) => sent.push(frame),
    env: (sessionId) => ({ PODIUM_SESSION_ID: sessionId }),
    platform: options.platform ?? 'linux',
    root: join(mkdtempSync(join(tmpdir(), 'podium-desktop-mgr-')), 'root'),
    findXvfb: () => ('xvfb' in options ? options.xvfb : '/usr/bin/Xvfb'),
    startDesktop: start,
    ...(options.now ? { now: options.now } : {}),
  })
  return { m, sent, desktop, calls, start }
}

describe('DesktopManager', () => {
  it('is stopped until asked, and says why a machine cannot run one', async () => {
    expect((await manager().m.handle(SESSION, { kind: 'status' })).desktop).toEqual({
      state: 'stopped',
    })
    const noXvfb = await manager({ xvfb: undefined }).m.handle(SESSION, { kind: 'screenshot' })
    expect(noXvfb.ok).toBe(false)
    expect(noXvfb.desktop).toEqual({
      state: 'unavailable',
      reason: 'Xvfb is not installed on this machine. Install it with: sudo apt install xvfb',
    })
    const mac = await manager({ platform: 'darwin' }).m.handle(SESSION, { kind: 'status' })
    expect(mac.desktop.state).toBe('unavailable')
  })

  it("starts on the agent's first action, with the session's stamps, and reports it live", async () => {
    const { m, start, calls } = manager()
    const result = await m.handle(SESSION, { kind: 'screenshot' }, '/work')
    expect(result).toMatchObject({
      ok: true,
      screenshot: { path: '/tmp/x/shot.png' },
      desktop: { state: 'live', display: ':91', width: 1280, height: 800 },
    })
    expect(start).toHaveBeenCalledTimes(1)
    expect(start.mock.calls[0]?.[0]).toMatchObject({
      sessionId: SESSION,
      cwd: '/work',
      env: { PODIUM_SESSION_ID: SESSION },
    })
    await m.handle(SESSION, { kind: 'click', x: 10, y: 20 })
    expect(calls).toEqual(['screenshot', 'click 10 20'])
    expect(start).toHaveBeenCalledTimes(1)
  })

  it("refuses the agent's input while the person has taken over, and lets theirs through", async () => {
    const { m, calls } = manager()
    await m.handle(SESSION, { kind: 'start' })
    const stop = m.watch(SESSION)
    expect(
      (await m.handle(SESSION, { kind: 'input', events: [{ type: 'move', x: 1, y: 1 }] })).ok,
    ).toBe(false)
    await m.handle(SESSION, { kind: 'takeover', on: true })
    const refused = await m.handle(SESSION, { kind: 'type', text: 'hi' })
    expect(refused.ok).toBe(false)
    expect(refused.error).toMatch(/taken over/)
    expect(refused.desktop.takenOver).toBe(true)
    // Looking is still allowed.
    expect((await m.handle(SESSION, { kind: 'screenshot' })).ok).toBe(true)
    expect(
      (await m.handle(SESSION, { kind: 'input', events: [{ type: 'move', x: 1, y: 1 }] })).ok,
    ).toBe(true)
    stop()
  })

  it('keeps the takeover through a short viewer gap, and hands it back when nobody returns (POD-7702)', async () => {
    vi.useFakeTimers()
    try {
      const { m, calls } = manager()
      await m.handle(SESSION, { kind: 'start' })
      const first = m.watch(SESSION)
      await m.handle(SESSION, { kind: 'takeover', on: true })
      // The server shed the topic (or the socket dropped): the viewer is gone for a moment.
      first()
      await vi.advanceTimersByTimeAsync(TAKEOVER_GRACE_MS - 1_000)
      const second = m.watch(SESSION)
      await vi.advanceTimersByTimeAsync(TAKEOVER_GRACE_MS * 2)
      expect((await m.handle(SESSION, { kind: 'status' })).desktop.takenOver).toBe(true)
      expect((await m.handle(SESSION, { kind: 'type', text: 'hi' })).ok).toBe(false)
      expect(calls).not.toContain('releaseAll')
      // The last viewer leaves for good: the agent gets the desktop back.
      second()
      await vi.advanceTimersByTimeAsync(TAKEOVER_GRACE_MS)
      const after = await m.handle(SESSION, { kind: 'type', text: 'hi' })
      expect(after.ok).toBe(true)
      expect(after.desktop.takenOver).toBeUndefined()
      expect(calls).toContain('releaseAll')
    } finally {
      vi.useRealTimers()
    }
  })

  it('orders its reports: every change has a higher revision, the answer and the topic agree', async () => {
    let clock = 5_000
    const { m, sent } = manager({ now: () => clock })
    await m.handle(SESSION, { kind: 'start' })
    const stop = m.watch(SESSION)
    const before = (await m.handle(SESSION, { kind: 'status' })).desktop.revision ?? 0
    const answer = await m.handle(SESSION, { kind: 'takeover', on: true })
    expect(answer.desktop.revision).toBeGreaterThan(before)
    const published = sent.at(-1) as { payload: { revision?: number; takenOver?: boolean } }
    expect(published.payload).toMatchObject({ takenOver: true, revision: answer.desktop.revision })
    // The clock going nowhere still moves the revision on.
    const back = await m.handle(SESSION, { kind: 'takeover', on: false })
    expect(back.desktop.revision).toBeGreaterThan(answer.desktop.revision ?? 0)
    // A daemon started later (a restart) reports higher than this one did.
    clock += 60_000
    const restarted = manager({ now: () => clock })
    const fresh = await restarted.m.handle(SESSION, { kind: 'start' })
    expect(fresh.desktop.revision).toBeGreaterThan(back.desktop.revision ?? 0)
    stop()
  })

  it('publishes state at once, and a frame only when the screen changed', async () => {
    vi.useFakeTimers()
    try {
      const { m, sent, desktop } = manager()
      const stop = m.watch(SESSION)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        type: 'topicPublish',
        key: `session.desktop:${SESSION}`,
        payload: { state: 'stopped' },
      })
      await m.handle(SESSION, { kind: 'start' })
      const states = sent.map((f) => (f as { payload: { state: string } }).payload.state)
      expect(states).toEqual(['stopped', 'starting', 'live'])
      sent.length = 0
      await vi.advanceTimersByTimeAsync(160)
      expect(sent).toHaveLength(1)
      const first = (sent[0] as { payload: { frame?: { seq: number; png: string } } }).payload.frame
      expect(first?.seq).toBe(1)
      expect(first?.png.length).toBeGreaterThan(0)
      await vi.advanceTimersByTimeAsync(300)
      expect(sent).toHaveLength(1)
      desktop.paint(9)
      await vi.advanceTimersByTimeAsync(160)
      expect(sent).toHaveLength(2)
      expect((sent[1] as { payload: { frame?: { seq: number } } }).payload.frame?.seq).toBe(2)
      stop()
      desktop.paint(3)
      await vi.advanceTimersByTimeAsync(500)
      expect(sent).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops with its session', async () => {
    const { m, calls } = manager()
    await m.handle(SESSION, { kind: 'start' })
    await m.stopSession(SESSION)
    expect(calls).toContain('stop')
    expect((await m.handle(SESSION, { kind: 'status' })).desktop.state).toBe('stopped')
  })

  it('reports a desktop that died as failed, and starts again', async () => {
    const { m, desktop, start } = manager()
    await m.handle(SESSION, { kind: 'start' })
    desktop.alive = false
    desktop.onExit('Xvfb exited (SIGKILL)')
    const status = await m.handle(SESSION, { kind: 'status' })
    expect(status.desktop).toEqual({
      state: 'failed',
      reason: 'The desktop stopped: Xvfb exited (SIGKILL)',
      revision: expect.any(Number),
    })
    desktop.alive = true
    await m.handle(SESSION, { kind: 'start' })
    expect(start).toHaveBeenCalledTimes(2)
  })

  it("gives the desktop its person's home, and releases it before the display stops (POD-7732)", async () => {
    const { desktop, calls } = fakeDesktop()
    const homeCalls: string[] = []
    const homes = {
      launchEnv: async (person: string, display: string, runtime: string) => {
        homeCalls.push(`launch-env ${person} ${display} ${runtime}`)
        return { mode: 'main', home: '/state/desktop/m1', set: {}, unset: [], pathPrepend: [] }
      },
      release: async (display: string) => {
        homeCalls.push(`release ${display}`)
        calls.push('release')
      },
      stop: async () => void homeCalls.push('stop'),
    } as unknown as DesktopHomes
    const m = new DesktopManager({
      send: () => {},
      env: (sessionId) => ({ PODIUM_SESSION_ID: sessionId }),
      platform: 'linux',
      root: join(mkdtempSync(join(tmpdir(), 'podium-desktop-mgr-')), 'root'),
      findXvfb: () => '/usr/bin/Xvfb',
      startDesktop: async () => desktop as unknown as VirtualDesktop,
      homes,
    })
    await m.handle(SESSION, { kind: 'start' }, undefined, 'm1')
    expect(homeCalls).toEqual(['launch-env m1 :91 /tmp/x'])
    expect(desktop.launchEnv).toMatchObject({ home: '/state/desktop/m1' })
    await m.handle(SESSION, { kind: 'stop' })
    expect(calls.slice(-2)).toEqual(['release', 'stop'])
    await m.stopAll()
    expect(homeCalls.at(-1)).toBe('stop')
  })

  it('a desktop of a server that named no person still gets a home of its session', async () => {
    const people: string[] = []
    const { desktop } = fakeDesktop()
    const m = new DesktopManager({
      send: () => {},
      env: () => ({}),
      platform: 'linux',
      root: join(mkdtempSync(join(tmpdir(), 'podium-desktop-mgr-')), 'root'),
      findXvfb: () => '/usr/bin/Xvfb',
      startDesktop: async () => desktop as unknown as VirtualDesktop,
      homes: {
        launchEnv: async (person: string) => {
          people.push(person)
          return { mode: 'fallback', home: '/h', set: {}, unset: [], pathPrepend: [] }
        },
        release: async () => {},
        stop: async () => {},
      } as unknown as DesktopHomes,
    })
    await m.handle(SESSION, { kind: 'start' })
    expect(people).toEqual([`session-${SESSION}`])
  })
})
