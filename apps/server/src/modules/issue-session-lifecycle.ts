import { createLogger } from '@podium/logger'
import {
  type IssueId,
  type IssueProjection,
  isIssueClosed,
  type UserId,
  type WorkspaceId,
} from '@podium/model'
import type { LedgerWriter } from '@podium/sync'
import { systemPrincipal } from '../command-principal'
import { afterCommit } from '../store/executor/executor'
import { ClosedIssueRefusals } from './closed-issue-refusals'
import type { IssueService } from './issues/service'
import { IssueNotFound } from './issues/service/not-found'
import type { HandoffCaller } from './sessions/handoff/ports'
import type { SessionIssueWorkflowPort } from './sessions/issue-workflow-port'
import type { SessionLifecycle, SessionLifecycleDeps } from './sessions/lifecycle'

const log = createLogger('server:closed-issue-reaper')

/** The periodic backstop for a close frame lost while the owning daemon was offline. */
export const CLOSED_ISSUE_SWEEP_INTERVAL_MS = 15 * 60_000

type ClosedIssueSweepReason = 'close' | 'startup' | 'periodic'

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
  private readonly closedIssueStops = new Map<string, Promise<void>>()
  /** Refused closed issues the sweep sits out, by refusal (POD-7036). */
  private readonly closedIssueRefusals = new ClosedIssueRefusals()
  private closedIssueSweepTimer: ReturnType<typeof setInterval> | undefined
  /** True while a closed-issue sweep is running — see {@link sweepClosedIssues}. */
  private sweepingClosedIssues = false
  /** Set by dispose so a startup pass still in flight cannot arm the interval afterwards. */
  private disposed = false

  constructor(
    private readonly deps: {
      /** The workspace these issues and sessions belong to (POD-7483). */
      workspaceId: WorkspaceId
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
      ensureWorktree: async (...args) => await workflow.ensureWorktree(...args),
      resumeWorktreePlan: async (...args) => await workflow.resumeWorktreePlan(...args),
      settleResumeWorktree: async (...args) => await workflow.settleResumeWorktree(...args),
      freeWorktreeKeepBranch: async (...args) => await workflow.freeWorktreeKeepBranch(...args),
      rehome: async (issueId, where) =>
        await workflow.rehome(this.deps.sessions.serverWriter, issueId, where),
      recordSessionGitActivity: async (...args) => await workflow.recordSessionGitActivity(...args),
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
   * Stop a closed issue through the same no-force path as `podium issue stop`.
   *
   * The issue row is the authority for the decision, not process age or a
   * daemon-local phase. Re-reading immediately before the action prevents a
   * queued close cleanup from stopping work that was reopened before it ran.
   * Dirty worktrees preserve the existing refusal and remain recoverable.
   */
  async stopClosedIssue(input: {
    issueId: IssueId
    reason: ClosedIssueSweepReason
    /** Whose sessions the close stops (POD-6287): the closer's, nobody else's. */
    closedBy?: UserId
  }): Promise<void> {
    // AFTER THE COMMIT, not inside the span [POD-3806]. The `void` is the point
    // of this method — the close must not wait for worktree work — but under the
    // async store executor the tail's first read JOINS the span the close is
    // running inside, as a savepoint: the close's next statement addresses a
    // frame with an open child and is refused, and once the span closes every
    // read the cleanup makes is refused as stale and swallowed into the warning
    // below. The issue closes and its sessions are never stopped.
    //
    // Still fire-and-forget, and still not awaited by the closer. With no span
    // open it runs now, exactly as before.
    afterCommit(() => {
      void this.stopClosedIssueNow(input).catch((error) => {
        log.warn('closed issue cleanup failed', { err: error, issueId: input.issueId })
      })
    }, 'closed-issue-cleanup')
  }

  private async stopClosedIssueNow(input: {
    issueId: IssueId
    reason: ClosedIssueSweepReason
    closedBy?: UserId
  }): Promise<void> {
    let issueId: IssueId
    try {
      issueId = await this.deps.issues.reports.resolveRef(input.issueId)
    } catch (error) {
      log.warn('closed-issue cleanup could not resolve its issue', {
        err: error,
        issueId: input.issueId,
        reason: input.reason,
      })
      return await Promise.resolve()
    }
    const inFlight = this.closedIssueStops.get(issueId)
    if (inFlight) return inFlight

    const task = (async (): Promise<void> => {
      const current = await this.deps.issues.reports.get(issueId)
      if (!current || current.deletedAt || !isIssueClosed(current)) return
      // ONLY THE CLOSER'S SESSIONS (POD-6287, MU-24). A close is the closer
      // stopping their own work on the task; another member's agent on it
      // keeps running. The sweep, which has no caller, reads the closer off
      // the row; a row closed before that was recorded, or by the server,
      // stops the assignee's.
      const meta = input.closedBy ? undefined : await this.deps.issues.reports.getMeta(issueId)
      const ownedBy = input.closedBy ?? meta?.closedByUserId ?? meta?.ownerUserId
      // The close itself is worth a line; a sweep's ask is routine (POD-7036).
      if (input.reason === 'close')
        log.info('closed issue stop requested', { issueId, reason: input.reason })
      else log.debug('closed issue stop requested', { issueId, reason: input.reason })
      const result = await this.stopIssue({
        issueId,
        ownedBy,
        // ONLY THE CLOSE ITSELF RE-REAPS [POD-3845]. `reapParked` is the sole
        // way `stopSession` ends the process of a row that is ALREADY parked
        // (session-teardown.ts; since POD-7756 a park command, stored only when
        // the session has none open), so asking for it on every sweep
        // pass re-killed every parked session on every closed issue, every 15
        // minutes: 19,039 kill frames in three hours on this box, bunched into
        // ~11 runs of several hundred a minute, 99.9% of them delivered to a
        // CONNECTED daemon with nothing left to kill. Each burst wedged the
        // daemon for tens of seconds. It is not lost-frame repair — it re-kills
        // the already-dead over a live socket.
        //
        // The close keeps it, and that is the case it was introduced for. This
        // is a persisted server close intent, not an agent's interactive stop
        // request. Do not defer the closing session's kill as a self-stop: this
        // callback has no reply-finalization hook, and leaving that child alive
        // is the regression this consumer exists to remove.
        //
        // The boot pass stops re-reaping too. A close for an OFFLINE machine
        // loses nothing to a server restart: its park is a stored machine
        // command that waits for the machine (POD-7756).
        reapParked: input.reason === 'close',
        principal: systemPrincipal(
          this.deps.workspaceId,
          input.reason === 'close' ? 'issue-close' : 'closed-issue-sweep',
        ),
      })
      // A worktree the final pass could not free is refused too: the issue
      // stays a candidate, and asking again changes nothing until it does.
      const refusal = !result.ok
        ? (result.reason ?? 'unknown')
        : !result.worktreeFreed && result.reason
          ? result.reason
          : undefined
      if (refusal === undefined) {
        this.closedIssueRefusals.succeeded(issueId)
        return
      }
      // LOGGED ONCE PER CHANGE (POD-7036): the same refusal again is the
      // same dirty worktree, and the sweep now sits it out (see
      // `closed-issue-refusals.ts`) rather than repeating the line.
      const changed = this.closedIssueRefusals.refusedWith(issueId, refusal)
      if (!result.ok && changed) {
        const cleanupReason = refusal
        log.warn('closed issue cleanup refused', {
          issueId,
          reason: input.reason,
          cleanupReason,
          stopped: result.stopped.length,
        })
      }
    })()
    this.closedIssueStops.set(issueId, task)
    void task
      .finally(() => {
        if (this.closedIssueStops.get(issueId) === task) this.closedIssueStops.delete(issueId)
      })
      .catch(() => {})
    return task
  }

  private async sweepClosedIssues(reason: Exclude<ClosedIssueSweepReason, 'close'>): Promise<void> {
    // SINGLE-FLIGHT (POD-3258). This one is not waiting for the async store to
    // become a hazard — it already awaits per issue inside the loop, so the
    // startup pass and the first periodic tick can be in the list at the same
    // time on any slow boot. Both would then call `stopClosedIssueNow` for the
    // same issue against the snapshot they each took before the other's stops
    // landed. Skipped, not queued: the sweep is a backstop over durable issue
    // state, so anything a dropped tick would have stopped is still closed and
    // still there for the next one.
    if (this.sweepingClosedIssues) return
    this.sweepingClosedIssues = true
    try {
      let candidates: IssueId[]
      try {
        candidates = await this.closedIssueSweepCandidates()
      } catch (error) {
        log.warn('closed issue sweep could not list issues', { err: error, reason })
        return
      }
      // A REFUSED ISSUE SITS OUT, AND A PASS IS CAPPED (POD-7036): see
      // `closed-issue-refusals.ts` for what the back-off forgets and when.
      for (const issueId of this.closedIssueRefusals.beginPass(candidates)) {
        await this.stopClosedIssueNow({ issueId, reason })
      }
    } finally {
      this.sweepingClosedIssues = false
    }
  }

  /**
   * The closed issues with anything left to stop [POD-3845].
   *
   * The sweep used to hand EVERY listed issue to `stopClosedIssueNow`, and each
   * one costs a `resolveRef` plus an `issues.get`, and then — for the closed
   * ones — an `issueAccess.getMeta` and a `view.listForIssue` inside
   * `stopIssue`. On this box that was 2,477 closed issues walked every 15
   * minutes to act on a handful; filtered, it is 80.
   *
   * "Anything left to do" is two facts, both already in hand:
   *
   *  - a worktree still attached (the sweep's final pass frees it), or
   *  - a member session that is not already parked.
   *
   * MEMBERSHIP, and why the explicit `issueId` alone is the whole answer here:
   * `isIssueMember` falls back to cwd containment in the issue's worktree only
   * for a session with no explicit attachment — and an issue with a worktree is
   * a candidate by the first clause regardless. So the only issues this set has
   * to decide are the worktree-less ones, where membership IS the explicit id.
   *
   * ONE PASS, NOT ONE QUESTION PER ISSUE. Asking the session map per issue
   * reintroduces exactly the per-issue cost being removed (~4,100 sessions x
   * ~2,500 issues). `runningSessionFacts()` is the cheap read — plain field
   * copies off the resident running sessions, no I/O at all (an unparked
   * session is a running one, POD-6160) — so the set is built once and the
   * issue loop is then a lookup.
   */
  private async closedIssueSweepCandidates(): Promise<IssueId[]> {
    const unparked = new Set<string>()
    for (const facts of this.deps.sessions.runningSessionFacts()) {
      if (!facts.issueId) continue
      unparked.add(facts.issueId)
    }
    // The snapshot decides CANDIDACY only. `stopClosedIssueNow` still re-reads
    // the row immediately before acting, so an issue reopened since the list
    // is still not stopped — that re-read is the authority, not this filter.
    // Since POD-6191 the closed issues with a worktree or one of these members
    // are read in SQL, not filtered out of a report for every issue.
    return await this.deps.issues.reports.closedWithWork(unparked)
  }

  /** Start the boot pass and the bounded periodic backstop exactly once. */
  startClosedIssueSweep(): void {
    if (this.closedIssueSweepTimer) return
    // OFF THE LISTEN PATH, and the periodic tick armed only once the startup
    // pass is done.
    //
    // Both halves matter. The interval must not be armed while the startup pass
    // is still running: the single-flight guard (POD-3258) would correctly skip
    // that first tick and the sweep would silently not happen. But awaiting the
    // startup pass from boot is worse — it walks every closed issue, and each one
    // that cannot reach a daemon costs a git-request timeout. On a real database
    // that is thousands of issues before the server would ever listen, so the
    // server appears to hang on start with no error (POD-3684 fixed the ordering
    // and introduced this; the ordering fix stays, the blocking does not).
    //
    // Chaining gives both: boot returns immediately, and the interval is armed
    // from the startup pass's own completion rather than racing it.
    void this.sweepClosedIssues('startup')
      .catch((error) => {
        log.warn('closed issue startup sweep failed', { err: error })
      })
      .finally(() => {
        if (this.closedIssueSweepTimer || this.disposed) return
        this.closedIssueSweepTimer = setInterval(() => {
          void this.sweepClosedIssues('periodic').catch((error) => {
            log.warn('closed issue periodic sweep failed', { err: error })
          })
        }, CLOSED_ISSUE_SWEEP_INTERVAL_MS)
        this.closedIssueSweepTimer.unref?.()
      })
  }

  dispose(): void {
    this.disposed = true
    if (this.closedIssueSweepTimer) clearInterval(this.closedIssueSweepTimer)
    this.closedIssueSweepTimer = undefined
  }

  /** Carry the transport-derived caller through every handoff apply point. */
  async handoffSession(
    input: Parameters<SessionLifecycle['handoffSession']>[0],
    caller: HandoffCaller,
  ) {
    return await this.deps.sessions.handoffSession(input, caller, this.sessionWorkflow())
  }
  /** Soft-delete an issue and tombstone all of its local member sessions.
   *  Both durable entity changes land in one ledger transaction; PTY teardown and
   *  broadcasts happen only after the commit succeeds. */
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

    await this.deps.arbitrate(writer).commit({
      write: async (scope) => {
        await sessionPlan.write(scope)
        await issuePlan.write(scope)
      },
      // THE RUNTIME HALF WAITS FOR THE OUTERMOST COMMIT [POD-3366]. It used to
      // run on the statement after this call, and when a caller already has a
      // span open that statement is on the success path of a SAVEPOINT release,
      // not of a commit. What it does is irreversible — `removeSessionRuntime`
      // detaches every client and the PTY — so running it while the tombstone
      // can still be rolled back tears down a session the database keeps.
      //
      // Deferring is also the right answer for the in-window reader, which here
      // is anything listing sessions inside the enclosing span: it sees the
      // session still alive, and if that span rolls back the session IS still
      // alive, so the map was right the whole time.
      apply: (_result, changes) => {
        const ledgerCursor = changes.at(-1)?.seq
        if (ledgerCursor === undefined) {
          throw new Error('issue/session delete committed no changes')
        }
        sessionPlan.apply(changes, ledgerCursor)
      },
    })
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
