/**
 * AN ISSUE STARTED WHILE IT HAS SESSIONS GETS ITS WORKTREE BY ONE MACHINE COMMAND (POD-8068).
 *
 * The start writes the issue (the planned path, `worktree_pending_since`, the branch and the
 * stage) and creates one `worktree.ensure` in the same transaction; nobody runs. The daemon makes
 * or adopts the folder with its one work-folder function (POD-8176,
 * `apps/daemon/src/runtime/worktree-ensure-command.ts`) and reports one result.
 *
 * - Partition: `worktreePartition(path)`, `worktree.free`'s, so a free and an ensure of one folder
 *   never run side by side (the free's `folderOfFree` reads the folder out of it).
 * - No latest start: it waits for its machine, and the issue's record reads "waiting for
 *   <machine>" (the status declaration `worktreeEnsureStatus`).
 * - `recheck: 'use'`: the person who started the issue must still be allowed to use the machine
 *   when it is handed over.
 * - Restart rule on the daemon: `repeat` (adopting a worktree the first run made is harmless).
 * - Id: its effect record's (a kind with a status, POD-8015), `effect:eff_worktree-ensure_<issue>_
 *   <pending since>`: one start of one issue, unique over time by the time the start stored on
 *   the row (POD-8058 rule 3c).
 *
 * THE END (registered at module load, every role; `ledger-composition.ts` imports this file),
 * in the transaction that ended the command, database only: the issue row by the one table
 * (`issue-worktree-end.ts`), and, only when it succeeded, each session the start found moves onto
 * the worktree with a column statement `WHERE issue_id = <issue> AND cwd = <its folder then> AND
 * machine_id = <the command's machine>` (POD-8105 column owners: `cwd` is `both`). A failure is a
 * system comment on the issue: there is no session row of this command to carry it.
 */

import type { EffectTarget } from '@podium/model'
import { asSessionId, type IssueId, type MachineId, type UserId } from '@podium/model'
import { worktreeEnsureStatus } from '@podium/protocol/command-status'
import {
  type IssueWorkFolderPlan,
  type IssueWorktreeWrite,
  WorktreeEnsureCommandBody,
  WorktreeEnsureCommandResult,
} from '@podium/protocol/daemon'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import {
  type CommandEndedContext,
  createMachineCommand,
  defineCommandKind,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands'
import { runFailureText } from '../sessions/run-failure-text'
import {
  addSystemComment,
  applyIssueWorktreeEnd,
  isWorkFolderReason,
  machineNameOf,
  type WorktreeEnd,
  workFolderFailureSentence,
} from './issue-worktree-end'
import { worktreePartition } from './worktree-partition'

export const WORKTREE_ENSURE_KIND = 'worktree.ensure' as const

/** The effect record of one start's ensure: the issue and the time the start stored as pending. */
export const worktreeEnsureEffectId = (issueId: IssueId | string, pendingSince: string): string =>
  `eff_worktree-ensure_${issueId}_${pendingSince}`

defineCommandKind<WorktreeEnsureCommandBody>({
  kind: WORKTREE_ENSURE_KIND,
  schema: WorktreeEnsureCommandBody,
  recheck: 'use',
  status: {
    view: worktreeEnsureStatus,
    about: (body): EffectTarget => ({ kind: 'issue', id: body.plan.issueId }),
  },
})

/**
 * Create the ensure of a start, in the start's transaction. Throws `MachineCommandRefusedError`
 * for a full backlog or an unknown machine: the start is refused with it, and nothing is stored.
 */
export async function createWorktreeEnsure(
  store: SessionStore,
  input: {
    readonly machineId: MachineId
    readonly plan: IssueWorkFolderPlan
    readonly issueWorktree: IssueWorktreeWrite
    readonly sessions: readonly { readonly id: string; readonly cwd: string }[]
    readonly onBehalfOf?: UserId
  },
): Promise<MachineCommandView> {
  const pendingSince = input.issueWorktree.wrote.pendingSince
  if (pendingSince === null) throw new Error('worktree.ensure: the start wrote no pending time')
  const effectId = worktreeEnsureEffectId(input.plan.issueId, pendingSince)
  const created = await createMachineCommand(store, {
    effectId,
    machineId: input.machineId,
    kind: WORKTREE_ENSURE_KIND,
    partition: worktreePartition(input.plan.path),
    body: {
      plan: input.plan,
      issueWorktree: input.issueWorktree,
      sessions: [...input.sessions],
    } satisfies WorktreeEnsureCommandBody,
    ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}),
  })
  if (!created.created && created.command.endedAt !== null) {
    // An id names one start; an ended command under it is a broken invariant (rule 3c).
    throw new Error(
      `worktree.ensure ${created.command.id} already ended: one start was stored twice`,
    )
  }
  return created.command
}

/** How an ensure ended, as the issue's table reads it. */
function endOf(command: MachineCommandView, body: WorktreeEnsureCommandBody): WorktreeEnd {
  const parsed = WorktreeEnsureCommandResult.safeParse(command.result)
  const result = parsed.success ? parsed.data : {}
  if (command.state === 'succeeded' && result.path) {
    return { kind: 'made', path: result.path, repoPath: body.plan.repoPath }
  }
  if (command.state === 'unknown') return { kind: 'unknown' }
  const reason = result.reason ?? command.reason
  if (command.state === 'failed' && isWorkFolderReason(reason)) {
    return { kind: 'folder-failed', reason, ...(result.detail ? { detail: result.detail } : {}) }
  }
  return { kind: 'not-reached' }
}

/** The end of an ensure: the issue row, the sessions' folders on success, a failure's comment. */
export async function endWorktreeEnsure(
  command: MachineCommandView,
  ctx: CommandEndedContext,
  now: string = new Date().toISOString(),
): Promise<void> {
  const parsed = WorktreeEnsureCommandBody.safeParse(command.body)
  if (!parsed.success) return
  const body = parsed.data
  const end = endOf(command, body)
  const { store } = ctx
  const writer = ctx.ledger.writes.system('sessions.lifecycle')
  await asSystemWrite(
    async () =>
      await writer.commit({
        write: async (scope) => {
          const applied = await applyIssueWorktreeEnd(store, {
            command,
            write: body.issueWorktree,
            end,
            otherOpenSessions: true,
            now,
          })
          if (applied.absent) return
          if (end.kind === 'made') {
            for (const session of body.sessions) {
              if (session.cwd === end.path) continue
              // `absent` (deleted) and `condition-failed` (moved, or in another folder now) are
              // outcomes: that session keeps what it has.
              await store.sessions.updateColumns(
                scope,
                asSessionId(session.id),
                { cwd: end.path },
                {
                  issueId: body.plan.issueId as IssueId,
                  cwd: session.cwd,
                  machineId: command.machineId,
                },
              )
            }
            return
          }
          if (end.kind === 'unknown') return
          const machine = await machineNameOf(store, command.machineId)
          const sentence =
            end.kind === 'folder-failed'
              ? workFolderFailureSentence(end.reason, end.detail, machine)
              : runFailureText(command)
          await addSystemComment(
            store,
            body.plan.issueId,
            `The worktree was not made: ${sentence}. The sessions stay in their folders.`,
            now,
          )
        },
      }),
  )
}

onCommandEnded(WORKTREE_ENSURE_KIND, async (command, ctx) => await endWorktreeEnsure(command, ctx))
