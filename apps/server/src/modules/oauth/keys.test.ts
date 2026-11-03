/**
 * SIGNING KEY ROTATION AND COOKIE KEYS (POD-6318).
 *
 * The ring policy is tested pure, then end to end: a token signed before a
 * rotation still verifies after it, and new tokens are signed with the new key.
 */

import { describe, expect, it } from 'vitest'
import {
  generateSigningKey,
  type OAuthSecretStore,
  RETIRE_AFTER_MS,
  ROTATE_AFTER_MS,
  resolveCookieKeys,
  resolveSigningKeys,
  rotateRing,
} from './keys'
import {
  authorizeAndAllow,
  exchangeCode,
  jwks,
  openHarness,
  refresh,
  verifyJwt,
} from './test-support'

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.parse('2026-11-01T00:00:00.000Z')

function memorySecrets(): OAuthSecretStore & { writes: number; rows: Map<string, string> } {
  const rows = new Map<string, string>()
  return {
    rows,
    writes: 0,
    async oauthMaterial(purpose) {
      return rows.get(purpose)
    },
    async setOauthMaterial(purpose, value) {
      this.writes++
      rows.set(purpose, value)
    },
  }
}

describe('rotateRing', () => {
  it('creates the first key', () => {
    const ring = rotateRing([], T0)
    expect(ring).toHaveLength(1)
    expect(ring[0]!.jwk).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' })
    expect(ring[0]!.jwk.d).toBeTruthy()
  })

  it('keeps a young ring as it is', () => {
    const a = generateSigningKey(T0)
    expect(rotateRing([a], T0 + ROTATE_AFTER_MS - 1)).toEqual([a])
  })

  it('adds a new signing key in front once the newest is due, and keeps the old one published', () => {
    const a = generateSigningKey(T0)
    const ring = rotateRing([a], T0 + ROTATE_AFTER_MS)
    expect(ring).toHaveLength(2)
    expect(ring[1]).toEqual(a)
    expect(ring[0]!.jwk.kid).not.toBe(a.jwk.kid)
  })

  it('drops a superseded key once its successor has signed longer than any token lives', () => {
    const a = generateSigningKey(T0)
    const b = generateSigningKey(T0 + ROTATE_AFTER_MS)
    expect(rotateRing([b, a], T0 + ROTATE_AFTER_MS + RETIRE_AFTER_MS - 1)).toEqual([b, a])
    expect(rotateRing([b, a], T0 + ROTATE_AFTER_MS + RETIRE_AFTER_MS)).toEqual([b])
    expect(RETIRE_AFTER_MS).toBeGreaterThan(3600 * 1000)
  })
})

describe('resolveSigningKeys and resolveCookieKeys', () => {
  it('persists the ring only when it changes', async () => {
    const secrets = memorySecrets()
    const first = await resolveSigningKeys(secrets, T0)
    expect(secrets.writes).toBe(1)
    const again = await resolveSigningKeys(secrets, T0 + DAY)
    expect(again).toEqual(first)
    expect(secrets.writes).toBe(1)
    const rotated = await resolveSigningKeys(secrets, T0 + ROTATE_AFTER_MS)
    expect(rotated.map((k) => k.jwk.kid)).toEqual([expect.any(String), first[0]!.jwk.kid])
    expect(secrets.writes).toBe(2)
  })

  it('creates the cookie keys once and reuses them', async () => {
    const secrets = memorySecrets()
    const keys = await resolveCookieKeys(secrets)
    expect(keys).toHaveLength(1)
    expect(await resolveCookieKeys(secrets)).toEqual(keys)
    expect(secrets.writes).toBe(1)
  })
})

describe('rotation end to end', () => {
  it('a token signed before a rotation verifies after it; new tokens use the new key', async () => {
    let clock = Date.now()
    const h = await openHarness({ now: () => clock })
    try {
      // A ring whose only key is almost due.
      const old = generateSigningKey(clock - ROTATE_AFTER_MS + 60 * 60 * 1000)
      await h.store.secrets.setOauthMaterial('signingKeys', JSON.stringify([old]))
      const browser = h.browser()
      h.signIn(browser, 'user:alice' as never)
      const { callback, verifier } = await authorizeAndAllow(h, browser)
      const first = await exchangeCode(h, callback.searchParams.get('code')!, verifier)
      expect(first.status).toBe(200)
      const before = await verifyJwt(first.body.access_token as string, await jwks(h))
      expect(before.header.kid).toBe(old.jwk.kid)

      clock += 2 * 60 * 60 * 1000 // the old key is now due; the ring is re-read
      const published = await jwks(h)
      expect(published.keys.map((k) => k.kid)).toEqual([expect.any(String), old.jwk.kid])
      expect(published.keys.every((k) => k.d === undefined)).toBe(true)
      await verifyJwt(first.body.access_token as string, published)

      const next = await refresh(h, first.body.refresh_token as string)
      expect(next.status).toBe(200)
      const after = await verifyJwt(next.body.access_token as string, published)
      expect(after.header.kid).toBe(published.keys[0]!.kid)
      expect(after.header.kid).not.toBe(old.jwk.kid)
    } finally {
      await h.close()
    }
  })
})
