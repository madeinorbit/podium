/// <reference path="./oidc-provider.d.ts" />
/**
 * THE oidc-provider CONFIGURATION (POD-6318), from the POD-6312 decision
 * (`oauth-choice.md` §1.2 and §7). Everything protocol-shaped is the library's;
 * this file only chooses its options.
 *
 *  - Issuer: Podium's public origin, no path. Endpoints under `/oauth/*`.
 *  - Authorization code + PKCE (S256 is the only method 9.x implements), public
 *    clients by default, exact redirect URIs (no omitted single redirect URI).
 *  - Clients: CIMD (draft-02 ack; `allowClient` adds draft-00's MCP rules:
 *    `client_name` required, every redirect URI https) and DCR.
 *  - `resource` is REQUIRED at authorize and must equal the assistant MCP URL;
 *    access tokens are ES256 JWTs (`typ: at+jwt`) for that audience, 1 hour,
 *    carrying `client_name` and `podium_connection` (the connection consent
 *    made; POD-6327).
 *  - Refresh tokens rotate; reuse of a rotated one revokes the grant (strict,
 *    accepted for now: see handoff watch item).
 *  - Every authorization goes through Podium's interaction (login re-checked,
 *    consent shown): a grant is never loaded from the provider's own session.
 *  - Outbound fetches (CIMD documents, client JWKS) go through the pinned
 *    fetch, with the provider's 2.5 s timeout and small body limits.
 */

import Provider, { type ClientRecord, errors } from 'oidc-provider'
// The resource's identity (path, scope, JWKS path) has one home: the resource server's.
import {
  ASSISTANT_SCOPE,
  assistantMcpResource,
  CONNECTION_CLAIM,
  SELF_JWKS_PATH,
} from '../assistant-mcp/resource'
import { renderErrorPage } from './pages'

export const ACCESS_TOKEN_TTL_S = 3600
export const AUTHORIZATION_CODE_TTL_S = 60
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 3600
export const INTERACTION_TTL_S = 600
export const PROVIDER_SESSION_TTL_S = 3600
/**
 * How long a dynamically registered client, and its registration access token,
 * is kept when it never obtains a token (POD-6331). Registering and connecting
 * take minutes; after this the janitor deletes the registration.
 */
export const UNUSED_CLIENT_TTL_S = 24 * 3600
/** Body limits for the stranger-chosen fetches (the provider's defaults are 5 KiB and none). */
export const CIMD_BODY_LIMIT = 5 * 1024
export const CLIENT_JWKS_BODY_LIMIT = 64 * 1024

export interface ProviderOptions {
  issuer: string
  adapter: unknown
  signingKeys: Record<string, string>[]
  cookieKeys: string[]
  /** Is `sub` an existing, enabled member? Called at code exchange and refresh. */
  memberEnabled: (memberId: string) => Promise<boolean>
  /**
   * The member's ACTIVE connection for this client: its id and when it was
   * created (epoch seconds), or undefined when it has none (never made, or
   * revoked). A code or refresh token minted before that moment belongs to an
   * older, revoked connection and is refused, so revoking a connection also
   * ends its refresh tokens: a refresh can never mint a token for a revoked
   * connection. Every access token is bound to the id (`podium_connection`).
   */
  activeConnection: (
    memberId: string,
    clientId: string,
  ) => Promise<{ id: string; since: number } | undefined>
  /** The SSRF-safe fetch (`pinned-fetch.ts`); tests substitute a stub. */
  fetch: (url: string | URL, init?: RequestInit) => Promise<Response>
}

/**
 * The CIMD rules MCP 2026-07-28 takes from draft-00, on top of the provider's
 * draft-02 checks: a `client_name` to show on consent, and https redirect URIs.
 */
export function cimdClientAllowed(
  client: Pick<ClientRecord, 'clientName' | 'redirectUris'>,
): boolean {
  const name = client.clientName
  if (typeof name !== 'string' || name.trim() === '') return false
  const uris = client.redirectUris ?? []
  if (uris.length === 0) return false
  return uris.every((uri) => URL.parse(uri)?.protocol === 'https:')
}

/** The name a token and the consent screen use for a client. */
export function clientDisplayName(client: Pick<ClientRecord, 'clientName' | 'clientId'>): string {
  const name = client.clientName?.trim()
  return name ? name : client.clientId
}

export function createProvider(opts: ProviderOptions): Provider {
  const resource = assistantMcpResource(opts.issuer)
  const provider = new Provider(opts.issuer, {
    adapter: opts.adapter,
    jwks: { keys: opts.signingKeys },
    clients: [],
    clientDefaults: {
      id_token_signed_response_alg: 'ES256',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    responseTypes: ['code'],
    clientAuthMethods: ['none', 'private_key_jwt', 'client_secret_basic', 'client_secret_post'],
    enabledJWA: {
      clientAuthSigningAlgValues: ['RS256', 'PS256', 'ES256', 'EdDSA'],
      idTokenSigningAlgValues: ['ES256'],
      requestObjectSigningAlgValues: ['RS256', 'PS256', 'ES256', 'EdDSA'],
    },
    allowOmittingSingleRegisteredRedirectUri: false,
    // `token` is the authorization code or refresh token at code exchange and
    // refresh; absent when the provider resolves its own session at authorize,
    // where Podium's interaction has already checked the person.
    findAccount: async (
      ctx: { oidc?: { client?: ClientRecord } } | undefined,
      sub: string,
      token?: { iat?: number },
    ) => {
      if (!(await opts.memberEnabled(sub))) return undefined
      const clientId = ctx?.oidc?.client?.clientId
      if (token && clientId) {
        const active = await opts.activeConnection(sub, clientId)
        if (!active || typeof token.iat !== 'number' || token.iat < active.since) {
          return undefined
        }
      }
      return { accountId: sub, claims: async () => ({ sub }) }
    },
    routes: {
      authorization: '/oauth/authorize',
      token: '/oauth/token',
      jwks: SELF_JWKS_PATH,
      registration: '/oauth/register',
      revocation: '/oauth/revoke',
      userinfo: '/oauth/me',
      end_session: '/oauth/logout',
      introspection: '/oauth/introspect',
      pushed_authorization_request: '/oauth/par',
      code_verification: '/oauth/device',
      device_authorization: '/oauth/device/auth',
      backchannel_authentication: '/oauth/backchannel',
      challenge: '/oauth/challenge',
      credential: '/oauth/credential',
    },
    scopes: ['openid', 'offline_access', ASSISTANT_SCOPE],
    claims: { openid: ['sub'] },
    pkce: { required: () => true },
    rotateRefreshToken: true,
    issueRefreshToken: async (_ctx: unknown, client: ClientRecord) =>
      client.grantTypeAllowed('refresh_token'),
    // Tokens do not die with the provider's short `_session` cookie.
    expiresWithSession: async () => false,
    // Never reuse a grant from the provider session: every authorization goes
    // through Podium's interaction, which re-checks Podium's login.
    loadExistingGrant: async (ctx: {
      oidc: { result?: { consent?: { grantId?: string } }; provider: Provider }
    }) => {
      const grantId = ctx.oidc.result?.consent?.grantId
      return grantId
        ? (
            ctx.oidc.provider as unknown as { Grant: { find(id: string): Promise<unknown> } }
          ).Grant.find(grantId)
        : undefined
    },
    ttl: {
      AccessToken: ACCESS_TOKEN_TTL_S,
      AuthorizationCode: AUTHORIZATION_CODE_TTL_S,
      IdToken: ACCESS_TOKEN_TTL_S,
      RefreshToken: REFRESH_TOKEN_TTL_S,
      Grant: REFRESH_TOKEN_TTL_S,
      Interaction: INTERACTION_TTL_S,
      Session: PROVIDER_SESSION_TTL_S,
      RegistrationAccessToken: UNUSED_CLIENT_TTL_S,
    },
    cookies: {
      keys: opts.cookieKeys,
      long: { httpOnly: true, sameSite: 'lax' },
      short: { httpOnly: true, sameSite: 'lax' },
    },
    interactions: {
      url: (_ctx: unknown, interaction: { uid: string }) => `/oauth/interaction/${interaction.uid}`,
    },
    // THE CONNECTION BINDING (POD-6327): every access token names the active
    // connection it was minted for, and the resource server serves it through
    // that connection only. A revoke therefore ends it for good, whatever the
    // clocks say; reconnecting takes a fresh consent and a newly bound token.
    extraTokenClaims: async (
      ctx: { oidc?: { client?: ClientRecord } },
      token: { accountId?: string; clientId?: string },
    ) => {
      const client = ctx?.oidc?.client
      const claims: Record<string, string> = client
        ? { client_name: clientDisplayName(client) }
        : {}
      if (token.accountId && token.clientId) {
        const active = await opts.activeConnection(token.accountId, token.clientId)
        if (!active) throw new errors.InvalidGrant('the assistant connection was revoked')
        claims[CONNECTION_CLAIM] = active.id
      }
      return claims
    },
    renderError: async (ctx: { type: string; body: string }, out: Record<string, string>) => {
      ctx.type = 'html'
      ctx.body = renderErrorPage(out.error_description ?? out.error ?? 'Something went wrong.')
    },
    fetch: opts.fetch,
    fetchResponseBodyLimits: {
      'client_id metadata document': CIMD_BODY_LIMIT,
      jwks_uri: CLIENT_JWKS_BODY_LIMIT,
      sector_identifier_uri: CLIENT_JWKS_BODY_LIMIT,
    },
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: true },
      revocation: { enabled: true },
      userinfo: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      clientIdMetadataDocument: {
        enabled: true,
        ack: 'draft-02',
        allowFetch: async (_ctx: unknown, clientId: string) =>
          URL.parse(clientId)?.protocol === 'https:',
        allowClient: async (_ctx: unknown, client: ClientRecord) => cimdClientAllowed(client),
      },
      resourceIndicators: {
        enabled: true,
        // `resource` is required at authorize: there is no default to fall back on.
        defaultResource: async (ctx: { oidc?: { route?: string } }) => {
          if (ctx?.oidc?.route === 'authorization') {
            throw new errors.InvalidTarget('the resource parameter is required')
          }
          return undefined
        },
        useGrantedResource: async () => true,
        getResourceServerInfo: async (_ctx: unknown, indicator: string) => {
          if (indicator !== resource) throw new errors.InvalidTarget('unknown resource')
          return {
            scope: ASSISTANT_SCOPE,
            audience: resource,
            accessTokenTTL: ACCESS_TOKEN_TTL_S,
            accessTokenFormat: 'jwt',
            jwt: { sign: { alg: 'ES256' } },
          }
        },
      },
    },
  })
  return provider
}
