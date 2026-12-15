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
/**
 * Another process holds the workspace's live traffic: redial, the router corrects itself.
 * The close reason is JSON `{ reason, holder }`: `reason` is `workspace_held_elsewhere` or
 * `holder_not_answering`, and `holder` is the process's UUID. Both fit the 123-byte limit.
 */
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
/**
 * The client socket sent more frames than its limit allows for 30 seconds on end (POD-8459,
 * apps/server/src/workspace-rates.ts): redial after {@link WORKSPACE_RATE_LIMITED_RETRY_MS}. Not
 * the end of a sign-in, and not a fault: a client app shows no error for it.
 */
export const WORKSPACE_RATE_LIMITED_CLOSE = {
  code: 4431,
  reason: 'workspace_rate_limited',
} as const
/** How long a client app waits before it redials a socket closed with 4431. */
export const WORKSPACE_RATE_LIMITED_RETRY_MS = 5_000
/**
 * The process serving the socket is stopping for a restart or a deploy (RFC 6455 1012, POD-8483).
 * A stopping Sync process closes its feed sockets with it, spread over its stop window; a client
 * app redials after a random delay of up to {@link SERVICE_RESTART_REDIAL_MAX_MS} and resumes by
 * its position, so the sockets of one process do not all come back in the same second.
 */
export const SERVICE_RESTART_CLOSE = { code: 1012, reason: 'service_restart' } as const
/** The longest random delay before a client app redials a socket closed with 1012. */
export const SERVICE_RESTART_REDIAL_MAX_MS = 2_000
/**
 * THE WORKSPACE IS SUSPENDED (POD-8491): billing, abuse or a deletion pending. Sent to a socket
 * of a workspace drained by its suspension. A client app or a daemon keeps its binding and asks
 * again later (POD-8492); only a member ever sees it.
 */
export const WORKSPACE_SUSPENDED_CLOSE = { code: 4451, reason: 'workspace_suspended' } as const
/** THE WORKSPACE IS BEING DELETED, or was (POD-8491). Only a member ever sees it. */
export const WORKSPACE_DELETED_CLOSE = { code: 4410, reason: 'workspace_deleted' } as const
