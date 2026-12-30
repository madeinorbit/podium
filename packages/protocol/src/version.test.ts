import { describe, expect, it } from 'vitest'
import {
  CLIENT_WIRE_VERSION,
  DAEMON_WIRE_VERSION,
  daemonRolloutRefusal,
  isProtocolCompatible,
  MIN_ADMITTED_DAEMON_WIRE_VERSION,
  MIN_CLIENT_WIRE_VERSION,
  MIN_DAEMON_WIRE_VERSION,
  versionSupport,
} from './version'

describe('wire protocol version', () => {
  it('CLIENT_WIRE_VERSION is a positive integer', () => {
    expect(Number.isInteger(CLIENT_WIRE_VERSION)).toBe(true)
    expect(CLIENT_WIRE_VERSION).toBeGreaterThan(0)
  })
  it('same version is compatible', () => {
    expect(isProtocolCompatible(CLIENT_WIRE_VERSION, CLIENT_WIRE_VERSION)).toBe(true)
  })
  it('different versions are incompatible', () => {
    expect(isProtocolCompatible(1, 2)).toBe(false)
  })
  it('non-integers are incompatible', () => {
    expect(isProtocolCompatible(Number.NaN, 1)).toBe(false)
  })
})

describe('version support classification', () => {
  it('requires clients to update to read agent state from the activity feed (wire 9)', () => {
    expect([MIN_CLIENT_WIRE_VERSION, CLIENT_WIRE_VERSION]).toEqual([9, 9])
    expect(versionSupport(7)).toBe('too-old')
    expect(versionSupport({ min: 6, max: 7 })).toBe('too-old')
    expect(versionSupport(8)).toBe('too-old')
    expect(versionSupport(9)).toBe('ok')
  })
  it('admits an older daemon, so it can link and be updated', () => {
    expect([MIN_ADMITTED_DAEMON_WIRE_VERSION, DAEMON_WIRE_VERSION]).toEqual([3, 7])
    const deployed = { min: 3, max: 4 }
    expect(versionSupport(deployed, DAEMON_WIRE_VERSION, MIN_ADMITTED_DAEMON_WIRE_VERSION)).toBe(
      'ok',
    )
  })
  it('states the oldest server its daemon links to', () => {
    // `test:release-rollout` proves this number against the real older releases (POD-9187).
    expect(MIN_DAEMON_WIRE_VERSION).toBe(3)
  })
  it('says which way round a release cannot roll out, and why that stops it', () => {
    const server = { wire: 4, min: 3 }
    expect(daemonRolloutRefusal({ min: 3, max: 6 }, server)).toBeUndefined()
    expect(daemonRolloutRefusal({ min: 6, max: 6 }, server)).toBe(
      'This release cannot roll out: its daemon links only to servers with wire 6 or newer, and ' +
        'this server has wire 4. The server updates last, so no other machine could reach it.',
    )
    expect(daemonRolloutRefusal({ min: 1, max: 2 }, server, 'release v0.4.0')).toBe(
      'This release cannot roll out: its daemon speaks wire 2 at most, and release v0.4.0 admits ' +
        'only wire 3 or newer. The server updates last, so no other machine could reach it.',
    )
  })
  it('MIN_CLIENT_WIRE_VERSION is a positive int ≤ CLIENT_WIRE_VERSION', () => {
    expect(Number.isInteger(MIN_CLIENT_WIRE_VERSION)).toBe(true)
    expect(MIN_CLIENT_WIRE_VERSION).toBeGreaterThan(0)
    expect(MIN_CLIENT_WIRE_VERSION).toBeLessThanOrEqual(CLIENT_WIRE_VERSION)
  })
  it('versionSupport classifies old/new/ok', () => {
    expect(versionSupport(1, 2, 1)).toBe('ok') // in [1,2]
    expect(versionSupport(2, 2, 1)).toBe('ok')
    expect(versionSupport(0, 2, 1)).toBe('too-old')
    expect(versionSupport(3, 2, 1)).toBe('too-new')
    expect(versionSupport(Number.NaN, 2, 1)).toBe('too-old') // unparseable → treat as unsupported
  })
})
