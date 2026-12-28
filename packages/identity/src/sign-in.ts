/** Password sign-in and sign-out (specification, sections 2.4, 7.2 and 13.4). */

import type { CountedAttempt, CountedLimits, LimitKey } from './counted-limits'
import type { Credentials } from './credentials'
import type { Configuration, Runtime } from './runtime'
import { inGeneratedDomain, newSecret, normaliseEmail, sha256Hex } from './secrets'
import {
  accountByEmail,
  deleteEarlierSignInsOfDevice,
  firstGeneratedPasswordAccounts,
  firstPasswordAccounts,
} from './statements'
import type { ConnectionFacts, IssuedSignIn, SignInOperations, SignInRefusal } from './types'

/** The key of a sign-in that sent no email. No address's key can equal it. */
const NO_EMAIL_KEY = '\u0000no-email'

/**
 * The address the library is asked about in place of one that may not sign in.
 * It is in the reserved domain, so no operation gives it to an account, and it is
 * no generated identifier, so it never stands for a person without an address.
 */
export const STAND_IN_EMAIL = 'nobody@no-email.invalid'

/** Low source-specific limits, with a higher backstop for distributed guessing. */
export const IDENTIFIER_LIMITS = { max: 128, lockMs: 5 * 60_000, windowMs: 5 * 60_000 } as const
export const IDENTIFIER_SOURCE_LIMITS = {
  max: 8,
  lockMs: 5 * 60_000,
  windowMs: 5 * 60_000,
} as const
export const SOURCE_LIMITS = { max: 30, lockMs: 5 * 60_000, windowMs: 5 * 60_000 } as const

/**
 * The key of a source address. An IPv6 client is free to use any address in
 * its /64, so the /64 is the source; IPv4 and anything unreadable count whole.
 */
export function sourceKeyOf(address: string): string {
  const bare = address
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
  if (!bare.includes(':') || bare.includes('.')) return bare.slice(0, 64)
  const halves = bare.split('::')
  if (halves.length > 2) return bare.slice(0, 64)
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return bare.slice(0, 64)
  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail]
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return bare.slice(0, 64)
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`
}

/** All three layers are read and counted in one statement each, across all processes. */
const SIGN_IN_LIMITS = {
  'sign-in.identifier': IDENTIFIER_LIMITS,
  'sign-in.identifier-source': IDENTIFIER_SOURCE_LIMITS,
  'sign-in.source': SOURCE_LIMITS,
} as const

/** Hash the pair unambiguously, without retaining typed addresses or growing keys. */
const identifierSourceKeyOf = (identifier: string, source: string) =>
  identifierKeyOf(JSON.stringify([identifier, source]))

export function signInBudget(limits: CountedLimits) {
  const keysOf = (identifier: string, source: string | null): LimitKey[] => {
    const keys: LimitKey[] = [{ scope: 'sign-in.identifier', key: identifierKeyOf(identifier) }]
    const sourceKey = budgetedSource(source)
    if (sourceKey !== undefined) {
      keys.push(
        { scope: 'sign-in.identifier-source', key: identifierSourceKeyOf(identifier, sourceKey) },
        { scope: 'sign-in.source', key: sourceKey },
      )
    }
    return keys
  }
  return {
    lockedFor: async (identifier: string, source: string | null, now: number) =>
      await limits.lockedFor(keysOf(identifier, source), now),
    failed: async (identifier: string, source: string | null, now: number) => {
      const attempts: CountedAttempt[] = keysOf(identifier, source).map((key) => ({
        ...key,
        ...SIGN_IN_LIMITS[key.scope as keyof typeof SIGN_IN_LIMITS],
      }))
      await limits.count(attempts, now)
    },
    // One good sign-in buys no source-address guesses.
    succeeded: async (identifier: string, source: string | null) => {
      await limits.clear({ scope: 'sign-in.identifier', key: identifierKeyOf(identifier) })
      const sourceKey = budgetedSource(source)
      if (sourceKey !== undefined) {
        await limits.clear({
          scope: 'sign-in.identifier-source',
          key: identifierSourceKeyOf(identifier, sourceKey),
        })
      }
    },
  }
}

/**
 * The source key a failure is charged to, or undefined for none. A loopback
 * source is not budgeted: behind a reverse proxy on this machine with no
 * trusted hop configured, every client arrives from loopback, and locking that
 * one source would lock everybody out.
 */
function budgetedSource(source: string | null): string | undefined {
  if (source === null) return undefined
  const bare = source
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
  const loopback =
    bare.startsWith('127.') ||
    bare.startsWith('::ffff:127.') ||
    bare === '::1' ||
    bare === '0:0:0:0:0:0:0:1'
  return loopback ? undefined : sourceKeyOf(source)
}

/** A fixed-size key (128 bits of a hash), so a long typed address costs no more memory than a short one. */
function identifierKeyOf(identifier: string): string {
  return sha256Hex(identifier).slice(0, 32)
}

/** The session cookie the library set on a response, as the signed value. */
function signedValueOf(response: Response, configuration: Configuration): string | undefined {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(';')[0] ?? ''
    const equals = pair.indexOf('=')
    if (equals < 0 || pair.slice(0, equals).trim() !== configuration.cookie.name) continue
    const value = pair.slice(equals + 1).trim()
    return value.includes('%') ? decodeURIComponent(value) : value
  }
  return undefined
}

export function signInOperations(
  runtime: Runtime,
  credentials: Credentials,
  limits: CountedLimits,
): SignInOperations {
  const throttle = signInBudget(limits)

  /** Who a sign-in without an email means (section 7.2), or undefined. */
  async function identifierWithoutEmail(): Promise<string | undefined> {
    const withPassword = await firstPasswordAccounts(runtime.db()).run({})
    if (withPassword.length === 1) return withPassword[0]?.email
    const generated = await firstGeneratedPasswordAccounts(runtime.db()).run({})
    return generated.length === 1 ? generated[0]?.email : undefined
  }

  return {
    async prompt() {
      const withPassword = await firstPasswordAccounts(runtime.db()).run({})
      return withPassword.length === 1 ? 'password' : 'email-password'
    },

    async password(input, facts): Promise<IssuedSignIn | SignInRefusal> {
      const configuration = runtime.configurationFor(facts)
      // A bearer is only ever delivered over HTTPS.
      if (!configuration || (input.delivery === 'bearer' && facts.scheme !== 'https')) {
        return { refused: 'https_required' }
      }
      const typed = input.email === undefined ? undefined : normaliseEmail(input.email)
      // Older password managers saved the local member ID as the username.
      // Only an unmatched non-address can mean the sole password account;
      // a mistyped address or a server with several accounts stays refused.
      let legacyEmail: string | undefined
      if (typed !== undefined && !typed.includes('@')) {
        const [matched] = await accountByEmail(runtime.db()).run({ email: typed })
        if (!matched) {
          const accounts = await firstPasswordAccounts(runtime.db()).run({})
          if (accounts.length === 1) legacyEmail = accounts[0]?.email
        }
      }
      // All legacy usernames share the password-only budget, including failures.
      const key = legacyEmail === undefined ? (typed ?? NO_EMAIL_KEY) : NO_EMAIL_KEY
      const now = runtime.now().getTime()
      const source = facts.clientAddress
      const locked = await throttle.lockedFor(key, source, now)
      if (locked > 0) return { refused: 'throttled', retryAfterSeconds: locked }
      const refuse = async (): Promise<SignInRefusal> => {
        await throttle.failed(key, source, now)
        return { refused: 'invalid' }
      }
      /** The address to sign in with, or undefined when nobody may with what was typed. */
      const admitted = async (): Promise<string | undefined> => {
        // An address in the reserved domain is never accepted as input.
        if (typed !== undefined && inGeneratedDomain(typed)) return undefined
        const email = legacyEmail ?? typed ?? (await identifierWithoutEmail())
        if (email === undefined || !runtime.signInGate) return email
        const [account] = await accountByEmail(runtime.db()).run({ email })
        return account && (await runtime.signInGate(account.id)) ? email : undefined
      }
      const email = await admitted()

      // The library's own handler, so its limiter and its checks run. It
      // verifies the password outside any transaction.
      //
      // It is asked for every guess, also one that is refused already. Otherwise
      // its limit per source, or the time of its password check, would tell an
      // active member's address from any other (POD-6754 finding F4, POD-9246).
      // Such a guess goes in as the stand-in with a password nobody knows: the
      // library hashes that, one derivation as for a wrong password, and neither
      // the typed address nor the typed password can sign anyone in.
      const { response, created } = await runtime.callLibrary(configuration, {
        method: 'POST',
        path: '/sign-in/email',
        facts,
        body:
          email === undefined
            ? { email: STAND_IN_EMAIL, password: newSecret() }
            : { email, password: input.password },
        device: input.device,
      })
      if (response.status === 429) {
        const retry = Number(
          response.headers.get('x-retry-after') ?? response.headers.get('retry-after'),
        )
        return {
          refused: 'throttled',
          retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? retry : 10,
        }
      }
      const signed = response.ok ? signedValueOf(response, configuration) : undefined
      if (!response.ok || !created || !signed) {
        if (response.status >= 500) {
          throw new Error(`identity: the sign-in library answered ${response.status}`)
        }
        return refuse()
      }
      await throttle.succeeded(key, source)
      if (input.device.deviceId) {
        await deleteEarlierSignInsOfDevice(runtime.db()).run({
          accountId: created.accountId,
          deviceId: input.device.deviceId,
          except: created.id,
        })
      }
      const headers = new Headers()
      if (input.delivery === 'cookie') {
        for (const cookie of response.headers.getSetCookie()) headers.append('set-cookie', cookie)
      }
      return {
        deviceSignInId: created.id,
        accountId: created.accountId,
        expiresAt: created.expiresAt,
        headers,
        bearer: input.delivery === 'bearer' ? signed : null,
      }
    },

    async signOut(request: Request, facts: ConnectionFacts) {
      const headers = new Headers()
      const configuration = runtime.configurationFor(facts)
      if (!configuration) return { deviceSignInId: null, accountId: null, headers }
      const { resolution } = await credentials.inspect(request, facts)
      // The library ends the one sign-in the request carries and clears its cookie.
      const { response } = await runtime.callLibrary(configuration, {
        method: 'POST',
        path: '/sign-out',
        facts,
        caller: request.headers,
        body: {},
      })
      for (const cookie of response.headers.getSetCookie()) headers.append('set-cookie', cookie)
      return {
        deviceSignInId: resolution.kind === 'device-sign-in' ? resolution.deviceSignIn.id : null,
        accountId: resolution.kind === 'device-sign-in' ? resolution.accountId : null,
        headers,
      }
    },
  }
}
