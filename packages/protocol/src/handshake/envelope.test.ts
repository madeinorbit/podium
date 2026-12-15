import { describe, expect, it } from 'vitest'
import { DELIVERY_CAPS, PeerHello, PeerIdentityClaims } from './envelope'

const baseHello = {
  type: 'peerHello' as const,
  v: 2,
  caps: [],
  credential: { kind: 'daemonSecret' as const, secret: 's' },
}

describe('PeerHello credential bounds', () => {
  const fields = [
    { field: 'secret', credential: { kind: 'daemonSecret' }, max: 4096 },
    { field: 'code', credential: { kind: 'pairCode' }, max: 32 },
    { field: 'token', credential: { kind: 'machineToken' }, max: 4096 },
    { field: 'machineHint', credential: { kind: 'machineToken', token: 't' }, max: 128 },
    { field: 'machineHint', credential: { kind: 'machineKey' }, max: 128 },
    { field: 'ref', credential: { kind: 'delegationRef' }, max: 4096 },
    { field: 'sessionToken', credential: { kind: 'operatorChannel' }, max: 4096 },
  ]

  describe.each(fields)('$field on $credential (max $max)', ({ field, credential, max }) => {
    const hello = (value: string) => ({
      ...baseHello,
      credential: { ...credential, [field]: value },
    })

    it('accepts a value at the limit unchanged', () => {
      const input = hello('a'.repeat(max))
      expect(PeerHello.parse(input).credential).toEqual(input.credential)
    })

    it('rejects a value one character over the limit', () => {
      expect(PeerHello.safeParse(hello('a'.repeat(max + 1))).success).toBe(false)
    })
  })

  it.each(['installationId', 'connectionId'])('bounds machine key proof %s', (field) => {
    const hello = (length: number) => ({
      ...baseHello,
      credential: {
        kind: 'machineKey',
        machineHint: 'machine-1',
        proof: {
          nonce: 'n',
          installationId: 'i',
          connectionId: 'c',
          signature: 's',
          [field]: 'a'.repeat(length),
        },
      },
    })
    expect(PeerHello.safeParse(hello(4096)).success).toBe(true)
    expect(PeerHello.safeParse(hello(4097)).success).toBe(false)
  })
})

describe('PeerHello machine claim bounds', () => {
  it.each([
    { field: 'machineId', max: 128 },
    { field: 'hostname', max: 255 },
    { field: 'name', max: 255 },
  ])('bounds claims.$field at $max characters', ({ field, max }) => {
    const hello = (length: number) => ({
      ...baseHello,
      credential: { kind: 'pairCode', code: 'code' },
      claims: { [field]: 'a'.repeat(length) },
    })
    expect(PeerHello.parse(hello(max)).claims).toEqual({ [field]: 'a'.repeat(max) })
    expect(PeerHello.safeParse(hello(max + 1)).success).toBe(false)
  })

  it.each([
    '',
    'machine/id',
    'machine id',
    'machine\nid',
    'machine\n',
    'machine:id',
    'mächine',
  ])('rejects unsafe machine ID characters in claims and credential hints: %j', (machineId) => {
    expect(PeerHello.safeParse({ ...baseHello, claims: { machineId } }).success).toBe(false)
    for (const kind of ['machineToken', 'machineKey']) {
      expect(
        PeerHello.safeParse({
          ...baseHello,
          credential: { kind, token: 't', machineHint: machineId },
        }).success,
      ).toBe(false)
    }
  })

  it('accepts UUIDs and the full safe machine ID alphabet', () => {
    for (const machineId of ['550e8400-e29b-41d4-a716-446655440000', 'AZaz09._-']) {
      expect(PeerIdentityClaims.parse({ machineId }).machineId).toBe(machineId)
    }
  })
})

describe('PeerHello build report', () => {
  it('parses a hello with no build report (an older peer)', () => {
    const parsed = PeerHello.parse(baseHello)
    expect(parsed.build).toBeUndefined()
  })

  it('lets a newer daemon reach an older acceptor that strips the additive field', () => {
    // This models the pre-build schema: PeerHello is a plain z.object, so the
    // unknown additive key is ignored instead of rejecting the hello.
    const oldPeerHello = PeerHello.omit({ build: true })
    const parsed = oldPeerHello.parse({
      ...baseHello,
      build: { appVersion: '0.4.2', installKind: 'installed' },
    })
    expect(parsed).not.toHaveProperty('build')
    expect(parsed).toMatchObject(baseHello)
  })

  it('parses a full build report', () => {
    const parsed = PeerHello.parse({
      ...baseHello,
      build: { appVersion: '0.4.2', wireSchemaDigest: 'abc123', installKind: 'installed' },
    })
    expect(parsed.build).toEqual({
      appVersion: '0.4.2',
      wireSchemaDigest: 'abc123',
      installKind: 'installed',
    })
  })

  it('accepts a development identity, which is not a semver', () => {
    const parsed = PeerHello.parse({ ...baseHello, build: { appVersion: 'dev+9f3a1c2' } })
    expect(parsed.build?.appVersion).toBe('dev+9f3a1c2')
  })

  it('keeps unknown build fields instead of rejecting them (forward compatible)', () => {
    const parsed = PeerHello.parse({
      ...baseHello,
      build: { appVersion: '0.4.2', somethingNewerPeersSend: true },
    })
    expect(parsed.build?.appVersion).toBe('0.4.2')
  })

  it('rejects an installKind outside the closed set', () => {
    expect(() => PeerHello.parse({ ...baseHello, build: { installKind: 'wat' } })).toThrow()
  })

  /**
   * POD-1361 swept every machine-id field onto `MachineIdField` and upheld THIS
   * one as the single exception: a peer's claim about which machine it is, which
   * ADR 3 D7.1 / D14.3 forbids anything from treating as a principal. The brand
   * must not turn validation of the claim's bounds into an authenticated identity.
   * The type error at that assignment is what this pins.
   */
  it('leaves the claimed machineId UNBRANDED — a claim is not an identity', () => {
    const claims = PeerIdentityClaims.parse({ machineId: 'not-a-verified-id' })
    // An ARBITRARY string is assignable to this field only while it is unbranded.
    // Branding it makes this line a type error — which is the whole signal, in the
    // direction that matters: it would equally stop
    // `redeemPairCode({ machineId: hello.claims.machineId })` from reading as a
    // verified id, and that assignment is the one this exception exists to keep
    // visible rather than to make.
    const claimed: typeof claims.machineId = 'any-string-a-peer-cares-to-send'
    expect(claimed).toBe('any-string-a-peer-cares-to-send')
    expect(claims.machineId).toBe('not-a-verified-id')
    // Verify the instrument: the schema must actually carry the field, or the
    // assignment above proves nothing about a field that is not there.
    expect(Object.keys(PeerIdentityClaims.shape)).toContain('machineId')
  })

  /**
   * ONE DELIVERY CAPABILITY, and the retired two are not listed here.
   *
   * `update.delivery.bundle` and `update.delivery.git` went with the delivery
   * kinds they named (spec §1, disposition 5). They are absent rather than
   * marked retired because caps are OPEN and additive at the wire: an old
   * daemon that still reports one is not rejected, its token simply matches
   * nothing any target offers, and that machine stays honestly behind. The
   * second assertion is what keeps that reading honest — this list is what
   * Podium OFFERS, and a stale entry would advertise a delivery no build can do.
   */
  it('names the one surviving delivery capability token', () => {
    expect(DELIVERY_CAPS).toEqual(['update.delivery.feed'])
    expect(DELIVERY_CAPS).not.toContain('update.delivery.bundle')
    expect(DELIVERY_CAPS).not.toContain('update.delivery.git')
  })
})
