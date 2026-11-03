/**
 * THE RESOURCE-SERVER TOKEN CHECK (POD-6314, design §3.1 steps 2–3).
 *
 * Every request to the assistant MCP carries a JWT access token. It is checked
 * here before anything else runs, against the token contract both deployments'
 * authorization servers honour:
 *
 *  - `iss` is on the trusted-issuer list (self-hosted: this server's own origin;
 *    a composition such as Podium Cloud adds its issuer through the plugin seam,
 *    {@link AssistantTrustedIssuer});
 *  - the signature verifies against THAT issuer's JWKS, fetched and cached, and
 *    refetched when a token names a key id the cache does not have (rotation);
 *  - the JOSE header says `typ: at+jwt` (RFC 9068), so an ID token or any other
 *    JWT the same issuer signs is not accepted as an access token;
 *  - `aud` equals this resource's canonical URL (derived from the public URL);
 *  - `exp`, `nbf` and `iat` hold, and the token is at most an hour old;
 *  - `sub` and `client_id` are present; scope `podium.tasks` is checked by the
 *    caller through the SDK's bearer helper, which answers 403 insufficient_scope;
 *  - any claim the issuer requires (Cloud: `podium_ws` = this workspace) matches.
 *
 * The optional `podium_connection` claim ({@link CONNECTION_CLAIM}) is read
 * here and enforced by the connection step: a bound token reaches only its own
 * live connection. `iat` is never treated as proof of a new authorization.
 *
 * Failures throw the SDK's `OAuthError(invalid_token)`, which
 * `bearerAuthChallengeResponse` turns into the 401 + `WWW-Authenticate` answer.
 * Nothing about the PERSON is decided here: mapping `sub` to a member and the
 * member/connection checks run after, per request, in the route.
 */

import { type AuthInfo, OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server'
import {
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  type FetchImplementation,
  type JWTPayload,
  type JWTVerifyGetKey,
  errors as joseErrors,
  jwtVerify,
} from 'jose'
import { CONNECTION_CLAIM } from './resource'

/**
 * One authorization server the assistant MCP accepts tokens from.
 *
 * THE PLUGIN SEAM (design §3.3): a composition pushes one of these onto
 * `auth.assistant.issuers` (plugin-auth.ts) during `register`. Podium Cloud's:
 *
 * ```ts
 * auth.assistant.issuers.push({
 *   issuer: 'https://auth.podium.cloud',
 *   jwksUri: 'https://auth.podium.cloud/api/auth/jwks',
 *   memberForSubject: async (sub) => (await auth.findMemberByAccount(sub))?.id,
 *   requiredClaims: { podium_ws: workspaceId },
 * })
 * ```
 */
export interface AssistantTrustedIssuer {
  /** The exact `iss` value; also listed in the protected-resource metadata. */
  readonly issuer: string
  /** Where its signing keys are published. Exactly one of `jwksUri`/`keys`. */
  readonly jwksUri?: string
  /** A key resolver instead of a URL (tests; an in-process issuer). */
  readonly keys?: JWTVerifyGetKey
  /** How to fetch `jwksUri` (the self-hosted issuer: in-process, never the network). */
  readonly fetch?: FetchImplementation
  /**
   * The Podium member a token's `sub` names, or undefined when it names none.
   * Must only LOOK UP: never create or claim a member. Self-hosted: `sub` is
   * the member id. Cloud: `sub` is the platform account id, mapped with
   * `findMemberByAccount`.
   */
  memberForSubject(sub: string): Promise<string | undefined>
  /** Claims that must be present with exactly these values (Cloud: `podium_ws`). */
  readonly requiredClaims?: Readonly<Record<string, string>>
}

/** What a verified token says, beyond the SDK's {@link AuthInfo}. */
export interface AssistantTokenClaims {
  readonly issuer: AssistantTrustedIssuer
  readonly sub: string
  readonly clientId: string
  /** The connection's display name: the `client_name` claim, else the client_id host. */
  readonly clientName: string
  readonly issuedAt: number
  /**
   * The connection this token was authorized for (`podium_connection`), when
   * the issuer binds its tokens. Self-hosted tokens always carry it.
   */
  readonly connectionId?: string
  readonly jti?: string
  readonly podiumWs?: string
}

/** `AuthInfo.extra` key carrying {@link AssistantTokenClaims}. */
export const TOKEN_CLAIMS = 'podiumAssistantToken'

export function tokenClaimsOf(auth: AuthInfo): AssistantTokenClaims {
  const claims = auth.extra?.[TOKEN_CLAIMS] as AssistantTokenClaims | undefined
  if (!claims) throw new Error('assistant MCP: AuthInfo without verified token claims')
  return claims
}

/** Signature algorithms the token contract allows (design §3.1). */
const ALGORITHMS = ['ES256', 'EdDSA']
/** Design §3.1: an access token is valid for at most an hour. */
const MAX_TOKEN_AGE_SECONDS = 3600
const CLOCK_TOLERANCE_SECONDS = 30
const MAX_CLIENT_NAME = 80

export interface JwksCacheOptions {
  /** Fetch used for remote JWKS (tests: an in-process app). */
  fetch?: FetchImplementation
  /**
   * Minimum time between two fetches of one JWKS. An unknown key id after this
   * long triggers a refetch; jose's default is 30 s.
   */
  cooldownMs?: number
  /** How long a fetched JWKS is used without refetching; jose's default is 10 min. */
  cacheMaxAgeMs?: number
}

/**
 * One cached key set per JWKS URL. jose's remote set already caches the keys,
 * refetches on an unknown `kid` (outside its cooldown) and bounds the fetch
 * with a timeout; this map only keeps one set per URL across requests.
 */
export class JwksCache {
  private readonly sets = new Map<string, JWTVerifyGetKey>()

  constructor(private readonly opts: JwksCacheOptions = {}) {}

  keysFor(issuer: AssistantTrustedIssuer): JWTVerifyGetKey {
    if (issuer.keys) return issuer.keys
    if (!issuer.jwksUri) throw new Error(`assistant issuer ${issuer.issuer} names no keys`)
    let set = this.sets.get(issuer.jwksUri)
    if (!set) {
      set = createRemoteJWKSet(new URL(issuer.jwksUri), {
        ...(this.opts.cooldownMs !== undefined ? { cooldownDuration: this.opts.cooldownMs } : {}),
        ...(this.opts.cacheMaxAgeMs !== undefined ? { cacheMaxAge: this.opts.cacheMaxAgeMs } : {}),
        ...((issuer.fetch ?? this.opts.fetch)
          ? { [customFetch]: issuer.fetch ?? this.opts.fetch }
          : {}),
      })
      this.sets.set(issuer.jwksUri, set)
    }
    return set
  }
}

function invalid(message: string): OAuthError {
  return new OAuthError(OAuthErrorCode.InvalidToken, message)
}

/** Why jose refused, in words a client log can use. Never echoes the token. */
function joseReason(error: unknown): string {
  if (error instanceof joseErrors.JWTExpired) return 'token has expired'
  if (error instanceof joseErrors.JWTClaimValidationFailed) {
    if (error.claim === 'aud') return 'token was not issued for this resource'
    if (error.claim === 'iss') return 'token issuer is not trusted'
    if (error.claim === 'nbf') return 'token is not valid yet'
    if (error.claim === 'iat') return 'token is too old'
    if (error.claim === 'typ') return 'token is not an access token (typ must be at+jwt)'
    return `token claim ${error.claim} is invalid`
  }
  if (error instanceof joseErrors.JWSSignatureVerificationFailed)
    return 'token signature is invalid'
  if (error instanceof joseErrors.JWKSNoMatchingKey) return 'token signing key is unknown'
  if (error instanceof joseErrors.JOSEAlgNotAllowed)
    return 'token signature algorithm is not allowed'
  if (error instanceof joseErrors.JWKSTimeout) return 'token issuer keys could not be fetched'
  if (error instanceof joseErrors.JOSEError) return `token is invalid (${error.code})`
  return 'token is invalid'
}

/** The display name: `client_name`, else the host of an https `client_id` (CIMD), else the id. */
export function clientDisplayName(clientId: string, clientName: unknown): string {
  if (typeof clientName === 'string' && clientName.trim() !== '')
    return clientName.trim().slice(0, MAX_CLIENT_NAME)
  try {
    const url = new URL(clientId)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.host
  } catch {
    // not a URL: a DCR client id
  }
  return clientId.slice(0, MAX_CLIENT_NAME)
}

function scopesOf(payload: JWTPayload): string[] {
  const scope = payload.scope
  if (typeof scope === 'string') return scope.split(' ').filter(Boolean)
  // Some servers emit `scp` as an array; accept it, never both.
  const scp = (payload as { scp?: unknown }).scp
  return Array.isArray(scp) ? scp.filter((s): s is string => typeof s === 'string') : []
}

export interface VerifyAssistantTokenOptions {
  /** The trusted issuers, read per request (plugins may add theirs after boot). */
  issuers: readonly AssistantTrustedIssuer[]
  /** This resource's canonical URL: the required `aud`. */
  resource: string
  jwks: JwksCache
  /** Seconds since epoch; tests move it. */
  now?: () => number
}

/**
 * Verify one access token; the SDK `OAuthTokenVerifier.verifyAccessToken` body.
 * Returns the SDK's {@link AuthInfo} with the verified claims under `extra`.
 */
export async function verifyAssistantToken(
  token: string,
  opts: VerifyAssistantTokenOptions,
): Promise<AuthInfo> {
  let unverifiedIss: unknown
  try {
    unverifiedIss = decodeJwt(token).iss
  } catch {
    throw invalid('token is not a JWT')
  }
  // The issuer is chosen by the UNVERIFIED iss only to pick whose keys to check
  // the signature with; jwtVerify then checks iss again, signed.
  const issuer = opts.issuers.find((candidate) => candidate.issuer === unverifiedIss)
  if (!issuer) throw invalid('token issuer is not trusted')
  let payload: JWTPayload
  try {
    ;({ payload } = await jwtVerify(token, opts.jwks.keysFor(issuer), {
      issuer: issuer.issuer,
      audience: opts.resource,
      typ: 'at+jwt',
      algorithms: ALGORITHMS,
      requiredClaims: ['exp', 'iat', 'sub', 'client_id'],
      maxTokenAge: MAX_TOKEN_AGE_SECONDS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      ...(opts.now ? { currentDate: new Date(opts.now() * 1000) } : {}),
    }))
  } catch (error) {
    throw invalid(joseReason(error))
  }
  const sub = payload.sub
  const clientId = payload.client_id
  if (typeof sub !== 'string' || sub === '') throw invalid('token has no subject')
  if (typeof clientId !== 'string' || clientId === '') throw invalid('token has no client_id')
  const connectionId = payload[CONNECTION_CLAIM]
  if (connectionId !== undefined && (typeof connectionId !== 'string' || connectionId === ''))
    throw invalid(`token claim ${CONNECTION_CLAIM} is invalid`)
  for (const [claim, expected] of Object.entries(issuer.requiredClaims ?? {})) {
    if (payload[claim] !== expected)
      throw invalid(
        claim === 'podium_ws'
          ? 'token is for another workspace'
          : `token claim ${claim} does not match`,
      )
  }
  const claims: AssistantTokenClaims = {
    issuer,
    sub,
    clientId,
    clientName: clientDisplayName(clientId, payload.client_name),
    issuedAt: payload.iat as number,
    ...(connectionId !== undefined ? { connectionId } : {}),
    ...(typeof payload.jti === 'string' ? { jti: payload.jti } : {}),
    ...(typeof payload.podium_ws === 'string' ? { podiumWs: payload.podium_ws } : {}),
  }
  return {
    token,
    clientId,
    scopes: scopesOf(payload),
    expiresAt: payload.exp as number,
    // jose checked that `aud` contains the resource; report exactly that.
    resource: new URL(opts.resource),
    extra: { [TOKEN_CLAIMS]: claims },
  }
}
