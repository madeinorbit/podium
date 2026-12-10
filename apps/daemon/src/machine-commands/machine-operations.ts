/**
 * AN OPERATION ON THIS MACHINE THAT A PERSON APPROVED, ON THE MACHINE (POD-8076): the machine
 * commands `machine.update`, `machine.channel`, `machine.stop` and `machine.set-server`.
 *
 * An agent asked for it with `podium approval`, its person approved it, and the server stored
 * the command with the decision. Each runs the podium binary with the fixed argument list of
 * `approvalArgv` (`podium update`, `podium channel <target>`, `podium stop`,
 * `podium set-server <target>`); nothing else reaches a command line. The output's last
 * {@link MACHINE_OPERATION_OUTPUT_MAX} characters go into the result.
 *
 * - TIME: {@link MACHINE_OPERATION_LIMIT_MS} after the start here; then the binary is stopped and
 *   the command ends `failed` `timed-out`. Before the hand-over the server's start-by holds.
 * - `machine.update`: exit 0 → `succeeded { updated: false }` (already current); exit 10 →
 *   `succeeded { updated: true }` (it updated; the daemon restarts, often before it can report).
 *   RESTART (`check`): this daemon's version differs from the body's `fromVersion` → `succeeded
 *   { updated: true }`; the same version → `unknown` `not-updated` ("it may not have run").
 * - `machine.channel`: exit 0 → `succeeded`. RESTART: the configured channel is the target →
 *   `succeeded`; else `unknown` `not-switched`.
 * - `machine.stop`: answers `succeeded { scheduled: true }` and starts `podium stop` outside this
 *   daemon's service {@link STOP_START_DELAY_S} s later, so the result is stored and leaves first.
 *   RESTART: `succeeded`: a daemon that starts again with this command `running` was stopped.
 * - `machine.set-server`: exit 0 → `succeeded`. `podium set-server` writes the configuration and
 *   nothing else; this daemon reports to the server that sent the command until its next start,
 *   so the result leaves first. RESTART: the configured server is the target's → `succeeded`;
 *   else `unknown` `not-switched`.
 *
 * The kinds need this daemon's version, so the daemon registers them on its own kinds when it
 * starts (`daemon.ts`), with {@link registerMachineOperationKinds}.
 */
import { execFile, spawn, spawnSync } from 'node:child_process'
import type { ApprovalOp } from '@podium/protocol'
import {
  MACHINE_OPERATION_OUTPUT_MAX,
  MachineChannelCommandBody,
  type MachineOperationCommandResult,
  MachineSetServerCommandBody,
  MachineStopCommandBody,
  MachineUpdateCommandBody,
} from '@podium/protocol/daemon'
import { approvalArgv, podiumBin } from '../control/approvals'
import type { CommandCheckOutcome, CommandKinds, CommandRunOutcome } from './kinds'
import { carriedEnv, hasSystemdRun } from './uninstall'

/** The daemon's own limit for one operation, after its start here. */
export const MACHINE_OPERATION_LIMIT_MS = 300_000

/** Seconds between a stop's result and the stop. */
export const STOP_START_DELAY_S = 5

/** What the podium binary did. */
export interface OperationRun {
  /** `null` when it did not exit by itself (killed, or never started). */
  readonly exitCode: number | null
  readonly output: string
  readonly timedOut: boolean
  /** It could not be started at all (no such binary). */
  readonly notStarted?: boolean
}

export interface MachineOperationDeps {
  /** This daemon's version (`build.appVersion`). */
  readonly appVersion: string | undefined
  /** The podium binary to run; default {@link podiumBin}. Tests run a fake one. */
  readonly bin?: string
  /** The limit after the start; tests make it short. */
  readonly limitMs?: number
  /** Start `podium <args>` outside this daemon's service, after `delayS`; throws when it cannot. */
  readonly launchDetached?: (command: string, args: readonly string[], delayS: number) => void
  /** The update channel configured now. */
  readonly configuredChannel?: () => string | undefined
  /** The server URL configured now. */
  readonly configuredServerUrl?: () => string | undefined
  /** The server URL `podium set-server <target>` stores; throws for a target that names none. */
  readonly serverUrlOf?: (target: string) => string
}

/** The last {@link MACHINE_OPERATION_OUTPUT_MAX} characters, and whether the start was cut. */
export function outputTail(text: string): { output: string; truncated?: true } {
  const trimmed = text.trim()
  return trimmed.length <= MACHINE_OPERATION_OUTPUT_MAX
    ? { output: trimmed }
    : { output: trimmed.slice(-MACHINE_OPERATION_OUTPUT_MAX), truncated: true }
}

/** Run the podium binary with `args`, for at most `limitMs`. Never throws. */
export function runPodium(bin: string, args: readonly string[], limitMs: number) {
  return new Promise<OperationRun>((resolve) => {
    execFile(
      bin,
      [...args],
      { timeout: limitMs, maxBuffer: 1024 * 1024, killSignal: 'SIGTERM' },
      (error, stdout, stderr) => {
        const output = `${stdout ?? ''}${stderr ? `\n${stderr}` : ''}`.trim()
        if (!error) {
          resolve({ exitCode: 0, output, timedOut: false })
          return
        }
        const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
        if (typeof e.code === 'number') {
          resolve({ exitCode: e.code, output: output || e.message, timedOut: false })
          return
        }
        if (e.killed === true || e.signal) {
          resolve({ exitCode: null, output, timedOut: true })
          return
        }
        resolve({ exitCode: null, output: output || e.message, timedOut: false, notStarted: true })
      },
    )
  })
}

/**
 * Start `<command> <args>` outside this daemon's service, `delayS` later: a transient user unit
 * under systemd (its own cgroup, so stopping Podium's units leaves it running), otherwise a
 * detached process in its own session. The pattern of the machine menu's uninstall.
 */
export function launchDetachedPodium(
  command: string,
  args: readonly string[],
  delayS: number,
): void {
  const env = carriedEnv(process.env)
  if (hasSystemdRun()) {
    const result = spawnSync(
      'systemd-run',
      [
        '--user',
        '--collect',
        '--quiet',
        `--unit=podium-${args[0] ?? 'operation'}-${Date.now()}`,
        `--on-active=${delayS}`,
        ...Object.entries(env).map(([key, value]) => `--setenv=${key}=${value}`),
        command,
        ...args,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' },
    )
    if (result.status !== 0) {
      throw new Error(`systemd-run refused it: ${result.stderr?.trim() || result.status}`)
    }
    return
  }
  const child = spawn(
    '/bin/sh',
    ['-c', `sleep ${delayS}; exec "$@"`, 'podium-operation', command, ...args],
    {
      detached: true,
      stdio: 'ignore',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '', ...env },
    },
  )
  child.unref()
}

const resultOf = (run: OperationRun, extra: Partial<MachineOperationCommandResult> = {}) =>
  ({
    ...outputTail(run.output),
    exitCode: run.exitCode,
    ...extra,
  }) satisfies MachineOperationCommandResult

/** How a finished run ends the command; `succeededOn` maps the exits that are success. */
function ended(
  run: OperationRun,
  succeededOn: (exitCode: number) => Partial<MachineOperationCommandResult> | undefined,
): CommandRunOutcome {
  if (run.timedOut) return { state: 'failed', reason: 'timed-out', result: resultOf(run) }
  if (run.notStarted) return { state: 'failed', reason: 'launch-failed', result: resultOf(run) }
  const success = run.exitCode === null ? undefined : succeededOn(run.exitCode)
  if (success !== undefined) return { state: 'succeeded', result: resultOf(run, success) }
  return { state: 'failed', reason: 'exit-nonzero', result: resultOf(run) }
}

const NOTHING = { output: '', exitCode: null } satisfies MachineOperationCommandResult

/** The real reads of this machine's configuration. */
async function realConfig(): Promise<
  Required<Pick<MachineOperationDeps, 'configuredChannel' | 'configuredServerUrl' | 'serverUrlOf'>>
> {
  const [{ loadConfig }, { serverTargetOf }] = await Promise.all([
    import('@podium/runtime/config'),
    import('@podium/runtime/setup'),
  ])
  return {
    configuredChannel: () => loadConfig().updateChannel ?? 'stable',
    configuredServerUrl: () => loadConfig().serverUrl,
    serverUrlOf: (target) => serverTargetOf(target).serverUrl,
  }
}

/** Register the four kinds on this daemon's kinds. */
export function registerMachineOperationKinds(
  kinds: CommandKinds,
  deps: MachineOperationDeps,
): void {
  const limitMs = deps.limitMs ?? MACHINE_OPERATION_LIMIT_MS
  const bin = () => deps.bin ?? podiumBin()
  const run = async (op: ApprovalOp) => await runPodium(bin(), approvalArgv(op), limitMs)
  const config = async () => ({ ...(await realConfig()), ...withoutUndefined(deps) })

  kinds.register<MachineUpdateCommandBody>('machine.update', {
    schema: MachineUpdateCommandBody,
    run: async () =>
      ended(await run({ kind: 'update' }), (exit) =>
        exit === 0 ? { updated: false } : exit === 10 ? { updated: true } : undefined,
      ),
    onRestart: {
      check: async (body): Promise<CommandCheckOutcome> => {
        if (body.fromVersion === undefined || deps.appVersion === undefined) {
          return { state: 'unknown', reason: 'no-version' }
        }
        return deps.appVersion !== body.fromVersion
          ? { state: 'succeeded', result: { ...NOTHING, updated: true } }
          : { state: 'unknown', reason: 'not-updated' }
      },
    },
  })

  kinds.register<MachineChannelCommandBody>('machine.channel', {
    schema: MachineChannelCommandBody,
    run: async (body) =>
      ended(await run({ kind: 'channel', target: body.target }), (exit) =>
        exit === 0 ? {} : undefined,
      ),
    onRestart: {
      check: async (body): Promise<CommandCheckOutcome> =>
        (await config()).configuredChannel() === body.target
          ? { state: 'succeeded', result: NOTHING }
          : { state: 'unknown', reason: 'not-switched' },
    },
  })

  kinds.register<MachineStopCommandBody>('machine.stop', {
    schema: MachineStopCommandBody,
    run: async () => {
      try {
        ;(deps.launchDetached ?? launchDetachedPodium)(
          bin(),
          approvalArgv({ kind: 'stop' }),
          STOP_START_DELAY_S,
        )
      } catch (error) {
        return {
          state: 'failed',
          reason: 'launch-failed',
          result: {
            ...outputTail(error instanceof Error ? error.message : String(error)),
            exitCode: null,
          },
        }
      }
      return { state: 'succeeded', result: { ...NOTHING, scheduled: true } }
    },
    // It ran: the stop is what ended the daemon that held it.
    onRestart: {
      check: async (): Promise<CommandCheckOutcome> => ({
        state: 'succeeded',
        result: { ...NOTHING, scheduled: true },
      }),
    },
  })

  kinds.register<MachineSetServerCommandBody>('machine.set-server', {
    schema: MachineSetServerCommandBody,
    run: async (body) =>
      ended(await run({ kind: 'set-server', target: body.target }), (exit) =>
        exit === 0 ? {} : undefined,
      ),
    onRestart: {
      check: async (body): Promise<CommandCheckOutcome> => {
        const read = await config()
        let wanted: string
        try {
          wanted = read.serverUrlOf(body.target)
        } catch {
          return { state: 'unknown', reason: 'not-switched' }
        }
        return read.configuredServerUrl() === wanted
          ? { state: 'succeeded', result: NOTHING }
          : { state: 'unknown', reason: 'not-switched' }
      },
    },
  })
}

/** The configuration reads a test hands in, over the real ones. */
function withoutUndefined(
  deps: MachineOperationDeps,
): Partial<
  Pick<MachineOperationDeps, 'configuredChannel' | 'configuredServerUrl' | 'serverUrlOf'>
> {
  return {
    ...(deps.configuredChannel ? { configuredChannel: deps.configuredChannel } : {}),
    ...(deps.configuredServerUrl ? { configuredServerUrl: deps.configuredServerUrl } : {}),
    ...(deps.serverUrlOf ? { serverUrlOf: deps.serverUrlOf } : {}),
  }
}
