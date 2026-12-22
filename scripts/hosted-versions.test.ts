import { describe, expect, it } from 'vitest'
import {
  MIN_ADMITTED_DAEMON_WIRE_VERSION,
  MIN_CLIENT_WIRE_VERSION,
} from '../packages/protocol/src/version'
import { hostedVersions } from './hosted-versions'

describe('hosted wire minimums', () => {
  it('exposes both server support floors independently of the versions shipped by peers', () => {
    expect(hostedVersions).toEqual({
      minDaemonWire: MIN_ADMITTED_DAEMON_WIRE_VERSION,
      minClientWire: MIN_CLIENT_WIRE_VERSION,
    })
  })
})
