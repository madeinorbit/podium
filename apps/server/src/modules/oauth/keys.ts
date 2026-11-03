/**
 * THE AUTHORIZATION SERVER'S KEYS (POD-6318): token signing keys and the
 * interaction-cookie keys, both kept in Podium's server secret store.
 *
 * SIGNING KEYS are ES256 private JWKs in an ordered list, newest first. The
 * provider signs with the first and publishes all of them at `/oauth/jwks`.
 * Rotation is "add, then later drop":
 *
 *  - when the newest key is older than {@link ROTATE_AFTER_MS}, a new key is
 *    put at the front and starts signing;
 *  - an older key stays published until its successor has been signing for
 *    {@link RETIRE_AFTER_MS}, longer than any token it signed can live (access
 *    tokens last at most one hour), and is then dropped.
 *
 * So a token never fails verification because of a rotation, and a key is not
 * kept forever. {@link resolveSigningKeys} applies the policy and writes the
 * ring back only when it changed.
 *
 * COOKIE KEYS sign oidc-provider's `_interaction`, `_interaction_resume` and
 * `_session` cookies (Koa's keygrip: the first signs, all verify). One random
 * key is created on first use.
 */

import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import type { OAuthSecretPurpose } from '../../store/server-secrets'

const DAY_MS = 24 * 60 * 60 * 1000
/** A new signing key is added once the newest is this old. */
export const ROTATE_AFTER_MS = 30 * DAY_MS
/** A superseded key is dropped once its successor has signed for this long. */
export const RETIRE_AFTER_MS = 2 * DAY_MS

/** One entry of the signing key ring. `jwk` is the private ES256 JWK. */
export interface SigningKeyEntry {
  jwk: Record<string, string>
  createdAt: string
}

/** The store slice the key ring needs: the two OAuth rows of `server_secrets`. */
export interface OAuthSecretStore {
  oauthMaterial(purpose: OAuthSecretPurpose): Promise<string | undefined>
  setOauthMaterial(purpose: OAuthSecretPurpose, value: string, updatedAt?: string): Promise<void>
}

export function generateSigningKey(nowMs: number): SigningKeyEntry {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = privateKey.export({ format: 'jwk' }) as Record<string, string>
  return {
    jwk: { ...jwk, kid: randomUUID(), alg: 'ES256', use: 'sig' },
    createdAt: new Date(nowMs).toISOString(),
  }
}

function parseRing(raw: string | undefined): SigningKeyEntry[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (e): e is SigningKeyEntry =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as SigningKeyEntry).createdAt === 'string' &&
        typeof (e as SigningKeyEntry).jwk?.kid === 'string' &&
        (e as SigningKeyEntry).jwk?.kty === 'EC',
    )
  } catch {
    return []
  }
}

/**
 * Apply the rotation policy to a ring (pure): add a key when the newest is due,
 * drop superseded keys whose successor has signed long enough.
 */
export function rotateRing(
  ring: readonly SigningKeyEntry[],
  nowMs: number,
  generate: (nowMs: number) => SigningKeyEntry = generateSigningKey,
): SigningKeyEntry[] {
  let next = [...ring]
  const newest = next[0]
  if (!newest || nowMs - Date.parse(newest.createdAt) >= ROTATE_AFTER_MS) {
    next = [generate(nowMs), ...next]
  }
  // Keep the signing key, and each older key only while its successor is young.
  return next.filter((_entry, i) => {
    if (i === 0) return true
    const successor = next[i - 1]!
    return nowMs - Date.parse(successor.createdAt) < RETIRE_AFTER_MS
  })
}

/** Read the ring, rotate it if due, persist a change, and return it newest first. */
export async function resolveSigningKeys(
  secrets: OAuthSecretStore,
  nowMs: number,
): Promise<SigningKeyEntry[]> {
  const raw = await secrets.oauthMaterial('signingKeys')
  const ring = parseRing(raw)
  const next = rotateRing(ring, nowMs)
  const changed =
    next.length !== ring.length || next.some((entry, i) => entry.jwk.kid !== ring[i]?.jwk.kid)
  if (changed) {
    await secrets.setOauthMaterial(
      'signingKeys',
      JSON.stringify(next),
      new Date(nowMs).toISOString(),
    )
  }
  return next
}

/** The interaction-cookie keys, created on first use. */
export async function resolveCookieKeys(secrets: OAuthSecretStore): Promise<string[]> {
  const raw = await secrets.oauthMaterial('cookieKeys')
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : undefined
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((k) => typeof k === 'string')) {
      return parsed as string[]
    }
  } catch {
    // An unreadable row is replaced below: the only cost is that in-flight
    // interactions must start again.
  }
  const keys = [randomBytes(32).toString('base64url')]
  await secrets.setOauthMaterial('cookieKeys', JSON.stringify(keys))
  return keys
}
