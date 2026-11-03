/**
 * WHERE THE ASSISTANT MCP LIVES (POD-6314, design §2, §3.1).
 *
 * The public MCP endpoint outside assistants (ChatGPT, Claude, Grok, any MCP
 * client) connect to is `<public origin>/assistant/mcp`. That URL is also this
 * server's OAuth RESOURCE identifier (RFC 8707): every access token must carry
 * it as `aud`, and the self-hosted authorization server (POD-6318) only mints
 * tokens for it. The internal `/mcp` (mcp-route.ts, the superagent's harness
 * surface) is a different route with a different credential and tool set.
 *
 * Its RFC 9728 protected-resource metadata is served at the path-suffixed
 * well-known URL `/.well-known/oauth-protected-resource/assistant/mcp`, which is
 * where MCP clients look first for a resource with a path. The bare
 * `/.well-known/oauth-protected-resource` serves the same document, because this
 * origin has exactly one protected resource.
 */

/**
 * The endpoint's path. Final (POD-6314). This file is the ONE home of the
 * resource's identity: the route (resource server) and the self-hosted
 * authorization server (modules/oauth, POD-6318) both import from here.
 */
export const ASSISTANT_MCP_PATH = '/assistant/mcp'

/** Where the self-hosted authorization server publishes its signing keys (its `jwks_uri`). */
export const SELF_JWKS_PATH = '/oauth/jwks'

/** RFC 9728 §3.1: the metadata URL inserts the well-known segment before the resource path. */
export const PROTECTED_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${ASSISTANT_MCP_PATH}`

/** The bare well-known path, kept for clients that do not insert the resource path. */
export const PROTECTED_RESOURCE_METADATA_ROOT_PATH = '/.well-known/oauth-protected-resource'

/** The only scope the endpoint accepts or advertises (design §3.1). */
export const ASSISTANT_SCOPE = 'podium.tasks'

/**
 * THE CONNECTION BINDING (POD-6327): the access-token claim naming the Podium
 * connection (`AssistantConnectionId`) the authorization was granted to. The
 * authorization server sets it on every access token it mints; the resource
 * server then serves the token only through that connection, while it exists,
 * belongs to the token's member and client, and is not revoked. A token never
 * moves to another connection: reconnecting after a revoke takes a fresh
 * consent, which makes the new connection and mints tokens bound to it.
 */
export const CONNECTION_CLAIM = 'podium_connection'

/**
 * The public origin (scheme, host, port; no path) a configured public URL names,
 * or undefined when none is set or it does not parse. The endpoint is OFF
 * without one: the token audience cannot be known. It is also the self-hosted
 * ISSUER, so the `iss` the authorization server signs and the issuer this
 * route trusts are derived by the same function.
 */
export function publicOriginOf(publicUrl: string | undefined | null): string | undefined {
  if (!publicUrl) return undefined
  try {
    const url = new URL(publicUrl)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

/** The canonical resource URL (the token `aud`) for a public origin. */
export function assistantMcpResource(origin: string): string {
  return `${origin}${ASSISTANT_MCP_PATH}`
}

/** The RFC 9728 metadata URL the 401 challenge points at. */
export function protectedResourceMetadataUrl(origin: string): string {
  return `${origin}${PROTECTED_RESOURCE_METADATA_PATH}`
}

/** RFC 9728 §2 protected-resource metadata. `resource` is the one REQUIRED field. */
export interface ProtectedResourceMetadata {
  resource: string
  authorization_servers: string[]
  scopes_supported: string[]
  bearer_methods_supported: string[]
  resource_name: string
}

/**
 * The metadata document. `authorization_servers` lists the issuers a client
 * may sign in at, in preference order: a client uses the first, and each entry
 * must equal that authorization server's `issuer` exactly (ChatGPT checks).
 */
export function protectedResourceMetadata(
  origin: string,
  authorizationServers: readonly string[],
): ProtectedResourceMetadata {
  return {
    resource: assistantMcpResource(origin),
    authorization_servers: [...authorizationServers],
    scopes_supported: [ASSISTANT_SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Podium',
  }
}
