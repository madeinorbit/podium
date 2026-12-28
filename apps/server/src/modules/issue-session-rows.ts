/**
 * AN ISSUE'S SESSIONS, BY ROW (POD-8156; design POD-8105 2.5 and 8, task 7).
 *
 * What an issue write does to the issue's sessions, in any process, with no session object: the
 * close's stop of the closer's running sessions and its worktree free, `issues.stop`, the
 * delete's tombstones and the restore's rows. Each is a row write (and, for a running session,
 * its `session.park` or `session.remove` command) in the issue write's transaction:
 *
 * - STOP (`stop-rows.ts`, POD-8069): each member's row parked and its park command stored, then
 *   "free if unused" for the issue's worktree.
 * - DELETE (POD-8066): the members' tombstones, their saved exits and their `session.remove`
 *   commands, with the issue's own delete.
 * - RESTORE (POD-8313): the sessions the delete tombstoned come back as `exited` rows, the
 *   named exception statement (`restoreSessionsOfIssue`); a removal still waiting on the server
 *   is cancelled.
 *
 * The machine process learns each of these through its `SessionFollower`: a parked or
 * tombstoned row drops its resident copy; a restored row is parked, and the next lease
 * materializes it. Client apps learn them from Sync.
 *
 * Database only: no import from `live/`, no `Session`.
 */

import {
  type IssueId,
  type IssueProjection,
  isIssueClosed,
  type SessionId,
  type UserId,
  type WorkspaceId,
} from '@podium/model'
import type { LedgerWriter, WriteScope } from '@podium/sync'
import { type CommandPrincipal, systemPrincipal } from '../command-principal'
import type { SessionStore } from '../store'
import { afterCommit } from '../store/executor/executor'
import type { IssueService } from './issues/service'
import { IssueNotFound } from './issues/service/not-found'
import { endStartWait } from './sessions/clone-start'
import { releaseQueuedInput, type SessionMailEnds } from './sessions/custody-command'
import type { SessionRecordReads } from './sessions/records'
import {
  cancelWaitingRemovals,
  cancelWaitingSessionCommands,
  removeSessionRows,
} from './sessions/session-remove-command'
import { ownedSessions } from './sessions/session-teardown'
import { type StopRowsPorts, stopIssueRows } from './sessions/stop-rows'

export interface DeleteIssueResult {
  issue: IssueProjection
  deletedSessionIds: string[]
}

export interface RestoreIssueResult {
  issue: IssueProjection
  restoredSessionIds: string[]
}

/** What an issue delete or restore commits on: the command's own writer. */
type IssueRowsWriter = Pick<LedgerWriter, 'commit'>

/** The stops commit on the caller's writer (`stopIssue`, `stopClosedIssue`), never their own. */
export interface IssueSessionRowsDeps extends Omit<StopRowsPorts, 'writer'> {
  /** The workspace these issues and sessions belong to (POD-7483). */
  readonly workspaceId: WorkspaceId
  readonly store: SessionStore
  readonly issues: Pick<IssueService, 'reports' | 'crud'>
  /** An issue's member sessions, from rows (POD-6160). */
  readonly records: Pick<SessionRecordReads, 'issueMembers'>
  /** The issue revision arbitration, applied to a command's own writer. */
  readonly arbitrate: (writer: IssueRowsWriter) => IssueRowsWriter
  /** End the mail of stopped sessions whose issue ended, in the end's transaction (POD-9031). */
  readonly endMailOfStoppedSessions?: SessionMailEnds['stoppedSessions']
  /** Fail the mail still waiting for removed sessions, in the removal's transaction (POD-4816). */
  failMessagesToRemovedSessions?(
    scope: WriteScope,
    sessionIds: readonly SessionId[],
    opts?: { endedIssueId?: IssueId; notifyOwnersPrompt?: boolean },
  ): Promise<void>
}

/** The input of an issue's stop (`issues.stop`, a close's stop). */
export interface IssueStopInput {
  issueId: IssueId
  force?: boolean
  callerSessionId?: SessionId
  closing?: boolean
  principal?: CommandPrincipal
  /** Only this member's sessions (POD-6287). */
  ownedBy?: UserId
}

export class IssueSessionRows {
  constructor(private readonly deps: IssueSessionRowsDeps) {}

  /**
   * Stop every member (or `ownedBy`'s) of an issue, then free its worktree if unused, in the
   * transaction of the command's `writer`.
   */
  async stopIssue(writer: IssueRowsWriter, input: IssueStopInput) {
    const issueId = await this.deps.issues.reports.resolveRef(input.issueId)
    return await stopIssueRows({ ...this.deps, writer }, { ...input, issueId })
  }

  /**
   * THE CLOSE (POD-7674; ADR 15 D2, D4, D5), in the close's transaction (`IssueCrud.update`'s
   * `afterWrite`): the closer's running sessions on the issue are parked (the row and its park
   * command, POD-7756), and "free if unused" stores the worktree's `worktree.free` command when
   * nothing uses it any more. The issue row is read again here, so a close that a reopen undid
   * stops nothing.
   */
  async stopClosedIssue(
    writer: IssueRowsWriter,
    input: {
      issueId: IssueId
      /** Whose sessions the close stops (POD-6287): the closer's, nobody else's. */
      closedBy?: UserId
    },
  ): Promise<void> {
    const issueId = await this.deps.issues.reports.resolveRef(input.issueId)
    const current = await this.deps.store.issues.getIssue(issueId)
    if (!current || current.deletedAt || !isIssueClosed(current)) return
    await this.stopIssue(writer, {
      issueId,
      ownedBy: input.closedBy ?? current.closedByUserId ?? current.ownerUserId ?? undefined,
      closing: true,
      principal: systemPrincipal(this.deps.workspaceId, 'issue-close'),
    })
    await this.endIssueMail(writer, issueId)
  }

  /**
   * THE ISSUE ENDED, AND SO DOES THE MAIL OF ITS STOPPED SESSIONS (POD-9031), in the close's or
   * the archive's transaction. Every member session that is not running (a stop just parked it,
   * or it was parked before) will never take its queued rows: each is released, and each open
   * message bound to it ends with its sender's notice, those a machine was given once that
   * machine says whether typing started. A member still running (another person's) keeps its
   * mail. Keyed on the issue, never on a stop reason: an archive parks with `parent` too.
   */
  async endIssueMail(writer: IssueRowsWriter, issueRef: IssueId | string): Promise<void> {
    const ends = this.deps.endMailOfStoppedSessions
    if (!ends) return
    const issueId = await this.deps.issues.reports.resolveRef(issueRef)
    const issue = await this.deps.store.issues.getIssue(issueId)
    if (!issue) return
    const members = await this.deps.records.issueMembers(
      issue.worktreePath ?? null,
      issue.id,
      'endIssueMail',
    )
    if (members.length === 0) return
    const rows = await this.deps.store.sessions.getSessions(members.map((m) => m.sessionId))
    const stopped = [...rows.values()]
      .filter((row) => !row.deletedAt && row.status !== 'live' && row.status !== 'starting')
      .map((row) => row.id)
    if (stopped.length === 0) return
    await writer.commit({
      write: async (scope) =>
        await releaseQueuedInput(this.deps.store, scope, { stoppedSessions: ends }, stopped, {
          why: 'issue-ended',
          endedIssueId: issue.id,
        }),
    })
  }

  /**
   * Soft-delete an issue and tombstone its member sessions (`by`'s only, POD-6287, MU-24; all,
   * for the server's own deletions), with each session's `session.remove` (POD-8066), in ONE
   * transaction of `writer`.
   */
  async deleteIssue(writer: IssueRowsWriter, id: string, by?: UserId): Promise<DeleteIssueResult> {
    const current = await this.deps.issues.reports.getMeta(id)
    if (!current) throw new IssueNotFound(id)
    if (current.deletedAt)
      return {
        issue: await this.deps.issues.reports.store.projection(current),
        deletedSessionIds: [],
      }
    const sessionIds = await this.membersToDelete(current.id, current.worktreePath, by)
    const { result: issuePlan } = await this.deps.arbitrate(writer).commit({
      write: async (scope) => {
        await this.writeSessionDeletes(scope, current.id, sessionIds)
        // Drafted after the sessions' deletes: the end of a run they cancel puts the issue's
        // planned worktree back, which moves the issue's revision (POD-9289).
        const plan = await this.deps.issues.crud.prepareSoftDelete(current.id)
        await plan.write(scope)
        return plan
      },
    })
    afterCommit(async () => await issuePlan.publish(), 'issue-session-delete-broadcast')
    return { issue: issuePlan.wire(), deletedSessionIds: sessionIds }
  }

  /**
   * Restore an issue and the exact sessions tombstoned by its deletion, in ONE transaction of
   * `writer`. The sessions come back `exited` (the deletion ended their runtime); a resumable
   * one is started again through the normal resurrection path.
   */
  async restoreIssue(writer: IssueRowsWriter, id: string): Promise<RestoreIssueResult> {
    const current = await this.deps.issues.reports.getMeta(id)
    if (!current) throw new IssueNotFound(id)
    if (!current.deletedAt)
      return {
        issue: await this.deps.issues.reports.store.projection(current),
        restoredSessionIds: [],
      }
    const { store } = this.deps
    const rows = await store.sessions.loadDeletedSessionsForIssue(current.id)
    const issuePlan = await this.deps.issues.crud.prepareRestore(current.id)
    await this.deps.arbitrate(writer).commit({
      write: async (scope) => {
        // A removal that still waits on the server is cancelled: the session is not ended when
        // its machine comes back. One handed over runs (POD-8066 point 8).
        for (const row of rows) await cancelWaitingRemovals(store, row.id)
        await store.sessions.restoreDeletedForIssue(scope, current.id)
        await issuePlan.write(scope)
      },
    })
    afterCommit(async () => await issuePlan.publish(), 'issue-session-restore-broadcast')
    return { issue: issuePlan.wire(), restoredSessionIds: rows.map((row) => row.id) }
  }

  /** Every member, parked ones included; a deletion by a person ends only theirs. */
  private async membersToDelete(
    issueId: IssueId,
    worktreePath: string | null,
    ownedBy: UserId | undefined,
  ): Promise<SessionId[]> {
    const members = (
      await this.deps.records.issueMembers(worktreePath, issueId, 'deleteIssue')
    ).map((subject) => ({ sessionId: subject.sessionId }))
    const owned =
      ownedBy === undefined ? members : await ownedSessions(this.deps.store, members, ownedBy)
    return owned.map((s) => s.sessionId)
  }

  /**
   * ROWS ONLY (POD-8066; `session-remove-command.ts` states the order). Each session's
   * `session.remove` ends its process and KEEPS its binding: the issue's restore can bring the
   * session back.
   */
  private async writeSessionDeletes(
    scope: WriteScope,
    issueId: IssueId,
    sessionIds: readonly SessionId[],
  ): Promise<void> {
    const { store } = this.deps
    const deletedAt = new Date(this.deps.now()).toISOString()
    for (const sessionId of sessionIds) await cancelWaitingSessionCommands(store, sessionId)
    // The messages still waiting for these sessions end with them, and their senders are told,
    // in this same write (POD-4816).
    await this.deps.failMessagesToRemovedSessions?.(scope, sessionIds, { endedIssueId: issueId })
    // A start that waits for its repository's clone never had a run (POD-8115).
    const noProcess = new Set<SessionId>()
    for (const sessionId of sessionIds)
      if (await endStartWait(store, scope, sessionId)) noProcess.add(sessionId)
    await removeSessionRows(store, scope, {
      sessionIds,
      deletedAt,
      source: 'issue',
      deletedByIssueId: issueId,
      retire: false,
      noProcess,
    })
    for (const sessionId of sessionIds) {
      await store.sync.deleteQueuedMessagesForSession(sessionId)
      // The session's turn hop goes with its queue (POD-7911, design POD-7834 D6).
      await store.messages.clearTurnHop(sessionId)
    }
  }
}
