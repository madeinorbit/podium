import type { IssueService } from './issues/service'
import type { SessionIssueWorkflowPort } from './sessions/issue-workflow-port'
import type { SessionLifecycle, SessionLifecycleDeps } from './sessions/lifecycle'

/**
 * The issue workflow around a session's start, resume, resurrect and stop, in the machine
 * process. What an issue write does to its sessions (a close's stop, a delete, a restore) is a
 * row write any process makes (`issue-session-rows.ts`, POD-8156).
 */
export class IssueSessionLifecycle {
  constructor(
    private readonly deps: {
      issues: IssueService
      sessions: SessionLifecycle
    },
  ) {}

  /** The launch record has committed; its session's draft is the lifecycle's
   * own issue write, carrying the same accountable human as the session. */
  async draftForStart(
    ...[writer, input]: Parameters<NonNullable<SessionLifecycleDeps['draftForStart']>>
  ) {
    const { cwd, agentKind, ownerUserId, machineId } = input
    return (
      await this.deps.issues.attention.createDraftFor(
        writer,
        cwd,
        agentKind,
        undefined,
        { ownerUserId, createdByActor: ownerUserId, createdByOnBehalfOf: ownerUserId },
        machineId,
      )
    ).id
  }

  async discardUnlaunchedDraft(
    issueId: Parameters<IssueService['attention']['discardUnlaunchedDraft']>[0],
  ) {
    await this.deps.issues.attention.discardUnlaunchedDraft(issueId)
  }

  async recordParticipation(...args: Parameters<IssueService['attention']['recordParticipation']>) {
    await this.deps.issues.attention.recordParticipation(...args)
  }

  /**
   * The issue workflow as the session paths see it. A resume or a resurrect is
   * the server acting after a commit (the launch run, the lifecycle
   * controller), so a session's re-home writes the issue as `sessions.lifecycle`
   * (ADR 12 D9, POD-6601).
   */
  sessionWorkflow(): SessionIssueWorkflowPort {
    const workflow = this.deps.issues.gitWorkflow
    return {
      resumeWorktreePlan: async (...args) => await workflow.resumeWorktreePlan(...args),
      rehome: async (issueId, where) =>
        await workflow.rehome(this.deps.sessions.serverWriter, issueId, where),
    }
  }

  /** Resume a durable conversation under one visible issue/session workflow. */
  async resumeSession(input: Parameters<SessionLifecycle['resumeSession']>[0]) {
    return await this.deps.sessions.resumeSession(input, this.sessionWorkflow())
  }

  /** Recreate a freed issue worktree before respawning its parked session. */
  async resurrectSession(input: Parameters<SessionLifecycle['resurrectSession']>[0]) {
    return await this.deps.sessions.resurrectSession(input, this.sessionWorkflow())
  }

  /** Park one session and free its worktree without an asynchronous ordering hop. */
  async stopSession(input: Parameters<SessionLifecycle['stopSession']>[0]) {
    return await this.deps.sessions.stopSession(input, this.sessionWorkflow())
  }

  /** Stop every issue member before the single final worktree-free pass. */
  async stopIssue(input: Parameters<SessionLifecycle['stopIssue']>[0]) {
    const issueId = await this.deps.issues.reports.resolveRef(input.issueId)
    return await this.deps.sessions.stopIssue({ ...input, issueId }, this.sessionWorkflow())
  }
}
