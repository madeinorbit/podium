/**
 * THE MACHINE'S HARNESS ACTIONS (managed installs §8; POD-8074).
 *
 * Each action a person asks for arrives as a machine command (`commands.ts`) and is done here
 * whole, with one outcome: a result, or a failure with a reason name of the kind's status
 * declaration (`@podium/protocol/command-status`) and the machine's own words in `detail`. The
 * server makes no release decision. Nothing here holds a file's content in a result: a
 * `remove-changes` lists the files it touched by path, never their earlier content.
 *
 * Two answers are machine queries, not commands (POD-8026): the Podium home's conversations
 * (`home-info`) and Podium's recorded edits (`changes`), through {@link HarnessInstalls.query}.
 *
 * A RUNNING INSTALL is shown in the inventory overlay (`download`, `verify`, `setup`), reported at
 * once on a phase change and at most twice a second for bytes: progress has that one channel.
 * Its cancel is the command's signal; nothing is restored, the current release was never touched.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  defaultHarnessesDir,
  findCommandInstall,
  type InstallProgress,
  readManagedInstalls,
  removeCommandStaging,
  removeManagedInstall,
  requestManagedInstall,
} from '@podium/harness/inventory'
import { createLogger } from '@podium/logger'
import type { BuiltinHarnessKind, Inventory } from '@podium/model'
import type {
  HarnessActionResult,
  HarnessCommandChange,
  HarnessCommandResult,
} from '@podium/protocol'
import { HARNESS_COMMAND_CHANGES_MAX, HomeHarness, podiumHomeId } from '@podium/protocol'
import type { DaemonHarnessRuntime } from '../harness-runtime'
import { listHomeEditRecords, removeHomeEditRecords } from '../home-edit-service'
import type { PodiumHomes } from '../homes/podium-home'
import type { HomeRegistry } from '../homes/registry'
import type { CommandCheckOutcome, CommandRunOutcome } from '../machine-commands/kinds'
import { inspectPodiumHome, removePodiumHome } from './home'
import type { HarnessUpdater } from './updater'

const log = createLogger('daemon:install-actions')

export interface HarnessInstallsOptions {
  runtime: Pick<DaemonHarnessRuntime, 'refresh'>
  updater: Pick<HarnessUpdater, 'checkNow' | 'goBack' | 'setPaused'>
  podiumHomes?: Pick<PodiumHomes, 'takeMySettings' | 'reconcile'>
  homes?: Pick<HomeRegistry, 'get' | 'remove'>
  harnessesDir?: string
  report(): void | Promise<void>
  /**
   * A light report for install progress: the inventory as last observed with
   * the install overlay, no new probe wave. Default {@link report}.
   */
  reportProgress?(): void | Promise<void>
  /** Test seam; production always uses the shared section 4.7 admission. */
  install?: typeof requestManagedInstall
}

/** At most one progress report per this many milliseconds; a phase change goes at once. */
export const PROGRESS_REPORT_INTERVAL_MS = 500

/** How long a check's "finished" marker is kept (`.commands/`): far past any restart. */
export const CHECK_MARKER_RETENTION_MS = 7 * 24 * 60 * 60_000

/** The most characters of the machine's own words a result carries. */
const DETAIL_MAX = 2000

interface RunningInstall {
  progress: InstallProgress
}

/** A command's run, as the machine command runner takes it. */
export type HarnessCommandOutcome = CommandRunOutcome
type Result = HarnessCommandResult

/** What the command that runs an action hands it. */
export interface HarnessCommandRun {
  readonly commandId: string
  /** Raised by a person's cancel (an install only) or the command's own time limit. */
  readonly signal?: AbortSignal
}

const cut = (text: string): string =>
  text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 3)}...` : text

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const succeeded = (result: Result): HarnessCommandOutcome => ({ state: 'succeeded', result })

/** A failure with a reason name and, when there is one, the machine's own words. */
const failed = (reason: string, detail?: string): HarnessCommandOutcome => ({
  state: 'failed',
  reason,
  ...(detail ? { result: { detail: cut(detail) } satisfies Result } : {}),
})

/** The reason name of an install or check outcome that installed nothing. */
function installFailure(result: {
  outcome: string
  error?: string
  reason?: string
}): HarnessCommandOutcome {
  const detail = result.error ?? result.reason
  switch (result.outcome) {
    case 'busy':
    case 'not-managed':
    case 'not-installable':
    case 'check-failed':
    case 'vendor-updated':
    case 'nothing-to-go-back-to':
      return failed(result.outcome, detail)
    case 'failed':
      return failed('install-failed', detail)
    default:
      return failed('error', detail ?? result.outcome)
  }
}

/** Machine-local actions. The server stores them as commands and makes no release decision. */
export class HarnessInstalls {
  private readonly installing = new Map<BuiltinHarnessKind, RunningInstall>()
  private progressTimer: ReturnType<typeof setTimeout> | undefined
  private lastProgressReport = Number.NEGATIVE_INFINITY
  constructor(private readonly options: HarnessInstallsOptions) {}

  private get harnessesDir(): string {
    return this.options.harnessesDir ?? defaultHarnessesDir()
  }

  inventory(inventory: Inventory): Inventory {
    if (!this.installing.size) return inventory
    return {
      ...inventory,
      agents: inventory.agents.map((agent) => {
        const running = this.installing.get(agent.kind)
        if (!running) return agent
        return {
          ...agent,
          install: {
            ...agent.install,
            managed: {
              paused: false,
              ...agent.install?.managed,
              installing: {
                ...(agent.install?.managed?.latest
                  ? { version: agent.install.managed.latest }
                  : {}),
                progress: { ...running.progress },
              },
            },
          },
        }
      }),
    }
  }

  // ---- the two machine queries (POD-8026) -------------------------------------------------------

  /** `home-info` and `changes`: read only, nothing reported. */
  async query(
    action: 'home-info' | 'changes',
    harness: BuiltinHarnessKind,
  ): Promise<HarnessActionResult> {
    try {
      if (action === 'changes') {
        return { ok: true, changes: listHomeEditRecords(harness, this.harnessesDir) }
      }
      const home = HomeHarness.safeParse(harness)
      if (!home.success || !this.options.homes)
        return { ok: false, error: 'This harness has no separate Podium home.' }
      return { ok: true, ...(await inspectPodiumHome(this.options.homes, home.data)) }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  // ---- the commands ----------------------------------------------------------------------------

  /** `harness.install`: Podium's copy of the harness, the release the vendor names now. */
  async install(
    harness: BuiltinHarnessKind,
    run: HarnessCommandRun,
  ): Promise<HarnessCommandOutcome> {
    if (this.installing.has(harness)) return failed('already-installing')
    const running: RunningInstall = { progress: { phase: 'download' } }
    this.installing.set(harness, running)
    try {
      return await this.installNow(harness, run)
    } catch (error) {
      return failed('error', errorText(error))
    } finally {
      this.installing.delete(harness)
      if (!this.installing.size) {
        clearTimeout(this.progressTimer)
        this.progressTimer = undefined
      }
      await this.report(harness)
    }
  }

  /**
   * `harness.check`: ask the vendor now, and install a newer release. Writes its "finished"
   * marker when it installed nothing, for its restart check ({@link checkAfterRestart}).
   */
  async check(harness: BuiltinHarnessKind, run: HarnessCommandRun): Promise<HarnessCommandOutcome> {
    try {
      const [result] = await this.options.updater.checkNow(harness, { commandId: run.commandId })
      if (!result) return failed('error', 'The machine returned no check result.')
      switch (result.outcome) {
        case 'installed':
          return succeeded({ outcome: 'installed', installed: true, version: result.version })
        case 'no-update':
        case 'vendor-updated': {
          const found: Result = {
            outcome: result.outcome,
            installed: false,
            ...(result.outcome === 'no-update' ? { version: result.latest } : {}),
          }
          this.markChecked(run.commandId, found)
          return succeeded(found)
        }
        case 'cancelled':
          return failed('error', 'The check was stopped.')
        default:
          return installFailure(result)
      }
    } catch (error) {
      return failed('error', errorText(error))
    } finally {
      await this.report(harness)
    }
  }

  /** `harness.back`: the previous release becomes current; the newer one is rejected. */
  async back(harness: BuiltinHarnessKind): Promise<HarnessCommandOutcome> {
    try {
      const result = await this.options.updater.goBack(harness)
      return result.outcome === 'went-back'
        ? succeeded({ outcome: result.outcome, version: result.version })
        : installFailure(result)
    } catch (error) {
      return failed('error', errorText(error))
    } finally {
      await this.report(harness)
    }
  }

  /** `harness.pause` and `harness.resume`: a flag in the ledger, the same each time. */
  async setPaused(harness: BuiltinHarnessKind, paused: boolean): Promise<HarnessCommandOutcome> {
    try {
      const result = this.options.updater.setPaused(harness, paused)
      return result.outcome === 'set'
        ? succeeded({ outcome: paused ? 'paused' : 'resumed' })
        : installFailure(result)
    } catch (error) {
      return failed('error', errorText(error))
    } finally {
      await this.report(harness)
    }
  }

  /** `harness.take-settings`: fill the Podium home from the person's own folder again. */
  async takeSettings(harness: BuiltinHarnessKind): Promise<HarnessCommandOutcome> {
    try {
      if (!readManagedInstalls(this.harnessesDir).harnesses.has(harness))
        return failed('not-installed')
      const home = HomeHarness.safeParse(harness)
      if (!home.success || !this.options.podiumHomes) return failed('no-home')
      const result = await this.options.podiumHomes.takeMySettings(home.data)
      return 'error' in result
        ? failed('settings-failed', result.error)
        : succeeded({ outcome: 'settings-taken' })
    } catch (error) {
      return failed('error', errorText(error))
    } finally {
      await this.report(harness)
    }
  }

  /**
   * `harness.remove-changes`: undo Podium's recorded edits in the person's own folder. The
   * result lists each file by path and kind of edit, never its earlier content. A run again
   * after a restart finds the edits it already undid gone from the record.
   */
  async removeChanges(harness: BuiltinHarnessKind): Promise<HarnessCommandOutcome> {
    try {
      const undone = await removeHomeEditRecords(harness, this.harnessesDir)
      const changes: HarnessCommandChange[] = undone
        .slice(0, HARNESS_COMMAND_CHANGES_MAX)
        .map((item) => ({
          id: item.record.id,
          path: item.record.file.slice(0, 4096),
          kind: item.record.edit.kind,
          status: item.status,
          ...('reason' in item && item.reason ? { reason: item.reason.slice(0, 1000) } : {}),
        }))
      return succeeded({ outcome: 'changes-removed', changes })
    } catch (error) {
      return failed('error', errorText(error))
    } finally {
      await this.report(harness)
    }
  }

  /** `harness.remove`: Podium's copy goes once its running sessions exit. */
  async remove(harness: BuiltinHarnessKind): Promise<HarnessCommandOutcome> {
    try {
      const result = removeManagedInstall(harness, this.harnessesDir)
      if (result.outcome === 'busy') return failed('busy')
      return succeeded({
        outcome: result.outcome,
        ...(result.pendingSessions ? { pendingSessions: result.pendingSessions } : {}),
      })
    } catch (error) {
      return failed('error', errorText(error))
    } finally {
      await this.report(harness)
    }
  }

  /** `harness.remove-home`: delete the Podium home, if it holds just the conversations shown. */
  async removeHome(
    harness: BuiltinHarnessKind,
    confirmed: readonly string[] | undefined,
  ): Promise<HarnessCommandOutcome> {
    try {
      const home = HomeHarness.safeParse(harness)
      if (!home.success || !this.options.homes) return failed('no-home')
      if (!confirmed) return failed('unconfirmed')
      if (readManagedInstalls(this.harnessesDir).harnesses.has(harness))
        return failed('home-in-use')
      try {
        await removePodiumHome(this.options.homes, home.data, this.harnessesDir, [...confirmed])
      } catch (error) {
        const text = errorText(error)
        return /conversations in this home changed/i.test(text)
          ? failed('home-changed')
          : failed('error', text)
      }
      return succeeded({ outcome: 'home-removed' })
    } finally {
      await this.report(harness)
    }
  }

  // ---- after a daemon restart ------------------------------------------------------------------

  /**
   * An install the restart cut off: the published release whose receipt names this command
   * succeeded; a staging folder whose marker names it is removed and the command ends
   * `interrupted`; neither, `interrupted` too.
   */
  installAfterRestart(harness: BuiltinHarnessKind, commandId: string): CommandCheckOutcome {
    const trace = findCommandInstall(harness, commandId, { harnessesDir: this.harnessesDir })
    if (trace.published) {
      removeCommandStaging(trace)
      return succeeded({ outcome: 'installed', version: trace.published.version })
    }
    removeCommandStaging(trace)
    return { state: 'failed', reason: 'interrupted' }
  }

  /** A check the restart cut off: as an install, or a "finished" marker that it found nothing. */
  checkAfterRestart(harness: BuiltinHarnessKind, commandId: string): CommandCheckOutcome {
    const trace = findCommandInstall(harness, commandId, { harnessesDir: this.harnessesDir })
    removeCommandStaging(trace)
    if (trace.published) {
      return succeeded({ outcome: 'installed', installed: true, version: trace.published.version })
    }
    const marker = this.checkedMarker(commandId)
    return marker ? succeeded(marker) : { state: 'failed', reason: 'interrupted' }
  }

  /** A home removal the restart cut off: the home is gone, or the person asks again. */
  removeHomeAfterRestart(harness: BuiltinHarnessKind): CommandCheckOutcome {
    const home = HomeHarness.safeParse(harness)
    if (!home.success || !this.options.homes) return { state: 'failed', reason: 'no-home' }
    return this.options.homes.get(podiumHomeId(home.data)) === undefined
      ? succeeded({ outcome: 'home-removed' })
      : { state: 'failed', reason: 'interrupted' }
  }

  // ---- inside ----------------------------------------------------------------------------------

  private async installNow(
    harness: BuiltinHarnessKind,
    run: HarnessCommandRun,
  ): Promise<HarnessCommandOutcome> {
    const signal = run.signal
    // A fresh wave also notices a personal copy installed since the last report.
    const snapshot = await this.options.runtime.refresh()
    void this.report(harness)
    if (signal?.aborted) return { state: 'cancelled' }
    const own = snapshot.executables.has(harness)
      ? true
      : snapshot.inventory.agents.find((agent) => agent.kind === harness)?.installed === null
        ? null
        : false
    let result: Awaited<ReturnType<typeof requestManagedInstall>>
    try {
      result = await (this.options.install ?? requestManagedInstall)(harness, own, {
        platform: snapshot.inventory.os,
        arch: snapshot.inventory.arch,
        harnessesDir: this.harnessesDir,
        commandEnv: snapshot.commandEnvironment.env,
        requestedBy: 'person',
        commandId: run.commandId,
        ...(signal ? { signal } : {}),
        onProgress: (progress) => this.progress(harness, progress),
      })
    } catch (error) {
      // The section 4.7 admission refuses before anything is touched (a personal copy, an
      // unsupported platform); its words say what to do.
      return failed('install-refused', errorText(error))
    }
    if (result.outcome === 'cancelled') return { state: 'cancelled' }
    if (result.outcome !== 'installed') return installFailure(result)
    // Published: too late to cancel. Making the Podium home ready is the last of setup.
    this.progress(harness, { phase: 'setup' })
    await this.options.podiumHomes?.reconcile((kind) => kind === harness)
    return succeeded({ outcome: 'installed', version: result.version })
  }

  /** `<harnesses>/.commands/<hash of the id>.json`: a check that finished and installed nothing. */
  private checkMarkerPath(commandId: string): string {
    const name = createHash('sha256').update(commandId).digest('hex').slice(0, 32)
    return join(this.harnessesDir, '.commands', `${name}.json`)
  }

  private markChecked(commandId: string, found: Result): void {
    try {
      const dir = join(this.harnessesDir, '.commands')
      mkdirSync(dir, { recursive: true })
      this.dropOldMarkers(dir)
      writeFileSync(this.checkMarkerPath(commandId), `${JSON.stringify({ commandId, found })}\n`)
    } catch (error) {
      // Without the marker a restart before the result reads `interrupted`: the person asks again.
      log.warn('could not keep a check marker', { error: errorText(error) })
    }
  }

  private checkedMarker(commandId: string): Result | undefined {
    try {
      const parsed = JSON.parse(readFileSync(this.checkMarkerPath(commandId), 'utf8')) as {
        commandId?: unknown
        found?: Result
      }
      return parsed.commandId === commandId ? parsed.found : undefined
    } catch {
      return undefined
    }
  }

  private dropOldMarkers(dir: string): void {
    const before = Date.now() - CHECK_MARKER_RETENTION_MS
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      try {
        if (statSync(path).mtimeMs < before) rmSync(path, { force: true })
      } catch {
        // Gone already.
      }
    }
  }

  /** Record an install's progress; report it at once on a phase change, else throttled. */
  private progress(harness: BuiltinHarnessKind, progress: InstallProgress): void {
    const running = this.installing.get(harness)
    if (!running) return
    const phaseChanged = running.progress.phase !== progress.phase
    running.progress = { ...progress }
    const wait = this.lastProgressReport + PROGRESS_REPORT_INTERVAL_MS - Date.now()
    if (phaseChanged || wait <= 0) {
      this.flushProgress()
      return
    }
    this.progressTimer ??= setTimeout(() => this.flushProgress(), wait)
  }

  private flushProgress(): void {
    clearTimeout(this.progressTimer)
    this.progressTimer = undefined
    if (!this.installing.size) return
    this.lastProgressReport = Date.now()
    void (async () => {
      try {
        await (this.options.reportProgress ?? this.options.report)()
      } catch (error) {
        log.warn('install progress report failed', { error })
      }
    })()
  }

  private async report(harness: BuiltinHarnessKind): Promise<void> {
    try {
      await this.options.report()
    } catch (error) {
      log.warn('inventory after a harness action failed', { harness, error })
    }
  }
}
