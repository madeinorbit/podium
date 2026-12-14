import { expect, it } from 'vitest'
import { compareVersions } from '../packages/protocol/src/update/version-order'
import { hostedDaemonVersion } from './prepare-hosted-daemon'

it('names the exact OSS source on an orderable development train newer than public stable', () => {
  const version = hostedDaemonVersion('0.4.0', '1797264000', 'abcdef0'.padEnd(40, '1'))
  expect(version).toBe('0.4.1-dev.1797264000+abcdef0')
  expect(compareVersions(version, '0.4.0')).toBe(1)
  expect(() => hostedDaemonVersion('0.4.0', 'bad', 'short')).toThrow()
})
