import { describe, expect, it } from 'vitest'
import { sourceKeyOf } from './sign-in'

describe('sign-in source keys', () => {
  it('reads an IPv6 address as its /64', () => {
    expect(sourceKeyOf('2001:db8::1')).toBe(sourceKeyOf('2001:0db8:0000:0000:ffff::2'))
    expect(sourceKeyOf('[2001:DB8::1]')).toBe('2001:db8:0:0::/64')
    expect(sourceKeyOf('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
    expect(sourceKeyOf('198.51.100.7')).toBe('198.51.100.7')
    expect(sourceKeyOf('::ffff:198.51.100.7')).toBe('::ffff:198.51.100.7')
    expect(sourceKeyOf('not:an:address::x')).toBe('not:an:address::x')
  })
})
