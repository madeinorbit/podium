import { FEATURES } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { normalizeLabs, TELEMETRY_LABS_FLAGS, UsageReport } from './schema'

describe('Labs flags in telemetry', () => {
  it('lists exactly the Labs registry ids, in registry order', () => {
    expect([...TELEMETRY_LABS_FLAGS]).toEqual(FEATURES.map((feature) => feature.id))
  })

  it('keeps known ids once each and drops unknown ones', () => {
    expect(normalizeLabs(['podium-development', 'nope', 'workflows', 'workflows'])).toEqual([
      'workflows',
      'podium-development',
    ])
  })

  it('refuses an unknown id on the wire', () => {
    const base = {
      schema: 1,
      installId: '6f1c1f0e-8a4b-4c1e-9a52-0d6a3f1b2c3d',
      version: 'dev',
      os: 'linux',
      arch: 'x64',
      installAge: '0d',
      machines: '1',
      sessions: {},
      features: {},
    }
    expect(UsageReport.safeParse({ ...base, labs: ['podium-development'] }).success).toBe(true)
    expect(UsageReport.safeParse({ ...base, labs: ['my-repo-name'] }).success).toBe(false)
    expect(UsageReport.safeParse(base).success).toBe(true)
  })
})
