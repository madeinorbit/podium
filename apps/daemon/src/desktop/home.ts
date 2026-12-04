/**
 * EACH PERSON'S DESKTOP HOME (POD-7732): where the apps on a Concertmaster's
 * desktop keep their files and their browser sign-ins.
 *
 * Before this, an app started with `podium desktop open` inherited the
 * daemon's own HOME. A browser then opened the daemon user's real profile
 * (`~/.config/chromium`), and on a person's workstation, where that browser is
 * already running, Chromium handed the URL to it: the page opened on the
 * person's real screen, in their own signed-in browser.
 *
 * THE PROVIDER'S COMPONENT, when the machine has it (`sandbox-desktop-home` on
 * PATH, from the sandbox provider; its contract is the provider's README):
 * it gives each person a home with a browser profile kept between desktops,
 * a copy of it for a second desktop at the same time, merges the copy's
 * sign-ins back, counts and clears them. The daemon starts it once, on first
 * need, with its own state folder, so the homes are
 * `<stateDir>/desktop/<person>/`, and asks it for each desktop's environment.
 *
 * WITHOUT IT, the daemon still never uses its own HOME: the desktop's apps get
 * `HOME` and the XDG folders under the same `<stateDir>/desktop/<person>/`.
 * That fallback has no copy and no merge, and cannot count or clear sign-ins.
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createLogger } from '@podium/logger'
import type { DesktopBrowserSummary } from '@podium/protocol'

const log = createLogger('daemon:desktop-home')

/** The component's protocol, as its ready line names it. */
export const DESKTOP_HOME_PROTOCOL = 'sandbox.desktop-home.v1'
/** The executable the provider installs on PATH. */
export const DESKTOP_HOME_EXECUTABLE = 'sandbox-desktop-home'
/** One profile per person per machine (design §5.1); per-bot profiles come later. */
export const DEFAULT_PROFILE = 'default'

/** A person key the component accepts; anything else never becomes a folder. */
const PERSON = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Variables a desktop app must not inherit from the daemon: they lead to the
 * daemon user's own display server, session bus (keyring, portals) and agents.
 * The same list the provider's component returns as `unset`.
 */
export const UNSET_FOR_APPS = [
  'WAYLAND_DISPLAY',
  'WAYLAND_SOCKET',
  'DBUS_SESSION_BUS_ADDRESS',
  'GNOME_KEYRING_CONTROL',
  'SSH_AUTH_SOCK',
  'GPG_AGENT_INFO',
  'XDG_SESSION_ID',
  'XDG_SEAT',
  'XDG_VTNR',
  'MOZ_ENABLE_WAYLAND',
] as const

/** The environment every app on one desktop gets, over the daemon's own. */
export interface LaunchEnv {
  /** `main` or `copy` from the component; `fallback` without it. */
  readonly mode: 'main' | 'copy' | 'fallback'
  /** The person's desktop home: the apps' HOME. */
  readonly home: string
  readonly set: Readonly<Record<string, string>>
  readonly unset: readonly string[]
  readonly pathPrepend: readonly string[]
}

/** Whether `key` is a person key the homes accept. */
export const isPersonKey = (key: string): boolean => PERSON.test(key)

/**
 * The key for a desktop whose server named no person (a server older than
 * `desktop.home.v1`): a home of the session's own, so the daemon's HOME is
 * still never used. Its sign-ins do not outlive the session's key.
 */
export function sessionPersonKey(sessionId: string): string {
  return `session-${sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 128)
}

/** The first `sandbox-desktop-home` on PATH. */
export function findDesktopHomeComponent(path = process.env.PATH ?? ''): string | undefined {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, DESKTOP_HOME_EXECUTABLE)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      /* next */
    }
  }
  return undefined
}

/** `<stateDir>/desktop/<person>/`: refused for a key that is not a person key. */
export function desktopHomeFolder(stateDir: string, person: string): string {
  if (!isPersonKey(person)) throw new Error('invalid desktop person key')
  return join(stateDir, 'desktop', person)
}

/**
 * The environment without the component: HOME and the XDG folders in the
 * person's desktop home, made 0700, and the runtime folder the desktop's own.
 */
export function fallbackLaunchEnv(stateDir: string, person: string, runtimeDir: string): LaunchEnv {
  const home = desktopHomeFolder(stateDir, person)
  const folders = {
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
  }
  mkdirSync(home, { recursive: true, mode: 0o700 })
  for (const folder of Object.values(folders)) mkdirSync(folder, { recursive: true, mode: 0o700 })
  return {
    mode: 'fallback',
    home,
    set: { HOME: home, ...folders, XDG_RUNTIME_DIR: runtimeDir },
    unset: [...UNSET_FOR_APPS],
    pathPrepend: [],
  }
}

/**
 * An app's whole environment: `base` (the daemon's, the session's stamps, the
 * display), then the launch environment applied as the component asks:
 * `unset`, then `set`, then `pathPrepend` before PATH.
 */
export function applyLaunchEnv(
  base: Readonly<Record<string, string | undefined>>,
  env: LaunchEnv | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) if (value !== undefined) out[key] = value
  if (!env) return out
  for (const key of env.unset) delete out[key]
  Object.assign(out, env.set)
  if (env.pathPrepend.length > 0) {
    out.PATH = [...env.pathPrepend, ...(out.PATH ? [out.PATH] : [])].join(delimiter)
  }
  return out
}

/** Browsers `podium desktop open browser …` tries without the component, in order. */
const FALLBACK_BROWSERS = [
  'chromium',
  'chromium-browser',
  'google-chrome-stable',
  'google-chrome',
  'firefox',
] as const

const onPath = (name: string, path: string): string | undefined => {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      /* next */
    }
  }
  return undefined
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * `browser [args…]` is the desktop's browser on the person's kept profile
 * (POD-7732): the component's launcher (`BROWSER`), else the first browser
 * installed, which then keeps its profile in the person's desktop home. Any
 * other command is returned unchanged.
 */
export function resolveBrowserCommand(command: string, env: Record<string, string>): string {
  const match = /^\s*browser(?=\s|$)/.exec(command)
  if (!match) return command
  const rest = command.slice(match[0].length)
  if (env.BROWSER) return `${shellQuote(env.BROWSER)}${rest}`
  for (const name of FALLBACK_BROWSERS) {
    const found = onPath(name, env.PATH ?? '')
    if (!found) continue
    // No keyring on a desktop: Chromium's own "basic" store, without asking.
    const flags = name === 'firefox' ? '' : ' --password-store=basic'
    return `${shellQuote(found)}${flags}${rest}`
  }
  throw new Error('No browser is installed on this machine. Install Chromium to use `browser`.')
}

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

interface ComponentLaunchEnv {
  mode: 'main' | 'copy'
  home: string
  set: Record<string, string>
  unset: string[]
  path_prepend: string[]
}

interface ComponentSummary {
  profiles: { name: string; signed_in_sites: number }[]
}

/** A refusal or failure the component answered, with its HTTP status. */
export class DesktopHomeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** The running component: one per daemon, started on first need. */
export class DesktopHomeComponent {
  private stopping = false
  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly directory: string,
    private readonly credential: string,
  ) {
    child.once('exit', () => {
      void rm(directory, { recursive: true, force: true })
    })
  }

  get alive(): boolean {
    return !this.stopping && this.child.exitCode === null && this.child.signalCode === null
  }

  private get socketPath(): string {
    return join(this.directory, 'home.sock')
  }

  static async start(options: {
    executable: string
    stateDir: string
    env?: Record<string, string>
  }): Promise<DesktopHomeComponent> {
    const directory = await mkdtemp(join(tmpdir(), 'podium-desktop-home-'))
    const credential = randomBytes(32).toString('base64url')
    const child = spawn(
      options.executable,
      ['--socket', join(directory, 'home.sock'), '--state', options.stateDir],
      { env: { ...process.env, ...options.env }, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    // Its log names people and profiles, never cookie values; keep it at debug.
    child.stderr.on('data', (chunk: Buffer) =>
      log.debug('component', {
        diagnostic: chunk.toString().slice(-4096).replaceAll(credential, '[redacted]'),
      }),
    )
    const component = new DesktopHomeComponent(child, directory, credential)
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => finish(new Error('The desktop home component did not become ready.')),
          20_000,
        )
        let line = ''
        const finish = (error?: Error) => {
          clearTimeout(timer)
          child.stdout.off('data', data)
          child.off('error', failed)
          child.off('exit', exited)
          if (error) reject(error)
          else resolve()
        }
        const failed = () => finish(new Error('The desktop home component could not start.'))
        const exited = () => finish(new Error('The desktop home component exited during startup.'))
        const data = (chunk: Buffer) => {
          line += chunk.toString()
          if (line.length > 4096) return failed()
          if (!line.includes('\n')) return
          try {
            const ready = JSON.parse(line.slice(0, line.indexOf('\n')))
            if (ready.ready !== true || ready.protocol !== DESKTOP_HOME_PROTOCOL) return failed()
            finish()
          } catch {
            failed()
          }
        }
        child.once('error', failed)
        child.once('exit', exited)
        child.stdout.on('data', data)
        child.stdin.on('error', () => {})
        // The credential, and the pipe stays open: closing it stops the component.
        child.stdin.write(`${credential}\n`)
      })
      child.stdout.resume()
      return component
    } catch (error) {
      await component.stop()
      throw error
    }
  }

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<T> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    return await new Promise<T>((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socketPath,
          path,
          method,
          headers: {
            authorization: `Bearer ${this.credential}`,
            ...(payload
              ? { 'content-type': 'application/json', 'content-length': payload.length }
              : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = []
          let size = 0
          response.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > 1024 * 1024) req.destroy(new Error('The component answer is too large.'))
            else chunks.push(chunk)
          })
          response.on('error', reject)
          response.on('end', () => {
            let parsed: unknown
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString() || '{}')
            } catch {
              reject(new DesktopHomeError(502, 'The component answered something unreadable.'))
              return
            }
            const status = response.statusCode ?? 502
            if (status >= 400) {
              const error = (parsed as { error?: unknown }).error
              reject(
                new DesktopHomeError(status, typeof error === 'string' ? error : `HTTP ${status}`),
              )
              return
            }
            resolve(parsed as T)
          })
        },
      )
      req.setTimeout(timeoutMs, () =>
        req.destroy(new Error('The component did not answer in time.')),
      )
      req.on('error', reject)
      req.end(payload)
    })
  }

  async launchEnv(person: string, display: string): Promise<LaunchEnv> {
    const answer = await this.call<ComponentLaunchEnv>(
      'POST',
      '/v1/launch-env',
      { person, profile: DEFAULT_PROFILE, display },
      15_000,
    )
    return {
      mode: answer.mode,
      home: answer.home,
      set: answer.set ?? {},
      unset: answer.unset ?? [],
      pathPrepend: answer.path_prepend ?? [],
    }
  }

  /** Quits the desktop's browsers normally (so they write their cookies) and unbinds it. */
  async release(display: string): Promise<void> {
    await this.call('POST', '/v1/release', { display }, 20_000)
  }

  async clear(person: string): Promise<void> {
    await this.call('POST', '/v1/clear', { person, profile: DEFAULT_PROFILE }, 60_000)
  }

  /** Sites the person is signed in to on their main profile. */
  async signedInSites(person: string): Promise<number> {
    const answer = await this.call<ComponentSummary>(
      'GET',
      `/v1/summary?person=${encodeURIComponent(person)}`,
      undefined,
      15_000,
    )
    return answer.profiles?.find((p) => p.name === DEFAULT_PROFILE)?.signed_in_sites ?? 0
  }

  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    this.child.stdin.end()
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      const term = setTimeout(() => this.child.kill('SIGTERM'), 5_000)
      const kill = setTimeout(() => {
        this.child.kill('SIGKILL')
        resolve()
      }, 10_000)
      this.child.once('exit', () => {
        clearTimeout(term)
        clearTimeout(kill)
        resolve()
      })
    })
    await rm(this.directory, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// What the desktop manager uses
// ---------------------------------------------------------------------------

export interface DesktopHomesDeps {
  /** The daemon's state folder: the homes are `<stateDir>/desktop/<person>/`. */
  readonly stateDir: string
  /** Find the component; undefined when it is not installed. */
  readonly find?: () => string | undefined
  /** Start it (tests stand in a fake). */
  readonly start?: (executable: string, stateDir: string) => Promise<DesktopHomeComponentPort>
}

/** The component's calls, as the homes use them. */
export type DesktopHomeComponentPort = Pick<
  DesktopHomeComponent,
  'alive' | 'launchEnv' | 'release' | 'clear' | 'signedInSites' | 'stop'
>

/**
 * The desktops' homes on this machine: the component when it is installed,
 * the fallback home otherwise. Never throws for a launch environment: a
 * component that fails gives the fallback, which still keeps the daemon's own
 * HOME out of the desktop.
 */
export class DesktopHomes {
  private component?: DesktopHomeComponentPort
  private starting?: Promise<DesktopHomeComponentPort>
  /** Displays bound through the component, so only those are released. */
  private readonly bound = new Set<string>()
  private readonly find: () => string | undefined
  private readonly startComponent: (
    executable: string,
    stateDir: string,
  ) => Promise<DesktopHomeComponentPort>

  constructor(private readonly deps: DesktopHomesDeps) {
    this.find = deps.find ?? (() => findDesktopHomeComponent())
    this.startComponent =
      deps.start ??
      (async (executable, stateDir) => await DesktopHomeComponent.start({ executable, stateDir }))
  }

  /** The running component, started when installed and not yet running. */
  private async running(): Promise<DesktopHomeComponentPort | undefined> {
    if (this.component?.alive) return this.component
    if (this.starting) return await this.starting
    const executable = this.find()
    if (!executable) return undefined
    const starting = this.startComponent(executable, this.deps.stateDir)
    this.starting = starting
    try {
      this.component = await starting
      // A restarted component knows no displays; bindings of the old one are gone.
      this.bound.clear()
      return this.component
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  /** The environment for every app on the desktop `display` of `person`. */
  async launchEnv(person: string, display: string, runtimeDir: string): Promise<LaunchEnv> {
    if (!isPersonKey(person)) throw new Error('invalid desktop person key')
    try {
      const component = await this.running()
      if (component) {
        const env = await component.launchEnv(person, display)
        this.bound.add(display)
        return env
      }
    } catch (error) {
      log.warn('desktop home component failed; using the fallback home', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    return fallbackLaunchEnv(this.deps.stateDir, person, runtimeDir)
  }

  /**
   * The desktop on `display` ends: call BEFORE its display stops, so its
   * browsers quit normally and write their cookies. Best effort.
   */
  async release(display: string): Promise<void> {
    if (!this.bound.delete(display)) return
    const component = this.component
    if (!component?.alive) return
    try {
      await component.release(display)
    } catch (error) {
      log.warn('desktop home release failed', {
        display,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /** The person's signed-in summary on this machine. */
  async summary(person: string): Promise<DesktopBrowserSummary> {
    if (!isPersonKey(person)) throw new Error('invalid desktop person key')
    const component = await this.running()
    if (!component) return { state: 'not-installed' }
    return { state: 'ready', signedInSites: await component.signedInSites(person) }
  }

  /** Clear the person's sign-ins on this machine, then their summary. */
  async clear(person: string): Promise<DesktopBrowserSummary> {
    if (!isPersonKey(person)) throw new Error('invalid desktop person key')
    const component = await this.running()
    if (!component) return { state: 'not-installed' }
    await component.clear(person)
    return { state: 'ready', signedInSites: await component.signedInSites(person) }
  }

  /** The daemon is closing: after every desktop was released. */
  async stop(): Promise<void> {
    const component = this.component ?? (await this.starting?.catch(() => undefined))
    this.component = undefined
    this.bound.clear()
    await component?.stop()
  }
}
