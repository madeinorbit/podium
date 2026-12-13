/**
 * A LOOK AT ANOTHER SESSION'S WORK FOLDER (POD-8073), as its records read.
 *
 * `workspace.peek` is the record of one `podium workspace fetch` between two machines: three
 * machine commands in a row (`peek.bases` on the caller's machine, `peek.export` on the source,
 * `peek.import` on the caller's machine), one record about the caller's session. Its result is
 * the path of the read-only copy on the caller's machine, with the source's branch, head and
 * whether it holds uncommitted changes. Its failure is the failing step's reason; the server
 * names the machine of that step in the text.
 *
 * `peek.clean` is the record of one `podium workspace clean` in one repository: the caller's
 * peeks there are removed.
 *
 * Only agents ask for either, from the command line; nobody cancels them.
 */

import { defineCommandStatus } from './define'

/** What a fetch's record answers once the copy is made. */
export interface WorkspacePeekResult {
  readonly path?: string
  readonly sameMachine?: false
  readonly sourceMachine?: string
  readonly branch?: string
  readonly headSha?: string
  readonly dirty?: boolean
}

/** The record kind of a fetch between two machines. */
export const WORKSPACE_PEEK_RECORD_KIND = 'workspace.peek'

export const workspacePeekStatus = defineCommandStatus<
  WorkspacePeekResult,
  | 'no-common-base'
  | 'too-large'
  | 'timed-out'
  | 'repo-busy'
  | 'git-locked'
  | 'export-failed'
  | 'import-failed'
  | 'start-by-passed'
  | 'command-reused'
>({
  kind: WORKSPACE_PEEK_RECORD_KIND,
  title: 'Fetch workspace',
  running: 'Fetching the work folder…',
  done: (result) => (result.path ? `Copied to ${result.path}` : 'Copied'),
  cancel: 'never',
  reasons: {
    'no-common-base':
      'The two machines share no commit of this repository, so nothing was copied. Fetch or pull on one of them, then try again.',
    'too-large': 'The work folder is too large to send (over 64 MiB, untracked files included).',
    'timed-out': '{machine} did not finish its step in time and stopped it. Try again.',
    'repo-busy': 'The repository was busy; try again',
    'git-locked':
      'A git lock file in the repository on {machine} stayed in place, so nothing was changed. Try again when the other git command is done.',
    'export-failed': '{machine} could not snapshot the work folder. See the detail.',
    'import-failed': '{machine} could not make the copy. See the detail.',
    'start-by-passed': 'Too late: {machine} is not connected. Nothing was copied.',
    'command-reused':
      'The server found an earlier step of this fetch already ended. Report this as a bug, then try again.',
  },
})

/** What a clean answers: the folders it removed. */
export interface PeekCleanResult {
  readonly removed?: readonly string[]
}

export const peekCleanStatus = defineCommandStatus<
  PeekCleanResult,
  'repo-busy' | 'git-locked' | 'timed-out' | 'clean-failed'
>({
  kind: 'peek.clean',
  title: 'Remove workspace copies',
  running: 'Removing the copies…',
  done: (result) =>
    result.removed && result.removed.length > 0
      ? `Removed ${result.removed.length} ${result.removed.length === 1 ? 'copy' : 'copies'}`
      : 'Nothing to remove',
  cancel: 'never',
  reasons: {
    'repo-busy': 'The repository was busy; try again',
    'git-locked':
      'A git lock file in the repository on {machine} stayed in place, so not every copy was removed. Try again.',
    'timed-out': '{machine} did not finish removing the copies in time. Try again.',
    'clean-failed': '{machine} could not remove the copies. See the detail.',
  },
})
