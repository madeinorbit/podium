import {
  CLIENT_WIRE_VERSION,
  encodePairingEnvelope,
  MIN_CLIENT_WIRE_VERSION,
  type MobilePairingEnvelope,
} from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

const cryptoMock = vi.hoisted(() => ({
  digest: vi.fn(),
  getRandomBytes: vi.fn(),
}))
const runtimePlatform = vi.hoisted(() => ({ OS: 'ios' }))

vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digest: cryptoMock.digest,
  getRandomBytes: cryptoMock.getRandomBytes,
}))
vi.mock('react-native', () => ({ Platform: runtimePlatform }))

import {
  claimMobilePairing,
  normalizeManualServer,
  PairingLinkError,
  parsePairingLink,
  preflightServer,
} from './pairing'

const pairEnvelope: MobilePairingEnvelope = {
  v: 2,
  kind: 'mobile-client',
  mode: 'pair',
  serverUrl: 'https://podium.example',
  pairCode: '0123456789abcdef0123456789abcdef',
  expiresAt: '2099-01-01T00:00:00.000Z',
  instanceId: 'instance-a',
}

const link = (origin: string, envelope: MobilePairingEnvelope = pairEnvelope) =>
  `${origin}/mobile#pair=${encodePairingEnvelope(envelope)}`

/** Encode an attacker-controlled envelope without the trusted producer schema. */
const uncheckedLink = (origin: string, envelope: Record<string, unknown>) =>
  `${origin}/mobile#pair=${btoa(JSON.stringify(envelope))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')}`

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  cryptoMock.digest.mockReset()
  cryptoMock.getRandomBytes.mockReset()
  runtimePlatform.OS = 'ios'
})

describe('mobile pairing links', () => {
  it('consumes only a strict origin-bound HTTPS fragment envelope', () => {
    expect(parsePairingLink(link('https://podium.example')).envelope).toEqual(pairEnvelope)
  })

  it('rejects an outer origin that differs from the envelope', () => {
    expect(() => parsePairingLink(link('https://evil.example'))).toThrow(PairingLinkError)
  })

  it('accepts the custom scheme only as a bridge around the same HTTPS URL', () => {
    const parsed = parsePairingLink(
      `podium://pair?url=${encodeURIComponent(link('https://podium.example'))}`,
    )
    expect(parsed.source).toBe('custom-scheme')
    expect(parsed.envelope).toEqual(pairEnvelope)
    expect(
      parsePairingLink(`podium://pair/${encodePairingEnvelope(pairEnvelope)}`).envelope,
    ).toEqual(pairEnvelope)
  })

  it('accepts the empty-authority spelling iOS link delivery produces', () => {
    // POD-2364: iOS can hand podium://pair?url=… over as podium:///pair?url=…;
    // the client parser rejected that before the protocol parser ever saw it.
    const nested = encodeURIComponent(link('https://podium.example'))
    expect(parsePairingLink(`podium:///pair?url=${nested}`).envelope).toEqual(pairEnvelope)
    expect(
      parsePairingLink(`podium:///pair/${encodePairingEnvelope(pairEnvelope)}`).envelope,
    ).toEqual(pairEnvelope)
    expect(() => parsePairingLink(`podium:///other?url=${nested}`)).toThrow(PairingLinkError)
  })

  it('rejects protected HTTP, pathful manual URLs, userinfo and expired grants', () => {
    expect(() =>
      parsePairingLink(
        uncheckedLink('http://podium.example', {
          ...pairEnvelope,
          serverUrl: 'http://podium.example',
        }),
      ),
    ).toThrow(PairingLinkError)
    expect(() => normalizeManualServer('https://user:pass@podium.example')).toThrow('origin only')
    expect(() => normalizeManualServer('https://podium.example/not-an-origin')).toThrow(
      'origin only',
    )
    expect(() =>
      parsePairingLink(
        link('https://podium.example', { ...pairEnvelope, expiresAt: '2020-01-01T00:00:00Z' }),
      ),
    ).toThrow('expired')
  })
})

// Compatible server fixtures track the same constants as the real /version route.
// Literal versions below are intentional incompatibility cases.
describe('server preflight', () => {
  it('fails closed on native LAN HTTP after credential-free guidance discovery', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(preflightServer('http://192.168.1.8:18787')).resolves.toMatchObject({
      ok: false,
      kind: 'cleartext-blocked',
      transport: 'insecure-lan',
      title: 'Connect with HTTPS',
    })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://192.168.1.8:18787/auth/status')
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit' })
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined()
  })

  it('lets a DEV build preflight an open LAN server natively (the sim rig path)', async () => {
    // Release keeps failing closed (the test above pins that: __DEV__ is unset
    // there). A debug build is the one place cleartext LAN is useful — Metro,
    // simulator, a localhost server — and ATS already allows local networking,
    // so the JS gate deferring to the real preflight costs release nothing.
    vi.stubGlobal('__DEV__', true)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            wireVersion: CLIENT_WIRE_VERSION,
            minSupportedVersion: MIN_CLIENT_WIRE_VERSION,
            instanceId: 'lan',
            appVersion: 'dev',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ needsAuth: false, authed: true, userId: 'user:admin' }), {
          status: 200,
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    await expect(preflightServer('http://localhost:18790')).resolves.toMatchObject({
      ok: true,
      mode: 'open',
      transport: 'insecure-lan',
    })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'http://localhost:18790/version',
      'http://localhost:18790/auth/status',
    ])
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.credentials).toBe('omit')
      expect(new Headers(init.headers).has('Authorization')).toBe(false)
    }
  })

  it('keeps a DEV build failing closed on a protected LAN server', async () => {
    vi.stubGlobal('__DEV__', true)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            wireVersion: CLIENT_WIRE_VERSION,
            minSupportedVersion: MIN_CLIENT_WIRE_VERSION,
            instanceId: 'lan',
            appVersion: 'dev',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ needsAuth: true, authed: false, userId: null }), {
          status: 200,
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    await expect(preflightServer('http://localhost:18790')).resolves.toMatchObject({
      ok: false,
      kind: 'cleartext-blocked',
      title: 'Connect with HTTPS',
      transport: 'insecure-lan',
    })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'http://localhost:18790/version',
      'http://localhost:18790/auth/status',
    ])
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.credentials).toBe('omit')
      expect(new Headers(init.headers).has('Authorization')).toBe(false)
    }
  })

  it('rejects a pre-HTTP-sync wire-2 LAN server despite a successful public auth probe', async () => {
    vi.stubGlobal('__DEV__', true)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ wireVersion: 2, minSupportedVersion: 1, instanceId: 'old' })),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ needsAuth: false, authed: true, userId: 'user:admin' })),
      )
    vi.stubGlobal('fetch', fetchMock)
    await expect(preflightServer('http://localhost:18790')).resolves.toMatchObject({
      ok: false,
      kind: 'version-mismatch',
      title: 'Update the server',
      transport: 'insecure-lan',
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://localhost:18790/version')
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.credentials).toBe('omit')
      expect(new Headers(init.headers).has('Authorization')).toBe(false)
    }
  })

  it('allows an open HTTP origin only when web-mobile is already in the browser policy', async () => {
    runtimePlatform.OS = 'web'
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            wireVersion: CLIENT_WIRE_VERSION,
            minSupportedVersion: MIN_CLIENT_WIRE_VERSION,
            instanceId: 'lan',
            appVersion: 'dev',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ needsAuth: false, authed: true, userId: 'user:admin' }), {
          status: 200,
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    await expect(preflightServer('http://192.168.1.8:18787')).resolves.toMatchObject({
      ok: true,
      mode: 'open',
      transport: 'insecure-lan',
    })
    expect(
      (fetchMock.mock.calls as unknown as Array<Parameters<typeof fetch>>).map(
        (call: Parameters<typeof fetch>) => (call[1] as RequestInit).credentials,
      ),
    ).toEqual(['omit', 'omit'])
    expect(fetchMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ cache: 'no-store', credentials: 'omit' }),
    )
  })

  it('blocks LAN, Tailscale 100.x HTTP, and public HTTP natively', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('OS blocked HTTP discovery')
      }),
    )
    await expect(preflightServer('http://10.0.0.8')).resolves.toMatchObject({
      ok: false,
      kind: 'cleartext-blocked',
    })
    await expect(preflightServer('http://100.100.10.20')).resolves.toMatchObject({
      ok: false,
      kind: 'cleartext-blocked',
      transport: 'tailscale-http',
    })
    await expect(preflightServer('http://podium.example')).resolves.toMatchObject({
      ok: false,
      kind: 'cleartext-blocked',
      transport: 'insecure-http',
    })
  })

  it('names version skew instead of falling through to reachability', async () => {
    const future = CLIENT_WIRE_VERSION + 1
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({
              wireVersion: future,
              minSupportedVersion: future,
              instanceId: 'future',
            }),
            { status: 200 },
          ),
        ),
    )
    await expect(preflightServer('https://podium.example')).resolves.toMatchObject({
      ok: false,
      kind: 'version-mismatch',
      title: 'Update this app',
    })

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ wireVersion: 1, minSupportedVersion: 1, instanceId: 'old' }),
            { status: 200 },
          ),
        ),
    )
    await expect(preflightServer('https://old.example')).resolves.toMatchObject({
      ok: false,
      kind: 'version-mismatch',
      title: 'Update the server',
    })
  })

  it('rejects a malformed successful auth-status response instead of assuming open mode', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            wireVersion: CLIENT_WIRE_VERSION,
            minSupportedVersion: MIN_CLIENT_WIRE_VERSION,
            instanceId: 'podium',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(preflightServer('https://podium.example')).resolves.toMatchObject({
      ok: false,
      kind: 'not-podium',
    })
    expect(
      (fetchMock.mock.calls as unknown as Array<Parameters<typeof fetch>>).map(
        (call: Parameters<typeof fetch>) => (call[1] as RequestInit).credentials,
      ),
    ).toEqual(['omit', 'omit'])
    expect(fetchMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ cache: 'no-store', credentials: 'omit' }),
    )
  })
})

describe('claim hashing interop', () => {
  it('uses the finalized raw-byte vector and sends a schema-valid lowercase digest', async () => {
    const raw = Uint8Array.from({ length: 32 }, (_, index) => index)
    const digestHex = '630dcd2966c4336691125448bbb25b4ff412a49c732db2c8ab c1b8581bd710dd'.replace(
      ' ',
      '',
    )
    const digest = Uint8Array.from(digestHex.match(/../g) ?? [], (pair) =>
      Number.parseInt(pair, 16),
    )
    cryptoMock.getRandomBytes.mockReturnValue(raw)
    cryptoMock.digest.mockResolvedValue(digest.buffer)
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          claimId: 'claim-1',
          phrase: ['amber', 'quiet', 'river'],
          expiresAt: '2099-01-01T00:00:00.000Z',
        }),
        { status: 200 },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const claim = await claimMobilePairing(
      pairEnvelope as Extract<MobilePairingEnvelope, { mode: 'pair' }>,
      'device-1',
      'Phone',
      'ios',
    )

    expect(cryptoMock.digest).toHaveBeenCalledWith('SHA-256', raw)
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit
    const body = JSON.parse(String(request.body)) as Record<string, unknown>
    expect(body).toMatchObject({
      claimHash: digestHex,
      deviceId: 'device-1',
      platform: 'ios',
    })
    expect(body.claimSecret).toBeUndefined()
    expect(body.delivery).toBeUndefined()
    expect(request.credentials).toBe('omit')
    expect(claim.claimSecret).toBe('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8')
  })
})
describe('workspace preflight routing', () => {
  it('sends the selected workspace to version and auth status before admission', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            wireVersion: CLIENT_WIRE_VERSION,
            minSupportedVersion: MIN_CLIENT_WIRE_VERSION,
            instanceId: 'cloud',
            workspaceId: 'ws_blue',
            appVersion: 'dev',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ needsAuth: false, authed: true, userId: 'user:admin' }), {
          status: 200,
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    await expect(preflightServer('https://cloud.example', 'ws_blue')).resolves.toMatchObject({
      ok: true,
      workspaceId: 'ws_blue',
    })
    const first = new Headers(fetchMock.mock.calls[0]?.[1]?.headers as HeadersInit)
    const second = new Headers(fetchMock.mock.calls[1]?.[1]?.headers as HeadersInit)
    expect(first.get('Podium-Workspace-Id')).toBe('ws_blue')
    expect(second.get('Podium-Workspace-Id')).toBe('ws_blue')
  })
})

describe('pairing claims', () => {
  it('claims a pairing code once however often the link is processed', async () => {
    const { claimMobilePairing, forgetMobilePairingClaim } = await import('./pairing')
    let claims = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        claims += 1
        return new Response(
          JSON.stringify({ claimToken: `claim-${claims}`, phrase: ['a', 'b', 'c'] }),
        )
      }),
    )
    const envelope = { ...pairEnvelope, pairCode: 'fedcba9876543210fedcba9876543210' }
    const first = claimMobilePairing(envelope, 'device', 'My phone', 'ios')
    const second = claimMobilePairing(envelope, 'device', 'My phone', 'ios')
    expect(second).toBe(first)
    await first.catch(() => {})
    expect(claims).toBe(1)
    forgetMobilePairingClaim(envelope.pairCode)
    await claimMobilePairing(envelope, 'device', 'My phone', 'ios').catch(() => {})
    expect(claims).toBe(2)
  })
})
