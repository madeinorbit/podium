/**
 * WHY A RUN FAILED, FOR A PERSON (POD-7680): one sentence from how a `session.run` (or a command
 * of the same family) ended. Database only, so an end handler in any process reads it.
 */
import { commandReasonText, sessionRunStatus } from '@podium/protocol/command-status'
import type { MachineCommandView } from '../machine-commands'

export function runFailureText(command: Pick<MachineCommandView, 'state' | 'reason'>): string {
  const reason = command.reason
  if (reason) {
    const text = commandReasonText(sessionRunStatus, reason)
    if (text !== undefined) return text
    // The daemon's failure detail (for example a missing executable) is already a person's
    // text. Hand-over refusals use declared names; no second lookup of stored text is needed.
    if (
      command.state !== 'cancelled' &&
      command.state !== 'unknown' &&
      command.state !== 'expired'
    ) {
      return reason
    }
  }
  const fallback =
    command.state === 'cancelled'
      ? // The daemon may already have made the work folder before cancelling the process start.
        // Only an explicit `cancel-requested` above promises that nothing was done.
        'start-cancelled'
      : command.state === 'expired'
        ? 'start-by-passed'
        : command.state === 'skipped'
          ? 'skipped'
          : command.state === 'unknown'
            ? 'start-lost'
            : 'start-failed'
  return commandReasonText(sessionRunStatus, fallback) ?? sessionRunStatus.reasons['start-failed']
}
