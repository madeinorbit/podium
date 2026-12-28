/**
 * The parts of the sign-in library that only the cloud needs.
 *
 * podium-cloud imports the library only through this entry, so one process
 * holds one copy of it (specification, section 3).
 */

// The OAuth provider for assistants (POD-9284). The cloud configures these and owns their
// tables; it mounts them as extensions of `libraryRoutes`. `zod` 4 is a dependency of this
// package only for them: without it the install resolves a second copy of better-call.
export { cimd } from '@better-auth/cimd'
export { defineRequestState } from '@better-auth/core/context'
export { isPublicRoutableHost } from '@better-auth/core/utils/host'
export { mcp } from '@better-auth/mcp'
export type { ClientMetadataResourceFetch } from '@better-auth/oauth-provider'
export type { BetterAuthPlugin } from 'better-auth'
export { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
export { jwt } from 'better-auth/plugins/jwt'
export { organization } from 'better-auth/plugins/organization'
