/**
 * PRESSING STOP (POD-6397, POD-7675, POD-8016): a `session.interrupt` machine command, whose
 * record every client app reads to show "Interrupting…" until it ends.
 *
 * The record's result and error codes are what client apps read, and they are older than this
 * declaration, so the kind maps its command's end itself ({@link sessionInterruptStatus}'s
 * `outcome`):
 * - the daemon's `stopped`: succeeded, `{ ended: 'stopped', requested: 'protocol' }`;
 * - `already` (the named turn was over): succeeded, `{ ended: 'already' }`;
 * - `deadline` (the turn ran on past the daemon's wait): failed, code `deadline`;
 * - any other failure or a skip: failed, code `refused`, with the driver's own words;
 * - not taken before its latest start (expired): failed, code `unreachable`;
 * - `unknown`: unknown, code `lost`.
 *
 * A STOP THAT PULLED A QUEUED SEND BACK did what the person asked even when its command then
 * finds no turn, is refused, skipped or too late: succeeded,
 * `{ ended: 'requested', requested: 'retraction' }`. The record says so in its result from its
 * creation (`{ requested: 'retraction' }`), so whichever process ends it knows.
 */
import { type CommandEndView, type CommandRecordEnd, defineCommandStatus } from './define'
import { withMachine } from './reasons'
import { commandReasonText } from './text'

/** A stop's record result, as client apps read it. */
export interface SessionInterruptResult {
  readonly ended?: 'already' | 'stopped' | 'requested'
  readonly requested?: 'protocol' | 'retraction'
}

/** The record's result at creation when the stop pulled a queued send back. */
export const STOP_RETRACTED = { requested: 'retraction' } as const satisfies SessionInterruptResult

const RETRACTION_DONE: CommandRecordEnd = {
  status: 'succeeded',
  result: { ended: 'requested', requested: 'retraction' } satisfies SessionInterruptResult,
}

const UNREACHABLE =
  '{machine} could not be reached in time, so the stop was not delivered; it will not be delivered later.'

const failed = (code: string, message: string): CommandRecordEnd => ({
  status: 'failed',
  error: { code, message },
})

/** The daemon's judgement (`SessionInterruptCommandResult.ended`), when it gave one. */
const judgedOf = (command: CommandEndView): string | undefined => {
  const result = command.result as { ended?: unknown } | null | undefined
  return typeof result?.ended === 'string' ? result.ended : undefined
}

export const sessionInterruptStatus = defineCommandStatus<
  SessionInterruptResult,
  'deadline' | 'unreachable' | 'lost' | 'shell' | 'not-running' | 'handoff-open'
>({
  kind: 'session.interrupt',
  title: 'Stop',
  running: 'Waiting for the agent to stop',
  done: (result) =>
    result.ended === 'already'
      ? 'The turn had already ended'
      : result.requested === 'retraction'
        ? 'The queued message was pulled back'
        : 'Stopped',
  cancel: 'any-time',
  reasons: {
    deadline: 'The agent did not stop in time. It may still be working.',
    unreachable: UNREACHABLE,
    lost: '{machine} lost track of the stop; it may or may not have happened.',
    shell: 'A shell has no turn to stop. Press Ctrl-C in its terminal.',
    'not-running': 'The session is not running, so there is no turn to stop.',
    'handoff-open': 'The session is moving to another machine; try again when it is there.',
  },
  outcome: (command, record, machineName) => {
    const retracted =
      (record.result as { requested?: unknown } | null | undefined)?.requested === 'retraction'
    const judged = judgedOf(command)
    switch (command.state) {
      case 'succeeded':
        if (judged === 'already') {
          return retracted
            ? RETRACTION_DONE
            : { status: 'succeeded', result: { ended: 'already' } satisfies SessionInterruptResult }
        }
        return {
          status: 'succeeded',
          result: { ended: 'stopped', requested: 'protocol' } satisfies SessionInterruptResult,
        }
      case 'failed': {
        if (judged === 'deadline') {
          return failed('deadline', command.reason ?? 'The agent did not stop in time.')
        }
        if (retracted) return RETRACTION_DONE
        // A reason any command can end with (`machine-deleted`, `access-ended`) in its words.
        const reason = command.reason ?? 'The machine refused the stop.'
        return failed(
          'refused',
          commandReasonText(undefined, reason, machineName) ?? withMachine(reason, machineName),
        )
      }
      case 'skipped':
        return retracted
          ? RETRACTION_DONE
          : failed('refused', commandReasonText(undefined, 'skipped', machineName) ?? 'skipped')
      case 'expired':
        return retracted ? RETRACTION_DONE : failed('unreachable', withMachine(UNREACHABLE, machineName))
      case 'unknown':
        return {
          status: 'unknown',
          error: {
            code: 'lost',
            message: `${withMachine('{machine}', machineName)} lost the stop (${command.reason ?? 'unknown'}); it may or may not have happened.`,
          },
        }
      case 'cancelled':
        return { status: 'cancelled' }
      default:
        return undefined
    }
  },
})
