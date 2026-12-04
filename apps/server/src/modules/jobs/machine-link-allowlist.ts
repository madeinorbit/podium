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
  ['housekeeping.worktree-gc', 'POD-7303'],
  ['housekeeping.connect-scans', 'POD-7303'],
  ['housekeeping.automation-fires', 'POD-7301'],
  ['housekeeping.steward-poll', 'POD-7301'],
  ['housekeeping.projector-lag', 'POD-7342'],
  ['telegram.dispatch', 'POD-7775'],
  ['reaction.messages.recheck-after-move', 'POD-7917'],
])
