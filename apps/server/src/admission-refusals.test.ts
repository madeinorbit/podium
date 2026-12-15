import { asWorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  ADMISSION_REFUSAL_ENTRIES,
  AdmissionRefusals,
  admissionGuard,
  hostedCallerAddress,
  resolveRouterAddresses,
} from './admission-refusals'

const X = asWorkspaceId('x')
const Y = asWorkspaceId('y')

function clock(start = 1_000_000) {
  let at = start
  return { now: () => at, advance: (ms: number) => (at += ms) }
}

describe('AdmissionRefusals (POD-8093)', () => {
  it('blocks a caller after its tenth refusal inside a minute, for a minute', () => {
    const time = clock()
    const refusals = new AdmissionRefusals({ now: time.now })
    for (let i = 0; i < 9; i++) {
      refusals.record('P', asWorkspaceId(`w${i}`))
      expect(refusals.blocked('P', X)).toBe(false)
    }
    refusals.record('P', asWorkspaceId('w9'))
    expect(refusals.blocked('P', X)).toBe(true)
    expect(refusals.blocked('P', asWorkspaceId('w601'))).toBe(true)
    time.advance(59_999)
    expect(refusals.blocked('P', X)).toBe(true)
    time.advance(1)
    expect(refusals.blocked('P', X)).toBe(false)
    expect(refusals.totals()).toEqual({ recorded: 10, blocked: 3 })
  })

  it('never refuses another address for somebody else’s failures, in the same workspace too', () => {
    const time = clock()
    const refusals = new AdmissionRefusals({ now: time.now })
    for (let i = 0; i < 50; i++) refusals.record('P', X)
    expect(refusals.blocked('P', X)).toBe(true)
    expect(refusals.blocked('Q', X)).toBe(false)
    expect(refusals.blocked('Q', Y)).toBe(false)
  })

  it('counts rotating IPv6 addresses in one /64 as one caller in both maps', () => {
    const refusals = new AdmissionRefusals({ entries: 2 })
    for (let i = 1; i <= 10; i++) refusals.record(`2001:db8:1:2::${i}`, X)
    expect(refusals.blocked('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff', X)).toBe(true)
    expect(refusals.blocked('2001:db8:1:2::100', Y)).toBe(true)
    expect(refusals.blocked('2001:db8:1:3::100', X)).toBe(false)
    expect(refusals.byAddress.size).toBe(1)
    expect(refusals.byWorkspaceAndAddress.size).toBe(1)
  })

  it.each([
    ['2001:db8::1', '2001:0DB8:0:0:ffff:ffff:ffff:ffff'],
    ['::1', '0:0:0:0:ffff:ffff:ffff:ffff'],
    ['2001:db8:1:2::192.0.2.1', '2001:db8:1:2::abcd'],
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['0:0:0:0:0:ffff:c000:201', '::ffff:192.0.2.1'],
  ])('shares the caller count between %s and %s', (first, second) => {
    const refusals = new AdmissionRefusals()
    for (let i = 0; i < 10; i++) refusals.record(first, X)
    expect(refusals.blocked(second, X)).toBe(true)
    expect(refusals.blocked(second, Y)).toBe(true)
    expect(refusals.blocked('192.0.2.2', X)).toBe(false)
    expect(refusals.blocked('::ffff:192.0.2.2', X)).toBe(false)
  })

  it('counts nothing by workspace alone: many addresses failing in X lock nobody out of X', () => {
    const time = clock()
    const refusals = new AdmissionRefusals({ now: time.now })
    for (let i = 0; i < 1_000; i++) refusals.record(`10.0.${i >> 8}.${i & 255}`, X)
    expect(refusals.blocked('Q', X)).toBe(false)
  })

  it('refusals spread over more than a minute do not block', () => {
    const time = clock()
    const refusals = new AdmissionRefusals({ now: time.now })
    for (let i = 0; i < 30; i++) {
      refusals.record('P', X)
      time.advance(7_000)
    }
    expect(refusals.blocked('P', X)).toBe(false)
  })

  it('keeps at most its limit of entries in each map', () => {
    const refusals = new AdmissionRefusals({ entries: 100 })
    for (let i = 0; i < 1_000; i++) refusals.record(`a${i}`, asWorkspaceId(`w${i}`))
    expect(refusals.byAddress.size).toBe(100)
    expect(refusals.byWorkspaceAndAddress.size).toBe(100)
    expect(ADMISSION_REFUSAL_ENTRIES).toBe(10_000)
  })

  it('a refused dial is not counted as a refusal of its key', () => {
    const time = clock()
    const refusals = new AdmissionRefusals({ now: time.now })
    for (let i = 0; i < 10; i++) refusals.record('P', X)
    for (let i = 0; i < 100; i++) refusals.blocked('P', X)
    time.advance(60_000)
    expect(refusals.blocked('P', X)).toBe(false)
  })
})

describe('the caller address of a hosted process', () => {
  const request = (headers: Record<string, string>) =>
    new Request('http://server.test/client', { headers })
  const routers = resolveRouterAddresses({}, ['10.0.0.1'])

  it('is the last x-forwarded-for entry when the peer is the router: the one it wrote', () => {
    expect(
      hostedCallerAddress(
        request({ 'x-forwarded-for': '1.1.1.1, 203.0.113.9' }),
        '10.0.0.1',
        routers,
      ),
    ).toBe('203.0.113.9')
    // Bun reports an IPv4 peer of a dual-stack listener mapped into IPv6.
    expect(
      hostedCallerAddress(
        request({ 'x-forwarded-for': '203.0.113.9' }),
        '::ffff:10.0.0.1',
        routers,
      ),
    ).toBe('203.0.113.9')
  })

  it('is the socket peer for a caller that is not the router, whatever it sends', () => {
    expect(
      hostedCallerAddress(request({ 'x-forwarded-for': '203.0.113.9' }), '192.0.2.4', routers),
    ).toBe('192.0.2.4')
    expect(
      hostedCallerAddress(request({ 'x-forwarded-for': '203.0.113.9' }), '192.0.2.4', new Set()),
    ).toBe('192.0.2.4')
    expect(hostedCallerAddress(request({}), '10.0.0.1', routers)).toBe('10.0.0.1')
    expect(hostedCallerAddress(request({}), undefined, routers)).toBe('unknown')
  })

  it('reads the router addresses from the setting', () => {
    const configured = resolveRouterAddresses({
      PODIUM_ROUTER_ADDRESSES: ' 10.0.0.1, fd00::1, 198.51.100.0/24, fd00:1234::/64, ',
    })
    for (const address of ['10.0.0.1', 'fd00::1', '198.51.100.42', 'fd00:1234::42'])
      expect(configured.has(address), address).toBe(true)
    expect(configured.has('10.0.0.2')).toBe(false)
    expect(resolveRouterAddresses({}).has('127.0.0.1')).toBe(false)
    expect(resolveRouterAddresses({ PODIUM_ROUTER_ADDRESSES: ' , ' }).has('::1')).toBe(false)
    expect(
      resolveRouterAddresses({ PODIUM_ROUTER_ADDRESSES: 'malformed' }, ['10.0.0.1']).has(
        '10.0.0.1',
      ),
    ).toBe(true)
    expect(
      resolveRouterAddresses({ PODIUM_ROUTER_ADDRESSES: '10.0.0.1' }, []).has('10.0.0.1'),
    ).toBe(false)
  })

  it.each([
    [
      '10.2.3.129/25',
      ['10.2.3.128', '10.2.3.255', '::ffff:10.2.3.130'],
      ['10.2.3.127', '10.2.4.0', '2001:db8::1'],
    ],
    [
      '2001:db8:0:8::1/61',
      ['2001:db8:0:8::', '2001:db8:0:f:ffff:ffff:ffff:ffff'],
      ['2001:db8:0:7:ffff:ffff:ffff:ffff', '2001:db8:0:10::', '192.0.2.1'],
    ],
    ['0.0.0.0/0', ['0.0.0.0', '255.255.255.255'], ['2001:db8::1']],
    ['::/0', ['::', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'], []],
    ['192.0.2.9/32', ['192.0.2.9', '::ffff:c000:209'], ['192.0.2.8', '192.0.2.10']],
    ['2001:db8::9/128', ['2001:0DB8:0:0:0:0:0:9'], ['2001:db8::8', '2001:db8::a']],
    ['2001:db8::9', ['2001:0DB8:0:0:0:0:0:9'], ['2001:db8::8']],
    ['::ffff:192.0.2.9', ['192.0.2.9', '::ffff:c000:209'], ['192.0.2.10']],
    ['::ffff:192.0.2.0/120', ['192.0.2.9', '::ffff:c000:2ff'], ['192.0.3.0']],
  ] as const)('matches only addresses inside %s', (entry, inside, outside) => {
    const configured = resolveRouterAddresses({}, [entry])
    for (const address of inside) expect(configured.has(address), address).toBe(true)
    for (const address of [...outside, 'not-an-ip', '', '192.0.2.1/24'])
      expect(configured.has(address), address).toBe(false)
  })

  it.each([
    'router.example.test',
    '999.1.2.3',
    '192.0.2',
    '192.0.02.1',
    '2001:db8:::1',
    '[2001:db8::1]',
    '192.0.2.1:8080',
    'fe80::1%eth0',
    '192.0.2.0/33',
    '2001:db8::/129',
    '192.0.2.0/-1',
    '::/-1',
    '192.0.2.0/',
    '::/',
    '/24',
    '192.0.2.0/24/8',
    '::/64/1',
    '192.0.2.0/24x',
    '192.0.2.0/1.5',
    '::/1e2',
    '::/+64',
    '192.0.2.0/255.255.255.0',
    '192.0.2.0 /24',
    '::/ 64',
  ])('refuses malformed router entry %s at configuration resolution', (entry) => {
    for (const resolve of [
      () => resolveRouterAddresses({ PODIUM_ROUTER_ADDRESSES: `10.0.0.1,${entry}` }),
      () => resolveRouterAddresses({}, ['10.0.0.1', entry]),
    ]) {
      expect(resolve).toThrow('PODIUM_ROUTER_ADDRESSES must contain IP addresses or CIDR prefixes')
      expect(resolve).toThrow(JSON.stringify(entry))
    }
  })

  it('uses the forwarded caller only for a peer inside an IPv6 router prefix', () => {
    const configured = resolveRouterAddresses({}, ['fd00:1234:5678::/48'])
    const forwarded = request({ 'x-forwarded-for': '192.0.2.1, 203.0.113.9' })
    expect(hostedCallerAddress(forwarded, 'fd00:1234:5678:abcd::1', configured)).toBe('203.0.113.9')
    expect(hostedCallerAddress(forwarded, 'fd00:1234:5679::1', configured)).toBe(
      'fd00:1234:5679::1',
    )
    expect(hostedCallerAddress(request({}), 'fd00:1234:5678::1', configured)).toBe(
      'fd00:1234:5678::1',
    )
  })

  it('the guard keys a request by it', () => {
    const refusals = new AdmissionRefusals()
    const guard = admissionGuard(refusals, () => '10.0.0.1', { routers })
    const fromP = request({ 'x-forwarded-for': '198.51.100.7' })
    expect(guard.addressOf(fromP)).toBe('198.51.100.7')
    const direct = admissionGuard(refusals, () => '192.0.2.1', { routers })
    expect(direct.addressOf(fromP)).toBe('192.0.2.1')
    for (let i = 0; i < 10; i++) guard.record(fromP, X)
    expect(guard.blocked(fromP, Y)).toBe(true)
    expect(guard.blocked(request({ 'x-forwarded-for': '198.51.100.8' }), X)).toBe(false)
  })

  it('groups the router-forwarded IPv6 caller by /64, while ignoring a direct caller’s header', () => {
    const refusals = new AdmissionRefusals()
    const guard = admissionGuard(refusals, () => '10.0.0.1', { routers })
    for (let i = 1; i <= 10; i++)
      guard.record(request({ 'x-forwarded-for': `2001:db8:1:2::${i}` }), X)
    expect(guard.blocked(request({ 'x-forwarded-for': '2001:db8:1:2::100' }), Y)).toBe(true)
    expect(guard.blocked(request({ 'x-forwarded-for': '2001:db8:1:3::100' }), X)).toBe(false)
    const direct = admissionGuard(refusals, () => '192.0.2.1', { routers })
    expect(direct.blocked(request({ 'x-forwarded-for': '2001:db8:1:2::100' }), X)).toBe(false)
  })

  it('the guard neither counts nor refuses a workspace it exempts', () => {
    const refusals = new AdmissionRefusals()
    const guard = admissionGuard(refusals, () => '10.0.0.1', { routers, exempt: (id) => id === X })
    const fromP = request({ 'x-forwarded-for': '198.51.100.7' })
    for (let i = 0; i < 12; i++) guard.record(fromP, X)
    expect(refusals.totals().recorded).toBe(0)
    expect(guard.blocked(fromP, Y)).toBe(false)
  })
})
