import type { IssueId, IssueProjection, IssueRehomeTarget, MachineId } from '@podium/model'
import type { CommandPrincipal } from '../../command-principal'

/**
 * Narrow issue capability used only by the L3 issue/session application
 * orchestrator. SessionLifecycle never stores this port: each atomic workflow
 * receives it explicitly from the orchestrator that owns the cross-feature
 * boundary.
 */
export interface SessionIssueWorkflowPort {
  /** The work folder a resume needs, from stored data only (POD-7680). */
  resumeWorktreePlan(
    issueId: IssueId,
    machineId?: MachineId,
  ): Promise<
    | {
        readonly ok: true
        readonly plan: {
          issueId: IssueId
          repoPath: string
          path: string
          branch: string
          fallback: { branch: string; path: string; startPoints: string[] }
        }
      }
    | { readonly ok: false; readonly reason: string }
  >
  freeWorktreeKeepBranch(
    issueId: IssueId,
    principal: CommandPrincipal,
    options: { force: boolean },
  ): Promise<{ ok: boolean; output: string; worktreeFreed: boolean | 'asked' }>
  rehome(issueId: IssueId, where: IssueRehomeTarget): Promise<IssueProjection | null>
}
