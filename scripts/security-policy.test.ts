import { describe, expect, it } from 'vitest'
import { evaluate, osvFindings, trivyFindings, validateAllowlist } from './security-policy'

const now = new Date('2026-12-12T23:59:59Z')
const exception = {
  id: 'CVE-2026-1234',
  reason: 'Upstream fix is being validated.',
  reviewBy: '2027-01-11',
}
const allowlist = (entry = exception) => ({ version: 1, entries: [entry] })

describe('security exception review dates', () => {
  it('refuses expired entries even when the scan has no matching finding', () => {
    expect(() =>
      validateAllowlist(allowlist({ ...exception, reviewBy: '2026-12-11' }), now),
    ).toThrow('expired')
  })

  it('accepts today and the 60th day, refuses the 61st day', () => {
    for (const reviewBy of ['2026-12-12', '2027-02-10']) {
      expect(validateAllowlist(allowlist({ ...exception, reviewBy }), now)).toHaveLength(1)
    }
    expect(() =>
      validateAllowlist(allowlist({ ...exception, reviewBy: '2027-02-11' }), now),
    ).toThrow('60 days')
  })

  it('refuses invalid dates, empty reasons, duplicate ids and malformed documents', () => {
    for (const reviewBy of ['2026-02-30', '2027-01-01T00:00:00Z', 'tomorrow']) {
      expect(() => validateAllowlist(allowlist({ ...exception, reviewBy }), now)).toThrow()
    }
    expect(() => validateAllowlist(allowlist({ ...exception, reason: ' ' }), now)).toThrow()
    expect(() => validateAllowlist({ version: 1, entries: [exception, exception] }, now)).toThrow(
      'duplicate',
    )
    for (const document of [null, {}, { version: 1, entries: {} }]) {
      expect(() => validateAllowlist(document, now)).toThrow()
    }
  })
})

describe('severity gate', () => {
  it('blocks high, critical and missing severity; reports lower severities', () => {
    const findings = ['7', '9.8', 'HIGH', 'CRITICAL', '', 'UNKNOWN', '6.9', 'MEDIUM', 'LOW'].map(
      (severity) => ({
        ids: ['CVE-2026-1234'],
        package: 'example@1.0.0',
        severity,
      }),
    )
    expect(evaluate(findings, []).map((finding) => finding.status)).toEqual([
      'BLOCKED',
      'BLOCKED',
      'BLOCKED',
      'BLOCKED',
      'BLOCKED',
      'BLOCKED',
      'INFO',
      'INFO',
      'INFO',
    ])
  })

  it('allows only the listed advisory or its aliases, retaining the review reason', () => {
    const results = evaluate(
      [
        { ids: ['GHSA-1234-5678-9abc', exception.id], package: 'example@1', severity: '9.8' },
        { ids: ['CVE-2026-9999'], package: 'example@1', severity: 'HIGH' },
      ],
      validateAllowlist(allowlist(), now),
    )
    expect(results.map((finding) => finding.status)).toEqual(['ALLOWLISTED', 'BLOCKED'])
    expect(results[0]?.exception?.reason).toBe(exception.reason)
  })

  it('uses the maximum OSV group score and aliases without computing CVSS independently', () => {
    const report = {
      results: [
        {
          packages: [
            {
              package: { name: 'example', version: '1.0.0' },
              vulnerabilities: [{ id: 'GHSA-1234-5678-9abc' }],
              groups: [
                { ids: ['GHSA-1234-5678-9abc'], aliases: [exception.id], max_severity: '8.1' },
              ],
            },
          ],
        },
      ],
    }
    expect(evaluate(osvFindings(report), [exception])[0]?.status).toBe('ALLOWLISTED')
    expect(evaluate(osvFindings(report), [])[0]?.status).toBe('BLOCKED')
  })

  it('accepts clean scanned packages and refuses absent OSV coverage', () => {
    expect(
      osvFindings({ results: [{ packages: [{ package: { name: 'example', version: '1' } }] }] }),
    ).toEqual([])
    for (const report of [
      {},
      { results: [] },
      { results: null },
      {
        results: [
          {
            packages: [
              {
                package: { name: 'example', version: '1' },
                vulnerabilities: [{ id: 'CVE-2026-1234' }],
              },
            ],
          },
        ],
      },
    ])
      expect(() => osvFindings(report)).toThrow()
  })

  it('blocks unfixed image findings and accepts clean Trivy targets', () => {
    const findings = trivyFindings({
      SchemaVersion: 2,
      Results: [
        {
          Vulnerabilities: [
            {
              VulnerabilityID: exception.id,
              PkgName: 'libexample',
              InstalledVersion: '1',
              Severity: 'CRITICAL',
            },
          ],
        },
      ],
    })
    expect(evaluate(findings, [])[0]?.status).toBe('BLOCKED')
    expect(evaluate(findings, [exception])[0]?.status).toBe('ALLOWLISTED')
    expect(trivyFindings({ SchemaVersion: 2, Results: [{ Target: 'debian' }] })).toEqual([])
    expect(() => trivyFindings({ SchemaVersion: 2 })).toThrow()
    expect(() => trivyFindings({ SchemaVersion: 2, Results: [] })).toThrow()
  })
})
