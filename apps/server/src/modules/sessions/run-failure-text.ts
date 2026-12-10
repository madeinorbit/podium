/**
 * WHY A RUN FAILED, FOR A PERSON (POD-7680): one sentence from how a `session.run` (or a command
 * of the same family) ended. Database only, so an end handler in any process reads it.
 */
import type { MachineCommandView } from '../machine-commands'
import { NO_LONGER_ALLOWED } from './lifecycle-controller'

export function runFailureText(command: Pick<MachineCommandView, 'state' | 'reason'>): string {
  const reason = command.reason ?? undefined
  switch (command.state) {
    case 'cancelled':
      return reason && reason !== 'cancel-requested'
        ? `the start was cancelled (${reason})`
        : 'the start was cancelled'
    case 'unknown':
      return `the machine lost the start (${reason ?? 'unknown'})`
    case 'expired':
      return 'the machine could not be reached'
    default:
      if (reason === 'access-ended') return NO_LONGER_ALLOWED
      return reason ?? 'the session could not be started'
  }
}
