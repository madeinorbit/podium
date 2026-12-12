import { readFileSync } from 'node:fs'

export type Exception = { id: string; reason: string; reviewBy: string }
export type Finding = { ids: string[]; package: string; severity: string }
const day = 86_400_000

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a JSON object')
  }
  return value as Record<string, unknown>
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected a JSON array')
  return value
}

function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected a nonempty string')
  return value
}

/** Review dates are inclusive UTC calendar dates, at most 60 days from this run. */
export function validateAllowlist(value: unknown, now = new Date()): Exception[] {
  const document = record(value)
  if (document.version !== 1) throw new Error('Unsupported security allowlist version')
  const today = Date.parse(now.toISOString().slice(0, 10))
  const seen = new Set<string>()
  return array(document.entries).map((value) => {
    const entry = record(value)
    const id = string(entry.id)
    const reason = string(entry.reason)
    const reviewBy = string(entry.reviewBy)
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]+$/.test(id) || seen.has(id)) {
      throw new Error(`Invalid or duplicate advisory id: ${id}`)
    }
    seen.add(id)
    const date = Date.parse(reviewBy)
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(reviewBy) ||
      !Number.isFinite(date) ||
      new Date(date).toISOString().slice(0, 10) !== reviewBy
    ) {
      throw new Error(`${id}: reviewBy must be a real YYYY-MM-DD date`)
    }
    if (date < today) throw new Error(`${id}: review date ${reviewBy} has expired`)
    if (date > today + 60 * day) throw new Error(`${id}: review date is more than 60 days away`)
    return { id, reason, reviewBy }
  })
}

export function osvFindings(value: unknown): Finding[] {
  const results = array(record(value).results)
  const findings: Finding[] = []
  let packages = 0
  for (const result of results) {
    for (const value of array(record(result).packages)) {
      const item = record(value)
      const pkg = record(item.package)
      const name = `${string(pkg.name)}@${string(pkg.version)}`
      packages++
      const vulnerabilities = array(item.vulnerabilities ?? [])
      const groups = array(item.groups ?? []).map(record)
      for (const vulnerability of vulnerabilities) {
        const id = string(record(vulnerability).id)
        if (!groups.some((group) => array(group.ids).includes(id))) {
          throw new Error(`${id}: OSV report is missing severity group information`)
        }
      }
      for (const group of groups) {
        const ids = [...new Set([...array(group.ids), ...array(group.aliases ?? [])].map(string))]
        if (!ids.length) throw new Error('OSV report contains an advisory group without ids')
        findings.push({ ids, package: name, severity: String(group.max_severity ?? 'UNKNOWN') })
      }
    }
  }
  if (!packages) throw new Error('OSV report contains no packages; scan with --all-packages')
  return findings
}

export function trivyFindings(value: unknown): Finding[] {
  const report = record(value)
  if (report.SchemaVersion !== 2) throw new Error('Unsupported Trivy report schema')
  // A missing results array is not evidence that an image was scanned.
  const results = array(report.Results)
  if (!results.length) throw new Error('Trivy report contains no scan targets')
  return results.flatMap((value) => {
    const result = record(value)
    return array(result.Vulnerabilities ?? []).map((value) => {
      const vulnerability = record(value)
      return {
        ids: [string(vulnerability.VulnerabilityID)],
        package: `${string(vulnerability.PkgName)}@${string(vulnerability.InstalledVersion)}`,
        severity: string(vulnerability.Severity),
      }
    })
  })
}

function blocks(severity: string): boolean {
  const name = severity.toUpperCase()
  if (['NONE', 'NEGLIGIBLE', 'LOW', 'MODERATE', 'MEDIUM'].includes(name)) return false
  if (severity.trim() && Number.isFinite(Number(severity))) {
    const score = Number(severity)
    if (score >= 0 && score <= 10) return score >= 7
  }
  // HIGH, CRITICAL, missing and unrecognized severities require review.
  return true
}

export function evaluate(findings: Finding[], exceptions: Exception[]) {
  return findings.map((finding) => {
    const exception = exceptions.find((entry) => finding.ids.includes(entry.id))
    const status = !blocks(finding.severity) ? 'INFO' : exception ? 'ALLOWLISTED' : 'BLOCKED'
    return { ...finding, status, exception }
  })
}

if (import.meta.main) {
  try {
    const [kind, reportPath, allowlistPath = '.github/security-allowlist.json'] =
      process.argv.slice(2)
    const exceptions = validateAllowlist(JSON.parse(readFileSync(allowlistPath, 'utf8')))
    if (kind === 'validate') {
      console.log(`Security allowlist valid (${exceptions.length} entries)`)
    } else {
      if (!reportPath || (kind !== 'osv' && kind !== 'trivy')) {
        throw new Error(
          'Usage: bun scripts/security-policy.ts validate|osv|trivy [report.json] [allowlist.json]',
        )
      }
      const report: unknown = JSON.parse(readFileSync(reportPath, 'utf8'))
      const results = evaluate(
        kind === 'osv' ? osvFindings(report) : trivyFindings(report),
        exceptions,
      )
      for (const finding of results) {
        console.log(
          `${finding.status} ${finding.severity || 'UNKNOWN'} ${finding.package} ${finding.ids.join(', ')}${
            finding.exception
              ? ` (review by ${finding.exception.reviewBy}: ${finding.exception.reason})`
              : ''
          }`,
        )
      }
      const blocked = results.filter((finding) => finding.status === 'BLOCKED').length
      console.log(`${kind}: ${results.length} advisory groups, ${blocked} blocking`)
      if (blocked) process.exitCode = 1
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
