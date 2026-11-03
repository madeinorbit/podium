/// <reference path="./oidc-provider.d.ts" />
/**
 * THE SELF-HOSTED OAUTH AUTHORIZATION SERVER, MOUNTED IN HONO (POD-6318).
 *
 * oidc-provider is a Node `(req, res)` handler (Koa inside). Each request is
 * bridged with fetch-to-node, plus the one shim the POD-6312 spike found
 * necessary: fetch-to-node's request has no socket, and Koa reads
 * `socket.encrypted` and `socket.remoteAddress` (see {@link OAuthServer.nodePair}).
 *
 * Routes:
 *  - `/.well-known/oauth-authorization-server` (RFC 8414) and
 *    `/.well-known/openid-configuration`: the provider's discovery document;
 *  - `GET  /oauth/interaction/:uid`: Podium's login check, then consent;
 *  - `POST /oauth/interaction/:uid`: the consent decision (CSRF-checked);
 *  - `/oauth/*`: authorize, token, jwks, register, revoke (the provider).
 *
 * Register, authorize (with the interaction routes) and token/revoke each draw
 * on a request budget before the provider sees them (`limits.ts`, POD-6331).
 * Every request body is read under a byte bound and a deadline before anything
 * parses it (`body.ts`, POD-6332).
 *
 * WHO THE PERSON IS comes from Podium's existing login, on every interaction
 * request: `resolvePerson` is the composition root's resolver over the login
 * cookie. Nobody signed in → the browser goes to Podium's login with a
 * `returnTo` naming this interaction; the pending authorization waits on the
 * server as the provider's Interaction record (10 minutes) and is resumed by
 * uid. The login cookie and the tokens never mix: the provider's own cookies
 * only carry interaction and provider-session ids, signed with keys from the
 * server secret store.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { UserId } from '@podium/model'
import { toFetchResponse, toReqRes } from 'fetch-to-node'
import type { Context, Hono } from 'hono'
import type Provider from 'oidc-provider'
import type { ClientRecord, InteractionDetails } from 'oidc-provider'
import type { OAuthRecordsRepository } from '../../store/oauth-records'
import { ASSISTANT_SCOPE, assistantMcpResource, publicOriginOf } from '../assistant-mcp/resource'
import { oauthAdapter, retainClient } from './adapter'
import { BodyRefused, DEFAULT_BODY_READ_TIMEOUT_MS, readBoundedBody } from './body'
import { type OAuthSecretStore, resolveCookieKeys, resolveSigningKeys } from './keys'
import {
  DEFAULT_OAUTH_LIMITS,
  type OAuthBudget,
  OAuthBudgets,
  type OAuthLimits,
  oauthBudgetFor,
} from './limits'
import { pageCsp, renderConsentPage, renderErrorPage } from './pages'
import { createPinnedFetch } from './pinned-fetch'
import { clientDisplayName, createProvider } from './provider'

/** Who is signed in to Podium on a request, as the interaction routes need it. */
export type OAuthPerson = { kind: 'member'; memberId: UserId } | { kind: 'disabled' } | undefined

/**
 * THE SEAM TO POD-6313's CONNECTION SERVICE. On Allow, the connection (and its
 * home issue) is created before the authorization code is issued, so the
 * home issue exists before the assistant's first call. Narrow on purpose: this
 * module needs nothing else from connections.
 */
export interface OAuthConnectionSeam {
  getOrCreate(member: UserId, clientId: string, clientName: string): Promise<unknown>
  /**
   * The active connection: its id (bound into every access token as
   * `podium_connection`) and creation time (epoch seconds), or undefined if none.
   */
  active(member: UserId, clientId: string): Promise<{ id: string; since: number } | undefined>
}

export interface OAuthServerDeps {
  /** Podium's public origin, or undefined when none is configured (OAuth is then off). */
  publicOrigin: () => string | undefined
  /**
   * Is this authorization server on? Read on every request. A composition that
   * brings its own sign-in (Podium Cloud) turns it off through the plugin seam
   * (`auth.assistant.trustSelfIssuer`, POD-6326); off answers exactly as when
   * no public URL is set: every OAuth path and both metadata documents 404.
   */
  enabled: () => boolean
  /** The client address under Podium's proxy rules (`clientAddressForRequest`). */
  clientAddress: (request: Request) => string | undefined
  /** Podium's login on this request: a real credential, never open mode. */
  resolvePerson: (request: Request) => Promise<OAuthPerson>
  /** Is this member present and enabled? (code exchange, refresh) */
  memberEnabled: (memberId: string) => Promise<boolean>
  connections: OAuthConnectionSeam
  records: OAuthRecordsRepository
  secrets: OAuthSecretStore
  /** Where to send a browser that is not signed in; `returnTo` is a path on this server. */
  loginUrl: (returnTo: string) => string
  /** Does this Podium have logins at all? In open mode nobody can sign in. */
  loginRequired: () => boolean | Promise<boolean>
  /** The provider's outbound fetch; defaults to the SSRF-safe pinned fetch. */
  fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>
  /** Request budgets per endpoint group (`limits.ts`); tests shrink them. */
  limits?: OAuthLimits
  /** How long reading one request body may take (`body.ts`); tests shrink it. */
  bodyReadTimeoutMs?: number
  now?: () => number
  log?: (message: string, fields?: Record<string, unknown>) => void
}

/** The largest request body handed to the provider (token, register, revoke). */
const MAX_PROVIDER_BODY = 64 * 1024

/** The largest consent form: a decision and a CSRF token, well under 1 KiB. */
const MAX_CONSENT_BODY = 8 * 1024

/** How often the key ring is re-read (and rotated when due). */
const KEY_CHECK_INTERVAL_MS = 60_000

const VENDORS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|\.)(chatgpt\.com|openai\.com)$/, 'OpenAI'],
  [/(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/, 'Anthropic'],
  [/(^|\.)(grok\.com|x\.ai)$/, 'xAI'],
  [/(^|\.)(gemini\.google\.com|google\.com)$/, 'Google'],
]

/**
 * Who will receive task summaries: the vendor behind the client, judged from
 * the hosts the client itself controls (its CIMD URL, else its redirect URI).
 * An unknown client is named by that host, never guessed.
 */
export function vendorFor(clientId: string, redirectUri: string | undefined): string {
  const hosts = [
    URL.parse(clientId)?.hostname,
    redirectUri ? URL.parse(redirectUri)?.hostname : undefined,
  ]
  for (const host of hosts) {
    if (!host) continue
    const known = VENDORS.find(([pattern]) => pattern.test(host))
    if (known) return known[1]
  }
  const host = hosts.find((h): h is string => Boolean(h))
  return host ? `the operator of ${host}` : 'the assistant’s provider'
}

interface Current {
  issuer: string
  fingerprint: string
  provider: Provider
  callback: ReturnType<Provider['callback']>
  cookieKeys: string[]
}

export class OAuthServer {
  private current: Current | undefined
  private building: Promise<Current> | undefined
  private checkedAt = 0
  private readonly now: () => number
  private readonly fetchImpl: NonNullable<OAuthServerDeps['fetch']>
  private readonly budgets: OAuthBudgets
  private readonly bodyReadTimeoutMs: number

  constructor(private readonly deps: OAuthServerDeps) {
    this.now = deps.now ?? Date.now
    this.bodyReadTimeoutMs = deps.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS
    this.fetchImpl = deps.fetch ?? createPinnedFetch()
    this.budgets = new OAuthBudgets(deps.limits ?? DEFAULT_OAUTH_LIMITS, this.now)
  }

  /** The issuer (public origin without a path), or undefined when OAuth is off. */
  issuer(): string | undefined {
    if (!this.deps.enabled()) return undefined
    // The same derivation the assistant MCP uses for the issuer it trusts.
    return publicOriginOf(this.deps.publicOrigin())
  }

  /**
   * The provider for the current issuer and key ring. Rebuilt when either
   * changes (the CIMD document cache goes with it, which only costs a refetch);
   * the ring is re-read at most once a minute.
   */
  async provider(): Promise<Current | undefined> {
    const issuer = this.issuer()
    if (!issuer) return undefined
    const fresh = this.now() - this.checkedAt < KEY_CHECK_INTERVAL_MS
    if (this.current && this.current.issuer === issuer && fresh) return this.current
    if (!this.building) {
      this.building = this.build(issuer).finally(() => {
        this.building = undefined
      })
    }
    return await this.building
  }

  private async build(issuer: string): Promise<Current> {
    const nowMs = this.now()
    const ring = await resolveSigningKeys(this.deps.secrets, nowMs)
    const cookieKeys = await resolveCookieKeys(this.deps.secrets)
    const fingerprint = [issuer, ...ring.map((k) => k.jwk.kid), ...cookieKeys].join('|')
    this.checkedAt = nowMs
    if (this.current && this.current.fingerprint === fingerprint) return this.current
    const provider = createProvider({
      issuer,
      adapter: oauthAdapter(this.deps.records, this.now),
      signingKeys: ring.map((k) => k.jwk),
      cookieKeys,
      memberEnabled: this.deps.memberEnabled,
      activeConnection: async (memberId, clientId) =>
        await this.deps.connections.active(memberId as UserId, clientId),
      fetch: this.fetchImpl,
    })
    const log = this.deps.log
    if (log) {
      provider.on('server_error', (_ctx, err) => log('oauth server error', { error: String(err) }))
    }
    // A registered client that obtains a token is kept; one that never does
    // expires (UNUSED_CLIENT_TTL_S) and the janitor deletes it.
    provider.on('grant.success', (ctx) => {
      const clientId = (ctx as { oidc?: { client?: ClientRecord } }).oidc?.client?.clientId
      if (!clientId) return
      retainClient(this.deps.records, clientId).catch((err: unknown) =>
        log?.('oauth client retention failed', { error: String(err) }),
      )
    })
    this.current = { issuer, fingerprint, provider, callback: provider.callback(), cookieKeys }
    return this.current
  }

  /**
   * A Node request/response pair for the provider.
   *
   * Koa derives `ctx.href` from the Host header and `socket.encrypted`, and
   * oidc-provider builds every endpoint URL, redirect and the audience it
   * accepts for client assertions (`private_key_jwt`) from `ctx.href`. Those
   * must equal the issuer whatever the proxy in front rewrote, so the provider
   * sees the issuer's host and scheme. The client address comes from Podium's
   * own proxy rules; the provider's `proxy` option stays off, so it never reads
   * `X-Forwarded-*` itself.
   */
  nodePair(request: Request, issuer: string): { req: IncomingMessage; res: ServerResponse } {
    const origin = new URL(issuer)
    const headers = new Headers(request.headers)
    headers.set('host', origin.host)
    const pinned = new Request(request, { headers })
    const pair = toReqRes(pinned)
    Object.defineProperty(pair.req, 'socket', {
      value: {
        encrypted: origin.protocol === 'https:',
        remoteAddress: this.deps.clientAddress(request) ?? '0.0.0.0',
      },
      configurable: true,
    })
    return pair as unknown as { req: IncomingMessage; res: ServerResponse }
  }

  /** The 404 page every path answers while this server is off. */
  private off(): Response {
    return notConfigured(
      this.deps.enabled()
        ? 'This Podium has no public URL configured, so assistants cannot connect to it.'
        : 'This Podium does not sign assistants in itself. Connect your assistant through the sign-in this Podium is hosted with.',
    )
  }

  /**
   * Run `handle` within the request budget its path draws on (`limits.ts`).
   * While OAuth is off every path keeps answering its 404 instead.
   */
  async budgeted(request: Request, handle: () => Promise<Response>): Promise<Response> {
    const budget = oauthBudgetFor(new URL(request.url).pathname)
    if (!budget || !this.issuer()) return await handle()
    const admission = this.budgets.admit(budget, this.deps.clientAddress(request))
    if (!admission.ok) return tooManyRequests(budget, admission.retryAfterSeconds)
    try {
      return await handle()
    } finally {
      admission.release()
    }
  }

  /** Hand a request to the provider, optionally at another path. */
  async toProvider(request: Request, path?: string): Promise<Response> {
    const current = await this.provider()
    if (!current) return this.off()
    let target = path ? new Request(new URL(path, request.url), request) : request
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      // Koa only parses a body that declares its length (or is chunked), so a
      // POST (token, register, revoke: all small) is buffered and its length set.
      let body: Uint8Array<ArrayBuffer>
      try {
        body = await readBoundedBody(target, MAX_PROVIDER_BODY, this.bodyReadTimeoutMs)
      } catch (error) {
        if (error instanceof BodyRefused) return bodyRefused(error)
        throw error
      }
      const headers = new Headers(target.headers)
      headers.set('content-length', String(body.byteLength))
      headers.delete('transfer-encoding')
      target = new Request(target.url, { method: target.method, headers, body })
    }
    const { req, res } = this.nodePair(target, current.issuer)
    current.callback(req, res)
    return await toFetchResponse(res as never)
  }

  /** The CSRF token for one interaction and one person: HMAC under the cookie key. */
  csrfToken(cookieKey: string, uid: string, memberId: string): string {
    return createHmac('sha256', cookieKey)
      .update(`oauth-consent\0${uid}\0${memberId}`)
      .digest('base64url')
  }

  private csrfValid(
    cookieKeys: string[],
    uid: string,
    memberId: string,
    supplied: unknown,
  ): boolean {
    if (typeof supplied !== 'string' || supplied.length === 0) return false
    const given = Buffer.from(supplied)
    return cookieKeys.some((key) => {
      const expected = Buffer.from(this.csrfToken(key, uid, memberId))
      return expected.length === given.length && timingSafeEqual(expected, given)
    })
  }

  /** A browser POST must come from this origin when it says where it came from. */
  private sameOrigin(c: Context, issuer: string): boolean {
    const site = c.req.header('sec-fetch-site')
    if (site !== undefined && site !== 'same-origin') return false
    const origin = c.req.header('origin')
    if (origin === undefined) return true
    return origin === issuer || origin === new URL(c.req.url).origin
  }

  private async details(
    current: Current,
    request: Request,
  ): Promise<InteractionDetails | undefined> {
    const { req, res } = this.nodePair(bodiless(request), current.issuer)
    try {
      return await current.provider.interactionDetails(req, res)
    } catch {
      return undefined
    }
  }

  /** Finish an interaction and return the provider's redirect. */
  private async finish(
    current: Current,
    request: Request,
    result: Record<string, unknown>,
  ): Promise<Response> {
    const { req, res } = this.nodePair(bodiless(request), current.issuer)
    await current.provider.interactionFinished(req, res, result, { mergeWithLastSubmission: false })
    return await toFetchResponse(res as never)
  }

  /** Send a browser that is not signed in to Podium's login, which returns here. */
  private async toLogin(c: Context, uid: string): Promise<Response> {
    if (!(await this.deps.loginRequired())) {
      return htmlResponse(
        renderErrorPage(
          'This Podium has no sign-in set up. Set a password in Settings → Security, then connect the assistant again.',
        ),
        403,
      )
    }
    return c.redirect(this.deps.loginUrl(`/oauth/interaction/${uid}`), 303)
  }

  async showInteraction(c: Context): Promise<Response> {
    const current = await this.provider()
    if (!current) return this.off()
    const details = await this.details(current, c.req.raw)
    if (!details || details.uid !== c.req.param('uid')) return expiredInteraction()
    const person = await this.deps.resolvePerson(c.req.raw)
    if (!person) return await this.toLogin(c, details.uid)
    if (person.kind === 'disabled') {
      return await this.finish(current, c.req.raw, {
        error: 'access_denied',
        error_description: 'this Podium member is disabled',
      })
    }
    const client = await current.provider.Client.find(String(details.params.client_id))
    if (!client) return expiredInteraction()
    const redirectUri = String(details.params.redirect_uri ?? '')
    const redirect = URL.parse(redirectUri)
    const issuer = current.issuer
    const html = renderConsentPage({
      clientName: clientDisplayName(client),
      clientId: client.clientId,
      host: new URL(issuer).host,
      vendor: vendorFor(client.clientId, redirectUri),
      redirectHost: redirect ? redirect.host : redirectUri,
      csrfToken: this.csrfToken(current.cookieKeys[0]!, details.uid, person.memberId),
      action: `/oauth/interaction/${details.uid}`,
    })
    return htmlResponse(html, 200, redirect ? [redirect.origin] : [])
  }

  async decide(c: Context): Promise<Response> {
    const current = await this.provider()
    if (!current) return this.off()
    if (!this.sameOrigin(c, current.issuer)) {
      return htmlResponse(renderErrorPage('That request did not come from this Podium page.'), 403)
    }
    // The form first, under its small bound and before any cookie, person or
    // CSRF work: the provider calls below only read cookies, and get a
    // body-less copy of the request.
    let form: FormData
    try {
      const bytes = await readBoundedBody(c.req.raw, MAX_CONSENT_BODY, this.bodyReadTimeoutMs)
      form = await formOf(c.req.raw, bytes)
    } catch (error) {
      if (error instanceof BodyRefused) {
        return htmlResponse(
          renderErrorPage(
            error.reason === 'too-large'
              ? 'The consent form was too large.'
              : 'The consent form took too long to arrive.',
          ),
          error.reason === 'too-large' ? 413 : 408,
        )
      }
      return htmlResponse(renderErrorPage('The consent form could not be read.'), 400)
    }
    const details = await this.details(current, c.req.raw)
    if (!details || details.uid !== c.req.param('uid')) return expiredInteraction()
    const person = await this.deps.resolvePerson(c.req.raw)
    if (!person) return await this.toLogin(c, details.uid)
    if (person.kind === 'disabled') {
      return await this.finish(current, c.req.raw, {
        error: 'access_denied',
        error_description: 'this Podium member is disabled',
      })
    }
    if (!this.csrfValid(current.cookieKeys, details.uid, person.memberId, form.get('csrf'))) {
      return htmlResponse(
        renderErrorPage('The consent form expired. Start again from your assistant.'),
        403,
      )
    }
    if (form.get('decision') !== 'allow') {
      return await this.finish(current, c.req.raw, {
        error: 'access_denied',
        error_description: 'the person declined the connection',
      })
    }
    const clientId = String(details.params.client_id)
    const client = await current.provider.Client.find(clientId)
    if (!client) return expiredInteraction()
    const resource = assistantMcpResource(current.issuer)
    // Create the connection (and its home issue) before any code exists.
    await this.deps.connections.getOrCreate(
      person.memberId,
      client.clientId,
      clientDisplayName(client),
    )
    const grant = new current.provider.Grant({ accountId: person.memberId, clientId })
    const requested = String(details.params.scope ?? '')
      .split(' ')
      .filter((s) => s === 'openid' || s === 'offline_access' || s === ASSISTANT_SCOPE)
    if (requested.length > 0) grant.addOIDCScope(requested.join(' '))
    grant.addResourceScope(resource, ASSISTANT_SCOPE)
    const grantId = await grant.save()
    return await this.finish(current, c.req.raw, {
      login: { accountId: person.memberId },
      consent: { grantId },
    })
  }
}

/** The same request without its body: the provider's interaction calls read cookies only. */
function bodiless(request: Request): Request {
  return new Request(request.url, { method: 'GET', headers: request.headers })
}

function htmlResponse(html: string, status: number, formTargets: string[] = []): Response {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': pageCsp(formTargets),
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    },
  })
}

function expiredInteraction(): Response {
  return htmlResponse(
    renderErrorPage(
      'This sign-in request expired or is not from this browser. Start again from your assistant.',
    ),
    400,
  )
}

/**
 * The consent form from its already-read bytes: urlencoded or multipart, as a
 * browser form posts it; any other type carries no fields (CSRF then fails).
 */
async function formOf(request: Request, bytes: Uint8Array<ArrayBuffer>): Promise<FormData> {
  const type = request.headers.get('content-type') ?? ''
  if (!/^(application\/x-www-form-urlencoded|multipart\/form-data)\b/i.test(type)) {
    return new FormData()
  }
  return await new Request(request.url, {
    method: 'POST',
    headers: { 'content-type': type },
    body: bytes,
  }).formData()
}

function bodyRefused(error: BodyRefused): Response {
  return Response.json(
    { error: 'invalid_request', error_description: error.message },
    { status: error.reason === 'too-large' ? 413 : 408, headers: { 'cache-control': 'no-store' } },
  )
}

function tooManyRequests(budget: OAuthBudget, retryAfterSeconds: number): Response {
  const message = `Too many requests. Try again in ${retryAfterSeconds} seconds.`
  const retryAfter = { 'retry-after': String(retryAfterSeconds) }
  if (budget === 'authorize') {
    // A person's browser: the same page as every other refusal here.
    const page = htmlResponse(renderErrorPage(message), 429)
    page.headers.set('retry-after', retryAfter['retry-after'])
    return page
  }
  return Response.json(
    { error: 'temporarily_unavailable', error_description: message },
    { status: 429, headers: { ...retryAfter, 'cache-control': 'no-store' } },
  )
}

function notConfigured(message: string): Response {
  return htmlResponse(renderErrorPage(message), 404)
}

/** Mount the authorization server on `app`. */
export function registerOAuthRoutes(app: Hono, server: OAuthServer): void {
  app.get('/.well-known/oauth-authorization-server', (c) =>
    server.toProvider(c.req.raw, '/.well-known/openid-configuration'),
  )
  app.get('/.well-known/openid-configuration', (c) => server.toProvider(c.req.raw))
  app.get('/oauth/interaction/:uid', (c) =>
    server.budgeted(c.req.raw, () => server.showInteraction(c)),
  )
  app.post('/oauth/interaction/:uid', (c) => server.budgeted(c.req.raw, () => server.decide(c)))
  app.all('/oauth/*', (c) => server.budgeted(c.req.raw, () => server.toProvider(c.req.raw)))
}

export type { ClientRecord }
