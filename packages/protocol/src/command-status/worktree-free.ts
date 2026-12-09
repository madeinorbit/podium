/**
 * `worktree.free` AS A PERSON SEES IT (POD-8015): a closed issue's worktree removal, asked by
 * the server when the worktree is unused, or by a person ("Remove worktree").
 *
 * Three of the daemon's results do the whole job and still leave the worktree where it was; a
 * person has to act on each, so they read as failures with what to do.
 */

import type { WorktreeFreeCommandResult } from '../messages/machine-commands'
import { defineCommandStatus } from './define'

type Result = Partial<WorktreeFreeCommandResult>

const SHORTFALLS = ['kept-dirty', 'in-use', 'refused'] as const
type Shortfall = (typeof SHORTFALLS)[number]

/** The most changed files a person is shown; `podium command show --json` has them all. */
const CHANGES_SHOWN = 20

export const worktreeFreeStatus = defineCommandStatus<Result, Shortfall>({
  kind: 'worktree.free',
  title: 'Remove worktree',
  running: 'Removing the worktree',
  done: (result) => {
    if (result.outcome === 'gone') return 'The worktree was already gone'
    if (result.branch) return `Worktree removed; branch ${result.branch} kept`
    return result.head
      ? `Worktree removed; commit ${result.head.slice(0, 12)} is kept by another ref`
      : 'Worktree removed'
  },
  cancel: 'before-start',
  shortfall: (result) =>
    (SHORTFALLS as readonly string[]).includes(result.outcome ?? '')
      ? (result.outcome as Shortfall)
      : undefined,
  detail: (result) => {
    if (result.outcome === 'refused' && result.reason) return [result.reason]
    if (result.outcome !== 'kept-dirty' || !result.changes?.length) return undefined
    const shown = result.changes.slice(0, CHANGES_SHOWN)
    const more = result.changes.length - shown.length
    return more > 0 ? [...shown, `… and ${more} more`] : shown
  },
  reasons: {
    'kept-dirty':
      'The worktree has unsaved changes, so it was kept. Commit or discard them, then remove it again.',
    'in-use':
      'A session is still running in the worktree. End it, then remove the worktree again.',
    refused:
      'Git would not remove it. See the detail; remove it by hand if it is not a linked worktree.',
  },
})
