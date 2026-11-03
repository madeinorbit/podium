/**
 * THE SELF-HOSTED OAUTH AUTHORIZATION SERVER, END TO END IN PROCESS (POD-6318).
 *
 * Every test drives the REAL oidc-provider 9.13.3 mounted in Hono through
 * fetch-to-node, under Bun (server tests run as `bun --bun vitest`), over a
 * real migrated store. Only Podium's login (a cookie → member map) and the
 * outbound fetch (CIMD documents served from memory) are stubbed. So a version
 * bump that breaks the bridge fails here loudly (acceptance 11).
 *
 * Acceptance numbers refer to the POD-6318 brief.
 */

import type { SqlDatabase } from '@podium/runtime/sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import chatgptClient from './fixtures/chatgpt-client.json'
import { cimdClientAllowed } from './provider'
import {
  ALICE,
  authorizeAndAllow,
  authorizeUrl,
  BOB,
  type Browser,
  CIMD_DOC,
  CIMD_ID,
  csrfFrom,
  decide,
  exchangeCode,
  type Harness,
  ISSUER,
  jwks,
  openHarness,
  pkce,
  REDIRECT,
  RESOURCE,
  refresh,
  token,
  verifyJwt,
} from './test-support'

let h: Harness

beforeEach(async () => {
  h = await openHarness()
})

afterEach(async () => {
  vi.useRealTimers()
  await h.close()
})

async function signedIn(member = ALICE): Promise<Browser> {
  const browser = h.browser()
  h.signIn(browser, member)
  return browser
}

/** Expect a redirect to the client's registered callback and return its query. */
function callbackParams(res: Response): URLSearchParams {
  expect(res.status).toBeGreaterThanOrEqual(300)
  expect(res.status).toBeLessThan(400)
  const location = new URL(res.headers.get('location') ?? '')
  expect(`${location.origin}${location.pathname}`).toBe(REDIRECT)
  return location.searchParams
}

async function tokensFor(member = ALICE) {
  const browser = await signedIn(member)
  const { callback, verifier } = await authorizeAndAllow(h, browser)
  const code = callback.searchParams.get('code')
  expect(code).toBeTruthy()
  const exchanged = await exchangeCode(h, code!, verifier)
  if (exchanged.status !== 200) throw new Error(`token: ${JSON.stringify(exchanged.body)}`)
  return { browser, code: code!, verifier, ...exchanged.body } as {
    browser: Browser
    code: string
    verifier: string
    access_token: string
    refresh_token: string
  }
}

describe('metadata (acceptance 8)', () => {
  it('serves what ChatGPT requires, at both well-known paths', async () => {
    const res = await h.app.request(`${ISSUER}/.well-known/oauth-authorization-server`)
    expect(res.status).toBe(200)
    const meta = (await res.json()) as Record<string, unknown>
    expect(meta.issuer).toBe(ISSUER)
    expect(meta.code_challenge_methods_supported).toEqual(['S256'])
    expect(meta.client_id_metadata_document_supported).toBe(true)
    expect(meta.registration_endpoint).toBe(`${ISSUER}/oauth/register`)
    expect(meta.authorization_response_iss_parameter_supported).toBe(true)
    expect(meta.authorization_endpoint).toBe(`${ISSUER}/oauth/authorize`)
    expect(meta.token_endpoint).toBe(`${ISSUER}/oauth/token`)
    expect(meta.jwks_uri).toBe(`${ISSUER}/oauth/jwks`)
    expect(meta.response_types_supported).toEqual(['code'])
    expect(meta.grant_types_supported).toEqual(['authorization_code', 'refresh_token'])
    expect(meta.scopes_supported).toEqual(
      expect.arrayContaining(['podium.tasks', 'offline_access']),
    )
    expect(new Set(meta.token_endpoint_auth_methods_supported as string[])).toEqual(
      new Set(['none', 'private_key_jwt', 'client_secret_basic', 'client_secret_post']),
    )
    const oidc = await h.app.request(`${ISSUER}/.well-known/openid-configuration`)
    expect(await oidc.json()).toEqual(meta)
  })
})

describe('login and consent (acceptance 1)', () => {
  it('sends a signed-out browser to Podium login and resumes the same request after it', async () => {
    const browser = h.browser()
    const { verifier, challenge } = pkce()
    const first = await browser.follow(
      await browser.request(authorizeUrl({ challenge, state: 'keep-me' })),
    )
    expect(first.status).toBe(303)
    const login = new URL(first.headers.get('location') ?? '', ISSUER)
    expect(login.pathname).toBe('/')
    const returnTo = login.searchParams.get('returnTo') ?? ''
    expect(returnTo).toMatch(/^\/oauth\/interaction\/[A-Za-z0-9_-]+$/)

    // The person signs in to Podium (the login cookie), and the web app sends
    // the browser back to `returnTo`.
    h.signIn(browser, ALICE)
    const consent = await browser.request(returnTo)
    expect(consent.status).toBe(200)
    const html = await consent.text()
    expect(html).toContain('Test Assistant wants to hand coding tasks to Podium on podium.test')

    const done = await browser.follow(await decide(browser, returnTo, 'allow', csrfFrom(html)))
    const params = callbackParams(done)
    expect(params.get('state')).toBe('keep-me')
    const exchanged = await exchangeCode(h, params.get('code')!, verifier)
    expect(exchanged.status).toBe(200)
    const { claims } = await verifyJwt(exchanged.body.access_token as string, await jwks(h))
    expect(claims.sub).toBe(ALICE)
    expect(claims.aud).toBe(RESOURCE)
  })

  it('takes a signed-in person straight to consent', async () => {
    const browser = await signedIn()
    const { challenge } = pkce()
    const page = await browser.follow(await browser.request(authorizeUrl({ challenge })))
    expect(page.status).toBe(200)
    expect(browser.lastUrl).toMatch(/\/oauth\/interaction\//)
    const html = await page.text()
    expect(html).toContain(
      'Task summaries will be shared with <strong>the operator of assistant.example</strong>',
    )
    expect(page.headers.get('content-security-policy')).toContain(
      "form-action 'self' https://assistant.example",
    )
  })

  it('asks again on every authorization: the provider session never skips consent', async () => {
    const browser = await signedIn()
    await authorizeAndAllow(h, browser)
    const { challenge } = pkce()
    const again = await browser.follow(await browser.request(authorizeUrl({ challenge })))
    expect(again.status).toBe(200)
    expect(await again.text()).toContain('name="csrf"')
  })

  it('creates the connection through getOrCreate on Allow, before any code is exchanged', async () => {
    const browser = await signedIn()
    await authorizeAndAllow(h, browser)
    expect(h.connectionCalls).toEqual([[ALICE, CIMD_ID, 'Test Assistant']])
  })

  it('Deny returns access_denied to the client, with iss', async () => {
    const browser = await signedIn()
    const { challenge } = pkce()
    const page = await browser.follow(await browser.request(authorizeUrl({ challenge })))
    const done = await browser.follow(
      await decide(browser, browser.lastUrl, 'deny', csrfFrom(await page.text())),
    )
    const params = callbackParams(done)
    expect(params.get('error')).toBe('access_denied')
    expect(params.get('iss')).toBe(ISSUER)
    expect(params.get('code')).toBeNull()
    expect(h.connectionCalls).toEqual([])
  })
})

describe('tokens (acceptance 2)', () => {
  it('Allow, code + PKCE verifier → a JWT access token and a refresh token with the design 3.1 claims', async () => {
    const t = await tokensFor()
    expect(typeof t.refresh_token).toBe('string')
    const { header, claims } = await verifyJwt(t.access_token, await jwks(h))
    expect(header.typ).toBe('at+jwt')
    expect(header.alg).toBe('ES256')
    expect(claims.iss).toBe(ISSUER)
    expect(claims.aud).toBe(RESOURCE)
    expect(claims.sub).toBe(ALICE)
    expect(claims.client_id).toBe(CIMD_ID)
    expect(claims.client_name).toBe('Test Assistant')
    // Bound to the connection Allow made (POD-6327).
    expect(claims.podium_connection).toBe(`conn:${CIMD_ID}`)
    expect(claims.scope).toBe('podium.tasks')
    expect(typeof claims.jti).toBe('string')
    const lifetime = (claims.exp as number) - (claims.iat as number)
    expect(lifetime).toBeGreaterThan(0)
    expect(lifetime).toBeLessThanOrEqual(3600)
  })

  it('refreshes with rotation: a new refresh token and a new access token for the same audience', async () => {
    const t = await tokensFor()
    const next = await refresh(h, t.refresh_token)
    expect(next.status).toBe(200)
    expect(next.body.refresh_token).toBeTruthy()
    expect(next.body.refresh_token).not.toBe(t.refresh_token)
    const { claims } = await verifyJwt(next.body.access_token as string, await jwks(h))
    expect(claims.aud).toBe(RESOURCE)
    expect(claims.client_name).toBe('Test Assistant')
    expect(claims.podium_connection).toBe(`conn:${CIMD_ID}`)
  })

  it('stores bearer values hashed: no code, refresh token or session id in the table', async () => {
    const t = await tokensFor()
    const rows = allRecords(h) as Array<{ model: string; key: string }>
    expect(rows.map((r) => r.model)).toEqual(
      expect.arrayContaining(['AuthorizationCode', 'RefreshToken', 'Grant', 'Session']),
    )
    for (const row of rows) expect(row.key).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(rows.some((r) => r.model === 'AccessToken')).toBe(false)
    const dump = JSON.stringify(rows)
    expect(dump).not.toContain(t.code)
    expect(dump).not.toContain(t.refresh_token)
    expect(dump).not.toContain('"jti"')
    expect(dump).not.toContain(t.access_token)
  })
})

describe('refusals (acceptance 3)', () => {
  it('refuses a PKCE verifier that does not match', async () => {
    const browser = await signedIn()
    const { callback } = await authorizeAndAllow(h, browser)
    const res = await exchangeCode(h, callback.searchParams.get('code')!, pkce().verifier)
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: 'invalid_grant' })
  })

  it('refuses plain PKCE at authorize, with iss on the error', async () => {
    const browser = await signedIn()
    const res = await browser.request(authorizeUrl({ challenge: pkce().verifier, method: 'plain' }))
    const params = callbackParams(res)
    expect(params.get('error')).toBe('invalid_request')
    expect(params.get('iss')).toBe(ISSUER)
  })

  it('refuses an authorize without PKCE', async () => {
    const browser = await signedIn()
    const url = new URL(authorizeUrl({}))
    url.searchParams.delete('code_challenge')
    url.searchParams.delete('code_challenge_method')
    const params = callbackParams(await browser.request(url.href))
    expect(params.get('error')).toBe('invalid_request')
  })

  it('refuses a redirect URI that is not registered exactly, without redirecting', async () => {
    const browser = await signedIn()
    for (const redirectUri of [
      `${REDIRECT}/`,
      'https://evil.example/callback',
      `${REDIRECT}?x=1`,
    ]) {
      const res = await browser.request(authorizeUrl({ challenge: pkce().challenge, redirectUri }))
      expect(res.status).toBe(400)
      expect(res.headers.get('location')).toBeNull()
    }
  })

  it('refuses an authorize that omits redirect_uri', async () => {
    const browser = await signedIn()
    const res = await browser.request(
      authorizeUrl({ challenge: pkce().challenge, redirectUri: null }),
    )
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
  })

  it('refuses a replayed code and revokes what it issued', async () => {
    const browser = await signedIn()
    const { callback, verifier } = await authorizeAndAllow(h, browser)
    const code = callback.searchParams.get('code')!
    const first = await exchangeCode(h, code, verifier)
    expect(first.status).toBe(200)
    const replay = await exchangeCode(h, code, verifier)
    expect(replay.status).toBe(400)
    expect(replay.body.error).toBe('invalid_grant')
    const afterReplay = await refresh(h, first.body.refresh_token as string)
    expect(afterReplay.status).toBe(400)
  })

  it('refuses a missing resource at authorize, with iss', async () => {
    const browser = await signedIn()
    const params = callbackParams(
      await browser.request(authorizeUrl({ challenge: pkce().challenge, resource: null })),
    )
    expect(params.get('error')).toBe('invalid_target')
    expect(params.get('iss')).toBe(ISSUER)
  })

  it('refuses a wrong resource at authorize, with iss', async () => {
    const browser = await signedIn()
    for (const resource of ['https://evil.example/mcp', `${ISSUER}/mcp`, `${RESOURCE}/`]) {
      const params = callbackParams(
        await browser.request(authorizeUrl({ challenge: pkce().challenge, resource })),
      )
      expect(params.get('error')).toBe('invalid_target')
      expect(params.get('iss')).toBe(ISSUER)
    }
  })

  it('refuses a wrong resource at the token endpoint', async () => {
    const browser = await signedIn()
    const { callback, verifier } = await authorizeAndAllow(h, browser)
    const res = await exchangeCode(h, callback.searchParams.get('code')!, verifier, {
      resource: 'https://evil.example/mcp',
    })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_target')
  })

  it('refuses an expired code', async () => {
    const browser = await signedIn()
    const { callback, verifier } = await authorizeAndAllow(h, browser)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000)
    const res = await exchangeCode(h, callback.searchParams.get('code')!, verifier)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_grant')
  })

  it('refuses a refresh-token replay after rotation, and the rotated token dies with it', async () => {
    const t = await tokensFor()
    const rotated = await refresh(h, t.refresh_token)
    expect(rotated.status).toBe(200)
    const replay = await refresh(h, t.refresh_token)
    expect(replay.status).toBe(400)
    expect(replay.body.error).toBe('invalid_grant')
    const newer = await refresh(h, rotated.body.refresh_token as string)
    expect(newer.status).toBe(400)
  })

  it('refuses a disabled member at authorize, with iss', async () => {
    const browser = await signedIn(BOB)
    h.disabled.add(BOB)
    const params = callbackParams(
      await browser.follow(await browser.request(authorizeUrl({ challenge: pkce().challenge }))),
    )
    expect(params.get('error')).toBe('access_denied')
    expect(params.get('iss')).toBe(ISSUER)
    expect(h.connectionCalls).toEqual([])
  })

  it('refuses a disabled member at refresh', async () => {
    const t = await tokensFor(BOB)
    h.disabled.add(BOB)
    const res = await refresh(h, t.refresh_token)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_grant')
  })

  it('refuses a disabled member at code exchange', async () => {
    const browser = await signedIn(BOB)
    const { callback, verifier } = await authorizeAndAllow(h, browser)
    h.disabled.add(BOB)
    const res = await exchangeCode(h, callback.searchParams.get('code')!, verifier)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_grant')
  })
})

describe('clients (acceptance 4)', () => {
  it('a CIMD client completes the flow; the document is fetched with redirects off', async () => {
    await tokensFor()
    const call = h.fetchCalls.find((c) => c.url === CIMD_ID)
    expect(call).toBeDefined()
    expect(call?.init.redirect).toBe('manual')
    expect(call?.init.signal).toBeInstanceOf(AbortSignal)
  })

  it('a DCR client completes the flow', async () => {
    const reg = await h.app.request(`${ISSUER}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Registered Assistant',
        redirect_uris: ['https://registered.example/cb'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    })
    const client = (await reg.json()) as { client_id: string }
    if (reg.status !== 201) throw new Error(`register: ${JSON.stringify(client)}`)
    const browser = await signedIn()
    const { callback, verifier } = await authorizeAndAllow(h, browser, {
      clientId: client.client_id,
      redirectUri: 'https://registered.example/cb',
    })
    expect(callback.origin).toBe('https://registered.example')
    expect(callback.searchParams.get('iss')).toBe(ISSUER)
    const res = await token(h, {
      grant_type: 'authorization_code',
      code: callback.searchParams.get('code')!,
      code_verifier: verifier,
      redirect_uri: 'https://registered.example/cb',
      client_id: client.client_id,
      resource: RESOURCE,
    })
    expect(res.status).toBe(200)
    const { claims } = await verifyJwt(res.body.access_token as string, await jwks(h))
    expect(claims.client_id).toBe(client.client_id)
    expect(claims.client_name).toBe('Registered Assistant')
    const next = await refresh(h, res.body.refresh_token as string, client.client_id)
    expect(next.status).toBe(200)
  })

  it('times out a CIMD fetch that does not answer', async () => {
    const slow = 'https://slow.example/client.json'
    h.served.set(slow, { kind: 'hang' })
    const browser = await signedIn()
    const started = Date.now()
    const res = await browser.request(authorizeUrl({ clientId: slow, challenge: pkce().challenge }))
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(h.fetchCalls.find((c) => c.url === slow)?.init.signal?.aborted).toBe(true)
  }, 15_000)

  it('refuses a CIMD document over the size limit', async () => {
    const big = 'https://big.example/client.json'
    h.served.set(big, {
      kind: 'json',
      body: { ...CIMD_DOC, client_id: big, padding: 'x'.repeat(6 * 1024) },
    })
    const browser = await signedIn()
    const res = await browser.request(authorizeUrl({ clientId: big, challenge: pkce().challenge }))
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
  })

  it('refuses a CIMD document behind a redirect, and does not follow it', async () => {
    const moved = 'https://moved.example/client.json'
    h.served.set(moved, { kind: 'redirect', location: CIMD_ID })
    const browser = await signedIn()
    const before = h.fetchCalls.length
    const res = await browser.request(
      authorizeUrl({ clientId: moved, challenge: pkce().challenge }),
    )
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
    const urls = h.fetchCalls.slice(before).map((c) => c.url)
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.every((url) => url === moved)).toBe(true)
  })

  it('refuses a CIMD document without client_name, or with a non-https redirect URI', async () => {
    const nameless = 'https://nameless.example/client.json'
    const { client_name: _drop, ...withoutName } = CIMD_DOC
    h.served.set(nameless, { kind: 'json', body: { ...withoutName, client_id: nameless } })
    const plain = 'https://plain.example/client.json'
    h.served.set(plain, {
      kind: 'json',
      body: { ...CIMD_DOC, client_id: plain, redirect_uris: ['http://plain.example/cb'] },
    })
    const browser = await signedIn()
    for (const clientId of [nameless, plain]) {
      const res = await browser.request(
        authorizeUrl({ clientId, challenge: pkce().challenge, redirectUri: REDIRECT }),
      )
      expect(res.status).toBe(400)
      expect(res.headers.get('location')).toBeNull()
    }
  })
})

describe('iss on every authorization response (acceptance 5)', () => {
  it('success and every error response carry iss equal to the metadata issuer', async () => {
    const meta = (await (
      await h.app.request(`${ISSUER}/.well-known/oauth-authorization-server`)
    ).json()) as { issuer: string }
    const browser = await signedIn()
    const success = await authorizeAndAllow(h, browser)
    const seen = [success.callback.searchParams.get('iss')]
    for (const params of [
      { challenge: pkce().verifier, method: 'plain' },
      { challenge: pkce().challenge, resource: null },
      { challenge: pkce().challenge, resource: 'https://evil.example/mcp' },
      // prompt=none can never succeed: every authorization needs Podium consent.
      { challenge: pkce().challenge, extra: { prompt: 'none' } },
    ]) {
      seen.push(callbackParams(await browser.request(authorizeUrl(params))).get('iss'))
    }
    expect(seen).toEqual(seen.map(() => meta.issuer))
  })
})

describe('consent CSRF and redirects (acceptance 6)', () => {
  it('refuses a consent POST without a CSRF token, or with someone else’s', async () => {
    const browser = await signedIn()
    const page = await browser.follow(
      await browser.request(authorizeUrl({ challenge: pkce().challenge })),
    )
    expect(page.status).toBe(200)
    const consentUrl = browser.lastUrl
    const missing = await decide(browser, consentUrl, 'allow', undefined)
    expect(missing.status).toBe(403)
    expect(missing.headers.get('location')).toBeNull()
    const forged = await decide(browser, consentUrl, 'allow', 'A'.repeat(43))
    expect(forged.status).toBe(403)
    // Bob's token for the same interaction does not work for Alice either.
    const other = h.server.csrfToken('not-the-key', consentUrl.split('/').pop()!, ALICE)
    expect((await decide(browser, consentUrl, 'allow', other)).status).toBe(403)
    expect(h.connectionCalls).toEqual([])
  })

  it('refuses a consent POST from another site', async () => {
    const browser = await signedIn()
    const page = await browser.follow(
      await browser.request(authorizeUrl({ challenge: pkce().challenge })),
    )
    const csrf = csrfFrom(await page.text())
    const res = await browser.request(browser.lastUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
      },
      body: new URLSearchParams({ decision: 'allow', csrf }),
    })
    expect(res.status).toBe(403)
    expect(res.headers.get('location')).toBeNull()
  })

  it('refuses a consent POST from a browser that did not start the interaction', async () => {
    const browser = await signedIn()
    const page = await browser.follow(
      await browser.request(authorizeUrl({ challenge: pkce().challenge })),
    )
    const csrf = csrfFrom(await page.text())
    const stranger = await signedIn()
    const res = await decide(stranger, browser.lastUrl, 'allow', csrf)
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
  })

  it('sends a signed-out browser only to the local login path', async () => {
    const browser = h.browser()
    const res = await browser.follow(
      await browser.request(authorizeUrl({ challenge: pkce().challenge })),
    )
    const location = new URL(res.headers.get('location') ?? '', ISSUER)
    expect(location.origin).toBe(ISSUER)
  })

  it('never redirects an unknown client anywhere', async () => {
    const browser = await signedIn()
    const res = await browser.request(
      authorizeUrl({
        clientId: 'https://unknown.example/client.json',
        challenge: pkce().challenge,
      }),
    )
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
  })
})

describe("ChatGPT's CIMD document (acceptance 12)", () => {
  it('is accepted by allowClient', () => {
    expect(
      cimdClientAllowed({
        clientName: chatgptClient.client_name,
        redirectUris: chatgptClient.redirect_uris,
      }),
    ).toBe(true)
  })

  it('is accepted by the provider: an authorize with it reaches Podium consent', async () => {
    h.served.set(chatgptClient.client_id, { kind: 'json', body: chatgptClient })
    const browser = await signedIn()
    const page = await browser.follow(
      await browser.request(
        authorizeUrl({
          clientId: chatgptClient.client_id,
          redirectUri: chatgptClient.redirect_uris[0],
          challenge: pkce().challenge,
        }),
      ),
    )
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain('ChatGPT wants to hand coding tasks to Podium')
    expect(html).toContain('Task summaries will be shared with <strong>OpenAI</strong>')
  })
})

describe('without a public URL', () => {
  it('serves no OAuth at all', async () => {
    await h.close()
    h = await openHarness({ publicOrigin: () => undefined })
    const res = await h.app.request(`${ISSUER}/.well-known/oauth-authorization-server`)
    expect(res.status).toBe(404)
    expect((await h.app.request(`${ISSUER}/oauth/jwks`)).status).toBe(404)
  })
})

describe('turned off by a composition (POD-6326)', () => {
  /** Every path the authorization server serves, with the method a client would use. */
  const paths: Array<[string, RequestInit?]> = [
    ['/.well-known/oauth-authorization-server'],
    ['/.well-known/openid-configuration'],
    [authorizeUrl({ challenge: pkce().challenge })],
    [
      '/oauth/token',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=authorization_code&code=x',
      },
    ],
    ['/oauth/jwks'],
    [
      '/oauth/register',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
      },
    ],
    ['/oauth/interaction/some-uid'],
  ]

  it('answers 404 on every OAuth path and both metadata documents, and creates nothing', async () => {
    await h.close()
    h = await openHarness({ enabled: () => false })
    const browser = await signedIn()
    for (const [path, init] of paths) {
      const res = await browser.request(path, init)
      expect(res.status, path).toBe(404)
      expect(await res.text(), path).toContain('does not sign assistants in itself')
    }
    expect(h.connectionCalls).toEqual([])
    expect(allRecords(h)).toEqual([])
  })

  it('is read per request: an Allow posted after the switch turns off creates no connection', async () => {
    await h.close()
    let on = true
    h = await openHarness({ enabled: () => on })
    const browser = await signedIn()
    const page = await browser.follow(
      await browser.request(authorizeUrl({ challenge: pkce().challenge })),
    )
    expect(page.status).toBe(200)
    const consentUrl = browser.lastUrl
    const csrf = csrfFrom(await page.text())

    on = false
    const refused = await decide(browser, consentUrl, 'allow', csrf)
    expect(refused.status).toBe(404)
    expect(refused.headers.get('location')).toBeNull()
    expect(h.connectionCalls).toEqual([])
    expect((await h.app.request(`${ISSUER}/oauth/jwks`)).status).toBe(404)

    on = true
    expect((await h.app.request(`${ISSUER}/.well-known/oauth-authorization-server`)).status).toBe(
      200,
    )
  })
})

/** Every row of `oauth_records`, read through a raw handle as an outside reader would. */
function allRecords(harness: Harness): unknown[] {
  // @ts-expect-error private database: read the table as stored, not through the repository
  const db: SqlDatabase = harness.store.db
  return db.prepare('SELECT * FROM oauth_records').all()
}
