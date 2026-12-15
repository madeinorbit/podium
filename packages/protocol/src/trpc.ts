/**
 * JSON Content-Type is not CORS-safelisted, even on GET. Cookie and open-mode
 * tRPC calls require it so navigations and forms cannot invoke side-effecting queries.
 */
export const TRPC_REQUEST_HEADERS = { 'content-type': 'application/json' } as const

/** Maximum procedures in one HTTP request; clients split bursts at the same boundary. */
export const TRPC_MAX_BATCH_SIZE = 10
