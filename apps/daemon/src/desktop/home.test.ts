/**
 * Each person's desktop home (POD-7732): the fallback without the provider's
 * component, the component's environment when it runs, and `browser`.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  applyLaunchEnv,
  type DesktopHomeComponentPort,
  DesktopHomes,
  fallbackLaunchEnv,
  type LaunchEnv,
  resolveBrowserCommand,
  sessionPersonKey,
} from './home'

const scratch = () => mkdtempSync(join(tmpdir(), 'podium-desktop-home-'))

function fakeComponent(overrides: Partial<DesktopHomeComponentPort> = {}) {
  const calls: string[] = []
  const component: DesktopHomeComponentPort = {
    alive: true,
    launchEnv: async (person, display) => {
      calls.push(`launch-env ${person} ${display}`)
      return {
        mode: 'main',
        home: `/state/desktop/${person}`,
        set: { HOME: `/state/desktop/${person}`, BROWSER: '/opt/sandbox-browser' },
        unset: ['DBUS_SESSION_BUS_ADDRESS'],
        pathPrepend: ['/opt/shims'],
      }
    },
    release: async (display) => void calls.push(`release ${display}`),
    clear: async (person) => void calls.push(`clear ${person}`),
    signedInSites: async () => 4,
    stop: async () => void calls.push('stop'),
    ...overrides,
  }
  return { component, calls }
}

describe('the fallback home, without the component', () => {
  it("puts HOME and the XDG folders under <stateDir>/desktop/<person>/, never the daemon's HOME", async () => {
    const stateDir = scratch()
    const homes = new DesktopHomes({ stateDir, find: () => undefined })
    const env = await homes.launchEnv('member-1', ':91', '/run/desktop-91')
    const home = join(stateDir, 'desktop', 'member-1')
    expect(env.mode).toBe('fallback')
    expect(env.set).toEqual({
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      XDG_RUNTIME_DIR: '/run/desktop-91',
    })
    expect(env.set.HOME).not.toBe(homedir())
    expect(statSync(home).mode & 0o777).toBe(0o700)
    expect(existsSync(join(home, '.config'))).toBe(true)
    // It counts and clears nothing.
    expect(await homes.summary('member-1')).toEqual({ state: 'not-installed' })
    expect(await homes.clear('member-1')).toEqual({ state: 'not-installed' })
  })

  it('refuses a key that could name a folder outside the homes', async () => {
    const homes = new DesktopHomes({ stateDir: scratch(), find: () => undefined })
    await expect(homes.launchEnv('../other', ':91', '/run')).rejects.toThrow(/person key/)
    expect(() => fallbackLaunchEnv(scratch(), 'a/b', '/run')).toThrow(/person key/)
    expect(sessionPersonKey('ses/../x')).toBe('session-ses____x')
  })
})

describe('applyLaunchEnv', () => {
  it('unsets, then sets, then puts the prepended folders before PATH', () => {
    const env: LaunchEnv = {
      mode: 'main',
      home: '/h',
      set: { HOME: '/h', DISPLAY: ':91' },
      unset: ['DBUS_SESSION_BUS_ADDRESS', 'HOME'],
      pathPrepend: ['/opt/shims'],
    }
    const out = applyLaunchEnv(
      { HOME: '/home/owner', DBUS_SESSION_BUS_ADDRESS: 'unix:x', PATH: '/usr/bin', KEEP: '1' },
      env,
    )
    expect(out).toEqual({ HOME: '/h', DISPLAY: ':91', PATH: '/opt/shims:/usr/bin', KEEP: '1' })
  })
})

describe('with the component', () => {
  it('asks it for the environment and releases only the displays it bound', async () => {
    const { component, calls } = fakeComponent()
    const start = vi.fn(async () => component)
    const homes = new DesktopHomes({ stateDir: scratch(), find: () => '/usr/bin/x', start })
    const env = await homes.launchEnv('member-1', ':91', '/run')
    expect(env.set.BROWSER).toBe('/opt/sandbox-browser')
    await homes.launchEnv('member-1', ':92', '/run')
    expect(start).toHaveBeenCalledTimes(1)
    await homes.release(':91')
    await homes.release(':91')
    await homes.release(':99')
    expect(calls).toEqual(['launch-env member-1 :91', 'launch-env member-1 :92', 'release :91'])
    expect(await homes.summary('member-1')).toEqual({ state: 'ready', signedInSites: 4 })
    await homes.clear('member-1')
    expect(calls).toContain('clear member-1')
    await homes.stop()
    expect(calls.at(-1)).toBe('stop')
  })

  it('falls back to the home when the component fails, never to the daemon HOME', async () => {
    const stateDir = scratch()
    const { component } = fakeComponent({
      launchEnv: async () => {
        throw new Error('display is bound to another person')
      },
    })
    const homes = new DesktopHomes({
      stateDir,
      find: () => '/usr/bin/x',
      start: async () => component,
    })
    const env = await homes.launchEnv('member-1', ':91', '/run')
    expect(env.mode).toBe('fallback')
    expect(env.set.HOME).toBe(join(stateDir, 'desktop', 'member-1'))
  })
})

describe('`browser`', () => {
  it("is the component's launcher when it set BROWSER", () => {
    expect(resolveBrowserCommand('browser https://example.com', { BROWSER: '/opt/sb' })).toBe(
      "'/opt/sb' https://example.com",
    )
  })

  it('is the first installed browser without it, and leaves other commands alone', () => {
    const bin = scratch()
    mkdirSync(bin, { recursive: true })
    const chromium = join(bin, 'chromium')
    writeFileSync(chromium, '#!/bin/sh\n')
    chmodSync(chromium, 0o755)
    expect(resolveBrowserCommand('browser https://example.com', { PATH: bin })).toBe(
      `'${chromium}' --password-store=basic https://example.com`,
    )
    expect(resolveBrowserCommand('browserish', { PATH: bin })).toBe('browserish')
    expect(resolveBrowserCommand('gimp', { PATH: bin })).toBe('gimp')
    expect(() => resolveBrowserCommand('browser', { PATH: scratch() })).toThrow(/No browser/)
  })
})
