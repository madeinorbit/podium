/**
 * Test harness for the OAuth authorization server (POD-6318): a real migrated
 * store, the real provider mounted in Hono, a browser with a cookie jar, a stub
 * for Podium's login, and a stub outbound fetch that serves CIMD documents.
 * Test-only; imported by the oauth tests.
 */

import { createHash, randomBytes } from 'node:crypto'
import type { UserId } from '@podium/model'
import { Hono } from 'hono'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { assistantMcpResource } from '../assistant-mcp/resource'
import {
  type OAuthConnectionSeam,
  OAuthServer,
  type OAuthServerDeps,
  registerOAuthRoutes,
} from './routes'

export const ISSUER = 'https://podium.test'
export const RESOURCE = assistantMcpResource(ISSUER)
export const CIMD_ID = 'https://assistant.example/oauth/client.json'
export const REDIRECT = 'https://assistant.example/callback'
export const ALICE = 'user:alice' as UserId
export const BOB = 'user:bob' as UserId

export const CIMD_DOC = {
  client_id: CIMD_ID,
  client_name: 'Test Assistant',
  redirect_uris: [REDIRECT],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
}

/** What the stub fetch answers for one URL. */
export type Served =
  | { kind: 'json'; body: unknown; headers?: Record<string, string> }
  | { kind: 'text'; body: string }
  | { kind: 'hang' }
  | { kind: 'redirect'; location: string }

export interface FetchCall {
  url: string
  init: RequestInit
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/** A browser: a cookie jar (name + path) over `app.request`, never following redirects itself. */
export class Browser {
  private readonly jar = new Map<string, { name: string; value: string; path: string }>()
  /** The URL of the last request: a page's own address. */
  lastUrl = ''

  constructor(private readonly app: Hono) {}

  setCookie(name: string, value: string, path = '/'): void {
    this.jar.set(`${name}|${path}`, { name, value, path })
  }

  private cookieHeader(url: URL): string | undefined {
    const pairs = [...this.jar.values()]
      .filter(
        (c) => c.path === '/' || url.pathname === c.path || url.pathname.startsWith(`${c.path}/`),
      )
      .map((c) => `${c.name}=${c.value}`)
    return pairs.length > 0 ? pairs.join('; ') : undefined
  }

  private store(header: string): void {
    const [pair, ...attributes] = header.split(';').map((p) => p.trim())
    const eq = pair!.indexOf('=')
    const name = pair!.slice(0, eq)
    const value = pair!.slice(eq + 1)
    let path = '/'
    let expired = value === ''
    for (const attribute of attributes) {
      const [key, ...rest] = attribute.split('=')
      const v = rest.join('=')
      const k = key!.toLowerCase()
      if (k === 'path') path = v
      if (k === 'max-age' && Number(v) <= 0) expired = true
      if (k === 'expires' && Date.parse(v) <= Date.now()) expired = true
    }
    if (expired) this.jar.delete(`${name}|${path}`)
    else this.jar.set(`${name}|${path}`, { name, value, path })
  }

  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const target = new URL(url, ISSUER)
    this.lastUrl = target.href
    const headers = new Headers(init.headers)
    const cookie = this.cookieHeader(target)
    if (cookie) headers.set('cookie', cookie)
    const res = await this.app.request(target.href, { ...init, headers, redirect: 'manual' })
    for (const header of res.headers.getSetCookie()) this.store(header)
    return res
  }

  /**
   * Follow redirects within the authorization server (`/oauth/*` on this
   * Podium); stop at a page, at Podium's login, or at a foreign redirect.
   */
  async follow(res: Response): Promise<Response> {
    let current = res
    for (let hops = 0; hops < 10; hops++) {
      const location = current.headers.get('location')
      if (current.status < 300 || current.status >= 400 || !location) return current
      const next = new URL(location, ISSUER)
      if (next.origin !== ISSUER || !next.pathname.startsWith('/oauth/')) return current
      current = await this.request(next.href)
    }
    throw new Error('redirect loop')
  }
}

export interface Harness {
  app: Hono
  server: OAuthServer
  store: SessionStore
  served: Map<string, Served>
  fetchCalls: FetchCall[]
  connectionCalls: Array<[UserId, string, string]>
  disabled: Set<string>
  browser(): Browser
  signIn(browser: Browser, member: UserId): void
  close(): Promise<void>
}

export async function openHarness(
  overrides: Partial<OAuthServerDeps> = {},
  build: { connections?: (store: SessionStore) => Promise<OAuthConnectionSeam> } = {},
): Promise<Harness> {
  const store = await openTestStore(':memory:')
  const realConnections = build.connections ? await build.connections(store) : undefined
  const sessions = new Map<string, UserId>()
  const members = new Set<string>([ALICE, BOB])
  const disabled = new Set<string>()
  const served = new Map<string, Served>([[CIMD_ID, { kind: 'json', body: CIMD_DOC }]])
  const fetchCalls: FetchCall[] = []
  const connectionCalls: Array<[UserId, string, string]> = []
  /** The stub connection service: (member|client) → creation time in seconds. */
  const stubConnections = new Map<string, number>()
  const stubFetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = String(input)
    fetchCalls.push({ url, init })
    const answer = served.get(url)
    if (!answer) return new Response('not found', { status: 404 })
    if (answer.kind === 'hang') {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init.signal
        if (!signal) return
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
          once: true,
        })
      })
    }
    if (answer.kind === 'redirect') {
      return new Response(null, { status: 302, headers: { location: answer.location } })
    }
    if (answer.kind === 'text') {
      return new Response(answer.body, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify(answer.body), {
      status: 200,
      headers: { 'content-type': 'application/json', ...answer.headers },
    })
  }
  const server = new OAuthServer({
    publicOrigin: () => ISSUER,
    enabled: () => true,
    clientAddress: () => '203.0.113.9',
    resolvePerson: async (request) => {
      const cookie = request.headers.get('cookie') ?? ''
      const token = /(?:^|;\s*)podium_session=([^;]+)/.exec(cookie)?.[1]
      const member = token ? sessions.get(token) : undefined
      if (!member) return undefined
      return disabled.has(member) ? { kind: 'disabled' } : { kind: 'member', memberId: member }
    },
    memberEnabled: async (memberId) => members.has(memberId) && !disabled.has(memberId),
    connections: {
      getOrCreate: async (member, clientId, clientName) => {
        connectionCalls.push([member, clientId, clientName])
        if (realConnections) return await realConnections.getOrCreate(member, clientId, clientName)
        const key = `${member}|${clientId}`
        if (!stubConnections.has(key)) stubConnections.set(key, Math.floor(Date.now() / 1000))
        return { id: `conn:${clientId}` }
      },
      active: async (member, clientId) => {
        if (realConnections) return await realConnections.active(member, clientId)
        const since = stubConnections.get(`${member}|${clientId}`)
        return since === undefined ? undefined : { id: `conn:${clientId}`, since }
      },
    },
    records: store.oauthRecords,
    secrets: store.secrets,
    loginUrl: (returnTo) => `/?returnTo=${encodeURIComponent(returnTo)}`,
    loginRequired: () => true,
    fetch: stubFetch,
    ...overrides,
  })
  const app = new Hono()
  registerOAuthRoutes(app, server)
  return {
    app,
    server,
    store,
    served,
    fetchCalls,
    connectionCalls,
    disabled,
    browser: () => new Browser(app),
    signIn: (browser, member) => {
      const token = randomBytes(24).toString('base64url')
      sessions.set(token, member)
      browser.setCookie('podium_session', token)
    },
    close: async () => await store.close(),
  }
}

export interface AuthorizeParams {
  clientId?: string
  redirectUri?: string | null
  resource?: string | null
  challenge?: string
  method?: string
  state?: string
  scope?: string
  extra?: Record<string, string>
}

export function authorizeUrl(p: AuthorizeParams = {}): string {
  const q = new URLSearchParams({ response_type: 'code', client_id: p.clientId ?? CIMD_ID })
  if (p.redirectUri !== null) q.set('redirect_uri', p.redirectUri ?? REDIRECT)
  if (p.resource !== null) q.set('resource', p.resource ?? RESOURCE)
  q.set('scope', p.scope ?? 'openid offline_access podium.tasks')
  q.set('state', p.state ?? 'state-123')
  if (p.challenge) q.set('code_challenge', p.challenge)
  q.set('code_challenge_method', p.method ?? 'S256')
  for (const [key, value] of Object.entries(p.extra ?? {})) q.set(key, value)
  return `${ISSUER}/oauth/authorize?${q.toString()}`
}

/** The consent page's CSRF token, read out of the rendered form. */
export function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html)
  if (!match) throw new Error('no csrf field on the page')
  return match[1]!
}

/** Post the consent form as the page would. */
export async function decide(
  browser: Browser,
  consentUrl: string,
  decision: 'allow' | 'deny',
  csrf: string | undefined,
): Promise<Response> {
  const body = new URLSearchParams({ decision })
  if (csrf !== undefined) body.set('csrf', csrf)
  return await browser.request(consentUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: ISSUER,
      'sec-fetch-site': 'same-origin',
    },
    body,
  })
}

/**
 * Run a signed-in browser from authorize to the client's callback, allowing
 * consent. Returns the callback URL and the PKCE verifier.
 */
export async function authorizeAndAllow(
  h: Harness,
  browser: Browser,
  params: AuthorizeParams = {},
): Promise<{ callback: URL; verifier: string }> {
  const { verifier, challenge } = pkce()
  const consent = await browser.follow(
    await browser.request(authorizeUrl({ challenge, ...params })),
  )
  if (consent.status !== 200) throw new Error(`expected the consent page, got ${consent.status}`)
  const consentUrl = browser.lastUrl
  const html = await consent.text()
  const done = await browser.follow(await decide(browser, consentUrl, 'allow', csrfFrom(html)))
  const location = done.headers.get('location')
  if (!location) throw new Error(`expected a redirect to the client, got ${done.status}`)
  return { callback: new URL(location), verifier }
}

export async function token(
  h: Harness,
  params: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await h.app.request(`${ISSUER}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

export async function exchangeCode(
  h: Harness,
  code: string,
  verifier: string,
  overrides: Record<string, string> = {},
) {
  return await token(h, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
    client_id: CIMD_ID,
    resource: RESOURCE,
    ...overrides,
  })
}

export async function refresh(h: Harness, refreshToken: string, clientId = CIMD_ID) {
  return await token(h, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    resource: RESOURCE,
  })
}

function b64urlJson(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>
}

/** Verify an ES256 JWS against a JWKS with WebCrypto; return header and claims. */
export async function verifyJwt(
  jwt: string,
  jwks: { keys: Array<Record<string, string>> },
): Promise<{ header: Record<string, unknown>; claims: Record<string, unknown> }> {
  const [h64, p64, s64] = jwt.split('.')
  const header = b64urlJson(h64!)
  const jwk = jwks.keys.find((k) => k.kid === header.kid)
  if (!jwk) throw new Error(`no key ${String(header.kid)} in the JWKS`)
  if (header.alg !== 'ES256') throw new Error(`unexpected alg ${String(header.alg)}`)
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  )
  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    Buffer.from(s64!, 'base64url'),
    Buffer.from(`${h64}.${p64}`),
  )
  if (!ok) throw new Error('bad signature')
  return { header, claims: b64urlJson(p64!) }
}

export async function jwks(h: Harness): Promise<{ keys: Array<Record<string, string>> }> {
  const res = await h.app.request(`${ISSUER}/oauth/jwks`)
  return (await res.json()) as { keys: Array<Record<string, string>> }
}
