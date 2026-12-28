/**
 * THE ACCESS TOKEN CHECK (POD-9276; the contract is PDM-542's `oauth-proof.md`).
 *
 * Every request carries a JWT the hosted sign-in server signed. Here it is checked alone, with
 * no workspace and no database: signature against the issuer's keys, `typ: at+jwt` (an ID token
 * or another JWT of the same issuer is no access token), ES256, `iss`, `aud`, `exp`, `iat` (at
 * most an hour old), and the claims the call needs.
 *
 * WHAT A VERIFIED TOKEN DOES NOT PROVE: that its connection is still live and its account still
 * a member. A signed token cannot be withdrawn, so route.ts reads both on every call
 * (`principalOfToken`).
 *
 * `client_name`, `azp` and `sid` are in the token and are not read.
 */

import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import {
  createRemoteJWKSet,
  customFetch,
  type JWTPayload,
  type JWTVerifyGetKey,
  errors as joseErrors,
  jwtVerify,
} from 'jose'
import {
  ASSISTANT_SCOPE,
  type AssistantEndpointAddress,
  type PluginAssistantEndpoint,
} from './resource'

const ALGORITHMS = ['ES256']
/** An access token lives an hour. */
const MAX_TOKEN_AGE_SECONDS = 3600
const CLOCK_TOLERANCE_SECONDS = 30

/** What a verified token says. */
export interface VerifiedAssistantToken {
  /** `podium_ws`: the ONLY thing that names the workspace of a call. */
  readonly workspaceId: WorkspaceId
  /** `podium_connection`: the token works through this connection and no other. */
  readonly connectionId: string
  /** `sub`: the account, not the member. */
  readonly accountId: string
  readonly clientId: string
}

export type TokenCheck =
  | { readonly ok: true; readonly token: VerifiedAssistantToken }
  | {
      readonly ok: false
      readonly error: OAuthError
      /** The issuer did sign it: an expired or misdirected token, not a made-up one. */
      readonly signed: boolean
    }

/** The issuer's keys could not be read: the token is neither good nor bad. */
export class TokenKeysUnavailable extends Error {
  constructor(cause: unknown) {
    super('the sign-in server’s keys could not be read', { cause })
    this.name = 'TokenKeysUnavailable'
  }
}

export interface TokenKeysOptions {
  /** The least time between two reads for a key nobody knows; 30 s. */
  readonly cooldownMs?: number
}

/**
 * The issuer's keys as `jwtVerify` asks for them. The library keeps the published set for ten
 * minutes, asks again for an unknown `kid` (at most once in the cooldown), joins concurrent
 * reads and gives up after five seconds. They are public keys of the installation: nothing of a
 * workspace, and every process may hold its own.
 */
export function tokenKeys(
  issuer: string,
  keys: PluginAssistantEndpoint['keys'],
  options: TokenKeysOptions = {},
): JWTVerifyGetKey {
  const remote = createRemoteJWKSet(new URL(issuer), {
    ...(options.cooldownMs === undefined ? {} : { cooldownDuration: options.cooldownMs }),
    // In this process, never over the network: the address above is not fetched.
    [customFetch]: async (_url, { signal }) =>
      await new Promise<Response>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        keys().then((set) => resolve(Response.json(set)), reject)
      }),
  })
  return async (header, token) => {
    try {
      return await remote(header, token)
    } catch (error) {
      if (
        error instanceof joseErrors.JWKSNoMatchingKey ||
        error instanceof joseErrors.JWKSMultipleMatchingKeys ||
        error instanceof joseErrors.JOSENotSupported
      )
        throw error
      throw new TokenKeysUnavailable(error)
    }
  }
}

const refused = (
  message: string,
  signed: boolean,
  code: OAuthErrorCode = OAuthErrorCode.InvalidToken,
): TokenCheck => ({ ok: false, error: new OAuthError(code, message), signed })

/** Why the library refused, in words for a client's log. Never echoes the token. */
function claimProblem(error: joseErrors.JWTClaimValidationFailed): string {
  if (error.claim === 'aud') return 'Token was not issued for this resource'
  if (error.claim === 'iss') return 'Token issuer is not trusted'
  if (error.claim === 'typ') return 'Token is not an access token'
  return `Token claim ${error.claim} is missing or invalid`
}

/** The token of an `Authorization: Bearer` header, or undefined for anything else. */
export function bearerToken(header: string | null): string | undefined {
  return header === null ? undefined : (/^Bearer +([\w.~+/=-]+) *$/i.exec(header)?.[1] ?? undefined)
}

const text = (payload: JWTPayload, claim: string): string | undefined => {
  const value = payload[claim]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Check one token. Throws only {@link TokenKeysUnavailable} (or a fault): then nothing is known
 * of the token, and the caller must not be told to sign in again.
 */
export async function checkAssistantToken(
  token: string,
  expected: Pick<AssistantEndpointAddress, 'issuer' | 'resource'>,
  keys: JWTVerifyGetKey,
  nowMs: number,
): Promise<TokenCheck> {
  let payload: JWTPayload
  try {
    ;({ payload } = await jwtVerify(token, keys, {
      issuer: expected.issuer,
      audience: expected.resource,
      typ: 'at+jwt',
      algorithms: ALGORITHMS,
      requiredClaims: ['exp', 'iat', 'sub'],
      maxTokenAge: MAX_TOKEN_AGE_SECONDS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      currentDate: new Date(nowMs),
    }))
  } catch (error) {
    // The library checks the claims after the signature.
    if (error instanceof joseErrors.JWTExpired) return refused('Token has expired', true)
    if (error instanceof joseErrors.JWTClaimValidationFailed)
      return refused(claimProblem(error), true)
    if (error instanceof joseErrors.JOSEError) return refused('Token is not valid', false)
    throw error
  }
  const accountId = text(payload, 'sub')
  const clientId = text(payload, 'client_id')
  const workspaceId = text(payload, 'podium_ws')
  const connectionId = text(payload, 'podium_connection')
  if (!accountId || !clientId || !workspaceId || !connectionId)
    return refused('Token does not name an account, a client, a workspace and a connection', true)
  if (!(text(payload, 'scope') ?? '').split(' ').includes(ASSISTANT_SCOPE))
    return refused('Insufficient scope', true, OAuthErrorCode.InsufficientScope)
  return {
    ok: true,
    token: { accountId, clientId, workspaceId: asWorkspaceId(workspaceId), connectionId },
  }
}
