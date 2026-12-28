/**
 * THE DAEMON'S DESKTOPS (POD-7526): one virtual desktop per Concertmaster
 * session, started on demand, stopped with the session.
 *
 * WHY ONE PER SESSION, not one per machine: a desktop belongs to the person a
 * session works for (only they may watch it, and only their agent drives it),
 * so a per-session display is the ownership boundary itself. Two people's
 * Concertmasters on one machine never see each other's windows, and stopping a
 * session takes its apps with it. An idle Xvfb costs a few megabytes.
 *
 * The server decides WHO may act (the session's agent, or its person) and
 * WHICH actions each may send; this manager runs them, keeps the state each
 * session's desktop is in, and produces the `session.desktop` topic while
 * someone watches.
 *
 * HOMES (POD-7732): every app on a desktop runs in its person's own desktop
 * home, `<stateDir>/desktop/<person>/`, with their kept browser profile
 * ({@link DesktopHomes}); never in the daemon's own HOME. A desktop is
 * released to the homes BEFORE its display stops, so its browser quits
 * normally and writes its cookies.
 *
 * LIFECYCLE: nothing starts at boot. A desktop starts on `start`, or on the
 * agent's first action; it stops on `stop`, when its session stops
 * ({@link DesktopManager.stopSession}), when the server says the session is no
 * longer a Concertmaster (a `stop` action), and when the daemon closes.
 */

import { accessSync, constants, lstatSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createLogger } from '@podium/logger'
import type {
  DesktopAction,
  DesktopActionResult,
  DesktopBrowserSummary,
  DesktopFramePicture,
  DesktopState,
  DesktopTopicPublish,
} from '@podium/protocol'
import { topicKey } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import type { TopicWatchRegistry } from '../topics/watch-registry'
import { type Capture, VirtualDesktop } from './desktop'
import { DesktopHomes, sessionPersonKey } from './home'
import { encodePng } from './png'
import { DesktopStreamWorker, findDesktopStreamWorker } from './stream-worker'

const log = createLogger('daemon:desktop')

/** How often a watched desktop is sampled. */
export const DESKTOP_SAMPLE_MS = 150
/** A pointer move alone republishes the screen at most this often. */
const CURSOR_ONLY_MS = 1_000
/**
 * How long a takeover outlives its last viewer (POD-7702). A viewer can drop
 * for a moment (a lost socket, the server shedding the topic under pressure)
 * and come back on its next heartbeat; ending the person's takeover on that gap
 * gave the desktop back to the agent while the person was still on it. A viewer
 * that does not return within this time has really gone.
 */
export const TAKEOVER_GRACE_MS = 30_000

/** The actions that move the pointer or press keys: refused while the person has taken over. */
const AGENT_INPUT: ReadonlySet<DesktopAction['kind']> = new Set([
  'click',
  'move',
  'drag',
  'type',
  'key',
  'scroll',
])

export interface DesktopManagerDeps {
  readonly send: (frame: DaemonMessage) => void
  /** The ownership stamps for a session's processes (PODIUM_SESSION_ID, …), so the session reaper finds them. */
  readonly env: (sessionId: string) => Record<string, string>
  readonly platform?: NodeJS.Platform
  /** Where each desktop's folder goes. */
  readonly root?: string
  /** Find Xvfb; undefined when it is not installed. */
  readonly findXvfb?: () => string | undefined
  /** Start a desktop (tests stand in a fake). */
  readonly startDesktop?: typeof VirtualDesktop.start
  /** The clock revisions follow (tests pin it). */
  readonly now?: () => number
  /** The daemon's own current server, never a URL supplied by a viewer. */
  readonly streamEndpoint?: () => string | Promise<string>
  /** The people's desktop homes (POD-7732); tests stand in their own. */
  readonly homes?: DesktopHomes
  /** The daemon's state folder, for the default homes. */
  readonly stateDir?: string
}

interface Entry {
  state: DesktopState
  desktop?: VirtualDesktop
  starting?: Promise<VirtualDesktop>
  takenOver: boolean
  watchers: number
  cwd?: string
  /** The person the session works for, as the server named them (POD-7732). */
  person?: string
  /** Bumped by every publish of a new frame. */
  frameSeq: number
  lastFrame?: DesktopFramePicture
  publishState?: () => void
  /** Bumped by every change of the state or the takeover (DesktopState.revision). */
  revision?: number
  /** Ends a takeover nobody watches any more, unless a viewer returns first. */
  releaseTimer?: ReturnType<typeof setTimeout>
  stream?: DesktopStreamWorker
  streamStarting?: Promise<DesktopStreamWorker>
  picturesUntil?: number
}

/** The first `Xvfb` on PATH, or in /usr/bin. */
export function findXvfbOnPath(path = process.env.PATH ?? ''): string | undefined {
  const dirs = [...path.split(delimiter).filter(Boolean), '/usr/bin', '/usr/local/bin']
  for (const dir of dirs) {
    const candidate = join(dir, 'Xvfb')
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // next
    }
  }
  return undefined
}

const PLATFORM_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'macOS',
  win32: 'Windows',
}

/** Why this machine cannot run a desktop, or undefined when it can. */
export function desktopUnavailableReason(
  platform: NodeJS.Platform,
  xvfb: string | undefined,
): string | undefined {
  if (platform !== 'linux') {
    return `Desktop control needs Linux; this machine runs ${PLATFORM_NAMES[platform] ?? platform}.`
  }
  if (xvfb === undefined) {
    return 'Xvfb is not installed on this machine. Install it with: sudo apt install xvfb'
  }
  return undefined
}

/**
 * The desktops' root, in a shared temp folder: made 0700 if missing, and
 * refused when it exists but is not this user's own private folder (another
 * user could have made it, or put a link there, to read the cookies and
 * screenshots inside).
 */
export function ownPrivateFolder(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  const uid = typeof process.getuid === 'function' ? process.getuid() : stat.uid
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(`${path} is not a private folder of this user; remove it and try again.`)
  }
}

/** Whether two captures differ; `previous` undefined counts as different. */
export function capturesDiffer(previous: Uint8Array | undefined, next: Uint8Array): boolean {
  if (previous === undefined || previous.length !== next.length) return true
  return !Buffer.from(previous.buffer, previous.byteOffset, previous.byteLength).equals(
    Buffer.from(next.buffer, next.byteOffset, next.byteLength),
  )
}

export class DesktopManager {
  private readonly entries = new Map<string, Entry>()
  /**
   * Each session's last action in line (POD-8123): the actions of one desktop run one after
   * another, in the order they arrived. Emptied when the last one ends.
   */
  private readonly lines = new Map<string, Promise<unknown>>()
  private readonly platform: NodeJS.Platform
  private readonly root: string
  private readonly findXvfb: () => string | undefined
  private readonly startDesktop: typeof VirtualDesktop.start
  private readonly now: () => number
  private lastRevision = 0
  /** Undefined only for a manager made without a state folder (tests). */
  readonly homes: DesktopHomes | undefined

  constructor(private readonly deps: DesktopManagerDeps) {
    this.platform = deps.platform ?? process.platform
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
    this.root = deps.root ?? join(tmpdir(), `podium-desktop-${uid}`)
    this.findXvfb = deps.findXvfb ?? (() => findXvfbOnPath())
    this.startDesktop = deps.startDesktop ?? ((options) => VirtualDesktop.start(options))
    this.now = deps.now ?? Date.now
    this.homes =
      deps.homes ?? (deps.stateDir ? new DesktopHomes({ stateDir: deps.stateDir }) : undefined)
  }

  /**
   * A new revision for the entry: higher than any this daemon gave, and on the
   * clock, so a restarted daemon still reports higher than its predecessor did.
   */
  private changed(entry: Entry): void {
    this.lastRevision = Math.max(this.now(), this.lastRevision + 1)
    entry.revision = this.lastRevision
  }

  /** Register the `session.desktop` producer on the daemon's watch registry. */
  registerTopic(watches: TopicWatchRegistry): void {
    watches.register('session.desktop', (id) => this.watch(id))
  }

  private entry(sessionId: string): Entry {
    let entry = this.entries.get(sessionId)
    if (!entry) {
      entry = { state: { state: 'stopped' }, takenOver: false, watchers: 0, frameSeq: 0 }
      this.changed(entry)
      this.entries.set(sessionId, entry)
    }
    return entry
  }

  /** The session's desktop state; an idle machine that cannot run one says why. */
  status(sessionId: string): DesktopState {
    const entry = this.entries.get(sessionId)
    const state = entry?.state ?? { state: 'stopped' as const }
    if (state.state === 'stopped' || state.state === 'unavailable') {
      const reason = desktopUnavailableReason(this.platform, this.findXvfb())
      if (reason) return { state: 'unavailable', reason }
      if (state.state === 'unavailable') return { state: 'stopped' }
    }
    return {
      ...state,
      ...(entry?.takenOver ? { takenOver: true } : {}),
      ...(entry?.revision !== undefined ? { revision: entry.revision } : {}),
      ...(state.state === 'live'
        ? { streaming: findDesktopStreamWorker() ? ('video' as const) : ('pictures' as const) }
        : {}),
    }
  }

  private setState(sessionId: string, state: DesktopState): void {
    const entry = this.entry(sessionId)
    entry.state = state
    this.changed(entry)
    entry.publishState?.()
  }

  /**
   * RUN `run` IN THE SESSION'S LINE (POD-8123): after every action of that session's desktop that
   * arrived before it, in arrival order; none is dropped. A `stream-http` (a read of the stream
   * worker's files, which a viewer loads many at once) does not wait in the line.
   */
  async inOrder<T>(sessionId: string, action: DesktopAction, run: () => Promise<T>): Promise<T> {
    if (action.kind === 'stream-http') return await run()
    const before = this.lines.get(sessionId) ?? Promise.resolve()
    const mine = before.then(run, run)
    const tail = mine.then(
      () => {},
      () => {},
    )
    this.lines.set(sessionId, tail)
    void tail.then(() => {
      if (this.lines.get(sessionId) === tail) this.lines.delete(sessionId)
    })
    return await mine
  }

  /** Run one action. Never throws: a refusal or failure answers `ok: false`. */
  async handle(
    sessionId: string,
    action: DesktopAction,
    cwd?: string,
    person?: string,
  ): Promise<DesktopActionResult> {
    try {
      if (person) this.entry(sessionId).person = person
      return await this.run(sessionId, action, cwd)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, error: message, desktop: this.status(sessionId) }
    }
  }

  private async run(
    sessionId: string,
    action: DesktopAction,
    cwd?: string,
  ): Promise<DesktopActionResult> {
    const done = (extra: Partial<DesktopActionResult> = {}): DesktopActionResult => ({
      ok: true,
      ...extra,
      desktop: this.status(sessionId),
    })
    if (cwd) this.entry(sessionId).cwd = cwd
    switch (action.kind) {
      case 'status':
        return done()
      case 'start':
        await this.start(sessionId)
        return done()
      case 'stop':
        await this.stopSession(sessionId)
        return done()
      case 'takeover': {
        const entry = this.entry(sessionId)
        if (action.on) await this.running(sessionId)
        if (!action.on) await entry.desktop?.releaseAll()
        this.cancelRelease(entry)
        entry.takenOver = action.on
        this.changed(entry)
        entry.publishState?.()
        return done()
      }
      case 'input': {
        const entry = this.entry(sessionId)
        if (!entry.takenOver) {
          throw new Error('Take over the desktop before sending input to it.')
        }
        const desktop = this.live(sessionId)
        for (const event of action.events) await desktop.input(event)
        return done()
      }
      case 'release-input':
        if (this.entry(sessionId).takenOver) await this.live(sessionId).releaseAll()
        return done()
      case 'watch-pictures':
        this.entry(sessionId).picturesUntil = this.now() + 10_000
        return done()
      case 'stream-http':
        return done({ stream: await (await this.streaming(sessionId)).http(action.path) })
      case 'stream-connect':
        await (await this.streaming(sessionId)).connect(action.ticket)
        return done()
      case 'stream-disconnect':
        this.entries.get(sessionId)?.stream?.disconnect(action.ticket)
        return done()
      default:
        break
    }
    // The agent's actions: they start the desktop on demand.
    if (AGENT_INPUT.has(action.kind) && this.entries.get(sessionId)?.takenOver) {
      throw new Error(
        'Your person has taken over the desktop, so it does not take your input now. Wait until they hand it back (`podium desktop status` shows it), or ask them.',
      )
    }
    const desktop = await this.running(sessionId)
    switch (action.kind) {
      case 'screenshot':
        return done({ screenshot: await desktop.screenshot() })
      case 'cursor':
        return done({ cursor: await desktop.pointer() })
      case 'click':
        await desktop.click(action.x, action.y, {
          ...(action.button ? { button: action.button } : {}),
          ...(action.count ? { count: action.count } : {}),
          ...(action.modifiers ? { modifiers: action.modifiers } : {}),
        })
        return done()
      case 'move':
        await desktop.move(action.x, action.y)
        return done()
      case 'drag':
        await desktop.drag(
          { x: action.fromX, y: action.fromY },
          { x: action.toX, y: action.toY },
          action.button,
        )
        return done()
      case 'type':
        await desktop.type(action.text)
        return done()
      case 'key':
        await desktop.keys(action.keys, action.repeat)
        return done()
      case 'scroll':
        await desktop.scroll(action.x, action.y, action.direction, action.amount)
        return done()
      case 'open': {
        const started = desktop.open(
          action.command,
          this.entry(sessionId).cwd ?? desktop.launchEnv?.home ?? homedir(),
        )
        return done({ pid: started.pid, log: started.log })
      }
    }
    return done()
  }

  private live(sessionId: string): VirtualDesktop {
    const desktop = this.entries.get(sessionId)?.desktop
    if (!desktop?.alive) throw new Error('No desktop is running for this session.')
    return desktop
  }

  private async streaming(sessionId: string): Promise<DesktopStreamWorker> {
    const entry = this.entry(sessionId)
    if (entry.stream?.alive) return entry.stream
    if (entry.streamStarting) return await entry.streamStarting
    const executable = findDesktopStreamWorker()
    if (!executable || !this.deps.streamEndpoint)
      throw new Error('Enhanced desktop streaming is not installed on this machine.')
    const desktop = this.live(sessionId)
    const starting = DesktopStreamWorker.start({
      executable,
      sessionId,
      env: { ...this.deps.env(sessionId), ...desktop.appEnv },
      endpoint: this.deps.streamEndpoint,
      disconnected: () => {
        if (entry.takenOver) void desktop.releaseAll().catch(() => {})
      },
    })
    entry.streamStarting = starting
    try {
      const stream = await starting
      if (entry.streamStarting !== starting || entry.desktop !== desktop) {
        await stream.stop()
        throw new Error('The desktop stopped while streaming was starting.')
      }
      entry.stream = stream
      return stream
    } finally {
      if (entry.streamStarting === starting) entry.streamStarting = undefined
    }
  }

  hasViewer(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.watchers > 0 || entry.stream?.connected || entry.streamStarting) return true
    }
    return false
  }

  /** A daemon control-link gap never leaves an independent media link alive. */
  disconnectStreams(): void {
    for (const entry of this.entries.values()) entry.stream?.disconnectAll()
  }

  /** The running desktop, started when there is none. */
  private async running(sessionId: string): Promise<VirtualDesktop> {
    const entry = this.entry(sessionId)
    if (entry.desktop?.alive) return entry.desktop
    return await this.start(sessionId)
  }

  async start(sessionId: string): Promise<VirtualDesktop> {
    const entry = this.entry(sessionId)
    if (entry.desktop?.alive) return entry.desktop
    if (entry.starting) return await entry.starting
    const xvfb = this.findXvfb()
    const reason = desktopUnavailableReason(this.platform, xvfb)
    if (reason || xvfb === undefined) {
      this.setState(sessionId, { state: 'unavailable', reason: reason ?? 'Xvfb is missing' })
      throw new Error(reason ?? 'Xvfb is missing')
    }
    try {
      ownPrivateFolder(this.root)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.setState(sessionId, { state: 'failed', reason: message })
      throw error
    }
    this.setState(sessionId, { state: 'starting' })
    const starting = this.startDesktop({
      sessionId,
      dir: join(this.root, sessionId),
      xvfbPath: xvfb,
      env: this.deps.env(sessionId),
      cwd: entry.cwd ?? homedir(),
    })
    entry.starting = starting
    try {
      const desktop = await starting
      if (entry.starting !== starting) {
        // Stopped while starting.
        await desktop.stop()
        throw new Error('The desktop was stopped while it was starting.')
      }
      // The person's home for its apps, before anything can open on it.
      if (this.homes) {
        try {
          desktop.launchEnv = await this.homes.launchEnv(
            entry.person ?? sessionPersonKey(sessionId),
            `:${desktop.display}`,
            desktop.folder,
          )
        } catch (error) {
          await desktop.stop()
          throw error
        }
        if (entry.starting !== starting) {
          await this.homes.release(`:${desktop.display}`)
          await desktop.stop()
          throw new Error('The desktop was stopped while it was starting.')
        }
      }
      entry.desktop = desktop
      entry.lastFrame = undefined
      desktop.onExit = (why) => {
        if (entry.desktop !== desktop) return
        void this.homes?.release(`:${desktop.display}`)
        entry.desktop = undefined
        entry.takenOver = false
        void entry.stream?.stop()
        entry.stream = undefined
        entry.streamStarting = undefined
        this.cancelRelease(entry)
        this.setState(sessionId, { state: 'failed', reason: `The desktop stopped: ${why}` })
      }
      this.setState(sessionId, {
        state: 'live',
        display: `:${desktop.display}`,
        xauthority: desktop.xauthority,
        width: desktop.width,
        height: desktop.height,
        startedAt: desktop.startedAt,
      })
      return desktop
    } catch (error) {
      if (entry.starting === starting) {
        const message = error instanceof Error ? error.message : String(error)
        this.setState(sessionId, { state: 'failed', reason: message })
      }
      throw error
    } finally {
      if (entry.starting === starting) entry.starting = undefined
    }
  }

  /** Stop the session's desktop, if any: its session ended, or someone asked. */
  async stopSession(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    const desktop = entry.desktop
    entry.desktop = undefined
    entry.starting = undefined
    entry.takenOver = false
    entry.lastFrame = undefined
    entry.streamStarting = undefined
    await entry.stream?.stop()
    entry.stream = undefined
    this.cancelRelease(entry)
    if (desktop) {
      // Before the display goes: the browser quits normally and keeps its sign-ins.
      await this.homes?.release(`:${desktop.display}`)
      await desktop.stop()
    }
    if (entry.watchers === 0) this.entries.delete(sessionId)
    else this.setState(sessionId, { state: 'stopped' })
  }

  private cancelRelease(entry: Entry): void {
    if (entry.releaseTimer === undefined) return
    clearTimeout(entry.releaseTimer)
    entry.releaseTimer = undefined
  }

  /** Nobody watches a taken-over desktop: hand it back to the agent after the grace. */
  private releaseLater(sessionId: string, entry: Entry): void {
    if (entry.releaseTimer !== undefined) return
    entry.releaseTimer = setTimeout(() => {
      entry.releaseTimer = undefined
      if (entry.watchers > 0 || !entry.takenOver) return
      entry.takenOver = false
      this.changed(entry)
      log.info('takeover ended: nobody watched the desktop', { sessionId })
      void entry.desktop?.releaseAll()
      if (!entry.desktop && !entry.starting && this.entries.get(sessionId) === entry) {
        this.entries.delete(sessionId)
      }
    }, TAKEOVER_GRACE_MS)
    entry.releaseTimer.unref?.()
  }

  /** The daemon is closing. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.stopSession(id)))
    await this.homes?.stop()
  }

  /**
   * The person's browser sign-ins on this machine (POD-7732): the summary, or
   * Clear sign-ins and the summary after it. The server has decided the caller
   * is that person.
   */
  async browser(person: string, op: 'summary' | 'clear'): Promise<DesktopBrowserSummary> {
    if (!this.homes) return { state: 'not-installed' }
    return op === 'clear' ? await this.homes.clear(person) : await this.homes.summary(person)
  }

  /**
   * Someone watches this session's desktop: publish its state now and on every
   * change, and while it is live, the screen whenever it changed.
   */
  watch(sessionId: string): () => void {
    const entry = this.entry(sessionId)
    entry.watchers += 1
    // A viewer came back within the grace: the person keeps control.
    this.cancelRelease(entry)
    const key = topicKey('session.desktop', sessionId)
    let stopped = false
    let sampling = false
    let previous: Uint8Array | undefined
    let lastCursor: { x: number; y: number } | undefined
    let lastPublishAt = 0

    const publish = () => {
      if (stopped) return
      const payload: DesktopTopicPublish = {
        ...this.status(sessionId),
        ...(entry.lastFrame && entry.desktop?.alive ? { frame: entry.lastFrame } : {}),
      }
      lastPublishAt = Date.now()
      this.deps.send({ type: 'topicPublish', key, payload })
    }
    // The registry runs one producer per key, so one watch per session.
    entry.publishState = publish

    const sample = async () => {
      const desktop = entry.desktop
      if (stopped || sampling || !desktop?.alive) return
      if (entry.stream?.connected && this.now() > (entry.picturesUntil ?? 0)) return
      sampling = true
      try {
        const capture: Capture = await desktop.capture()
        const cursor = await desktop.pointer()
        const changed = capturesDiffer(previous, capture.data)
        const moved = lastCursor?.x !== cursor.x || lastCursor?.y !== cursor.y
        if (!changed && !(moved && Date.now() - lastPublishAt >= CURSOR_ONLY_MS)) return
        if (changed) {
          previous = Uint8Array.from(capture.data)
          entry.frameSeq += 1
          entry.lastFrame = {
            seq: entry.frameSeq,
            width: capture.width,
            height: capture.height,
            png: encodePng(capture, undefined, 1).toString('base64'),
            cursor,
          }
        } else if (entry.lastFrame) {
          entry.lastFrame = { ...entry.lastFrame, cursor }
        }
        lastCursor = cursor
        publish()
      } catch (error) {
        log.debug('desktop sample failed', { sessionId, error: String(error) })
      } finally {
        sampling = false
      }
    }

    publish()
    const timer = setInterval(() => void sample(), DESKTOP_SAMPLE_MS)
    timer.unref?.()
    return () => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      if (entry.publishState === publish) entry.publishState = undefined
      entry.watchers = Math.max(0, entry.watchers - 1)
      if (entry.watchers === 0 && entry.takenOver) {
        // Nobody watches any more: hand the desktop back to the agent, unless a
        // viewer returns first (a dropped socket, a re-asked topic).
        this.releaseLater(sessionId, entry)
      } else if (entry.watchers === 0 && !entry.desktop && !entry.starting) {
        this.entries.delete(sessionId)
      }
    }
  }
}
