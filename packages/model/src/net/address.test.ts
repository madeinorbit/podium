import { describe, expect, it } from 'vitest'
import { addressLimitKey } from './address'

describe('addressLimitKey', () => {
  it.each([
    ['198.51.100.7', '198.51.100.7'],
    [' 198.51.100.7 ', '198.51.100.7'],
    // An IPv4 caller of a dual-stack listener, in both spellings.
    ['::ffff:198.51.100.7', '198.51.100.7'],
    ['::FFFF:c633:6407', '198.51.100.7'],
    ['0:0:0:0:0:ffff:c633:6407', '198.51.100.7'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['2001:0db8:0000:0000:ffff::2', '2001:db8:0:0::/64'],
    ['[2001:DB8::1]', '2001:db8:0:0::/64'],
    ['2001:db8:1:2::192.0.2.1', '2001:db8:1:2::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
  ])('counts %j as %j', (address, key) => {
    expect(addressLimitKey(address)).toBe(key)
  })

  it('gives neighbouring networks and neighbouring IPv4 addresses their own keys', () => {
    expect(addressLimitKey('2001:db8:1:2::1')).not.toBe(addressLimitKey('2001:db8:1:3::1'))
    expect(addressLimitKey('198.51.100.7')).not.toBe(addressLimitKey('198.51.100.8'))
    expect(addressLimitKey('::ffff:198.51.100.7')).not.toBe(addressLimitKey('::ffff:198.51.100.8'))
  })

  it('gives every caller without an address one key', () => {
    for (const address of [null, undefined, '', '  '])
      expect(addressLimitKey(address)).toBe('unknown')
  })

  it('counts text that is no address as itself, at a bounded length', () => {
    expect(addressLimitKey('not:an:address::x')).toBe('not:an:address::x')
    expect(addressLimitKey('x'.repeat(500))).toHaveLength(64)
  })
})
