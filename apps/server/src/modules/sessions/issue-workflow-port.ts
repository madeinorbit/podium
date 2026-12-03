import type {
  IssueId,
  IssueProjection,
  IssueRehomeTarget,
  MachineId,
  SessionId,
} from '@podium/model'
import type { CommandPrincipal } from '../../command-principal'

/**
 * Narrow issue capability used only by the L3 issue/session application
 * orchestrator. SessionLifecycle never stores this port: each atomic workflow
 * receives it explicitly from the orchestrator that owns the cross-feature
 * boundary.
 */
export interface SessionIssueWorkflowPort {
  ensureWorktree(
    issueId: IssueId,
    machineId?: MachineId,
  ): Promise<{ ok: boolean; output: string; worktreePath: string | null; issue: IssueProjection }>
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
  /** Write a resume's work-folder outcome on the issue (POD-7680). */
  settleResumeWorktree(
    issueId: IssueId,
    outcome: {
      machineId: MachineId
      repoPath: string
      path: string
      branch: string
      requestedBranch?: string
    },
  ): Promise<void>
  freeWorktreeKeepBranch(
    issueId: IssueId,
    principal: CommandPrincipal,
    options: { force: boolean },
  ): Promise<{ ok: boolean; output: string; worktreeFreed: boolean }>
  rehome(issueId: IssueId, where: IssueRehomeTarget): Promise<IssueProjection | null>
  recordSessionGitActivity?(
    sessionId: SessionId,
    input: { commits?: string[]; touched?: string[] },
  ): Promise<void>
}
