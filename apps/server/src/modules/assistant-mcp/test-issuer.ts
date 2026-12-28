/**
 * A stand-in for the hosted sign-in server (POD-9276): signing keys, the published set as the
 * plugin hands it over, and access tokens that follow the contract, with any claim or header
 * changed for the negative cases. It imports no server code and no test runner, so a test over
 * server processes uses it too.
 */

import { exportJWK, generateKeyPair, type JWK, type JWTPayload, SignJWT } from 'jose'
import { ASSISTANT_SCOPE } from './resource'

export const TEST_API_ORIGIN = 'https://api.podium.test'
export const TEST_RESOURCE = `${TEST_API_ORIGIN}/assistant/mcp`
export const TEST_ISSUER = `${TEST_API_ORIGIN}/platform/auth`
/** Where the web app shows the harness's workspace: `ctx.origin`. */
export const TEST_WORKSPACE_PAGE = 'https://app.podium.test/w/acme'
export const TEST_CLIENT = {
  clientId: 'https://chatgpt.example/client.json',
  clientName: 'ChatGPT',
}

export interface SigningKey {
  readonly kid: string
  readonly privateKey: CryptoKey
  readonly publicJwk: JWK
}

async function signingKey(kid: string): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true })
  return {
    kid,
    privateKey,
    publicJwk: { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' },
  }
}

export interface MintOptions {
  /** Claims to set; `undefined` takes a default claim away. */
  readonly claims?: Record<string, unknown>
  /** The JOSE `typ`; `at+jwt`. */
  readonly typ?: string
  /** Sign with this key instead of the current one. */
  readonly key?: SigningKey
}

export interface TokenSubject {
  readonly accountId: string
  readonly workspaceId: string
  readonly connectionId: string
  readonly clientId?: string
}

export async function createTestIssuer(now: () => number = Date.now) {
  const published: SigningKey[] = [await signingKey('key-1')]
  let reads = 0
  let broken = false
  return {
    /** The plugin's `keys()`. */
    keys: async () => {
      reads += 1
      if (broken) throw new Error('the platform database is away')
      return { keys: published.map((key) => key.publicJwk) }
    },
    keyReads: () => reads,
    /** From now on the keys cannot be read. */
    breakKeys: () => {
      broken = true
    },
    /** A new key signs from now on; the old one stays published. */
    rotate: async () => {
      published.unshift(await signingKey(`key-${published.length + 1}`))
    },
    /** A key nobody published, under a published name by default. */
    strayKey: async (kid = 'key-1') => await signingKey(kid),
    mint: async (subject: TokenSubject, options: MintOptions = {}): Promise<string> => {
      const key = options.key ?? (published[0] as SigningKey)
      const iat = Math.floor(now() / 1000)
      const claims: JWTPayload = {
        iss: TEST_ISSUER,
        aud: TEST_RESOURCE,
        sub: subject.accountId,
        podium_ws: subject.workspaceId,
        podium_connection: subject.connectionId,
        client_id: subject.clientId ?? TEST_CLIENT.clientId,
        scope: `openid ${ASSISTANT_SCOPE} offline_access`,
        iat,
        exp: iat + 3600,
        jti: crypto.randomUUID(),
        ...options.claims,
      }
      for (const [name, value] of Object.entries(claims))
        if (value === undefined) delete claims[name]
      return await new SignJWT(claims)
        .setProtectedHeader({ alg: 'ES256', kid: key.kid, typ: options.typ ?? 'at+jwt' })
        .sign(key.privateKey)
    },
  }
}
