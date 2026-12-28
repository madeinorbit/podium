/**
 * The OAuth provider plugins of the sign-in library. Import them from
 * `@podium/identity/library`; package.json says why they have a workspace of their own.
 */
export { cimd } from '@better-auth/cimd'
export { mcp } from '@better-auth/mcp'
export type { ClientMetadataResourceFetch } from '@better-auth/oauth-provider'
