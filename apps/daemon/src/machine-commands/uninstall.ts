/**
 * THE MACHINE COMMAND `machine.uninstall`: THE MACHINE MENU'S "UNINSTALL PODIUM" (managed installs
 * §12 item 14; POD-8116).
 *
 * The server stores the command; this daemon gets it when it is connected, however long after.
 * Its run, one whole command:
 * 1. refuses when it cannot leave on its own: the desktop app supervises it (the app would start
 *    it again), `desktop-supervised`; or this instance runs the server too, `server-mode`. Only
 *    this daemon knows either;
 * 2. undoes the edits Podium made in the person's harness folders, so the result carries each
 *    edit's outcome (`edits-unreadable` when the record of edits cannot be read: nothing done);
 * 3. writes its MARKER `command-markers/uninstall-<command id>.json` in the state directory
 *    (`launching`), starts `podium uninstall --yes` OUTSIDE its own service, a few seconds later,
 *    and marks it `scheduled`; the delay lets the result leave through the outbox first, and
 *    stopping the services (this daemon with them) does not stop the uninstall
 *    (`launch-failed`, the outcomes kept, when it could not start);
 * 4. answers `succeeded` `{ scheduled: true, outcomes, removesState }`.
 *
 * AFTER A RESTART (`onRestart: { check }`), never a second uninstall: a `scheduled` marker →
 * `succeeded` `{ scheduled: true }`; anything else (no marker: the run may have undone the edits
 * and died; a `launching` marker: the start may or may not have happened) → `unknown`
 * `interrupted`. What the daemon can see after each step: after (2) nothing but the empty record
 * of edits, which a person's own `podium uninstall` would leave too, so it decides nothing; after
 * the marker, the marker.
 *
 * NO LIMIT OF ITS OWN: the undo is local file work and the start returns at once. A cancel only
 * counts before the run began (the kind's cancel is `before-start`).
 *
 * `podium uninstall` then stops the services and sessions, runs the undo again (anything a session
 * started since is caught there; a kept edit is reported the same way again), removes the service
 * units, and removes Podium's files when every edit was restored or `force` was asked for.
 */

import { spawn, spawnSync } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger } from '@podium/logger'
import {
  everyEditRestored,
  MachineUninstallCommandBody,
  type MachineUninstallCommandResult,
  UNINSTALL_OUTCOMES_MAX,
  type UninstallEditOutcome,
} from '@podium/protocol'
import { COMMAND_MARKERS_FOLDER } from './clone'
import {
  type CommandCheckOutcome,
  type CommandKindDefinition,
  type CommandRunContext,
  type CommandRunOutcome,
  registerCommandKind,
} from './kinds'

const log = createLogger('daemon:uninstall')

/** Seconds between the answer and the start of the removal. */
export const UNINSTALL_START_DELAY_S = 5

/** The environment a removal needs to find this instance's folders. */
const CARRIED_ENV = [
  'PODIUM_INSTANCE',
  'PODIUM_STATE_DIR',
  'PODIUM_HOME',
  'XDG_STATE_HOME',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
] as const

export interface UninstallLaunch {
  /** The `podium` command, as argv, without the `uninstall` arguments. */
  command: string[]
  /** `PODIUM_*` and `XDG_*` values the removal must see. */
  env: Record<string, string>
}

export interface MachineUninstallDeps {
  env: NodeJS.ProcessEnv
  /** The daemon's state directory, where the marker lives. */
  stateDir(): string
  /** The instance's configured mode; `server` and `all-in-one` refuse. */
  mode(): string | undefined
  undoAll(): Promise<UninstallEditOutcome[]>
  /** Start the removal; throws when it could not be started. */
  launch(launch: UninstallLaunch, args: string[]): void
  /** The `podium` argv this daemon runs from. */
  command(): string[]
}

/** The `podium` this daemon runs from: the packaged binary, or the source entry through Bun. */
export function podiumCommand(
  execPath: string = process.execPath,
  moduleUrl: string = import.meta.url,
): string[] {
  if (/\/\$bunfs\/|\/(?:~|%7E)BUN\//i.test(moduleUrl)) return [execPath]
  const entry = fileURLToPath(new URL('../../../../scripts/cli.ts', moduleUrl))
  return [execPath, '--conditions=@podium/source', entry]
}

export function carriedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const carried: Record<string, string> = {}
  for (const key of CARRIED_ENV) {
    const value = env[key]
    if (value) carried[key] = value
  }
  return carried
}

export function hasSystemdRun(): boolean {
  return spawnSync('systemd-run', ['--user', '--version'], { stdio: 'ignore' }).status === 0
}

/**
 * Start the removal outside this daemon's service: a transient user unit
 * under systemd (its own cgroup, so stopping Podium's units leaves it
 * running), otherwise a detached process in its own session.
 */
export function launchUninstall(launch: UninstallLaunch, args: string[]): void {
  const argv = [...launch.command, 'uninstall', ...args]
  if (hasSystemdRun()) {
    const unit = `podium-uninstall-${Date.now()}`
    const result = spawnSync(
      'systemd-run',
      [
        '--user',
        '--collect',
        '--quiet',
        `--unit=${unit}`,
        `--on-active=${UNINSTALL_START_DELAY_S}`,
        ...Object.entries(launch.env).map(([key, value]) => `--setenv=${key}=${value}`),
        ...argv,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' },
    )
    if (result.status !== 0)
      throw new Error(
        `systemd-run refused the uninstall: ${result.stderr?.trim() || result.status}`,
      )
    return
  }
  const child = spawn(
    '/bin/sh',
    ['-c', `sleep ${UNINSTALL_START_DELAY_S}; exec "$@"`, 'podium-uninstall', ...argv],
    {
      detached: true,
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '',
        ...launch.env,
      },
    },
  )
  child.unref()
}

const ERROR_MAX = 2000

const messageOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX)

/** What the marker says: the start was about to happen, or it happened. */
type MarkerState = 'launching' | 'scheduled'

interface UninstallMarker {
  readonly commandId: string
  readonly state: MarkerState
}

/** A marker file's name: the command id with anything a file name may not hold replaced. */
const markerName = (commandId: string): string =>
  `uninstall-${commandId.replace(/[^A-Za-z0-9._-]/gu, '_')}.json`

const failed = (reason: string, result?: MachineUninstallCommandResult): CommandRunOutcome => ({
  state: 'failed',
  reason,
  ...(result === undefined ? {} : { result }),
})

/** The kind on this daemon; `deps` default to the real machine, read when a command runs. */
export function machineUninstallCommand(
  deps: () => Promise<MachineUninstallDeps> = realDeps,
): CommandKindDefinition<MachineUninstallCommandBody> {
  const markerPath = (d: MachineUninstallDeps, commandId: string) =>
    join(d.stateDir(), COMMAND_MARKERS_FOLDER, markerName(commandId))

  const writeMarker = async (d: MachineUninstallDeps, commandId: string, state: MarkerState) => {
    await mkdir(join(d.stateDir(), COMMAND_MARKERS_FOLDER), { recursive: true, mode: 0o700 })
    const marker: UninstallMarker = { commandId, state }
    await writeFile(markerPath(d, commandId), `${JSON.stringify(marker)}\n`, { mode: 0o600 })
  }

  const readMarker = async (
    d: MachineUninstallDeps,
    commandId: string,
  ): Promise<UninstallMarker | undefined> => {
    try {
      const marker = JSON.parse(await readFile(markerPath(d, commandId), 'utf8')) as UninstallMarker
      return marker.state === 'launching' || marker.state === 'scheduled' ? marker : undefined
    } catch {
      return undefined
    }
  }

  const run = async (
    body: MachineUninstallCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    if (context.signal.aborted) return { state: 'cancelled' }
    const d = await deps()
    if (d.env.PODIUM_DESKTOP_SUPERVISED === '1') return failed('desktop-supervised')
    const mode = d.mode()
    if (mode === 'server' || mode === 'all-in-one') return failed('server-mode')
    let outcomes: UninstallEditOutcome[]
    try {
      outcomes = await d.undoAll()
    } catch (error) {
      log.warn('uninstall: the record of home edits could not be read', {
        error: messageOf(error),
      })
      return failed('edits-unreadable', { error: messageOf(error) })
    }
    const kept = outcomes.slice(0, UNINSTALL_OUTCOMES_MAX)
    const removesState = body.force === true || everyEditRestored(outcomes)
    try {
      // The marker first: a restart from here on finds it, and never starts a second removal.
      await writeMarker(d, context.commandId, 'launching')
      d.launch({ command: d.command(), env: carriedEnv(d.env) }, [
        '--yes',
        ...(body.force ? ['--force'] : []),
      ])
    } catch (error) {
      log.warn('uninstall: the removal could not be started', { error: messageOf(error) })
      await rm(markerPath(d, context.commandId), { force: true }).catch(() => undefined)
      return failed('launch-failed', { outcomes: kept, error: messageOf(error) })
    }
    // Started: from here a restart reports it scheduled. A failed write leaves `launching`,
    // which a restart answers `unknown`; the removal is on its way either way.
    await writeMarker(d, context.commandId, 'scheduled').catch((error: unknown) => {
      log.warn('uninstall: the marker could not be updated', { error: messageOf(error) })
    })
    log.info('uninstall: removal starts shortly', { edits: outcomes.length, removesState })
    return { state: 'succeeded', result: { scheduled: true, outcomes: kept, removesState } }
  }

  /** A command found `running` at a daemon start: see the header. */
  const check = async (
    _body: MachineUninstallCommandBody,
    context: CommandRunContext,
  ): Promise<CommandCheckOutcome> => {
    const d = await deps()
    const marker = await readMarker(d, context.commandId)
    if (marker?.state === 'scheduled') return { state: 'succeeded', result: { scheduled: true } }
    return { state: 'unknown', reason: 'interrupted' }
  }

  return { schema: MachineUninstallCommandBody, run, onRestart: { check } }
}

/** The real machine: this process's env, config, state directory, undo and launcher. */
async function realDeps(): Promise<MachineUninstallDeps> {
  const [{ loadConfig, resolveSetting, stateDir }, { undoAllHomeEditRecords }] = await Promise.all([
    import('@podium/runtime/config'),
    import('../home-edit-service'),
  ])
  return {
    env: process.env,
    stateDir: () => stateDir(),
    mode: () => resolveSetting('mode', loadConfig()).value,
    undoAll: async () =>
      (await undoAllHomeEditRecords()).map((outcome) => ({
        harness: outcome.record.harness,
        file: outcome.record.file,
        status: outcome.status,
        ...(outcome.status === 'restored' ? {} : { reason: outcome.reason }),
      })),
    launch: launchUninstall,
    command: () => podiumCommand(),
  }
}

registerCommandKind('machine.uninstall', machineUninstallCommand())
