/**
 * The desktop against a real Xvfb (POD-7526). Skipped where Xvfb is not
 * installed: the rest of the desktop is covered by its parts' tests.
 */

import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { VirtualDesktop } from './desktop'
import { DesktopHomes } from './home'
import { findXvfbOnPath } from './manager'

const xvfb = process.platform === 'linux' ? findXvfbOnPath() : undefined

describe.skipIf(xvfb === undefined)('VirtualDesktop on Xvfb', () => {
  let desktop: VirtualDesktop
  let dir: string

  beforeAll(async () => {
    dir = join(mkdtempSync(join(tmpdir(), 'podium-desktop-test-')), 'desktop')
    desktop = await VirtualDesktop.start({
      sessionId: 'xvfb-test',
      dir,
      xvfbPath: xvfb as string,
      env: {},
      cwd: tmpdir(),
      width: 640,
      height: 400,
    })
  }, 20_000)

  afterAll(async () => {
    await desktop?.stop()
  })

  it('runs a display only its cookie opens', () => {
    expect(desktop.display).toBeGreaterThanOrEqual(90)
    expect(desktop.appEnv.DISPLAY).toBe(`:${desktop.display}`)
    expect(readFileSync(desktop.xauthority).includes(Buffer.from('MIT-MAGIC-COOKIE-1'))).toBe(true)
  })

  it('captures the screen at its size, the backdrop painted', async () => {
    const capture = await desktop.capture()
    expect([capture.width, capture.height]).toEqual([640, 400])
    const at = 10 * capture.stride + 10 * 4
    expect([capture.data[at + 2], capture.data[at + 1], capture.data[at]]).toEqual([
      0x2b, 0x33, 0x40,
    ])
  })

  it('moves the pointer where it is told', async () => {
    await desktop.move(123, 45)
    expect(await desktop.pointer()).toEqual({ x: 123, y: 45 })
    await desktop.click(300, 200)
    expect(await desktop.pointer()).toEqual({ x: 300, y: 200 })
    await expect(desktop.move(640, 10)).rejects.toThrow(/outside the screen/)
  })

  it('presses keys without an app to receive them', async () => {
    await desktop.keys('ctrl+a')
    await desktop.type('Hello, wörld €')
  })

  it("runs an app even when the session's folder is gone", () => {
    const started = desktop.open('true', '/no/such/folder')
    expect(started.pid).toBeGreaterThan(0)
  })

  it("runs its apps in the person's desktop home without the component (POD-7732)", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'podium-desktop-state-'))
    const homes = new DesktopHomes({ stateDir, find: () => undefined })
    desktop.launchEnv = await homes.launchEnv('member-1', `:${desktop.display}`, desktop.folder)
    const out = join(stateDir, 'env.txt')
    const started = desktop.open(`printf '%s\\n%s\\n' "$HOME" "$XDG_CONFIG_HOME" > '${out}'`)
    expect(started.pid).toBeGreaterThan(0)
    const deadline = Date.now() + 5_000
    while (!existsSync(out) || readFileSync(out, 'utf8').split('\n').length < 3) {
      if (Date.now() > deadline) throw new Error('the app did not write its environment')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const [home, config] = readFileSync(out, 'utf8').split('\n')
    expect(home).toBe(join(stateDir, 'desktop', 'member-1'))
    expect(home).not.toBe(homedir())
    expect(config).toBe(join(stateDir, 'desktop', 'member-1', '.config'))
    desktop.launchEnv = undefined
  })

  it('saves a screenshot as a PNG', async () => {
    const shot = await desktop.screenshot()
    expect(shot).toMatchObject({ width: 640, height: 400 })
    expect(readFileSync(shot.path).subarray(1, 4).toString()).toBe('PNG')
  })

  it('removes its folder when it stops', async () => {
    await desktop.stop()
    expect(existsSync(dir)).toBe(false)
    expect(desktop.alive).toBe(false)
  })
})
