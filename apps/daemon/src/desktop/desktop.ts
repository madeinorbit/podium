/**
 * ONE VIRTUAL DESKTOP (POD-7526): an Xvfb display, a minimal window manager,
 * capture and synthetic input, for one Concertmaster session.
 *
 * Xvfb is the only system program it needs. Everything else (the window
 * manager, screenshots, XTEST input, the live frames) is the daemon speaking
 * X11 itself ({@link ./x11.ts}).
 *
 * THE WINDOW MANAGER is deliberately tiny: a top-level window is shown filling
 * the screen (a browser or an editor is what an agent opens, and a full-size
 * window is what it reads best), a transient window (a dialog) is centred at
 * its own size, and keyboard focus follows the pointer (PointerRoot), so the
 * window under the last click gets the keys. No decorations, no moving.
 *
 * ACCESS: the display listens on its Unix socket only (`-nolisten tcp`) and
 * demands a MIT-MAGIC-COOKIE-1 from a 0600 file in the desktop's own 0700
 * folder, so another user on the machine cannot connect to it.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, statSync, writeFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createLogger } from '@podium/logger'
import type { DesktopInputEvent } from '@podium/protocol'
import { applyLaunchEnv, type LaunchEnv, resolveBrowserCommand } from './home'
import { keysymForChar, keysymForName, MODIFIER_KEYSYMS, parseChord } from './keysyms'
import { BGRX, encodePng, type PixelSource } from './png'
import {
  changeKeyboardMapping,
  changeWindowAttributes,
  clearArea,
  configureNotify,
  configureWindow,
  Ev,
  EventMask,
  fakeInput,
  getGeometry,
  getImage,
  getKeyboardMapping,
  getProperty,
  getWindowAttributes,
  internAtom,
  type KeyboardMapping,
  mapWindow,
  queryExtension,
  queryPointer,
  sendEvent,
  setInputFocus,
  X11Connection,
  type X11Event,
} from './x11'

const log = createLogger('daemon:desktop')

export const DESKTOP_WIDTH = 1280
export const DESKTOP_HEIGHT = 800
/** The backdrop: a quiet slate, so an empty desktop reads as "empty", not "broken". */
const BACKDROP = 0x2b3340

const FIRST_DISPLAY = 90
const LAST_DISPLAY = 189
const XVFB_READY_MS = 10_000

export interface DesktopOptions {
  readonly sessionId: string
  /** The desktop's own folder: auth cookie, screenshots, app logs. Created 0700. */
  readonly dir: string
  readonly xvfbPath: string
  /** Extra environment for Xvfb and the apps (the session's ownership stamps). */
  readonly env: Record<string, string>
  /** Where `open` runs its commands. */
  readonly cwd: string
  readonly width?: number
  readonly height?: number
}

export type MouseButton = 'left' | 'middle' | 'right'
const BUTTON: Record<MouseButton, number> = { left: 1, middle: 2, right: 3 }

/** A raw capture of the whole screen. */
export interface Capture extends PixelSource {}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** An Xauthority entry for any host, this display, MIT-MAGIC-COOKIE-1. */
export function xauthorityEntry(display: number, cookie: Buffer): Buffer {
  const field = (bytes: Buffer) => {
    const length = Buffer.alloc(2)
    length.writeUInt16BE(bytes.length)
    return Buffer.concat([length, bytes])
  }
  const family = Buffer.alloc(2)
  family.writeUInt16BE(0xffff) // FamilyWild
  return Buffer.concat([
    family,
    field(Buffer.alloc(0)),
    field(Buffer.from(String(display), 'latin1')),
    field(Buffer.from('MIT-MAGIC-COOKIE-1', 'latin1')),
    field(cookie),
  ])
}

/** The first display number whose lock and socket are both free. */
export function freeDisplay(from = FIRST_DISPLAY, exists = existsSync): number | undefined {
  for (let n = from; n <= LAST_DISPLAY; n++) {
    if (!exists(`/tmp/.X${n}-lock`) && !exists(`/tmp/.X11-unix/X${n}`)) return n
  }
  return undefined
}

export class VirtualDesktop {
  readonly width: number
  readonly height: number
  readonly startedAt = Date.now()
  private keymap: KeyboardMapping | undefined
  /** keysym → keycode bound to a spare key by `type`. */
  private readonly scratch = new Map<number, number>()
  private spare: number[] = []
  private readonly held = new Set<number>()
  private readonly apps = new Set<ChildProcess>()
  private readonly managed = new Set<number>()
  private stopping = false
  private screenshots = 0
  onExit: (reason: string) => void = () => {}
  /**
   * The person's desktop home for this desktop's apps (POD-7732), set by the
   * manager once the display runs. Never the daemon's own HOME.
   */
  launchEnv: LaunchEnv | undefined

  private constructor(
    private readonly options: DesktopOptions,
    readonly display: number,
    readonly xauthority: string,
    private readonly xvfb: ChildProcess,
    private readonly x: X11Connection,
    private readonly xtest: number,
    private readonly atoms: { transientFor: number },
  ) {
    this.width = x.screen.width
    this.height = x.screen.height
    x.onEvent = (event) => this.event(event)
    x.onError = (error) => log.debug('x11 error', { error: error.message })
    x.onClose(() => this.exited('the X connection closed'))
    xvfb.once('exit', (code, signal) =>
      this.exited(`Xvfb exited (${signal ?? `code ${code ?? '?'}`})`),
    )
  }

  /** Start Xvfb on a free display, connect, and take the window manager role. */
  static async start(options: DesktopOptions): Promise<VirtualDesktop> {
    mkdirSync(options.dir, { recursive: true, mode: 0o700 })
    const width = options.width ?? DESKTOP_WIDTH
    const height = options.height ?? DESKTOP_HEIGHT
    let lastError: Error | undefined
    let from = FIRST_DISPLAY
    for (let attempt = 0; attempt < 4; attempt++) {
      const display = freeDisplay(from)
      if (display === undefined)
        throw new Error('no free X display number (:90–:189 are all taken)')
      from = display + 1
      try {
        return await VirtualDesktop.startOn(options, display, width, height)
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        log.warn('desktop start attempt failed', { display, error: lastError.message })
      }
    }
    throw lastError ?? new Error('the desktop did not start')
  }

  private static async startOn(
    options: DesktopOptions,
    display: number,
    width: number,
    height: number,
  ): Promise<VirtualDesktop> {
    const cookie = randomBytes(16)
    const xauthority = join(options.dir, 'Xauthority')
    writeFileSync(xauthority, xauthorityEntry(display, cookie), { mode: 0o600 })
    const logFd = openSync(join(options.dir, 'xvfb.log'), 'a', 0o600)
    const xvfb = spawn(
      options.xvfbPath,
      [
        `:${display}`,
        '-screen',
        '0',
        `${width}x${height}x24`,
        '-nolisten',
        'tcp',
        '-auth',
        xauthority,
        '-noreset',
        '-dpi',
        '96',
      ],
      {
        stdio: ['ignore', logFd, logFd],
        env: { ...process.env, ...options.env },
        detached: true,
      },
    )
    closeSync(logFd)
    let exited: string | undefined
    xvfb.once('exit', (code, signal) => {
      exited = `Xvfb exited during start (${signal ?? `code ${code ?? '?'}`}); see ${join(options.dir, 'xvfb.log')}`
    })
    xvfb.once('error', (error) => {
      exited = `Xvfb could not run: ${error.message}`
    })
    const socketPath = `/tmp/.X11-unix/X${display}`
    const deadline = Date.now() + XVFB_READY_MS
    let x: X11Connection | undefined
    while (Date.now() < deadline) {
      if (exited) throw new Error(exited)
      if (existsSync(socketPath)) {
        try {
          x = await X11Connection.open({
            socketPath,
            auth: { name: 'MIT-MAGIC-COOKIE-1', data: cookie },
          })
          break
        } catch {
          // Not accepting yet.
        }
      }
      await sleep(100)
    }
    if (!x) {
      xvfb.kill('SIGKILL')
      throw new Error(
        exited ?? `Xvfb did not open display :${display} within ${XVFB_READY_MS / 1000}s`,
      )
    }
    try {
      const xtest = await queryExtension(x, 'XTEST')
      if (!xtest.present)
        throw new Error('this Xvfb has no XTEST extension, so input cannot be sent')
      const transientFor = await internAtom(x, 'WM_TRANSIENT_FOR')
      const desktop = new VirtualDesktop(options, display, xauthority, xvfb, x, xtest.majorOpcode, {
        transientFor,
      })
      await desktop.becomeWindowManager()
      log.info('desktop started', { sessionId: options.sessionId, display, width, height })
      return desktop
    } catch (error) {
      x.close()
      xvfb.kill('SIGKILL')
      throw error
    }
  }

  /** The X environment an app on this desktop runs with. */
  get appEnv(): Record<string, string> {
    return { DISPLAY: `:${this.display}`, XAUTHORITY: this.xauthority }
  }

  /** The desktop's own folder (0700, removed on stop). */
  get folder(): string {
    return this.options.dir
  }

  /** An app's whole environment: the daemon's, the session's stamps, the display, the person's home. */
  appEnvironment(): Record<string, string> {
    return applyLaunchEnv({ ...process.env, ...this.options.env, ...this.appEnv }, this.launchEnv)
  }

  get alive(): boolean {
    return !this.stopping && !this.x.isClosed
  }

  private async becomeWindowManager(): Promise<void> {
    const root = this.x.screen.root
    changeWindowAttributes(this.x, root, {
      backPixel: BACKDROP,
      eventMask: EventMask.SubstructureRedirect | EventMask.SubstructureNotify,
    })
    clearArea(this.x, root)
    setInputFocus(this.x, 1)
    try {
      await this.x.sync()
    } catch (error) {
      // Another window manager holds the role: the desktop still works.
      log.warn('window manager role refused', { error: String(error) })
    }
    await this.loadKeymap()
  }

  private async loadKeymap(): Promise<void> {
    this.keymap = await getKeyboardMapping(this.x)
    // The spare keys are found once: later reloads see them bound by `type`.
    if (this.spare.length > 0) return
    const { firstKeycode, keysymsPerKeycode, keysyms } = this.keymap
    const spare: number[] = []
    for (let code = this.x.setup.maxKeycode; code >= firstKeycode; code--) {
      const base = (code - firstKeycode) * keysymsPerKeycode
      let empty = true
      for (let c = 0; c < keysymsPerKeycode; c++) if (keysyms[base + c] !== 0) empty = false
      if (empty) spare.push(code)
      if (spare.length >= 8) break
    }
    this.spare = spare
  }

  private event(event: X11Event): void {
    if (event.code === Ev.MapRequest) {
      void this.manage(event.bytes.readUInt32LE(8)).catch((error) =>
        log.debug('manage failed', { error: String(error) }),
      )
    } else if (event.code === Ev.ConfigureRequest) {
      void this.configureRequest(event.bytes).catch((error) =>
        log.debug('configure failed', { error: String(error) }),
      )
    } else if (event.code === Ev.DestroyNotify) {
      this.managed.delete(event.bytes.readUInt32LE(8))
    } else if (event.code === Ev.MappingNotify && !event.sent) {
      void this.loadKeymap().catch(() => {})
    }
  }

  private async isTransient(window: number): Promise<boolean> {
    const transient = await getProperty(this.x, window, this.atoms.transientFor, 1)
    return transient !== undefined && transient.value.length >= 4
  }

  /** A top-level window asked to be shown: fill the screen, or centre a dialog. */
  private async manage(window: number): Promise<void> {
    const attributes = await getWindowAttributes(this.x, window)
    if (attributes.overrideRedirect) {
      mapWindow(this.x, window)
      return
    }
    if (await this.isTransient(window)) {
      const geometry = await getGeometry(this.x, window)
      configureWindow(this.x, window, {
        x: Math.max(0, Math.round((this.width - geometry.width) / 2)),
        y: Math.max(0, Math.round((this.height - geometry.height) / 2)),
        stackMode: 0,
      })
    } else {
      this.managed.add(window)
      configureWindow(this.x, window, {
        x: 0,
        y: 0,
        width: this.width,
        height: this.height,
        borderWidth: 0,
        stackMode: 0,
      })
    }
    mapWindow(this.x, window)
  }

  /** A window asked to move or resize. A full-screen window keeps its place. */
  private async configureRequest(bytes: Buffer): Promise<void> {
    const window = bytes.readUInt32LE(8)
    const mask = bytes.readUInt16LE(26)
    if (this.managed.has(window)) {
      const full = { x: 0, y: 0, width: this.width, height: this.height }
      configureWindow(this.x, window, { ...full, borderWidth: 0 })
      sendEvent(this.x, window, EventMask.StructureNotify, configureNotify(window, full))
      if (mask & 0x40) configureWindow(this.x, window, { stackMode: bytes.readUInt8(1) })
      return
    }
    configureWindow(this.x, window, {
      ...(mask & 0x01 ? { x: bytes.readInt16LE(16) } : {}),
      ...(mask & 0x02 ? { y: bytes.readInt16LE(18) } : {}),
      ...(mask & 0x04 ? { width: bytes.readUInt16LE(20) } : {}),
      ...(mask & 0x08 ? { height: bytes.readUInt16LE(22) } : {}),
      ...(mask & 0x10 ? { borderWidth: bytes.readUInt16LE(24) } : {}),
      ...(mask & 0x20 ? { sibling: bytes.readUInt32LE(12) } : {}),
      ...(mask & 0x40 ? { stackMode: bytes.readUInt8(1) } : {}),
    })
  }

  // -------------------------------------------------------------------------
  // Capture
  // -------------------------------------------------------------------------

  async capture(): Promise<Capture> {
    const image = await getImage(this.x, this.x.screen.root, {
      x: 0,
      y: 0,
      width: this.width,
      height: this.height,
    })
    if (image.bitsPerPixel !== 32) {
      throw new Error(`unsupported pixel format: ${image.bitsPerPixel} bits per pixel`)
    }
    return {
      width: image.width,
      height: image.height,
      stride: image.stride,
      data: image.data,
      order: BGRX,
    }
  }

  async pointer(): Promise<{ x: number; y: number }> {
    return await queryPointer(this.x, this.x.screen.root)
  }

  /** Write a PNG of the screen into the desktop's folder; answer its path. */
  async screenshot(): Promise<{ path: string; width: number; height: number }> {
    const capture = await this.capture()
    const shots = join(this.options.dir, 'screenshots')
    mkdirSync(shots, { recursive: true, mode: 0o700 })
    this.screenshots += 1
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(shots, `screenshot-${stamp}.png`)
    await writeFile(path, encodePng(capture, undefined, 6), { mode: 0o600 })
    // Keep the folder bounded: the last 30 survive.
    if (this.screenshots % 10 === 0) void this.pruneScreenshots(shots)
    return { path, width: capture.width, height: capture.height }
  }

  private async pruneScreenshots(folder: string): Promise<void> {
    const { readdir } = await import('node:fs/promises')
    const names = (await readdir(folder)).filter((name) => name.endsWith('.png')).sort()
    for (const name of names.slice(0, Math.max(0, names.length - 30))) {
      await rm(join(folder, name), { force: true })
    }
  }

  // -------------------------------------------------------------------------
  // Input
  // -------------------------------------------------------------------------

  private clamp(x: number, y: number): { x: number; y: number } {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('coordinates must be numbers')
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) {
      throw new Error(
        `(${x}, ${y}) is outside the screen: x must be 0..${this.width - 1} and y 0..${this.height - 1}`,
      )
    }
    return { x: Math.round(x), y: Math.round(y) }
  }

  private motion(x: number, y: number): void {
    fakeInput(this.x, this.xtest, { type: 6, detail: 0, root: this.x.screen.root, x, y })
  }

  private button(button: number, down: boolean): void {
    fakeInput(this.x, this.xtest, { type: down ? 4 : 5, detail: button })
  }

  async move(x: number, y: number): Promise<void> {
    const at = this.clamp(x, y)
    this.motion(at.x, at.y)
    await this.x.sync()
  }

  async click(
    x: number,
    y: number,
    options: { button?: MouseButton; count?: number; modifiers?: string } = {},
  ): Promise<void> {
    const at = this.clamp(x, y)
    const button = BUTTON[options.button ?? 'left']
    const modifiers = options.modifiers ? parseChord(options.modifiers) : []
    const count = Math.min(3, Math.max(1, Math.round(options.count ?? 1)))
    const pressed = await this.pressKeysyms(modifiers)
    try {
      this.motion(at.x, at.y)
      for (let i = 0; i < count; i++) {
        this.button(button, true)
        this.button(button, false)
        await this.x.sync()
        if (i < count - 1) await sleep(40)
      }
    } finally {
      this.releaseKeycodes(pressed)
      await this.x.sync()
    }
  }

  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    button: MouseButton = 'left',
  ): Promise<void> {
    const start = this.clamp(from.x, from.y)
    const end = this.clamp(to.x, to.y)
    this.motion(start.x, start.y)
    this.button(BUTTON[button], true)
    await this.x.sync()
    const steps = 12
    for (let i = 1; i <= steps; i++) {
      this.motion(
        Math.round(start.x + ((end.x - start.x) * i) / steps),
        Math.round(start.y + ((end.y - start.y) * i) / steps),
      )
      await sleep(10)
    }
    this.button(BUTTON[button], false)
    await this.x.sync()
  }

  async scroll(
    x: number,
    y: number,
    direction: 'up' | 'down' | 'left' | 'right',
    amount = 3,
  ): Promise<void> {
    const at = this.clamp(x, y)
    const button = { up: 4, down: 5, left: 6, right: 7 }[direction]
    this.motion(at.x, at.y)
    const clicks = Math.min(50, Math.max(1, Math.round(amount)))
    for (let i = 0; i < clicks; i++) {
      this.button(button, true)
      this.button(button, false)
    }
    await this.x.sync()
  }

  /** The keycode and whether Shift is needed, binding a spare key when none types it. */
  private async keycodeFor(keysym: number): Promise<{ keycode: number; shift: boolean }> {
    const map = this.keymap
    if (!map) throw new Error('the keyboard map is not loaded')
    const { firstKeycode, keysymsPerKeycode, keysyms } = map
    for (const column of [0, 1]) {
      if (column >= keysymsPerKeycode) break
      for (let i = column; i < keysyms.length; i += keysymsPerKeycode) {
        if (keysyms[i] === keysym) {
          return { keycode: firstKeycode + (i - column) / keysymsPerKeycode, shift: column === 1 }
        }
      }
    }
    const bound = this.scratch.get(keysym)
    if (bound !== undefined) return { keycode: bound, shift: false }
    // Bind a spare keycode to it, as xdotool does; the oldest binding is reused.
    const keycode = this.spare.shift()
    if (keycode === undefined) throw new Error('no spare key is left to type this character')
    this.spare.push(keycode)
    for (const [sym, code] of this.scratch) if (code === keycode) this.scratch.delete(sym)
    changeKeyboardMapping(this.x, keycode, keysymsPerKeycode, [
      keysym,
      keysym,
      ...new Array(Math.max(0, keysymsPerKeycode - 2)).fill(0),
    ])
    this.scratch.set(keysym, keycode)
    await this.x.sync()
    // Clients re-read the map on MappingNotify; give them a moment.
    await sleep(25)
    return { keycode, shift: false }
  }

  private async shiftKeycode(): Promise<number> {
    return (await this.keycodeFor(0xffe1)).keycode
  }

  private key(keycode: number, down: boolean): void {
    fakeInput(this.x, this.xtest, { type: down ? 2 : 3, detail: keycode })
    if (down) this.held.add(keycode)
    else this.held.delete(keycode)
  }

  private async pressKeysyms(keysyms: readonly number[]): Promise<number[]> {
    const pressed: number[] = []
    for (const keysym of keysyms) {
      const { keycode, shift } = await this.keycodeFor(keysym)
      if (shift && !MODIFIER_KEYSYMS.has(keysym)) {
        const shiftCode = await this.shiftKeycode()
        this.key(shiftCode, true)
        pressed.push(shiftCode)
      }
      this.key(keycode, true)
      pressed.push(keycode)
    }
    return pressed
  }

  private releaseKeycodes(keycodes: readonly number[]): void {
    for (const keycode of [...keycodes].reverse()) this.key(keycode, false)
  }

  /** Press a chord (`ctrl+l`), `repeat` times. */
  async keys(chord: string, repeat = 1): Promise<void> {
    const keysyms = parseChord(chord)
    const times = Math.min(100, Math.max(1, Math.round(repeat)))
    for (let i = 0; i < times; i++) {
      const pressed = await this.pressKeysyms(keysyms)
      this.releaseKeycodes(pressed)
      await this.x.sync()
    }
  }

  /** Type text as key presses. */
  async type(text: string): Promise<void> {
    let sent = 0
    for (const char of text) {
      const keysym = keysymForChar(char)
      if (keysym === undefined) continue
      const pressed = await this.pressKeysyms([keysym])
      this.releaseKeycodes(pressed)
      sent += 1
      if (sent % 20 === 0) await this.x.sync()
    }
    await this.x.sync()
  }

  // -------------------------------------------------------------------------
  // The person's own input (take over)
  // -------------------------------------------------------------------------

  private personModifiers = new Set<number>()

  /** One event from the live view. Coordinates are screen pixels. */
  async input(event: DesktopInputEvent): Promise<void> {
    switch (event.type) {
      case 'text':
        await this.type(event.text)
        break
      case 'move': {
        const at = this.clamp(event.x, event.y)
        this.motion(at.x, at.y)
        break
      }
      case 'button': {
        const at = this.clamp(event.x, event.y)
        this.motion(at.x, at.y)
        this.button(event.button, event.down)
        break
      }
      case 'wheel': {
        const at = this.clamp(event.x, event.y)
        this.motion(at.x, at.y)
        const button = event.dy < 0 ? 4 : event.dy > 0 ? 5 : event.dx < 0 ? 6 : 7
        if (event.dx === 0 && event.dy === 0) break
        const clicks = Math.min(10, Math.max(1, Math.round(Math.abs(event.dy || event.dx))))
        for (let i = 0; i < clicks; i++) {
          this.button(button, true)
          this.button(button, false)
        }
        break
      }
      case 'key': {
        const keysym = keysymForName(event.key)
        if (keysym === undefined) break
        if (MODIFIER_KEYSYMS.has(keysym)) {
          const { keycode } = await this.keycodeFor(keysym)
          this.key(keycode, event.down)
          if (event.down) this.personModifiers.add(keycode)
          else this.personModifiers.delete(keycode)
        } else if (event.down) {
          const { keycode, shift } = await this.keycodeFor(keysym)
          const shiftCode = shift ? await this.shiftKeycode() : undefined
          const addShift = shiftCode !== undefined && !this.personModifiers.has(shiftCode)
          if (addShift) this.key(shiftCode, true)
          this.key(keycode, true)
          this.key(keycode, false)
          if (addShift) this.key(shiftCode, false)
        }
        break
      }
    }
    await this.x.sync()
  }

  /** Let go of every key and button the person still holds. */
  async releaseAll(): Promise<void> {
    for (const keycode of [...this.held]) this.key(keycode, false)
    this.personModifiers.clear()
    for (const button of [1, 2, 3]) this.button(button, false)
    await this.x.sync().catch(() => {})
  }

  // -------------------------------------------------------------------------
  // Apps
  // -------------------------------------------------------------------------

  /**
   * Run a shell command on the desktop, detached, in `cwd` (the session's
   * folder; the desktop's own when that is gone). Its output goes to a log in
   * the desktop's folder. It runs in the person's desktop home, and `browser
   * …` is the browser on their kept profile.
   */
  open(command: string, cwd: string = this.options.cwd): { pid: number; log: string } {
    if (command.trim() === '') throw new Error('a command is required, e.g. `open firefox`')
    const env = this.appEnvironment()
    const resolved = resolveBrowserCommand(command, env)
    const logPath = join(this.options.dir, 'apps.log')
    const fd = openSync(logPath, 'a', 0o600)
    const child = spawn('/bin/sh', ['-c', resolved], {
      cwd: isDirectory(cwd) ? cwd : this.options.dir,
      env,
      stdio: ['ignore', fd, fd],
      detached: true,
    })
    closeSync(fd)
    this.apps.add(child)
    child.once('exit', () => this.apps.delete(child))
    child.once('error', () => this.apps.delete(child))
    if (child.pid === undefined) throw new Error(`could not start /bin/sh to run: ${command}`)
    return { pid: child.pid, log: logPath }
  }

  // -------------------------------------------------------------------------
  // Teardown
  // -------------------------------------------------------------------------

  private exited(reason: string): void {
    if (this.stopping) return
    this.stopping = true
    log.warn('desktop ended', { sessionId: this.options.sessionId, reason })
    this.teardown()
    this.onExit(reason)
  }

  private teardown(): void {
    for (const app of this.apps) {
      try {
        if (app.pid !== undefined) process.kill(-app.pid, 'SIGTERM')
      } catch {
        app.kill('SIGTERM')
      }
    }
    this.apps.clear()
    this.x.close()
    try {
      if (this.xvfb.pid !== undefined) process.kill(-this.xvfb.pid, 'SIGTERM')
    } catch {
      this.xvfb.kill('SIGTERM')
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    this.teardown()
    await rm(this.options.dir, { recursive: true, force: true }).catch(() => {})
    log.info('desktop stopped', { sessionId: this.options.sessionId, display: this.display })
  }
}

/** One event of the person's own input, as the live view sends it. */
export type { DesktopInputEvent } from '@podium/protocol'
