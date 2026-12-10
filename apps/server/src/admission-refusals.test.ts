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
    expect([
      ...resolveRouterAddresses({ PODIUM_ROUTER_ADDRESSES: ' 10.0.0.1, fd00::1 ,' }),
    ]).toEqual(['10.0.0.1', 'fd00::1'])
    expect(resolveRouterAddresses({}).size).toBe(0)
  })

  it('the guard keys a request by it', () => {
    const refusals = new AdmissionRefusals()
    const guard = admissionGuard(refusals, () => '10.0.0.1', { routers })
    const fromP = request({ 'x-forwarded-for': '198.51.100.7' })
    for (let i = 0; i < 10; i++) guard.record(fromP, X)
    expect(guard.blocked(fromP, Y)).toBe(true)
    expect(guard.blocked(request({ 'x-forwarded-for': '198.51.100.8' }), X)).toBe(false)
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
