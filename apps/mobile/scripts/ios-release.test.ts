import { describe, expect, it } from 'vitest'
import { apiToken, nextBuildNumber, stampAppJson } from './ios-release'

describe('nextBuildNumber', () => {
  it('goes one above both app.json and every uploaded build', () => {
    expect(nextBuildNumber('28', [])).toBe(29)
    expect(nextBuildNumber('28', ['12', '31', '30'])).toBe(32)
    expect(nextBuildNumber('40', ['31'])).toBe(41)
  })

  it('reads the leading component of a dotted build', () => {
    expect(nextBuildNumber('1', ['28.3'])).toBe(29)
  })
})

describe('stampAppJson', () => {
  const source = JSON.stringify({
    expo: { version: '1.0.0', ios: { bundleIdentifier: 'x', buildNumber: '28' } },
  })

  it('writes the build number and an optional version', () => {
    const stamped = JSON.parse(stampAppJson(source, '33', '1.1.0'))
    expect(stamped.expo.ios.buildNumber).toBe('33')
    expect(stamped.expo.version).toBe('1.1.0')
    expect(JSON.parse(stampAppJson(source, '34')).expo.version).toBe('1.0.0')
  })

  it('refuses malformed numbers', () => {
    expect(() => stampAppJson(source, '0')).toThrow(/positive integer/)
    expect(() => stampAppJson(source, '33', '1.1')).toThrow(/X.Y.Z/)
  })
})

describe('apiToken', () => {
  it('signs a ten-minute ES256 token', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const token = await apiToken(pair.privateKey, 'KEY', 'ISSUER', 1000)
    const [header, claims, signature] = token.split('.')
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'ES256',
      kid: 'KEY',
      typ: 'JWT',
    })
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      iss: 'ISSUER',
      iat: 1000,
      exp: 1600,
      aud: 'appstoreconnect-v1',
    })
    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pair.publicKey,
      Buffer.from(signature, 'base64url'),
      new TextEncoder().encode(`${header}.${claims}`),
    )
    expect(valid).toBe(true)
  })
})
