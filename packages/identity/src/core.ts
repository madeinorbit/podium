/**
 * The core: the object the package builds from an edition configuration
 * (specification, section 2.3).
 */
import { accountOperations } from './accounts'
import { capabilitiesOf } from './capabilities'
import { oneTimeCodeOperations } from './codes'
import { createCountedLimits } from './counted-limits'
import { credentialOperations } from './credentials'
import { deviceSignInOperations } from './device-sign-ins'
import { createMembershipEngine } from './membership/engine'
import { deleteExpiredInvitations, liveMembershipsOfAccount } from './membership/statements'
import { workspaceIdentity } from './membership/workspace'
import { retireSessionCookie } from './retired-cookies'
import { CLIENT_ADDRESS_HEADER, createRuntime, type Runtime } from './runtime'
import { signInOperations } from './sign-in'
import { accountForAuthentication, deleteExpiredCodes } from './statements'
import type { IdentityConfig, IdentityCore } from './types'

/** Headers a proxy or a caller may have set; none of them reaches the library. */
const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  CLIENT_ADDRESS_HEADER,
]

/** The configured `ownTransactions`; refuses a path that no extension declares. */
function ownTransactionPaths(
  routes: NonNullable<IdentityConfig['libraryRoutes']>,
): ReadonlySet<string> {
  const declared = new Set(
    (routes.extensions ?? []).flatMap((extension) =>
      Object.values(extension.endpoints ?? {}).map((endpoint) => endpoint.path),
    ),
  )
  for (const path of routes.ownTransactions ?? []) {
    if (!declared.has(path))
      throw new Error(`identity: ownTransactions names ${path}, which no extension declares`)
  }
  return new Set(routes.ownTransactions)
}

export async function createIdentityCore(config: IdentityConfig): Promise<IdentityCore> {
  return (await buildIdentity(config)).core
}

/**
 * The core together with its runtime. Not part of the public entry: the
 * memberships module and the shared suite build on the runtime's transaction.
 */
export async function buildIdentity(
  config: IdentityConfig,
): Promise<{ core: IdentityCore; runtime: Runtime }> {
  const runtime = await createRuntime(config)
  const capabilities = capabilitiesOf(config)
  const credentials = credentialOperations(runtime)
  const deviceSignIns = deviceSignInOperations(runtime)
  const accounts = accountOperations(runtime)
  // Installs the sign-in gate of local accounts and the account hook.
  const memberships = createMembershipEngine(runtime)

  const countedLimits = config.database.countedLimits ?? createCountedLimits(config.database)
  const core: IdentityCore = {
    countedLimits,
    capabilities: () => capabilities,
    ...(config.invitationUrl ? { invitationUrl: config.invitationUrl } : {}),
    accounts,
    signIn: signInOperations(runtime, credentials, countedLimits),
    deviceSignIns,
    codes: oneTimeCodeOperations(runtime, deviceSignIns),
    credentials: { resolve: credentials.resolve, renew: credentials.renew },
    workspace(id, members) {
      return workspaceIdentity(memberships, memberships.bind(id, members), core, credentials)
    },
    async membersOfAccount(accountId) {
      const rows = await liveMembershipsOfAccount(runtime.db()).run({ accountId })
      return rows.map((row) => ({ workspaceId: row.workspaceId, memberId: row.memberId }))
    },
    async sweep() {
      const now = runtime.now()
      await deleteExpiredCodes(runtime.db()).run({ now })
      await deleteExpiredInvitations(runtime.db()).run({ now })
    },
    transaction: (fn) => runtime.transaction(fn),
  }

  if (config.libraryRoutes) {
    const ownTransactions = ownTransactionPaths(config.libraryRoutes)
    core.libraryHandler = async (request, facts) => {
      const configuration = runtime.configurationFor(facts)
      if (!configuration) {
        return Response.json({ error: 'https_required' }, { status: 400 })
      }
      const origin = request.headers.get('origin')
      if (
        config.hosts.kind === 'fixed' &&
        origin !== null &&
        origin !== configuration.origin &&
        origin !== config.hosts.appOrigin
      ) {
        return new Response(null, { status: 403 })
      }
      // The library learns the client address from the facts alone.
      const headers = new Headers(request.headers)
      for (const name of FORWARDING_HEADERS) headers.delete(name)
      if (facts.clientAddress) headers.set(CLIENT_ADDRESS_HEADER, facts.clientAddress)
      const incoming = new URL(request.url)
      const path = incoming.pathname.slice(configuration.basePath.length)
      if (path === '/verify-email') {
        if (request.method !== 'POST') return new Response(null, { status: 405 })
        if (incoming.search) return new Response(null, { status: 400 })
        const origin = request.headers.get('origin')
        if (
          origin !== configuration.origin &&
          (config.hosts.kind !== 'fixed' || origin !== config.hosts.appOrigin)
        ) {
          return new Response(null, { status: 403 })
        }
        if (!headers.get('content-type')?.startsWith('application/json'))
          return new Response(null, { status: 415 })
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return new Response(null, { status: 400 })
        }
        if (
          !body ||
          typeof body !== 'object' ||
          !('token' in body) ||
          typeof body.token !== 'string' ||
          !body.token ||
          body.token.length > 8192
        ) {
          return new Response(null, { status: 400 })
        }
        const password = 'password' in body ? body.password : undefined
        if (password !== undefined && (typeof password !== 'string' || password.length > 128))
          return new Response(null, { status: 400 })
        // The POST bridge keeps tokens and invitation callbacks out of request
        // URLs while retaining the library's rate limiter and JWT verifier.
        return await runtime.verifyEmail(configuration, {
          token: body.token,
          headers,
          prove: async (accountId) => {
            const resolution = await credentials.resolve(request, facts)
            if (resolution.kind === 'device-sign-in' && resolution.accountId === accountId)
              return true
            return (
              typeof password === 'string' && (await accounts.verifyPassword(accountId, password))
            )
          },
        })
      }
      if (path.startsWith('/reset-password/') || (path === '/reset-password' && incoming.search)) {
        return new Response(null, { status: 400 })
      }
      if (path === '/link-social') {
        const resolution = await credentials.resolve(request, facts)
        if (
          resolution.kind === 'device-sign-in' &&
          !(await accounts.isEmailVerified(resolution.accountId))
        ) {
          return Response.json(
            { message: 'Verify your email before linking a sign-in provider.' },
            { status: 403 },
          )
        }
      }
      if (request.method === 'POST' && path.replace(/\/+$/, '') === '/unlink-account') {
        const { resolution, by } = await credentials.inspect(request, facts)
        if (resolution.kind !== 'device-sign-in') {
          return Response.json({ code: 'UNAUTHORIZED', message: 'Sign in again.' }, { status: 401 })
        }
        // The library checks createdAt. A hand-over or pairing creates a new
        // row without proving identity again, so use authenticatedAt instead.
        if (!(await deviceSignIns.isFresh(resolution.deviceSignIn.id, resolution.accountId))) {
          return Response.json(
            {
              code: 'SESSION_NOT_FRESH',
              message: 'Sign in again to unlink a sign-in provider.',
            },
            { status: 403 },
          )
        }
        // The library may ignore bearer spellings the resolver accepts. Never
        // let its fallback cookie choose another sign-in after the fresh check.
        if (by === 'bearer') headers.delete('cookie')
      }
      const url = `${configuration.origin}${incoming.pathname}${incoming.search}`
      const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
      const forwarded = new Request(url, {
        method: request.method,
        headers,
        ...(hasBody ? { body: await request.arrayBuffer() } : {}),
      })
      if (ownTransactions.has(path)) {
        const response = await configuration.auth.handler(forwarded)
        retireSessionCookie(config.hosts, response.headers)
        return response
      }
      const response = await runtime.transaction(async () => {
        if (path === '/reset-password' && request.method === 'POST') {
          const body: unknown = await forwarded
            .clone()
            .json()
            .catch(() => null)
          if (
            body &&
            typeof body === 'object' &&
            'token' in body &&
            typeof body.token === 'string' &&
            body.token.length <= 128
          ) {
            const verification = await configuration.context.internalAdapter.findVerificationValue(
              `reset-password:${body.token}`,
            )
            if (verification && verification.expiresAt.getTime() > runtime.now().getTime()) {
              // Reset and password issuance take the same lock before writing.
              // A sign-in that proved the old hash must finish before reset,
              // or recheck the new hash after reset; it cannot survive between.
              await accountForAuthentication(runtime.db()).run({ id: verification.value })
            }
          }
        }
        return await configuration.auth.handler(forwarded)
      })
      retireSessionCookie(config.hosts, response.headers)
      return response
    }
  }
  return { core, runtime }
}
