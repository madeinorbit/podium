/**
 * The issue page's machine command strip as data (POD-8015): which records show, what each row
 * offers, and when "Remove worktree" is offered.
 */
import { describe, expect, it } from 'vitest'
import { type CommandRecordLike, commandStripView } from './command-status-strip-view'

const CLOSED = { closed: true, deleted: false, worktreePath: '/r/.worktrees/x', repoPath: '/r' }

const record = (over: Partial<CommandRecordLike> = {}): CommandRecordLike => ({
  id: 'eff_1',
  kind: 'worktree.free',
  inFlight: true,
  canCancel: true,
  cancelling: false,
  statusText: {
    title: 'Remove worktree',
    line: 'Waiting for build-box (offline)',
    tone: 'waiting',
  },
  ...over,
})

describe('commandStripView', () => {
  it('shows a waiting removal with Cancel, and keeps "Remove worktree" disabled while it waits', () => {
    const view = commandStripView(CLOSED, [record()])
    expect(view.rows).toEqual([
      {
        id: 'eff_1',
        title: 'Remove worktree',
        line: 'Waiting for build-box (offline)',
        tone: 'waiting',
        detail: undefined,
        canCancel: true,
        cancelLabel: 'Cancel',
        canDismiss: false,
      },
    ])
    expect(view.removeWorktree).toBe('busy')
  })

  it('a queued cleanup disables a second worktree removal', () => {
    expect(commandStripView(CLOSED, [record({ kind: 'issue.cleanup' })]).removeWorktree).toBe(
      'busy',
    )
  })

  it('an ended removal can be put away, and the removal can be asked for again', () => {
    const failed = record({
      inFlight: false,
      canCancel: false,
      statusText: {
        title: 'Remove worktree',
        line: 'Failed: The worktree has changes; it was kept.',
        tone: 'failure',
        detail: [' M src/a.ts'],
      },
    })
    const view = commandStripView(CLOSED, [failed])
    expect(view.rows[0]).toMatchObject({
      canDismiss: true,
      canCancel: false,
      detail: [' M src/a.ts'],
    })
    expect(view.removeWorktree).toBe('offer')
  })

  it.each([
    ['an open issue', { ...CLOSED, closed: false }],
    ['a deleted issue', { ...CLOSED, deleted: true }],
    ['no worktree', { ...CLOSED, worktreePath: null }],
    ['the repository’s own folder', { ...CLOSED, worktreePath: '/r' }],
  ])('offers no removal for %s', (_name, issue) => {
    expect(commandStripView(issue, []).removeWorktree).toBeUndefined()
  })

  it('skips a record without words (not a machine command)', () => {
    expect(commandStripView(CLOSED, [record({ statusText: undefined })]).rows).toEqual([])
  })
})
