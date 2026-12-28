/**
 * The parts of the sign-in library that only the cloud needs.
 *
 * podium-cloud imports the library only through this entry, so one process
 * holds one copy of it (specification, section 3).
 */

export { defineRequestState } from '@better-auth/core/context'
export { isPublicRoutableHost } from '@better-auth/core/utils/host'
// The OAuth provider for assistants (POD-9284). The cloud configures it and owns its
// tables; it mounts these as extensions of `libraryRoutes`.
export { type ClientMetadataResourceFetch, cimd, mcp } from '@podium/identity-oauth'
export type { BetterAuthPlugin } from 'better-auth'
export { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
export { jwt } from 'better-auth/plugins/jwt'
export { organization } from 'better-auth/plugins/organization'
