/**
 * JSON Content-Type is not CORS-safelisted, even on GET. Requiring it on every
 * tRPC call prevents navigations and forms from invoking side-effecting queries.
 */
export const TRPC_REQUEST_HEADERS = { 'content-type': 'application/json' } as const
