/**
 * ACTIVATING A BROWSER SETUP FROM A PROCESS NOTHING SUPERVISES (POD-7924).
 *
 * An install without a terminal ends by telling the operator to run `podium`. That
 * process serves the setup page on loopback, in the foreground, with no supervising
 * parent, so the server has no coordinator restart and "Restart Podium now" used to
 * be refused with no command to run. This is that process's answer instead: hand the
 * activation to a detached `podium restart`, which stops this process
 * (PODIUM_RESTART_AFTER_PID) and starts the install the saved setup describes,
 * installing its systemd unit on the first run.
 *
 * Decided at CALL time, from the config on disk: the setup page writes `persistence`
 * a moment before the operator clicks. An install that names no persistence is not
 * headless-managed (a container running the binary, the desktop sidecar), and
 * `podium restart` would only kill it, so the answer there is `unavailable`.
 */
import type { PodiumConfig } from '@podium/runtime/config'

export const RESTART_AFTER_PID_ENV = 'PODIUM_RESTART_AFTER_PID'

export interface ActivationHandoffDeps {
  /** This process, which the `podium restart` it spawns replaces. */
  pid: number
  config: () => Pick<PodiumConfig, 'mode' | 'persistence'>
  /** Spawn `podium restart`, detached, with `env` added to its environment. */
  spawnRestart: (env: NodeJS.ProcessEnv) => void | Promise<void>
}

export function createActivationHandoff(
  deps: ActivationHandoffDeps,
): () => Promise<'handed-off' | 'unavailable'> {
  return async () => {
    const { mode, persistence } = deps.config()
    if (mode !== 'all-in-one' && mode !== 'server') return 'unavailable'
    if (persistence !== 'systemd' && persistence !== 'detached') return 'unavailable'
    await deps.spawnRestart({ [RESTART_AFTER_PID_ENV]: String(deps.pid) })
    return 'handed-off'
  }
}

/** The production spawn: detached, unsupervised, logging to ~/.podium/logs/restart.log. */
export async function spawnDetachedRestart(extraEnv: NodeJS.ProcessEnv): Promise<void> {
  const { spawn } = await import('node:child_process')
  const { mkdirSync, openSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { logDir } = await import('@podium/runtime/run-registry')
  const { unsupervisedEnv } = await import('@podium/runtime/supervisor')
  const { selfInvocation } = await import('./cli-spawn')
  mkdirSync(logDir(), { recursive: true })
  const fd = openSync(join(logDir(), 'restart.log'), 'a')
  const { cmd, args } = selfInvocation('restart')
  const env: NodeJS.ProcessEnv = { ...unsupervisedEnv(process.env), ...extraEnv }
  delete env.NOTIFY_SOCKET
  const child = spawn(cmd, args, { detached: true, stdio: ['ignore', fd, fd], env })
  child.unref()
}
