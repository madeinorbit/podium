/**
 * WHY THE SERVER ENDED A CLIENT'S SOCKET (POD-6910).
 *
 * When a device's sign-in ends (signed out from the device list, or every
 * sign-in of a member) or a member loses access (removed or disabled), the
 * server closes that member's client sockets with one of these codes instead of
 * dropping them. A client reads the code only to word its sign-in screen: it
 * still asks `GET /auth/status` before it treats the sign-in as gone, so a
 * code alone never erases anything. A plain network loss carries no code.
 */
export const SIGN_IN_ENDED_CLOSE = {
  /** This device's sign-in ended. */
  signedOut: { code: 4401, reason: 'signed_out' },
  /** The member was removed from the workspace or disabled. */
  accessEnded: { code: 4403, reason: 'access_ended' },
} as const

export type SignInEndedClose = (typeof SIGN_IN_ENDED_CLOSE)[keyof typeof SIGN_IN_ENDED_CLOSE]

/**
 * WHY THE SERVER ENDED A SOCKET OF A WORKSPACE IT SERVED (POD-8102; design "Many workspaces per
 * machine process", POD-8084, sections 3.2, 3.6 and 4.4). Close codes, not frames: a client
 * app or a daemon that does not know one treats it as an ordinary lost socket and redials.
 */
/** The process stopped serving the workspace (it stops, a limit, a move): redial. */
export const WORKSPACE_MOVED_CLOSE = { code: 4503, reason: 'workspace_moved' } as const
/** Another process holds the workspace's live traffic: redial, the router corrects itself. */
export const WORKSPACE_HELD_ELSEWHERE_CLOSE = {
  code: 4504,
  reason: 'workspace_held_elsewhere',
} as const
/** The workspace has as many client sockets as it may have. */
export const WORKSPACE_CONNECTION_LIMIT_CLOSE = {
  code: 4429,
  reason: 'workspace_connection_limit',
} as const
/** The workspace has as many machine links as it may have. */
export const WORKSPACE_MACHINE_LIMIT_CLOSE = {
  code: 4430,
  reason: 'workspace_machine_limit',
} as const
