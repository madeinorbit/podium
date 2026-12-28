/**
 * A SANDBOX'S GIT CALLS ON ITS MACHINE LINK (POD-9341), as the relay wires them. Each gets one
 * answer. A failure is logged with the machine and the error's class only, and answered with a
 * sentence, so git ends instead of waiting. The login's frame is refused at the send unless the
 * link may carry a login file (`MachinesService.toMachine`); then the daemon hears why.
 */
import { createLogger, type Logger } from '@podium/logger'
import type { MachineId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import type { SandboxGitDaemonPort } from '../../gateway/daemon-ports'
import type { SandboxGitService } from './service'

const FAILED = 'Podium could not look for a git login just now. Try again.'
const UNSAFE = 'Podium sends a git login only over an encrypted connection.'

export function sandboxGitLinkHandlers(deps: {
  readonly git: Pick<SandboxGitService, 'credential' | 'identity'>
  readonly toMachine: (machineId: MachineId, message: ControlMessage) => void | Promise<void>
  readonly log?: Pick<Logger, 'warn'>
}): SandboxGitDaemonPort {
  const log = deps.log ?? createLogger('server:sandbox-git')
  const failed = (what: string, machineId: MachineId, error: unknown): void =>
    log.warn(what, { machineId, error: error instanceof Error ? error.name : typeof error })
  const send = async (machineId: MachineId, message: ControlMessage): Promise<boolean> => {
    try {
      await deps.toMachine(machineId, message)
      return true
    } catch (error) {
      failed('a git answer was not sent', machineId, error)
      return false
    }
  }
  return {
    onCredentialRequest: async (machineId, { requestId, ask }) => {
      const refuse = (reason: string): ControlMessage => ({
        type: 'gitCredential',
        requestId,
        ok: false,
        reason,
      })
      let message: ControlMessage
      try {
        const answer = await deps.git.credential(machineId, ask)
        message = answer.ok
          ? { type: 'gitCredential', requestId, ok: true, ...answer.login }
          : refuse(answer.reason)
      } catch (error) {
        failed('a git login request failed', machineId, error)
        message = refuse(FAILED)
      }
      const carried = 'password' in message
      if (!(await send(machineId, message)) && carried) await send(machineId, refuse(UNSAFE))
    },
    onIdentityRequest: async (machineId, { requestId }) => {
      try {
        const identity = await deps.git.identity(machineId)
        await send(machineId, {
          type: 'gitIdentity',
          requestId,
          ...(identity ? { ok: true, ...identity } : { ok: false, reason: 'not a sandbox' }),
        })
      } catch (error) {
        failed('a git identity request failed', machineId, error)
        await send(machineId, { type: 'gitIdentity', requestId, ok: false, reason: FAILED })
      }
    },
  }
}
