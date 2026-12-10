/**
 * `worktree.ensure` AS A PERSON SEES IT (POD-8068): an issue started while it has sessions gets
 * its worktree made or adopted on its machine; the sessions move into it once it is there. The
 * record is on the issue: "Make worktree", waiting for the machine while it is offline.
 */

import type { WorktreeEnsureCommandResult } from '../messages/machine-commands'
import type { WorkFolderFailureReason } from '../messages/session-run'
import { defineCommandStatus } from './define'

type Result = Partial<WorktreeEnsureCommandResult>

/** A person's sentence for each work-folder failure (POD-8176's reasons). */
export const WORK_FOLDER_FAILURE_TEXT: Readonly<Record<WorkFolderFailureReason, string>> = {
  'missing-repository':
    'The repository is not on this machine. Clone it there, or start the issue on its home machine.',
  'path-in-use':
    'Another folder is already at the worktree path. Move it away, then start the issue again.',
  'missing-parent-branch':
    'The parent branch is not on this machine. Fetch it there, or choose another parent branch.',
  'missing-branch':
    'The issue branch is not on this machine. Move it there, or start the issue on its home machine.',
  'branch-in-use': 'Another worktree has the issue branch checked out. Free that worktree first.',
  'git-locked': 'A git lock file stayed in the repository. Remove it once no git runs, then retry.',
  'repo-busy': 'The repository was busy; try again.',
  'git-failed': 'Git could not make the worktree. See the detail.',
}

export const worktreeEnsureStatus = defineCommandStatus<Result, WorkFolderFailureReason>({
  kind: 'worktree.ensure',
  title: 'Make worktree',
  running: 'Making the worktree',
  done: (result) =>
    result.path
      ? result.created
        ? `Worktree made at ${result.path}`
        : `Worktree at ${result.path}`
      : 'Worktree ready',
  cancel: 'before-start',
  detail: (result) => (result.detail?.output ? [result.detail.output.slice(-2000)] : undefined),
  reasons: WORK_FOLDER_FAILURE_TEXT,
})
