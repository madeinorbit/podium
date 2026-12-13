import type { WorktreeRemoveCommandResult } from '../messages/machine-commands'
import { defineCommandStatus } from './define'

const SHORTFALLS = ['in-use', 'kept-dirty', 'not-merged', 'detached', 'refused'] as const
type Reason = (typeof SHORTFALLS)[number] | 'repo-busy' | 'git-locked'

/** The effect name stays issue.cleanup: clients ask for this whole machine command. */
export const worktreeRemoveStatus = defineCommandStatus<
  Partial<WorktreeRemoveCommandResult>,
  Reason
>({
  kind: 'issue.cleanup',
  title: 'Clean up worktree and branch',
  running: 'Removing the worktree and branch',
  done: (result) =>
    result.branchDeleted
      ? 'Worktree removed; merged branch deleted'
      : result.outcome === 'gone'
        ? 'The worktree was already gone'
        : 'Worktree removed',
  cancel: 'before-start',
  shortfall: (result) => SHORTFALLS.find((outcome) => result.outcome === outcome),
  detail: (result) =>
    result.changes?.length
      ? result.changes.slice(0, 20)
      : result.reason
        ? [result.reason]
        : undefined,
  reasons: {
    'in-use': 'A session still uses the worktree. Stop it, then clean up again.',
    'kept-dirty':
      'The worktree has unsaved changes and was kept. Commit or discard them, then clean up again.',
    'not-merged':
      'The branch is not fully merged into its parent branch. Merge it before cleaning up.',
    detached:
      'The worktree has a detached HEAD and was kept. Inspect its commits before removing it.',
    refused: 'Git refused the cleanup. See the detail, then try again.',
    'repo-busy': 'The repository was busy; try again.',
    'git-locked': 'Git is locked by another process. Wait for it to finish, then try again.',
  },
})
