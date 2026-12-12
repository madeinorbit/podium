/** The request stays issue.cleanup; its machine command owns every git step. */
import { type EffectTarget, type IssueId, isIssueClosed, sameWorktreePath } from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import { worktreeRemoveStatus } from '@podium/protocol/command-status'
import { WORKTREE_FREE_SESSIONS_MAX, WorktreeRemoveCommandBody } from '@podium/protocol/daemon'
import { z } from 'zod'
import { attributionOf, type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { isMemberCwd } from '../../issue-util'
import type { IssueRow, SessionStore } from '../../store'
import {
  createMachineCommand,
  defineCommandKind,
  MachineCommandRefusedError,
  onCommandEnded,
  type RequestedCommand,
} from '../machine-commands'
import type { IssueCaller } from './command-ctx'
import { type AnyIssueCommandDef, issueRegistry } from './registry'
import { issueTarget } from './sync-write'
import { worktreeMachineUseRefusal } from './worktree-access'
import { endWorktreeRemove } from './worktree-command-end'
import { worktreePartition } from './worktree-partition'

export const WORKTREE_REMOVE_KIND = 'issue.cleanup' as const

export function cleanupRefusal(at: IssueRow): string | undefined {
  if (!isIssueClosed(at)) return `refusing cleanup: issue #${at.seq} is still open (close it first)`
  if (!at.worktreePath && !at.branch)
    return 'nothing to clean up: no worktree/branch recorded on this issue'
  return undefined
}

export async function planWorktreeRemoval(
  store: SessionStore,
  issueId: IssueId,
  principal: CommandPrincipal,
): Promise<RequestedCommand<WorktreeRemoveCommandBody> | SyncSubmitRefusal> {
  const issue = await store.issues.getIssue(issueId)
  if (!issue || issue.deletedAt) return { kind: 'target-not-found', message: 'unknown issue' }
  const access = await worktreeMachineUseRefusal(store, issue.machineId, principal)
  if (access) return access
  const refusal = cleanupRefusal(issue)
  if (refusal) return { kind: 'conflict', message: refusal }
  const machineId = issue.machineId
  if (!machineId)
    return { kind: 'conflict', message: 'The issue records no machine for its worktree.' }
  if (issue.worktreePendingSince)
    return { kind: 'conflict', message: 'The worktree is being made by a starting session.' }
  if (
    issue.worktreePath &&
    (await store.repos.listRepos(machineId)).some((repo) =>
      sameWorktreePath(repo.path, issue.worktreePath!),
    )
  )
    return { kind: 'conflict', message: 'The repository’s own folder is never removed.' }
  const sessions = issue.worktreePath
    ? (await store.sessions.sessionsUnderPath(issue.worktreePath)).filter(
        (row) => row.machineId === machineId && isMemberCwd(issue.worktreePath!, row.cwd),
      )
    : []
  if (sessions.some((row) => row.handoffTargetMachineId))
    return {
      kind: 'conflict',
      message: 'handoff-open: The session is moving to another machine; try again when it is there',
    }
  // A deleted session is absent from the live path query, but its process may still be
  // ending in another partition. Carry it until its session.remove has ended (POD-8066).
  const sessionIds = new Set(sessions.map((session) => session.id))
  if (issue.worktreePath)
    for (const removal of await store.machineCommands.openOfKind(machineId, 'session.remove')) {
      const id = removal.partition.startsWith('session:') ? removal.partition.slice(8) : undefined
      if (!id) continue
      const row = await store.sessions.getSession(id as import('@podium/model').SessionId)
      if (row && isMemberCwd(issue.worktreePath, row.cwd)) sessionIds.add(row.id)
    }
  if (sessionIds.size > WORKTREE_FREE_SESSIONS_MAX)
    return {
      kind: 'conflict',
      message:
        'Too many sessions use this worktree to remove it safely. Remove unused sessions, then try again.',
    }
  return {
    machineId,
    partition: issue.worktreePath
      ? worktreePartition(issue.worktreePath)
      : `repo:${machineId}:${issue.repoPath}`,
    body: {
      issueId,
      repoPath: issue.repoPath,
      parentBranch: issue.parentBranch,
      ...(issue.worktreePath ? { worktreePath: issue.worktreePath } : {}),
      ...(issue.branch ? { branch: issue.branch } : {}),
      sessionIds: [...sessionIds],
      closedAt: issue.closedAt ?? issue.updatedAt,
      actor: attributionOf(principal).actor,
      ...(principal.kind === 'system' ? { job: principal.job } : {}),
    },
  }
}

defineCommandKind<WorktreeRemoveCommandBody>({
  kind: WORKTREE_REMOVE_KIND,
  schema: WorktreeRemoveCommandBody,
  recheck: 'use',
  status: {
    view: worktreeRemoveStatus,
    about: (body): EffectTarget => ({ kind: 'issue', id: body.issueId }),
    supersede: true,
    request: {
      input: z.object({}).strict(),
      allowed: async (target, principal, ctx) => {
        if (target.kind !== 'issue' || principal.kind === 'system') return undefined
        return await issueTarget(
          ctx.services,
          (issueRegistry.defs as Record<string, AnyIssueCommandDef>).update!,
          { id: target.id },
          { capability: principal.capability, principal } satisfies IssueCaller,
        )
      },
      build: async (_input, target, principal, ctx) =>
        await planWorktreeRemoval(ctx.store, target.id as IssueId, principal),
    },
  },
})

export async function orderWorktreeRemoval(
  store: SessionStore,
  issueId: IssueId,
  principal: CommandPrincipal,
): Promise<{ ok: boolean; output: string }> {
  return await store.transact(async () => {
    const planned = await planWorktreeRemoval(store, issueId, principal)
    if ('kind' in planned)
      return { ok: false, output: 'message' in planned ? String(planned.message) : planned.kind }
    try {
      await createMachineCommand(store, {
        kind: WORKTREE_REMOVE_KIND,
        ...planned,
        onBehalfOf: onBehalfOfUser(principal) ?? undefined,
      })
      return { ok: true, output: 'worktree cleanup asked' }
    } catch (error) {
      if (!(error instanceof MachineCommandRefusedError)) throw error
      return { ok: false, output: error.refusal }
    }
  })
}

onCommandEnded(WORKTREE_REMOVE_KIND, endWorktreeRemove)
