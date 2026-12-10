import { createLogger } from '@podium/logger'
import {
  type IssueId,
  type IssueProjection,
  isIssueClosed,
  type UserId,
  type WorkspaceId,
} from '@podium/model'
import type { LedgerWriter } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import { systemPrincipal } from '../command-principal'
import type { SessionStore } from '../store'
import { afterCommit } from '../store/executor/executor'
import type { IssueService } from './issues/service'
import { IssueNotFound } from './issues/service/not-found'
import { freeWorktreeIfUnused } from './issues/worktree-free-command'
import type { HandoffCaller } from './sessions/handoff/ports'
import type { SessionIssueWorkflowPort } from './sessions/issue-workflow-port'
import type { SessionLifecycle, SessionLifecycleDeps } from './sessions/lifecycle'
import { ISSUE_SESSION_MOVING_TEXT, SessionMovingError } from './sessions/session-remove-command'

const log = createLogger('server:closed-issue-reaper')

export interface DeleteIssueResult {
  issue: IssueProjection
  deletedSessionIds: string[]
}

export interface RestoreIssueResult {
  issue: IssueProjection
  restoredSessionIds: string[]
}

/** What an issue delete or restore commits on: the command's own writer. */
type IssueLifecycleWriter = Pick<LedgerWriter, 'commit'>

export class IssueSessionLifecycle {
  /** One close cleanup per issue at a time: a second close while one runs joins it. */
  private readonly closedIssueStops = new Map<string, Promise<void>>()

  constructor(
    private readonly deps: {
      /** The workspace these issues and sessions belong to (POD-7483). */
      workspaceId: WorkspaceId
      /** The workspace's store: the close's free command is stored in it (POD-7674). */
      store: SessionStore
      issues: IssueService
      sessions: SessionLifecycle
      ledger: Pick<LedgerWriter, 'commit'>
      /** The issue revision arbitration, applied to a command's own writer. */
      arbitrate: (writer: IssueLifecycleWriter) => IssueLifecycleWriter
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
      freeWorktreeKeepBranch: async (...args) => await workflow.freeWorktreeKeepBranch(...args),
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
  /**
   * THE CLOSE (POD-7674; ADR 15 D2, D4, D5): what the server does after an issue was closed. It
   * asks no machine anything:
   *
   * - the closer's running sessions on the issue are parked: the row and its park command
   *   (POD-7756), and for a shell the shell table for a closed issue. The worktree is not looked
   *   at first: unsaved changes do not keep them running, because parking loses nothing;
   * - "free if unused" ({@link freeWorktreeIfUnused}) stores the worktree's `worktree.free`
   *   command when nothing uses the worktree any more. The daemon checks the disk, keeps a dirty
   *   worktree, and removes a clean one.
   *
   * The issue row is the authority: it is read again right before, so a close cleanup that runs
   * after a reopen does nothing. There is no sweep: a free waits for an offline machine as a
   * stored command, and a worktree still in use is asked about again when its last session ends.
   */
  async stopClosedIssue(input: {
    issueId: IssueId
    /** Whose sessions the close stops (POD-6287): the closer's, nobody else's. */
    closedBy?: UserId
  }): Promise<void> {
    // AFTER THE COMMIT, not inside the span [POD-3806]: the close must not wait for this, and a
    // read made from inside the close's span would join it as a savepoint. With no span open it
    // runs now.
    afterCommit(() => {
      void this.stopClosedIssueNow(input).catch((error) => {
        log.warn('closed issue cleanup failed', { err: error, issueId: input.issueId })
      })
    }, 'closed-issue-cleanup')
  }

  private async stopClosedIssueNow(input: { issueId: IssueId; closedBy?: UserId }): Promise<void> {
    let issueId: IssueId
    try {
      issueId = await this.deps.issues.reports.resolveRef(input.issueId)
    } catch (error) {
      log.warn('closed-issue cleanup could not resolve its issue', {
        err: error,
        issueId: input.issueId,
      })
      return
    }
    const inFlight = this.closedIssueStops.get(issueId)
    if (inFlight) return inFlight

    const task = (async (): Promise<void> => {
      const current = await this.deps.issues.reports.get(issueId)
      if (!current || current.deletedAt || !isIssueClosed(current)) return
      // ONLY THE CLOSER'S SESSIONS (POD-6287, MU-24). A close is the closer stopping their own
      // work on the task; another member's agent on it keeps running. A row closed by the server
      // stops the assignee's.
      const meta = input.closedBy ? undefined : await this.deps.issues.reports.getMeta(issueId)
      const ownedBy = input.closedBy ?? meta?.closedByUserId ?? meta?.ownerUserId
      log.info('closed issue stop requested', { issueId })
      const result = await this.stopIssue({
        issueId,
        ownedBy,
        closing: true,
        principal: systemPrincipal(this.deps.workspaceId, 'issue-close'),
      })
      if (!result.ok) {
        log.warn('closed issue cleanup refused', {
          issueId,
          cleanupReason: result.reason ?? 'unknown',
          stopped: result.stopped.length,
        })
      }
      // The issue's worktree, when nothing uses it any more: one stored command for its machine.
      // While a park of a session there is open this stores nothing; the park's end asks again.
      await freeWorktreeIfUnused(this.deps.store, issueId)
    })()
    this.closedIssueStops.set(issueId, task)
    void task
      .finally(() => {
        if (this.closedIssueStops.get(issueId) === task) this.closedIssueStops.delete(issueId)
      })
      .catch(() => {})
    return task
  }

  /** Carry the transport-derived caller through every handoff apply point. */
  async handoffSession(
    input: Parameters<SessionLifecycle['handoffSession']>[0],
    caller: HandoffCaller,
  ) {
    return await this.deps.sessions.handoffSession(input, caller, this.sessionWorkflow())
  }
  /** Soft-delete an issue and tombstone all of its local member sessions.
   *  Both durable entity changes land in one ledger transaction, with each
   *  session's `session.remove` (POD-8066); broadcasts follow the commit. */
  async deleteIssue(
    writer: IssueLifecycleWriter,
    id: string,
    /** Whose sessions the deletion ends (POD-6287, MU-24): the deleter's own.
     *  Another member's session on the task keeps running. Absent, for the
     *  server's own deletions: every member session. */
    by?: UserId,
  ): Promise<DeleteIssueResult> {
    // Membership and no-op results use durable facts, without report joins.
    const current = await this.deps.issues.reports.getMeta(id)
    if (!current) throw new IssueNotFound(id)
    if (current.deletedAt)
      return {
        issue: await this.deps.issues.reports.store.projection(current),
        deletedSessionIds: [],
      }

    const sessionPlan = await this.deps.sessions.prepareIssueSessionDelete(
      current.id,
      current.worktreePath,
      by,
    )
    const issuePlan = await this.deps.issues.crud.prepareSoftDelete(current.id)

    try {
      await this.deps.arbitrate(writer).commit({
        // Rows only (POD-8066): the sessions' tombstones, their saved exits and their
        // `session.remove` commands, with the issue's delete. The machine process's session
        // follower tears its resident copies down from the tombstones.
        write: async (scope) => {
          await sessionPlan.write(scope)
          await issuePlan.write(scope)
        },
        apply: (_result, changes) => {
          const ledgerCursor = changes.at(-1)?.seq
          if (ledgerCursor === undefined) {
            throw new Error('issue/session delete committed no changes')
          }
          sessionPlan.apply(changes, ledgerCursor)
        },
      })
    } catch (err) {
      // A session of the issue under an open move: nothing was deleted (POD-8066 point 10).
      if (err instanceof SessionMovingError)
        throw new TRPCError({ code: 'CONFLICT', message: ISSUE_SESSION_MOVING_TEXT, cause: err })
      throw err
    }
    // The two BROADCASTS are mechanism 3, not mechanism 1, and they are
    // registered separately for that reason: a fan-out failure is an external
    // effect nobody waits for, and routing it through the commit application
    // above would report a socket problem as a divergent projection.
    afterCommit(async () => {
      this.deps.sessions.broadcastSessions()
      await issuePlan.publish()
    }, 'issue-session-delete-broadcast')

    return { issue: issuePlan.wire(), deletedSessionIds: sessionPlan.sessionIds }
  }
  /** Restore an issue and the exact sessions tombstoned by its deletion. Session
   *  metadata returns as exited because the deletion deliberately killed the PTY;
   *  resumable sessions can then be started through the normal resurrection path. */
  async restoreIssue(writer: IssueLifecycleWriter, id: string): Promise<RestoreIssueResult> {
    // No-op restores return the same normalized shape as committed ones.
    const current = await this.deps.issues.reports.getMeta(id)
    if (!current) throw new IssueNotFound(id)
    if (!current.deletedAt)
      return {
        issue: await this.deps.issues.reports.store.projection(current),
        restoredSessionIds: [],
      }

    const sessionPlan = await this.deps.sessions.prepareIssueSessionRestore(current.id)
    const issuePlan = await this.deps.issues.crud.prepareRestore(current.id)

    await this.deps.arbitrate(writer).commit({
      write: async (scope) => {
        await sessionPlan.write(scope)
        await issuePlan.write(scope)
      },
      // The same argument as the delete above, in the other direction: the
      // restore's apply INSTALLS runtime sessions and reloads the session state,
      // and installing a live session for a restore the enclosing span can still
      // roll back leaves the map holding sessions no row backs [POD-3366].
      apply: (_result, changes) => {
        const ledgerCursor = changes.at(-1)?.seq
        if (ledgerCursor === undefined) {
          throw new Error('issue/session restore committed no changes')
        }
        sessionPlan.apply(changes, ledgerCursor)
      },
    })
    afterCommit(async () => {
      this.deps.sessions.broadcastSessions()
      await issuePlan.publish()
    }, 'issue-session-restore-broadcast')

    return {
      issue: issuePlan.wire(),
      restoredSessionIds: sessionPlan.sessionIds,
    }
  }
}
