/**
 * THE ISSUE ROW AT THE END OF ITS PLANNED WORKTREE (POD-8068), one table for every command that
 * makes an issue's work folder: a `session.run` that carries a plan (a first start, an added
 * session, a resume) and a `worktree.ensure`. It runs in the transaction that ended the command,
 * in whichever process ended it (the machine's report, a cancel, the machine's removal, the
 * background worker's expiry), and writes the database only.
 *
 * | End of the command                                   | worktreePath          | pending | branch, machine, repo path, stage |
 * |------------------------------------------------------|-----------------------|---------|-----------------------------------|
 * | the result names the work folder (made or adopted)   | the result's path     | cleared | kept (a resume's home and fallback branch are written) |
 * | failed in the work-folder step                       | `before.worktreePath` | cleared | a first start that created the branch, and no other open session: back to `before`; else kept |
 * | no work folder, and nothing reached the folder step  | `before.worktreePath` | cleared | a first start: back to `before`; else kept |
 * | `unknown` (the daemon could not tell)                | kept (the planned path; the next start adopts it) | cleared | kept |
 *
 * Every write is ONE column statement on the issue (`IssuesRepository.applyWorktreeEnd`): each
 * column only while it still holds what the start wrote (`wrote`). A column that moved on (a
 * person changed the stage, moved the issue, or another start wrote it) is left and named in a
 * system comment on the issue. The issue gone: nothing. Never throws for an expected case
 * (POD-8058 rule 3b): only a broken store does.
 */
import { randomUUID } from 'node:crypto'
import { asIssueId, type MachineId } from '@podium/model'
import { WORK_FOLDER_FAILURE_TEXT } from '@podium/protocol/command-status'
import {
  type IssueWorktreeColumns,
  type IssueWorktreeWrite,
  WORK_FOLDER_FAILURE_REASONS,
  type WorkFolderFailureDetail,
  type WorkFolderFailureReason,
} from '@podium/protocol/daemon'
import type { IssueRow, SessionStore } from '../../store'
import type { WorktreeEndColumn, WorktreeEndWrite } from '../../store/issues'
import type { MachineCommandView } from '../machine-commands'

/** The author of the comments the end writes. */
export const WORKTREE_END_AUTHOR = 'system:worktree'

/** How the command that makes the folder ended, as the table reads it. */
export type WorktreeEnd =
  | {
      readonly kind: 'made'
      readonly path: string
      readonly repoPath: string
      /** A resume took its fallback branch: the branch the folder is on now. */
      readonly fallbackBranch?: string
    }
  | {
      readonly kind: 'folder-failed'
      readonly reason: WorkFolderFailureReason
      readonly detail?: WorkFolderFailureDetail
    }
  | { readonly kind: 'not-reached' }
  | { readonly kind: 'unknown' }

/** Whether `reason` is a work-folder failure (POD-8176's names). */
export const isWorkFolderReason = (reason: unknown): reason is WorkFolderFailureReason =>
  typeof reason === 'string' && (WORK_FOLDER_FAILURE_REASONS as readonly string[]).includes(reason)

/** What the end did to the issue, for the caller's own record (a session's failure). */
export interface WorktreeEndApplied {
  /** The issue row is gone or a tombstone: nothing was written. */
  readonly absent: boolean
  /** The columns that moved on since the start and were left as they are. */
  readonly movedOn: readonly WorktreeEndColumn[]
}

const COLUMN_OF: Readonly<Record<keyof IssueWorktreeColumns, WorktreeEndColumn>> = {
  worktreePath: 'worktreePath',
  pendingSince: 'worktreePendingSince',
  branch: 'branch',
  machineId: 'machineId',
  repoPath: 'repoPath',
  stage: 'stage',
}

/** What a person calls a column in the comment. */
const COLUMN_NAME: Readonly<Record<WorktreeEndColumn, string>> = {
  worktreePath: 'the worktree path',
  worktreePendingSince: 'the pending worktree',
  branch: 'the branch',
  machineId: 'the machine',
  repoPath: 'the repository path',
  stage: 'the stage',
  landedAt: 'the landing time',
  landedSha: 'the landed commit',
  prUrl: 'the pull request',
}

/**
 * Apply the table to the issue of `write`. `write.issueStart`: the command is the issue's own
 * start (a `session.run` whose start wrote the stage and the branch), whose failures may put
 * those back. `otherOpenSessions`: the issue has an open session besides the one this run
 * started.
 */
export async function applyIssueWorktreeEnd(
  store: SessionStore,
  input: {
    readonly command: Pick<MachineCommandView, 'id' | 'machineId'>
    readonly write: IssueWorktreeWrite
    readonly end: WorktreeEnd
    readonly otherOpenSessions: boolean
    readonly now: string
  },
): Promise<WorktreeEndApplied> {
  const { write, end } = input
  const firstStart = write.issueStart === true
  const { before, wrote } = write
  const term = (column: keyof IssueWorktreeColumns, to: string | null) => ({
    [COLUMN_OF[column]]: { wrote: wrote[column], to },
  })
  let columns: WorktreeEndWrite = term('pendingSince', null)
  const putBack = (all: boolean): void => {
    columns = { ...columns, ...term('worktreePath', before.worktreePath) }
    if (!all) return
    columns = {
      ...columns,
      ...term('branch', before.branch),
      ...term('machineId', before.machineId),
      ...term('repoPath', before.repoPath),
      ...term('stage', before.stage),
    }
  }
  switch (end.kind) {
    case 'made':
      columns = {
        ...columns,
        ...term('worktreePath', end.path),
        ...term('machineId', input.command.machineId),
        ...term('repoPath', end.repoPath),
        ...(end.fallbackBranch !== undefined ? term('branch', end.fallbackBranch) : {}),
      }
      break
    case 'folder-failed':
      putBack(firstStart && before.branch === null && !input.otherOpenSessions)
      break
    case 'not-reached':
      putBack(firstStart)
      break
    case 'unknown':
      break
  }
  const applied = await store.issues.applyWorktreeEnd(asIssueId(write.issueId), columns, input.now)
  if (applied.kind === 'absent') return { absent: true, movedOn: [] }
  if (end.kind === 'made') {
    // What the task's agents saved in sandboxes of their own has a repository to go to (POD-9345).
    const { bringAgentBranches } = await import('../cloud/agent-branches')
    await bringAgentBranches(store, write.issueId)
  }
  if (
    end.kind === 'made' &&
    end.fallbackBranch !== undefined &&
    !applied.movedOn.includes('branch')
  ) {
    // As the server's own repair wrote it.
    await addSystemComment(
      store,
      write.issueId,
      `Branch '${wrote.branch ?? ''}' was unavailable. The session will resume on '${end.fallbackBranch}'.`,
      input.now,
      'system:resume',
    )
  }
  if (applied.movedOn.length > 0) {
    await addSystemComment(
      store,
      write.issueId,
      `Not put back, because it changed while the worktree was being made: ${applied.movedOn
        .map((column) => COLUMN_NAME[column])
        .join(', ')}.`,
      input.now,
    )
  }
  return { absent: false, movedOn: applied.movedOn }
}

/** A system comment on the issue, in the current transaction. The issue row was written with it. */
export async function addSystemComment(
  store: SessionStore,
  issueId: string,
  body: string,
  now: string,
  author: string = WORKTREE_END_AUTHOR,
): Promise<void> {
  await store.issues.addIssueComment({
    id: `cmt_${randomUUID()}`,
    issueId: asIssueId(issueId),
    author,
    body,
    createdAt: now,
  })
}

/**
 * THE SENTENCE A PERSON READS for a work-folder failure, with the branch and the machine's name
 * (POD-8068 acceptance 7, 12): "<branch> is not on <machine>".
 */
export function workFolderFailureSentence(
  reason: WorkFolderFailureReason,
  detail: WorkFolderFailureDetail | undefined,
  machineName: string,
): string {
  switch (reason) {
    case 'missing-branch':
      return `${detail?.branch ?? 'The issue branch'} is not on ${machineName}`
    case 'missing-parent-branch': {
      // POD-2065: name the fix, since the start itself no longer asks git.
      const parent = detail?.startPoints?.[0]?.replace(/^refs\/heads\//u, '')
      const fix =
        '. Point the task at a branch that exists (podium issue update --parent-branch <branch>) ' +
        'or create it, then start the task again'
      return parent
        ? `The parent branch ${parent} is not on ${machineName}${fix}`
        : `The parent branch is not on ${machineName}${fix}`
    }
    case 'missing-repository':
      return `${detail?.repoPath ?? 'The repository'} is not on ${machineName}`
    case 'path-in-use':
      return `${detail?.path ?? 'The worktree path'} on ${machineName} is another folder already`
    default:
      return `${WORK_FOLDER_FAILURE_TEXT[reason]} (${machineName})`
  }
}

/** The issue's columns a start writes, as the row holds them now. */
export function issueWorktreeColumnsOf(row: IssueRow): IssueWorktreeColumns {
  return {
    worktreePath: row.worktreePath ?? null,
    pendingSince: row.worktreePendingSince ?? null,
    branch: row.branch ?? null,
    machineId: row.machineId ?? null,
    repoPath: row.repoPath ?? null,
    stage: row.stage ?? null,
  }
}

/** The machine's name for a sentence: its row's, else its id. */
export async function machineNameOf(store: SessionStore, machineId: MachineId): Promise<string> {
  return (await store.machines.getMachine(machineId))?.name ?? machineId
}
