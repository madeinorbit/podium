import { describe, expect, it } from 'vitest'
import {
  CLIENT_WIRE_VERSION,
  isProtocolCompatible,
  MIN_CLIENT_WIRE_VERSION,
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
  it('requires clients to update with saved data on its own connection (wire 6)', () => {
    expect([MIN_CLIENT_WIRE_VERSION, CLIENT_WIRE_VERSION]).toEqual([6, 6])
    expect(versionSupport(5)).toBe('too-old')
    expect(versionSupport(6)).toBe('ok')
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
