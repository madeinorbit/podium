/**
 * REQUEST BUDGETS AND UNUSED-REGISTRATION EXPIRY (POD-6331, security review F5).
 *
 * The real provider in Hono over a real migrated store (test-support.ts), with
 * budgets shrunk so a handful of requests crosses them. The default budgets
 * carry every flow in oauth-server.test.ts.
 */

import type { SqlDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_OAUTH_LIMITS, type OAuthLimits } from './limits'
import { UNUSED_CLIENT_TTL_S } from './provider'
import {
  ALICE,
  authorizeAndAllow,
  authorizeUrl,
  CIMD_DOC,
  type Harness,
  ISSUER,
  openHarness,
  pkce,
  RESOURCE,
  token,
} from './test-support'

let h: Harness | undefined

afterEach(async () => {
  await h?.close()
  h = undefined
})

const MINUTE = 60_000
const HOUR = 60 * MINUTE

function limits(overrides: Partial<OAuthLimits>): OAuthLimits {
  return { ...DEFAULT_OAUTH_LIMITS, ...overrides }
}

/** A harness whose client address is the `x-test-ip` header and whose clock the test moves. */
async function budgetHarness(overrides: Partial<OAuthLimits>, clock = { now: Date.now() }) {
  h = await openHarness({
    limits: limits(overrides),
    clientAddress: (request) => request.headers.get('x-test-ip') ?? '203.0.113.9',
    now: () => clock.now,
  })
  return h
}

async function register(harness: Harness, ip = '203.0.113.9', n = 0): Promise<Response> {
  return await harness.app.request(`${ISSUER}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-ip': ip },
    body: JSON.stringify({
      client_name: `Client ${n}`,
      redirect_uris: ['https://registered.example/cb'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  })
}

function rows(harness: Harness, model: string): Array<{ key: string; expires_at: number | null }> {
  // @ts-expect-error private database: read the table as stored
  const db: SqlDatabase = harness.store.db
  return db
    .prepare('SELECT key, expires_at FROM oauth_records WHERE model = ? ORDER BY key')
    .all(model) as Array<{ key: string; expires_at: number | null }>
}

async function expectRefusedJson(res: Response): Promise<void> {
  expect(res.status).toBe(429)
  expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
  expect(await res.json()).toMatchObject({ error: 'temporarily_unavailable' })
}

describe('registration budget (F5)', () => {
  it('refuses registration past the per-IP budget with 429 and Retry-After; nothing is stored', async () => {
    const harness = await budgetHarness({
      register: { perIp: { limit: 3, windowMs: HOUR }, global: { limit: 100, windowMs: HOUR } },
    })
    const statuses: number[] = []
    for (let n = 0; n < 3; n++) statuses.push((await register(harness, '198.51.100.1', n)).status)
    expect(statuses).toEqual([201, 201, 201])
    const refused = await register(harness, '198.51.100.1', 3)
    expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(3600)
    await expectRefusedJson(refused)
    await expectRefusedJson(await register(harness, '198.51.100.1', 4))
    expect(rows(harness, 'Client')).toHaveLength(3)
    // Another address has its own budget.
    expect((await register(harness, '198.51.100.2', 5)).status).toBe(201)
    expect(rows(harness, 'Client')).toHaveLength(4)
  })

  it('refuses registration past the global budget, whatever the address', async () => {
    const harness = await budgetHarness({
      register: { perIp: { limit: 100, windowMs: HOUR }, global: { limit: 2, windowMs: HOUR } },
    })
    expect((await register(harness, '198.51.100.1')).status).toBe(201)
    expect((await register(harness, '198.51.100.2')).status).toBe(201)
    await expectRefusedJson(await register(harness, '198.51.100.3'))
    expect(rows(harness, 'Client')).toHaveLength(2)
  })

  it('admits again once the window has passed', async () => {
    const clock = { now: Date.now() }
    const harness = await budgetHarness(
      { register: { perIp: { limit: 1, windowMs: HOUR }, global: { limit: 100, windowMs: HOUR } } },
      clock,
    )
    expect((await register(harness)).status).toBe(201)
    const refused = await register(harness)
    expect(refused.status).toBe(429)
    expect(refused.headers.get('retry-after')).toBe('3600')
    clock.now += HOUR
    expect((await register(harness)).status).toBe(201)
  })
})

describe('authorize and token budgets (F5)', () => {
  it('refuses authorize past the per-IP budget before any CIMD fetch, with an HTML page', async () => {
    const harness = await budgetHarness({
      authorize: {
        perIp: { limit: 2, windowMs: MINUTE },
        global: { limit: 100, windowMs: MINUTE },
      },
    })
    const ids = [1, 2, 3].map((n) => `https://client-${n}.example/client.json`)
    for (const id of ids) {
      harness.served.set(id, {
        kind: 'json',
        body: { ...CIMD_DOC, client_id: id, redirect_uris: ['https://client.example/cb'] },
      })
    }
    for (const id of ids.slice(0, 2)) {
      const res = await harness.app.request(
        authorizeUrl({ clientId: id, challenge: pkce().challenge }),
      )
      expect(res.status).not.toBe(429)
    }
    const refused = await harness.app.request(
      authorizeUrl({ clientId: ids[2], challenge: pkce().challenge }),
    )
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(refused.headers.get('content-type')).toContain('text/html')
    expect(await refused.text()).toContain('Too many requests')
    expect(harness.fetchCalls.map((c) => c.url)).toEqual(ids.slice(0, 2))
    // The consent routes draw on the same budget.
    expect((await harness.app.request(`${ISSUER}/oauth/interaction/some-uid`)).status).toBe(429)
  })

  it('refuses the authorize budget globally across addresses', async () => {
    const harness = await budgetHarness({
      authorize: {
        perIp: { limit: 100, windowMs: MINUTE },
        global: { limit: 1, windowMs: MINUTE },
      },
    })
    const first = await harness.app.request(authorizeUrl({ challenge: pkce().challenge }), {
      headers: { 'x-test-ip': '198.51.100.1' },
    })
    expect(first.status).not.toBe(429)
    const second = await harness.app.request(authorizeUrl({ challenge: pkce().challenge }), {
      headers: { 'x-test-ip': '198.51.100.2' },
    })
    expect(second.status).toBe(429)
  })

  it('refuses token and revoke requests past the per-IP and global budgets', async () => {
    const harness = await budgetHarness({
      token: { perIp: { limit: 2, windowMs: MINUTE }, global: { limit: 3, windowMs: MINUTE } },
    })
    // An unknown client: the provider answers 401 invalid_client within budget.
    const bad = { grant_type: 'authorization_code', code: 'nope', client_id: 'x' }
    expect((await token(harness, bad)).status).toBe(401)
    const revoke = await harness.app.request(`${ISSUER}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 'nope', client_id: 'x' }),
    })
    expect(revoke.status).not.toBe(429)
    const refused = await token(harness, bad)
    expect(refused.status).toBe(429)
    expect(refused.body).toMatchObject({ error: 'temporarily_unavailable' })
    const elsewhere = (ip: string) =>
      harness.app.request(`${ISSUER}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-ip': ip },
        body: new URLSearchParams(bad),
      })
    expect((await elsewhere('198.51.100.1')).status).toBe(401)
    await expectRefusedJson(await elsewhere('198.51.100.2'))
  })

  it('caps the requests in flight across budgets', async () => {
    const harness = await budgetHarness({ maxInFlight: 1 })
    const slow = 'https://slow.example/client.json'
    harness.served.set(slow, { kind: 'hang' })
    const pending = harness.app.request(
      authorizeUrl({ clientId: slow, challenge: pkce().challenge }),
    )
    for (let i = 0; i < 200 && !harness.fetchCalls.some((c) => c.url === slow); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(harness.fetchCalls.some((c) => c.url === slow)).toBe(true)
    const refused = await register(harness)
    expect(refused.status).toBe(429)
    expect(refused.headers.get('retry-after')).toBe('1')
    expect((await pending).status).toBe(400)
    expect((await register(harness)).status).toBe(201)
  }, 15_000)

  it('does not budget discovery or the JWKS (the MCP reads it in-process)', async () => {
    const zero = { perIp: { limit: 0, windowMs: MINUTE }, global: { limit: 0, windowMs: MINUTE } }
    const harness = await budgetHarness({
      register: zero,
      authorize: zero,
      token: zero,
      maxInFlight: 0,
    })
    for (let i = 0; i < 3; i++) {
      expect((await harness.app.request(`${ISSUER}/oauth/jwks`)).status).toBe(200)
      expect(
        (await harness.app.request(`${ISSUER}/.well-known/oauth-authorization-server`)).status,
      ).toBe(200)
    }
    expect((await register(harness)).status).toBe(429)
  })

  it('answers 404, not 429, while OAuth is off', async () => {
    const zero = { perIp: { limit: 0, windowMs: MINUTE }, global: { limit: 0, windowMs: MINUTE } }
    h = await openHarness({
      enabled: () => false,
      limits: limits({ register: zero, authorize: zero, token: zero }),
    })
    expect((await register(h)).status).toBe(404)
    expect((await h.app.request(authorizeUrl({ challenge: pkce().challenge }))).status).toBe(404)
  })
})

describe('unused registrations expire (F5)', () => {
  it('keeps a client that obtained a token; the janitor deletes the rest, so stored rows stay bounded', async () => {
    const clock = { now: Date.now() }
    const harness = await budgetHarness(
      { register: { perIp: { limit: 100, windowMs: HOUR }, global: { limit: 4, windowMs: HOUR } } },
      clock,
    )
    const ids: string[] = []
    for (let n = 0; n < 6; n++) {
      const res = await register(harness, `198.51.100.${n}`, n)
      if (res.status === 201) ids.push(((await res.json()) as { client_id: string }).client_id)
      else expect(res.status).toBe(429)
    }
    // The global budget bounds what one window can store.
    expect(ids).toHaveLength(4)
    expect(rows(harness, 'Client')).toHaveLength(4)
    expect(rows(harness, 'RegistrationAccessToken')).toHaveLength(4)
    const registeredAt = Math.floor(clock.now / 1000)
    for (const row of rows(harness, 'Client')) {
      expect(row.expires_at).toBe(registeredAt + UNUSED_CLIENT_TTL_S)
    }

    // One client is connected and obtains a token.
    const used = ids[0]!
    const browser = harness.browser()
    harness.signIn(browser, ALICE)
    const { callback, verifier } = await authorizeAndAllow(harness, browser, {
      clientId: used,
      redirectUri: 'https://registered.example/cb',
    })
    const exchanged = await token(harness, {
      grant_type: 'authorization_code',
      code: callback.searchParams.get('code')!,
      code_verifier: verifier,
      redirect_uri: 'https://registered.example/cb',
      client_id: used,
      resource: RESOURCE,
    })
    expect(exchanged.status).toBe(200)
    expect(rows(harness, 'Client').filter((r) => r.expires_at === null)).toHaveLength(1)

    // A day later the unused registrations are gone: invisible at once,
    // deleted by the janitor's expiry sweep.
    clock.now += (UNUSED_CLIENT_TTL_S + 1) * 1000
    const unused = await harness.app.request(
      authorizeUrl({
        clientId: ids[1],
        redirectUri: 'https://registered.example/cb',
        challenge: pkce().challenge,
      }),
    )
    expect(unused.status).toBe(400)
    const now = Math.floor(clock.now / 1000)
    let deleted = 1
    while (deleted > 0) deleted = await harness.store.oauthRecords.deleteExpiredBatch(now, 100)
    expect(rows(harness, 'Client')).toEqual([expect.objectContaining({ expires_at: null })])
    expect(rows(harness, 'RegistrationAccessToken')).toEqual([])
    // The kept client still reaches the consent page.
    const again = await browser.follow(
      await browser.request(
        authorizeUrl({
          clientId: used,
          redirectUri: 'https://registered.example/cb',
          challenge: pkce().challenge,
        }),
      ),
    )
    expect(again.status).toBe(200)
  })
})
