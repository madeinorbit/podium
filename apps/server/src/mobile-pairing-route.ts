import { createHash } from 'node:crypto'
import type { WorkspaceIdentity } from '@podium/identity'
import { addressLimitKey } from '@podium/model'
import {
  encodePairingEnvelope,
  MobilePairClaimRequest,
  MobilePairCompleteRequest,
  type MobilePairEnvelope,
  MobilePairingIdRequest,
  mobilePairingPhraseFromDigest,
  mobilePairingUrl,
  normalizeHttpOrigin,
} from '@podium/protocol'
import type { Context, Hono } from 'hono'
import { isAllowedHttpOrigin } from './http-cors'
import { type MemberOfRequest, refusalAnswer } from './identity/member-of-request'
import type { ServerMode } from './server-mode'

const PAIRING_UNAVAILABLE = { error: 'pairing unavailable' } as const

/** Pairing failures are independent of sign-in failures and are shared by every API process. */
function pairingFailureBudget(opts: MobilePairingRouteOptions) {
  const limits = opts.identity.core.countedLimits
  const max = opts.throttle?.maxFailures ?? 12
  const lockMs = opts.throttle?.lockoutMs ?? 60_000
  const windowMs = opts.throttle?.retentionMs ?? Math.max(lockMs, 60_000)
  const keyOf = (source: string) => ({
    scope: 'pairing.failure',
    key: JSON.stringify([opts.identity.workspaceId, source]),
  })
  /**
   * On a self-hosted server an address that is not known is a nearby proxy's, no hop of which
   * is trusted: it would be every client's, so it has no budget (the codes carry 256 bits). A
   * hosted server knows its callers' addresses; those without one share a budget.
   */
  const sourceOf = (address: string | null): string | null =>
    address === null && opts.mode !== 'hosted' ? null : addressLimitKey(address)
  return {
    sourceOf,
    async retryAfter(source: string | null, now: number): Promise<number | undefined> {
      if (source === null) return undefined
      return (await limits.lockedFor([keyOf(source)], now)) || undefined
    },
    async fail(source: string | null, now: number): Promise<void> {
      if (source !== null)
        await limits.count([{ ...keyOf(source), max, lockMs, windowMs, sliding: true }], now)
    },
    async clear(source: string | null): Promise<void> {
      if (source !== null) await limits.clear(keyOf(source))
    },
  }
}

function transportReadiness(serverUrl: string) {
  const hostname = new URL(serverUrl).hostname
  if (serverUrl.startsWith('https://') && hostname.endsWith('.ts.net')) {
    return {
      grade: 'tailscale' as const,
      title: 'Private and ready',
      guidance: 'Keep Tailscale connected on this phone.',
    }
  }
  if (serverUrl.startsWith('https://')) {
    return {
      grade: 'https' as const,
      title: 'HTTPS configured',
      guidance: 'The phone will verify the certificate and server name.',
    }
  }
  return {
    grade: 'insecure' as const,
    title: 'Needs secure access',
    guidance: 'Configure Tailscale Serve or a trusted HTTPS reverse proxy before signing in.',
  }
}

export interface MobilePairingRouteOptions {
  identity: WorkspaceIdentity
  memberOfRequest: MemberOfRequest
  memberOfAccount: (accountId: string) => Promise<{ id: string } | undefined>
  allowedOrigins?: ReadonlySet<string>
  mode?: ServerMode
  serverIdentity: () => {
    publicUrl?: string
    instanceId: string
    /** Immutable hosted workspace registry identity, absent for self-hosted installs. */
    workspaceId?: string
    /** The installation's durable identity (PDM-51): what a client stores to find
     *  this server again through Podium Connect and to verify it is the same one. */
    installationId?: string
    installationPublicKey?: string
  }
  now?: () => number
  throttle?: {
    maxFailures?: number
    lockoutMs?: number
    retentionMs?: number
  }
}

/** Existing phone builds display these same three words for these same bytes. */
function pairingPhrase(claimId: string, challenge: string): [string, string, string] {
  const digest = createHash('sha256')
    .update(`podium-mobile-phrase\0${claimId}\0${challenge}`)
    .digest()
  return mobilePairingPhraseFromDigest(digest)
}

const deliveryOf = (c: Context) => (c.req.header('origin') === undefined ? 'bearer' : 'cookie')

/** Both or neither: a key without its id, or the reverse, is not an identity. */
function installationFields(identity: {
  installationId?: string
  installationPublicKey?: string
}): { installationId: string; installationPublicKey: string } | Record<never, never> {
  return identity.installationId && identity.installationPublicKey
    ? {
        installationId: identity.installationId,
        installationPublicKey: identity.installationPublicKey,
      }
    : {}
}

export function registerMobilePairingRoutes(
  app: Hono,
  deps: (request: Request) => MobilePairingRouteOptions,
): void {
  const factsOf = (c: Context) => deps(c.req.raw).memberOfRequest.factsOf(c.req.raw)
  const secure = (c: Context) => factsOf(c).scheme === 'https'
  const controlTransportAllowed = (c: Context) => secure(c) || factsOf(c).sameMachine
  const signedInDevice = async (c: Context) => {
    const { memberOfRequest } = deps(c.req.raw)
    const caller = await memberOfRequest(c.req.raw)
    if (caller.kind !== 'member') {
      const refusal = refusalAnswer(caller)
      return c.json(refusal.body, refusal.status)
    }
    if (!caller.deviceSignIn) return c.json({ error: 'authentication required' }, 401)
    return { accountId: caller.accountId, signInId: caller.deviceSignIn.id }
  }

  app.use('/auth/mobile-pair/*', async (c, next) => {
    const opts = deps(c.req.raw)
    c.header('cache-control', 'no-store')
    const origin = c.req.header('origin')
    if (
      origin !== undefined &&
      !isAllowedHttpOrigin(origin, new URL(c.req.url).host, opts.allowedOrigins, opts.mode)
    ) {
      return c.json({ error: 'Origin refused' }, 403)
    }
    await next()
  })

  app.post('/auth/mobile-pair/start', async (c) => {
    const opts = deps(c.req.raw)
    const { identity } = opts
    const codes = identity.core.codes.forWorkspace(identity.workspaceId)
    const server = opts.serverIdentity()
    if (!server.publicUrl) return c.json({ error: 'public URL is not configured' }, 409)
    let serverUrl: string
    try {
      serverUrl = normalizeHttpOrigin(server.publicUrl)
    } catch {
      return c.json({ error: 'public URL is invalid' }, 409)
    }

    if (!(await identity.signInRequired())) {
      return c.json({
        mode: 'open' as const,
        canonicalOrigin: serverUrl,
        mobileUrl: `${serverUrl}/mobile`,
        ...(server.workspaceId ? { workspaceId: server.workspaceId } : {}),
        transport: transportReadiness(serverUrl),
        instanceId: server.instanceId,
        ...installationFields(server),
      })
    }

    if (!controlTransportAllowed(c) || !serverUrl.startsWith('https://')) {
      return c.json({ error: 'secure HTTPS is required for mobile pairing' }, 400)
    }
    const caller = await signedInDevice(c)
    if (caller instanceof Response) return caller
    const grant = await codes.issue({
      purpose: 'pair-device',
      accountId: caller.accountId,
      createdBy: caller.signInId,
    })
    const payload: MobilePairEnvelope = {
      v: 2,
      kind: 'mobile-client',
      mode: 'pair',
      serverUrl,
      pairCode: grant.code,
      ...(server.workspaceId ? { workspaceId: server.workspaceId } : {}),
      expiresAt: grant.expiresAt.toISOString(),
      instanceId: server.instanceId,
      ...installationFields(server),
    }
    const envelope = encodePairingEnvelope(payload)
    return c.json({
      mode: 'pair' as const,
      pairingId: grant.id,
      envelope,
      pairingUrl: mobilePairingUrl(payload),
      canonicalOrigin: serverUrl,
      ...(server.workspaceId ? { workspaceId: server.workspaceId } : {}),
      transport: transportReadiness(serverUrl),
      expiresAt: grant.expiresAt.toISOString(),
      instanceId: server.instanceId,
    })
  })

  app.post('/auth/mobile-pair/claim', async (c) => {
    const opts = deps(c.req.raw)
    const codes = opts.identity.core.codes.forWorkspace(opts.identity.workspaceId)
    const pairingFailures = pairingFailureBudget(opts)
    if (!secure(c)) return c.json({ error: 'secure HTTPS is required' }, 400)
    const at = opts.now?.() ?? Date.now()
    const key = pairingFailures.sourceOf(factsOf(c).clientAddress)
    const retryAfter = await pairingFailures.retryAfter(key, at)
    if (retryAfter !== undefined) {
      return c.json({ error: 'too many attempts' }, 429, {
        'retry-after': String(retryAfter),
      })
    }
    const parsed = MobilePairClaimRequest.safeParse(await c.req.json().catch(() => undefined))
    const claimed = parsed.success
      ? await codes.claim({
          code: parsed.data.pairCode,
          challenge: parsed.data.claimHash,
          device: {
            kind: parsed.data.client === 'cli' ? 'cli' : 'phone',
            deviceId: parsed.data.deviceId,
            name: parsed.data.deviceName,
            platform: parsed.data.platform,
          },
          delivery: deliveryOf(c),
          phrase: pairingPhrase,
        })
      : undefined
    if (!claimed) {
      await pairingFailures.fail(key, at)
      return c.json(PAIRING_UNAVAILABLE, 400)
    }
    await pairingFailures.clear(key)
    return c.json({ ...claimed, expiresAt: claimed.expiresAt.toISOString() })
  })

  app.post('/auth/mobile-pair/status', async (c) => {
    const { identity } = deps(c.req.raw)
    const codes = identity.core.codes.forWorkspace(identity.workspaceId)
    if (!controlTransportAllowed(c)) return c.json({ error: 'secure HTTPS is required' }, 400)
    const caller = await signedInDevice(c)
    if (caller instanceof Response) return caller
    const parsed = MobilePairingIdRequest.safeParse(await c.req.json().catch(() => undefined))
    if (!parsed.success) return c.json(PAIRING_UNAVAILABLE, 400)
    const status = await codes.status(parsed.data.pairingId, caller.accountId)
    if (status.state === 'claimed' || status.state === 'approved') {
      return c.json({
        state: status.state,
        expiresAt: status.expiresAt.toISOString(),
        deviceId: status.device.deviceId,
        deviceName: status.device.name,
        platform: status.device.platform,
        delivery: status.delivery === 'bearer' ? 'native' : 'browser',
        phrase: status.phrase,
        client: status.device.kind === 'cli' ? 'cli' : 'phone',
      })
    }
    return c.json(status)
  })

  const decision = (value: 'approved' | 'denied') => async (c: Context) => {
    const { identity } = deps(c.req.raw)
    const codes = identity.core.codes.forWorkspace(identity.workspaceId)
    if (!controlTransportAllowed(c)) return c.json({ error: 'secure HTTPS is required' }, 400)
    const caller = await signedInDevice(c)
    if (caller instanceof Response) return caller
    const parsed = MobilePairingIdRequest.safeParse(await c.req.json().catch(() => undefined))
    if (!parsed.success || !(await codes.decide(parsed.data.pairingId, caller, value))) {
      return c.json(PAIRING_UNAVAILABLE, 400)
    }
    return c.json({ ok: true })
  }
  app.post('/auth/mobile-pair/approve', decision('approved'))
  app.post('/auth/mobile-pair/deny', decision('denied'))

  app.post('/auth/mobile-pair/complete', async (c) => {
    const opts = deps(c.req.raw)
    const { deviceSignIns } = opts.identity.core
    const codes = opts.identity.core.codes.forWorkspace(opts.identity.workspaceId)
    const pairingFailures = pairingFailureBudget(opts)
    if (!secure(c)) return c.json({ error: 'secure HTTPS is required' }, 400)
    const at = opts.now?.() ?? Date.now()
    const key = pairingFailures.sourceOf(factsOf(c).clientAddress)
    const retryAfter = await pairingFailures.retryAfter(key, at)
    if (retryAfter !== undefined) {
      return c.json({ error: 'too many attempts' }, 429, {
        'retry-after': String(retryAfter),
      })
    }
    const parsed = MobilePairCompleteRequest.safeParse(await c.req.json().catch(() => undefined))
    if (!parsed.success) {
      await pairingFailures.fail(key, at)
      return c.json(PAIRING_UNAVAILABLE, 400)
    }
    const completed = await codes.redeem(
      {
        claimId: parsed.data.claimId,
        // The phone hashes the original bytes, not the base64url text it sends.
        verifier: Buffer.from(parsed.data.claimSecret, 'base64url'),
        onWrongVerifier: () => pairingFailures.fail(key, at),
      },
      // The kind the claim recorded (phone or cli) wins over this one.
      { kind: 'phone' },
      deliveryOf(c),
      factsOf(c),
    )
    if (completed === 'pending') return c.json({ status: 'pending' as const }, 202)
    if (!completed) return c.json(PAIRING_UNAVAILABLE, 400)
    const member = await opts.memberOfAccount(completed.accountId)
    if (!member) {
      await deviceSignIns.revoke(completed.deviceSignInId)
      return c.json(PAIRING_UNAVAILABLE, 400)
    }
    await pairingFailures.clear(key)
    const result = {
      status: 'complete' as const,
      userId: member.id,
      expiresAt: completed.expiresAt.toISOString(),
    }
    if (completed.bearer) {
      return c.json({ ...result, delivery: 'native' as const, token: completed.bearer })
    }
    for (const cookie of completed.headers.getSetCookie()) {
      c.header('set-cookie', cookie, { append: true })
    }
    return c.json({ ...result, delivery: 'browser' as const })
  })
}
