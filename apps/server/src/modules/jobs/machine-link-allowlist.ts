/**
 * THE `needsMachineLink` ALLOWLIST (POD-7291; POD-6954 design 4.7).
 *
 * A job kind flagged `needsMachineLink` runs only on the main loop of a process with daemon
 * links, where its handler costs the loop that serves requests. The flag is temporary: every
 * flagged kind has one line here, kind → the task that removes the flag, and `defineJobKind`
 * refuses a flagged kind without one (or with a different task). An empty map is the goal.
 */
export const MACHINE_LINK_ALLOWLIST: ReadonlyMap<string, string> = new Map<string, string>([
  ['housekeeping.issue-auto-archive', 'POD-7301/POD-7303'],
  ['housekeeping.session-auto-archive', 'POD-7301'],
  ['housekeeping.connect-scans', 'POD-7303'],
  ['housekeeping.automation-fires', 'POD-7301'],
  ['housekeeping.steward-poll', 'POD-7301'],
  ['messages.deliver', 'POD-7344'],
  // A merged issue's close (POD-8067): the close parks sessions through the composed issues.
  ['issues.finish-landing', 'POD-7301'],
  // A canceled operation's cleanup retry (POD-8127): the engine and its kinds are the machine
  // process's.
  ['operations.cleanup', 'POD-7710'],
])
