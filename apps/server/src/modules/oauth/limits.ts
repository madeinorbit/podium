/**
 * REQUEST BUDGETS IN FRONT OF THE OAUTH PROVIDER (POD-6331, security review F5).
 *
 * Every OAuth endpoint that does real work for an unauthenticated caller has a
 * budget, checked before the provider sees the request:
 *  - `register`  (`/oauth/register`): each accepted request stores a client, so
 *    this budget is small; with the unused-client expiry (provider.ts) it
 *    bounds how many unused registrations can exist at once;
 *  - `authorize` (`/oauth/authorize`, `/oauth/interaction/*`): a CIMD client id
 *    makes the provider fetch a stranger-chosen URL (DNS, TLS);
 *  - `token`     (`/oauth/token`, `/oauth/revoke`): signing, and CIMD fetches too.
 * Each has a per-IP and a global fixed window (the assistant MCP's limiter,
 * `assistant-mcp/limits.ts`), and all of them share one cap on requests in
 * flight. Past any of them the caller gets 429 with Retry-After.
 *
 * Discovery and the JWKS are not budgeted: they are cheap, served from memory,
 * and the assistant MCP reads the JWKS in-process with no client address.
 *
 * Like the MCP's counters these are in-process traffic accounting, not data: a
 * restart resets them and each process limits what it serves.
 */

import { FixedWindowLimiter, type RateLimit } from '../assistant-mcp/limits'

export type OAuthBudget = 'register' | 'authorize' | 'token'

export interface OAuthLimits {
  readonly register: { readonly perIp: RateLimit; readonly global: RateLimit }
  readonly authorize: { readonly perIp: RateLimit; readonly global: RateLimit }
  readonly token: { readonly perIp: RateLimit; readonly global: RateLimit }
  /** Budgeted requests the provider may be working on at once, all budgets together. */
  readonly maxInFlight: number
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/**
 * Defaults. An assistant registers once per connection, a person authorizes in
 * a handful of requests (authorize, consent page, decision), and a connection
 * refreshes its token about once an hour. Vendors call from shared egress
 * addresses, so per-IP budgets leave room for many members of one Podium.
 * Registration's global budget times the unused-client expiry (24 h) is the
 * most unused registrations that can be stored at once: 1,440.
 */
export const DEFAULT_OAUTH_LIMITS: OAuthLimits = {
  register: { perIp: { limit: 20, windowMs: HOUR }, global: { limit: 60, windowMs: HOUR } },
  authorize: { perIp: { limit: 60, windowMs: MINUTE }, global: { limit: 300, windowMs: MINUTE } },
  token: { perIp: { limit: 120, windowMs: MINUTE }, global: { limit: 600, windowMs: MINUTE } },
  maxInFlight: 32,
}

/** Which budget a request to the authorization server draws on, if any. */
export function oauthBudgetFor(pathname: string): OAuthBudget | undefined {
  if (pathname === '/oauth/register' || pathname.startsWith('/oauth/register/')) return 'register'
  if (pathname === '/oauth/authorize' || pathname.startsWith('/oauth/interaction/')) {
    return 'authorize'
  }
  if (pathname === '/oauth/token' || pathname === '/oauth/revoke') return 'token'
  return undefined
}

export type Admission = { ok: true; release: () => void } | { ok: false; retryAfterSeconds: number }

export class OAuthBudgets {
  private readonly limiters: Record<
    OAuthBudget,
    { perIp: FixedWindowLimiter; global: FixedWindowLimiter }
  >
  private inFlight = 0

  constructor(
    private readonly limits: OAuthLimits = DEFAULT_OAUTH_LIMITS,
    now: () => number = Date.now,
  ) {
    const pair = (l: { perIp: RateLimit; global: RateLimit }) => ({
      perIp: new FixedWindowLimiter(l.perIp, now),
      global: new FixedWindowLimiter(l.global, now),
    })
    this.limiters = {
      register: pair(limits.register),
      authorize: pair(limits.authorize),
      token: pair(limits.token),
    }
  }

  /**
   * Admit one request: per IP first (a refused caller does not spend the
   * global budget), then globally, then the in-flight cap. An admitted request
   * must call `release` once the provider has answered.
   */
  admit(budget: OAuthBudget, ip: string | undefined): Admission {
    const limiters = this.limiters[budget]
    const perIp = limiters.perIp.take(ip ?? 'unknown')
    if (!perIp.ok) return perIp
    const global = limiters.global.take('*')
    if (!global.ok) return global
    if (this.inFlight >= this.limits.maxInFlight) return { ok: false, retryAfterSeconds: 1 }
    this.inFlight += 1
    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        this.inFlight -= 1
      },
    }
  }
}
