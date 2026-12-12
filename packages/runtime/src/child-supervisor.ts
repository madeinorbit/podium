/**
 * ONE SUPERVISED CHILD PROCESS OF A SERVER (POD-7291; POD-6954 design 4.7).
 *
 * A server that runs part of its work in a process of its own (the background worker today;
 * the sync plane and the machine service later) starts that process here and keeps it alive:
 *
 * - SPAWN with the lifecycle line (`lifecycle-channel.ts`, POD-3761): the child says `ready`,
 *   then a heartbeat every few seconds from its own event loop, and hears `stop` on the same
 *   line. On Windows the child is spawned detached, which is what lets it hear the line close
 *   (POD-3790); everywhere it hears the close within tens of milliseconds of the parent dying,
 *   and a child built on {@link connectLifecycleChannel} exits by itself then.
 * - RESTART with backoff when the child exits, fails to spawn, or STALLS: no heartbeat (and no
 *   ready) for `stallMs` means its loop is stuck, so it is killed and started again. Crashes in
 *   quick succession wait longer each time, up to the last step of the backoff.
 * - STATE for `/version`: `starting`, `running`, `restarting` (with the reason), `stopped`.
 * - SHUTDOWN in order and bounded: `stop` on the line, then the child's own exit within
 *   `stopGraceMs`, then a kill.
 *
 * Generic on purpose: what the child is, and how it is started (the compiled binary, or `bun`
 * with the CLI's source entry), is the caller's `command`.
 */
import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process'
import { createLogger } from '@podium/logger'
import { attachChildChannel, type ChildChannel } from './lifecycle-channel'
import { detachSupervisedChild, withLifecycleChannel } from './parent-process'

const log = createLogger('runtime:child-supervisor')

/** Waits before a restart, by the number of quick crashes in a row. */
export const CHILD_RESTART_BACKOFF_MS = [0, 1_000, 3_000, 10_000, 30_000] as const
/** A child that ran shorter than this before it died counts as a quick crash. */
const FAST_CRASH_WINDOW_MS = 10_000
/** No heartbeat for this long: the child's loop is stuck (six missed 5 s beats). */
export const CHILD_STALL_MS = 30_000
/** How long a stopped child gets to exit by itself before it is killed. */
export const CHILD_STOP_GRACE_MS = 10_000

export type SupervisedChildState = 'starting' | 'running' | 'restarting' | 'stopped'

export interface SupervisedChildStatus {
  readonly name: string
  readonly state: SupervisedChildState
  readonly reason?: string
  readonly pid?: number
  readonly restarts: number
}

/** How to start the child: its executable, arguments and environment. */
export interface ChildCommand {
  readonly file: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
}

export interface ChildSupervisorOptions {
  /** How the child is named in logs and on `/version`, e.g. `background worker`. */
  readonly name: string
  /** Read at every start, so a restart picks up what changed. */
  readonly command: () => ChildCommand
  readonly stallMs?: number
  readonly stopGraceMs?: number
  readonly backoffMs?: readonly number[]
  /** How often the stall watch looks. Default: a fifth of `stallMs`, at most 5 s. */
  readonly monitorMs?: number
  readonly spawn?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  readonly now?: () => number
  /** Called on every state change. */
  readonly onStatus?: (status: SupervisedChildStatus) => void
  /** Called when the child says `ready`, with the port it named (a child on loopback TCP). */
  readonly onReady?: (ready: { readonly port?: number }) => void
  /**
   * The child ASKS this process's supervisor something on its line (`lifecycle-channel.ts`,
   * `onControlRequest`): a self-hosted server's machine child asks for the server's own update
   * swap and handover (POD-8168). Absent: the ask is never heard.
   */
  readonly onControlRequest?: (
    request: Record<string, unknown>,
    respond: (result: Record<string, unknown>) => boolean,
  ) => void
}

export class ChildSupervisor {
  private child: ChildProcess | undefined
  private channel: ChildChannel | undefined
  private exited: Promise<void> | undefined
  private current: SupervisedChildState = 'starting'
  private why: string | undefined
  private restarts = 0
  private quickCrashes = 0
  private spawnedAt = 0
  private lastSign = 0
  private restartTimer: ReturnType<typeof setTimeout> | undefined
  private readonly monitorTimer: ReturnType<typeof setInterval>
  private closing: Promise<void> | undefined

  constructor(private readonly options: ChildSupervisorOptions) {
    const stallMs = options.stallMs ?? CHILD_STALL_MS
    this.monitorTimer = setInterval(
      () => this.watch(),
      options.monitorMs ?? Math.min(5_000, Math.max(50, Math.floor(stallMs / 5))),
    )
    this.monitorTimer.unref?.()
    this.start()
  }

  status(): SupervisedChildStatus {
    return {
      name: this.options.name,
      state: this.current,
      ...(this.why === undefined ? {} : { reason: this.why }),
      ...(this.child?.pid === undefined ? {} : { pid: this.child.pid }),
      restarts: this.restarts,
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  private set(state: SupervisedChildState, reason?: string): void {
    this.current = state
    this.why = reason
    this.options.onStatus?.(this.status())
  }

  private start(): void {
    if (this.closing) return
    this.restartTimer = undefined
    this.set(this.restarts > 0 ? 'restarting' : 'starting', this.why)
    let child: ChildProcess
    try {
      const command = this.options.command()
      child = (this.options.spawn ?? spawn)(command.file, [...command.args], {
        env: command.env,
        stdio: withLifecycleChannel(['ignore', 'inherit', 'inherit']),
        detached: detachSupervisedChild(),
        windowsHide: true,
      })
    } catch (error) {
      this.failed(`could not start: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.child = child
    this.spawnedAt = this.now()
    this.lastSign = this.spawnedAt
    this.channel = attachChildChannel(child, {
      identity: { generation: this.spawnedAt },
      onMessage: (message) => {
        if (child !== this.child) return
        this.lastSign = this.now()
        if (message.type === 'ready') {
          if (this.restarts > 0) log.info(`${this.options.name} recovered`, { pid: child.pid })
          this.options.onReady?.(message.port === undefined ? {} : { port: message.port })
          this.set('running')
        }
      },
      ...(this.options.onControlRequest ? { onControlRequest: this.options.onControlRequest } : {}),
    })
    this.exited = new Promise<void>((resolve) => {
      child.once('exit', (code, signal) => {
        resolve()
        this.channel?.close()
        if (child !== this.child) return
        this.child = undefined
        this.failed(`exited ${signal ?? code}`)
      })
      child.once('error', (error) => {
        // A spawn error is followed by no `exit` on some platforms.
        if (child !== this.child) return
        resolve()
        this.child = undefined
        this.failed(`failed: ${error.message}`)
      })
    })
  }

  private failed(reason: string): void {
    if (this.closing) return
    const ranMs = this.now() - this.spawnedAt
    this.quickCrashes = ranMs < FAST_CRASH_WINDOW_MS ? this.quickCrashes + 1 : 1
    const steps = this.options.backoffMs ?? CHILD_RESTART_BACKOFF_MS
    const delay = steps[Math.min(this.quickCrashes - 1, steps.length - 1)] ?? 0
    log.warn(`${this.options.name} ${reason}; restarting in ${delay} ms`)
    this.set('restarting', `${reason}; restarting in ${delay} ms`)
    this.restarts += 1
    this.restartTimer = setTimeout(() => this.start(), delay)
    this.restartTimer.unref?.()
  }

  /** A child that said nothing for `stallMs` is stuck: kill it, and the exit restarts it. */
  private watch(): void {
    const child = this.child
    if (!child || this.closing) return
    const silentMs = this.now() - this.lastSign
    if (silentMs < (this.options.stallMs ?? CHILD_STALL_MS)) return
    log.warn(`${this.options.name} stalled: no heartbeat for ${silentMs} ms; killing it`, {
      pid: child.pid,
    })
    this.lastSign = this.now()
    this.set('restarting', `stalled for ${silentMs} ms`)
    child.kill('SIGKILL')
  }

  /** Ask the child to stop, wait for it within the grace, then kill it. */
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closing = (async () => {
      clearInterval(this.monitorTimer)
      if (this.restartTimer) clearTimeout(this.restartTimer)
      const child = this.child
      const exited = this.exited
      if (child && exited && child.exitCode === null && child.signalCode === null) {
        // A child that has not said `ready` may not be listening on its line yet: a signal
        // reaches it either way, and before its handler is set it simply ends.
        const heard = this.channel?.stop('the server is stopping') ?? false
        if (!heard || this.status().state !== 'running') child.kill('SIGTERM')
        let timer: ReturnType<typeof setTimeout> | undefined
        const graceOver = new Promise<'grace'>((resolve) => {
          timer = setTimeout(
            () => resolve('grace'),
            this.options.stopGraceMs ?? CHILD_STOP_GRACE_MS,
          )
        })
        const how = await Promise.race([exited.then(() => 'exited' as const), graceOver])
        if (timer) clearTimeout(timer)
        if (how === 'grace') {
          log.warn(`${this.options.name} did not stop in time; killing it`, { pid: child.pid })
          child.kill('SIGKILL')
          await exited
        }
      }
      this.channel?.detach()
      this.child = undefined
      this.set('stopped')
    })()
    return this.closing
  }
}
