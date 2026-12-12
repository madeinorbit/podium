/**
 * THE REASONS ANY MACHINE COMMAND CAN END WITH (POD-8015, design POD-8010 Q8).
 *
 * The names are the ones the server already writes: the refusals of a creation
 * (`MachineCommandRefusal`) and the reasons the hand-over, the sweep and the epochs end a
 * command with. A kind's own reasons are on its declaration. Each text says what happened and
 * what the person can do; `{machine}` is the machine's name, or "the machine".
 *
 * A reason that is not a name here or on the kind (a free-text refusal of an older `prepare`)
 * is shown as given. The rule for new kinds: a reason is a name; detail goes into the result.
 */

export const COMMAND_REASONS = {
  'machine-unknown':
    '{machine} is not in this workspace any more. Pick another machine and try again.',
  'machine-backlog-full':
    '{machine} has 5000 commands waiting. Bring it online or cancel some, then try again.',
  'partition-backlog-full':
    'Too many commands wait for the same thing on {machine}. Let them finish or cancel some, then try again.',
  'workspace-rate-limited':
    'This workspace is creating commands too fast. Nothing was sent to {machine}. Try again shortly.',
  'invalid-body': 'The server built a command {machine} cannot take. Report this as a bug.',
  'body-too-large': 'The command was too large to send to {machine}. Report this as a bug.',
  'unknown-kind':
    '{machine} does not know this command. Update Podium on {machine}, then try again.',
  'start-by-passed':
    'Too late: {machine} did not connect in time. Nothing was done. Try again once it is online.',
  'cancel-requested': 'Cancelled before it started. Nothing was done.',
  'access-ended':
    'The person who asked may no longer use {machine}, so it was not sent. Nothing was done.',
  'machine-deleted': '{machine} was removed from the workspace before it reported back.',
  'daemon-history-replaced':
    '{machine} lost its command history (its database was replaced). It may or may not have done this; check, then try again.',
  'prepare-failed':
    'The server could not prepare the command for {machine}. Try again, and report it if it happens again.',
  'result-too-large':
    '{machine} finished, but its answer was too large to keep. Check the result on {machine}.',
  skipped: '{machine} skipped it: something else needed the same thing at that moment.',
  abandoned:
    'You stopped waiting. {machine} may still do it when it is back; check, then try again if needed.',
} as const

/**
 * The reason of a command a person stopped waiting for after its machine had it (the cancel
 * rule `abandon`, POD-8060).
 */
export const ABANDONED_REASON = 'abandoned' satisfies CommandReasonName

type CommandReasonName = keyof typeof COMMAND_REASONS

export type CommandReason = keyof typeof COMMAND_REASONS

/** Whether `name` is one of the reasons any command can end with. */
export const isCommandReason = (name: string): name is CommandReason =>
  Object.hasOwn(COMMAND_REASONS, name)

/** `text` with `{machine}` filled in: the machine's name, else "the machine". */
export function withMachine(text: string, machineName: string | undefined): string {
  const name = machineName?.trim() ? machineName.trim() : undefined
  return text
    .replace(/^\{machine\}/, name ?? 'The machine')
    .replaceAll('{machine}', name ?? 'the machine')
}
