/**
 * `repo.clone` AS A PERSON SEES IT (POD-8082): cloning a repository onto a machine, asked by a
 * person ("Clone repository") or by the server for a session that needs the repository there.
 *
 * The clone waits for an offline machine and may be cancelled at any time: a cancel stops the
 * clone and removes the folder it was making. Once it is on the machine the server registers it;
 * a registration the server refuses ends the record with its reason, and the folder stays.
 */

import type { RepoCloneCommandResult } from '../messages/machine-commands'
import { defineCommandStatus } from './define'

type Result = Partial<RepoCloneCommandResult>

/** The most lines of git's output a person is shown; the record keeps the last 32 KB. */
const OUTPUT_LINES_SHOWN = 6

/** The address refusal of a creation, for every caller (POD-8082). */
export const SECRET_IN_URL_TEXT =
  "This repository's address holds a password or token; change it to an address without one"

export const repoCloneStatus = defineCommandStatus<
  Result,
  | 'clone'
  | 'exists'
  | 'timed-out'
  | 'interrupted'
  | 'not-started'
  | 'repo-busy'
  | 'not-signed-in'
  | 'no-git-access'
  | 'not-allowed-here'
  | 'prefix-unavailable'
  | 'path-invalid'
  | 'secret-in-url'
  | 'identity-mismatch'
  | 'disk-full'
>({
  kind: 'repo.clone',
  title: 'Clone repository',
  running: 'Cloning…',
  stages: {
    waiting: 'Waiting for Git',
    counting: 'Counting objects',
    compressing: 'Compressing objects',
    receiving: 'Receiving objects',
    resolving: 'Resolving deltas',
    updating: 'Updating files',
  },
  done: (result) => (result.path ? `Cloned to ${result.path}` : 'Cloned'),
  cancel: 'any-time',
  detail: (result) => {
    const lines: string[] = []
    if (result.detail) lines.push(result.detail)
    if (result.error) lines.push(result.error)
    if (result.output) {
      const tail = result.output
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => line !== '')
        .slice(-OUTPUT_LINES_SHOWN)
      lines.push(...tail)
    }
    return lines.length > 0 ? lines : undefined
  },
  reasons: {
    clone: '{machine} could not clone the repository. See the detail, then try again.',
    exists:
      'The folder is already there and holds something else, so nothing was cloned. Choose another folder.',
    'timed-out':
      'The clone took longer than 30 minutes, so {machine} stopped it and removed the partial folder. Try again.',
    interrupted:
      '{machine} restarted during the clone and removed the partial folder. Clone it again.',
    'not-started': '{machine} restarted before the clone began; nothing was made. Clone it again.',
    'repo-busy': 'The repository was busy; try again',
    'not-signed-in':
      'The GitHub CLI on {machine} is not signed in. Run "gh auth login" there, then clone again.',
    'no-git-access':
      'The sandbox could not get the code: no git connection of yours reaches this repository.',
    'not-allowed-here':
      '{machine} may not hold this repository, so the clone was not registered. The folder stays on {machine}; remove it if you do not need it.',
    'prefix-unavailable':
      'The clone is on {machine}, but its task prefix is taken or not valid, so it was not registered. Add the folder as a repository with another prefix.',
    'path-invalid':
      'The clone is on {machine}, but its folder is not a path Podium can register. Add it by hand.',
    'secret-in-url': SECRET_IN_URL_TEXT,
    'identity-mismatch':
      'The folder on {machine} holds another repository than the one asked for, so the session could not use it. Move that folder away, then start again.',
    'disk-full':
      'The disk of {machine} is full, so nothing was cloned. Free some space there, then try again.',
  },
})
