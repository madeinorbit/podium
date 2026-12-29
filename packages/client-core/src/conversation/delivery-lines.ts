/**
 * WHAT A BUBBLE SAYS ABOUT A QUEUED MESSAGE (POD-8292), in the words every client app uses.
 *
 * A queued message reaches its session's machine as a machine command. The server publishes
 * where that stands on the message's record (`queue`), the projection turns it into the bubble
 * (`atMachine`, `waitingReason`, `retract`), and these lines are what the web and phone chats
 * write under it. `machine` is the session's machine name, when the client app knows it.
 */

import type { ConversationRetract } from './projection'

export const retractMessageHint = 'Try to stop delivery if the message is still queued.'
export const dismissNoticeHint = 'Hide this notice. Delivery is unchanged.'

const named = (machine: string | undefined): string => machine?.trim() || 'its machine'

/** A delivery handed the message to the session's machine, which holds it. */
export function sentToMachineLine(machine: string | undefined): string {
  return `sent to ${named(machine)}`
}

/** Where a retract of the message stands. */
export function retractLine(retract: ConversationRetract, machine: string | undefined): string {
  switch (retract) {
    case 'requested':
      return 'retracting…'
    case 'waiting-for-machine':
      return `withdrawing, waiting for ${named(machine)}`
    case 'too-late':
      return 'too late to retract — already typed'
    case 'failed':
      return 'could not be withdrawn'
  }
}

/**
 * Why the server cannot hand the message on yet: the refusal it got when it asked for the
 * delivery (`MachineCommandRefusal`). A reason this build does not know is shown as named.
 */
export function waitingReasonLine(reason: string, machine: string | undefined): string {
  switch (reason) {
    case 'partition-backlog-full':
    case 'machine-backlog-full':
      return `${named(machine)} has too much waiting`
    case 'machine-unknown':
      return `${named(machine)} is no longer in this workspace`
    // POD-9032: the agent does not take input (an error screen, say); it is tried every minute.
    case 'not-accepting-input':
      return 'the agent is not taking input; trying again every minute'
    default:
      return `waiting: ${reason}`
  }
}
