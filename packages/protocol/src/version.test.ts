import { describe, expect, it } from 'vitest'
import {
  CLIENT_WIRE_VERSION,
  DAEMON_WIRE_VERSION,
  isProtocolCompatible,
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
  it('requires clients to update to read the transcript set (wire 8)', () => {
    expect([MIN_CLIENT_WIRE_VERSION, CLIENT_WIRE_VERSION]).toEqual([8, 8])
    expect(versionSupport(7)).toBe('too-old')
    expect(versionSupport({ min: 6, max: 7 })).toBe('too-old')
    expect(versionSupport(8)).toBe('ok')
  })
  it('keeps the daemon floor low enough for a wire-4 daemon to link and be updated', () => {
    expect([MIN_DAEMON_WIRE_VERSION, DAEMON_WIRE_VERSION]).toEqual([3, 6])
    const deployed = { min: 3, max: 4 }
    expect(versionSupport(deployed, DAEMON_WIRE_VERSION, MIN_DAEMON_WIRE_VERSION)).toBe('ok')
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
