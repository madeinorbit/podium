import { asMachineId, asUserId, type IssueId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { type MachineDiagnosticRouterDeps, routeMachineDiagnostic } from './diagnostics'

const diagnostic = {
  machineId: asMachineId('machine-a'),
  code: 'codex-version-unsupported',
  title: 'Codex hooks need review',
  body: 'Codex 0.999 is not recognized; Podium left hooks.json and config.toml untouched.',
  observedVersion: 'codex-cli 0.999.0',
} as const

function deps(overrides: Partial<MachineDiagnosticRouterDeps> = {}): MachineDiagnosticRouterDeps {
  return {
    recipients: () => [asUserId('user:owner'), asUserId('user:admin'), asUserId('user:owner')],
    repoPath: () => '/repo',
    issueExists: () => false,
    createIssue: vi.fn(),
    sendMail: vi.fn(),
    notify: vi.fn(),
    warn: vi.fn(),
    ...overrides,
  }
}

describe('routeMachineDiagnostic', () => {
  it('creates personal issue-mail and attention only for the owner/admin recipients', async () => {
    const d = deps()
    await routeMachineDiagnostic(diagnostic, d)

    expect(d.createIssue).toHaveBeenCalledTimes(2)
    expect(d.sendMail).toHaveBeenCalledTimes(2)
    expect(d.notify).toHaveBeenCalledTimes(2)
    expect(vi.mocked(d.createIssue).mock.calls.map(([input]) => input.ownerUserId)).toEqual([
      'user:owner',
      'user:admin',
    ])
    for (const [input] of vi.mocked(d.createIssue).mock.calls) {
      expect(input.visibility).toBe('personal')
      expect(input.brief).toContain('Machine: machine-a')
    }
  })

  // POD-1229: every diagnostic used to describe itself as an unrecognized
  // integration version, whatever it actually was. A port conflict said so in
  // its body and then contradicted itself in the description the reader sees first.
  it('uses the daemon description when one is supplied, and the legacy sentence when not', async () => {
    const withDescription = deps()
    await routeMachineDiagnostic(
      { ...diagnostic, description: 'Another program holds the hook port.' },
      withDescription,
    )
    for (const [input] of vi.mocked(withDescription.createIssue).mock.calls) {
      expect(input.description).toBe('Another program holds the hook port.')
    }

    const withoutDescription = deps()
    await routeMachineDiagnostic(diagnostic, withoutDescription)
    for (const [input] of vi.mocked(withoutDescription.createIssue).mock.calls) {
      expect(input.description).toContain('installed version is unrecognized')
    }
  })

  it('is idempotent when the deterministic issue already exists', async () => {
    const d = deps({ issueExists: () => true })
    await routeMachineDiagnostic(diagnostic, d)
    expect(d.createIssue).not.toHaveBeenCalled()
    expect(d.sendMail).not.toHaveBeenCalled()
    expect(d.notify).not.toHaveBeenCalled()
  })

  it('defers external notices on every retry without a repository', async () => {
    const d = deps({ repoPath: () => undefined })
    expect(await routeMachineDiagnostic(diagnostic, d)).toBe(false)
    expect(await routeMachineDiagnostic(diagnostic, d)).toBe(false)
    expect(d.createIssue).not.toHaveBeenCalled()
    expect(d.sendMail).not.toHaveBeenCalled()
    expect(d.notify).not.toHaveBeenCalled()
    expect(d.warn).toHaveBeenCalledTimes(2)
  })

  it('routes once after a repository appears, including a retry after it disappears', async () => {
    let repoPath: string | undefined
    const issues = new Set<IssueId>()
    const d = deps({
      repoPath: () => repoPath,
      issueExists: (id) => issues.has(id),
      createIssue: vi.fn((input) => {
        if (input.id) issues.add(input.id)
      }),
    })
    expect(await routeMachineDiagnostic(diagnostic, d)).toBe(false)
    repoPath = '/repo'
    expect(await routeMachineDiagnostic(diagnostic, d)).toBe(true)
    repoPath = undefined
    expect(await routeMachineDiagnostic(diagnostic, d)).toBe(true)
    expect(d.createIssue).toHaveBeenCalledTimes(2)
    expect(d.sendMail).toHaveBeenCalledTimes(2)
    expect(d.notify).toHaveBeenCalledTimes(2)
  })

  it('finishes without a repository when there are no recipients', async () => {
    const d = deps({ recipients: () => [], repoPath: () => undefined })
    expect(await routeMachineDiagnostic(diagnostic, d)).toBe(true)
    expect(d.notify).not.toHaveBeenCalled()
    expect(d.warn).not.toHaveBeenCalled()
  })
})
