/**
 * THE `needsMachineLink` ALLOWLIST (POD-7291; POD-6954 design 4.7).
 *
 * A job kind flagged `needsMachineLink` runs only on the main loop of a process with daemon
 * links, where its handler costs the loop that serves requests. The flag is temporary: every
 * flagged kind has one line here, kind → the task that removes the flag, and `defineJobKind`
 * refuses a flagged kind without one (or with a different task). An empty map is the goal.
 */
export const MACHINE_LINK_ALLOWLIST: ReadonlyMap<string, string> = new Map<string, string>([
  ['reaction.messages.recheck-after-move', 'POD-7344'],
  ['members.access-follow-up', 'POD-7301'],
])
