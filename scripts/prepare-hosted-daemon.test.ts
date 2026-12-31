import { expect, it } from 'vitest'
import { compareVersions } from '../packages/protocol/src/update/version-order'
import { acceptsUpdateKeyRotation } from '../packages/runtime/src/update-key-trust'
import {
  mintUpdateSigningKey,
  signUpdateKeyRotation,
} from '../packages/runtime/src/update-signing-key'
import { hostedDaemonVersion, hostedRotationChain } from './prepare-hosted-daemon'

it('names the exact OSS source on an orderable development train newer than public stable', () => {
  const version = hostedDaemonVersion('0.4.0', '1797264000', 'abcdef0'.padEnd(40, '1'))
  expect(version).toBe('0.4.1-dev.1797264000+abcdef0')
  expect(compareVersions(version, '0.4.0')).toBe(1)
  expect(() => hostedDaemonVersion('0.4.0', 'bad', 'short')).toThrow()
})

it('is newer than the edge it was built after, the stable release to come and the last hosted build', () => {
  const version = hostedDaemonVersion('0.5.0-edge.4', '1798718000', 'abcdef0'.padEnd(40, '1'))
  expect(version).toBe('0.5.1-dev.1798718000+abcdef0')
  for (const older of ['0.5.0-edge.4', '0.5.0-edge.5', '0.5.0', '0.4.1-dev.1798715664+a2900c5'])
    expect(compareVersions(version, older)).toBe(1)
  expect(() => hostedDaemonVersion('0.5.0-rc.1', '1798718000', 'a'.repeat(40))).toThrow()
})

it('keeps the whole rotation chain, so a machine offline through several rotations follows (POD-9045)', () => {
  const keys = [0, 1, 2].map(() => mintUpdateSigningKey())
  const [k0, k1, k2] = keys as [
    ReturnType<typeof mintUpdateSigningKey>,
    ReturnType<typeof mintUpdateSigningKey>,
    ReturnType<typeof mintUpdateSigningKey>,
  ]
  const first = hostedRotationChain([], signUpdateKeyRotation(k0, k1.publicKey), k1.publicKey)
  const second = hostedRotationChain(first, signUpdateKeyRotation(k1, k2.publicKey), k2.publicKey)
  expect(second).toHaveLength(2)
  expect(acceptsUpdateKeyRotation(k0.publicKey, k2.publicKey, second)).toBe(true)
  // A build that does not rotate keeps the chain as it is.
  expect(hostedRotationChain(second, undefined, k2.publicKey)).toEqual(second)
  // A chain that does not lead to this build's key, or a broken link, stops the build.
  expect(() => hostedRotationChain(first, undefined, k2.publicKey)).toThrow(/does not end/)
  expect(() =>
    hostedRotationChain(
      [signUpdateKeyRotation(k1, k2.publicKey)],
      signUpdateKeyRotation(k0, k1.publicKey),
      k1.publicKey,
    ),
  ).toThrow(/does not continue/)
  const forged = { ...signUpdateKeyRotation(k2, k1.publicKey), from: k0.publicKey }
  expect(() => hostedRotationChain([], forged, k1.publicKey)).toThrow(/not signed/)
})
