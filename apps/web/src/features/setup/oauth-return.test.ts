import { describe, expect, it } from 'vitest'
import { oauthReturnPath } from './oauth-return'

describe('oauthReturnPath (POD-6318)', () => {
  it('returns an OAuth interaction path', () => {
    expect(oauthReturnPath('?returnTo=%2Foauth%2Finteraction%2FabC_-12')).toBe(
      '/oauth/interaction/abC_-12',
    )
  })

  it.each([
    ['no parameter', ''],
    ['another path on this server', '?returnTo=%2Fsettings'],
    ['an absolute URL', '?returnTo=https%3A%2F%2Fevil.example%2Foauth%2Finteraction%2Fx'],
    ['a protocol-relative URL', '?returnTo=%2F%2Fevil.example%2Foauth%2Finteraction%2Fx'],
    [
      'a path that escapes the interaction',
      '?returnTo=%2Foauth%2Finteraction%2Fx%2F..%2F..%2Fadmin',
    ],
    ['a query smuggled after the uid', '?returnTo=%2Foauth%2Finteraction%2Fx%3Fy%3D1'],
  ])('refuses %s', (_name, search) => {
    expect(oauthReturnPath(search)).toBeUndefined()
  })
})
