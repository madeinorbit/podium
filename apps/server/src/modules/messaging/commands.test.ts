import { asIssueId, type IssueReport, type UnbrandIds } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  formatActiveIssues,
  formatIssues,
  formatReadyIssues,
  formatRecentIssues,
  parseSlashCommand,
} from './commands'

function issue(
  partial: Partial<UnbrandIds<IssueReport>> & Pick<IssueReport, 'id' | 'seq' | 'title'>,
): IssueReport {
  return {
    repoPath: '/p',
    description: '',
    stage: 'backlog',
    worktreePath: null,
    branch: null,
    parentBranch: '',
    defaultAgent: 'claude-code',
    defaultModel: 'auto',
    defaultEffort: 'auto',
    blockedByNotes: [],
    priority: 2,
    type: 'task',
    pinned: false,
    needsHuman: false,
    labels: [],
    deps: [],
    dependents: [],
    ready: false,
    blocked: false,
    deferred: false,
    childCount: 0,
    childDoneCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    archived: false,
    origin: 'human',
    audience: 'human',
    draft: false,
    ...partial,
  } as unknown as IssueReport
}

describe('parseSlashCommand', () => {
  it('parses known commands with optional bot suffix and args', () => {
    expect(parseSlashCommand('/help')).toEqual({ command: 'help', args: [], rawArgs: [] })
    expect(parseSlashCommand('/issues@PodiumBot active')).toEqual({
      command: 'issues',
      args: ['active'],
      rawArgs: ['active'],
    })
    expect(parseSlashCommand('/STOP')).toEqual({ command: 'stop', args: [], rawArgs: [] })
  })

  it('keeps the typed case of an argument, which a session ref needs', () => {
    expect(parseSlashCommand('/attach POD-12-A')).toEqual({
      command: 'attach',
      args: ['pod-12-a'],
      rawArgs: ['POD-12-A'],
    })
    expect(parseSlashCommand('/detach')?.command).toBe('detach')
    expect(parseSlashCommand('/sessions')?.command).toBe('sessions')
    expect(parseSlashCommand('/status')?.command).toBe('status')
    expect(parseSlashCommand('/wake')?.command).toBe('wake')
  })

  it('returns null for plain text or unknown slash commands', () => {
    expect(parseSlashCommand('hello')).toBeNull()
    expect(parseSlashCommand('/model opus')).toBeNull()
    expect(parseSlashCommand('/')).toBeNull()
  })
})

describe('issue formatters', () => {
  const issues = [
    issue({
      id: asIssueId('a'),
      seq: 1,
      displayRef: 'POD-1',
      title: 'Done one',
      stage: 'done',
      updatedAt: '2026-07-16T12:00:00.000Z',
    }),
    issue({
      id: asIssueId('b'),
      seq: 2,
      displayRef: 'POD-2',
      title: 'In flight',
      stage: 'in_progress',
      updatedAt: '2026-07-15T12:00:00.000Z',
    }),
    issue({
      id: asIssueId('c'),
      seq: 3,
      displayRef: 'POD-3',
      title: 'Internal',
      stage: 'in_progress',
      audience: 'agent',
    }),
    issue({
      id: asIssueId('d'),
      seq: 4,
      displayRef: 'POD-4',
      title: 'Ready task',
      stage: 'backlog',
      ready: true,
      updatedAt: '2026-07-14T12:00:00.000Z',
    }),
  ]

  it('lists active open board issues with in_progress first', () => {
    const text = formatActiveIssues(issues)
    expect(text).toContain('POD-2 In flight (in progress)')
    expect(text).not.toContain('POD-1')
    expect(text).not.toContain('Internal')
  })

  it('lists recent issues including done', () => {
    const text = formatRecentIssues(issues)
    expect(text).toContain('POD-1')
    expect(text).toContain('Recent issues')
  })

  it('lists ready issues only', () => {
    const text = formatReadyIssues(issues)
    expect(text).toContain('POD-4 Ready task')
    expect(text).not.toContain('POD-2')
  })

  it('dispatches formatIssues by mode', () => {
    expect(formatIssues(issues, 'active')).toContain('Active issues')
    expect(formatIssues(issues, 'recent')).toContain('Recent issues')
    expect(formatIssues(issues, 'bogus')).toContain('Usage:')
  })
})
