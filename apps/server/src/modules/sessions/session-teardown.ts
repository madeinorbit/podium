/**
 * ENDING A SESSION (POD-1396, from POD-1385's god-object audit).
 *
 * One job: take a live (or already-parked) session and tear it down in one of
 * four ways that differ ONLY in what survives. That survival table is the whole
 * design, and it lives here so a reader cannot collapse two of the operations:
 *
 * | operation          | process     | worktree           | branch | transcript | row          | resume ref |
 * | ------------------ | ----------- | ------------------ | ------ | ---------- | ------------ | ---------- |
 * | `hibernateSession` | killed      | **kept**           | kept   | kept       | kept         | **required** — refuses without one rather than silently becoming a kill |
 * | `stopSession`      | killed      | **freed** when safe| kept   | kept       | kept         | kept       |
 * | `stopIssue`        | all killed  | freed              | kept   | kept       | kept         | kept       |
 * | `killSession`      | killed      | —                  | —      | kept       | **tombstoned** | —        |
 *
 * Stop / hibernate / park cluster. Row-tombstone kill lives in
 * {@link SessionKill} (`session-kill.ts`) so this file stays under the
 * 600-line review signal. The survival table still names all four operations.
 *
 * Methods that call each other here: `stopSession`, `finalizeDeferredStopKill`,
 * `stopIssue`, `parkArchivedSession`.
 *
 * EVERY PARK IS ONE MACHINE COMMAND (POD-7756; ADR 15 D4, D5). The row is
 * written and one `session.park` command is stored for the session's machine
 * ({@link orderPark}, `park-command.ts`), in the row's transaction where the
 * caller writes one. The command waits for an offline machine; the daemon ends
 * the process and reports one result. A park is ordered, not confirmed: callers
 * answer once both are stored, and nothing here waits for the machine.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS MODULE DOES NOT DECIDE
 * ---------------------------------------------------------------------------
 *
 * Whether a session *may* be parked. The daemon decides that where the data is
 * (POD-7681); a hibernate ordered here by a person or by the server parks a session
 * that is running, has a resume reference and is not mid-turn, with no proof
 * (POD-7757).
 *
 * Dispose: none. No timer, loop, or async work is owned here. Park commands
 * are stored rows; bus emits are fire-and-forget through ports.
 */

import type { IssueId, SessionId, SessionMeta, UserId } from '@podium/model'
import { AUTO_ARCHIVE_READ_WINDOW_MS } from '@podium/protocol'
import type { WriteScope } from '@podium/sync'
import type { AutoContinueController } from '../../auto-continue'
import { type CommandPrincipal, systemPrincipal } from '../../command-principal'
import type { ClientRegistry } from '../../gateway/client-registry'
import { sessionsForIssue } from '../../issue-util'
import type { SessionStore } from '../../store'
import type { EventBus } from '../bus'
import type { DurableIssueAccessIndex } from '../issues/access-index'
import type { MachinesService } from '../machines/service'
import type { SessionFacts } from './facts'
import type { SessionIssueWorkflowPort } from './issue-workflow-port'
import { WISH_MOVED, WishMovedError, wishStillPending } from './lifecycle-wish'
import type { SessionObserverIdentity } from './observer-identity'
import { orderPark, type ParkTarget } from './park-command'
import type { SessionRepository } from './repository'
import type { SessionResidency } from './residency'
import type { Session } from './session'
import type { SessionActivity } from './session-activity'
import type { SessionWriter } from './session-lifecycle-types'
import type { SessionStateService } from './session-state/service'
import {
  type StopRowsInput,
  type StopRowsResult,
  stopIssueRows,
  stopSessionRows,
} from './stop-rows'
import type { SessionView } from './view'

/** Only the ledger face killSession needs — avoids importing lifecycle for a type. */
/**
 * Ports across the lifecycle boundary. Measured, not guessed — every member is
 * already a collaborator or an existing port on SessionLifecycle. None of them
 * reaches into another module's internals.
 */
export interface SessionTeardownPorts {
  store: SessionStore
  /** Holds a parked member resident while it is stopped (POD-6160 D2f). */
  view: SessionView
  repository: SessionRepository
  /** Its writes are the server's, after a commit (`sessions.lifecycle`, POD-6601). */
  writer: SessionWriter
  autoContinue: Pick<AutoContinueController, 'onSessionGone'>
  /** Live session map. Shared by reference with lifecycle; this module deletes. */
  sessions: Map<SessionId, Session>
  now(): number
  /** Worktree occupancy, from memory [POD-3857]: the free guard asks which
   *  RUNNING sessions sit inside a path, and every running session is resident
   *  (POD-6160). */
  setArchived(input: { sessionId: SessionId; archived: boolean }): Promise<void>
  rearmUnread(sessionId: SessionId): Promise<void>
  broadcastSessions(): void
  /** Fail every message still waiting for sessions that stopped unresumably
   *  (POD-5284): parked as `exited` with no resume ref, their durable queue
   *  will never deliver — like a removal, but the row stays. Hibernated
   *  sessions keep their queue for resume. Absent in fixtures without a
   *  message ledger. */
  failMessagesToRemovedSessions?: (
    scope: WriteScope,
    sessionIds: readonly SessionId[],
    opts?: { endedIssueId?: IssueId; notifyOwnersPrompt?: boolean },
  ) => Promise<void>
  /**
   * The saved reading `session.activity`'s value, whatever its state (POD-8050), read in the
   * caller's transaction: the stop rule's input (POD-8055). Absent (fixtures): a stop moves no
   * last-active time.
   */
  savedActivity?(sessionId: SessionId): Promise<Pick<SessionActivity, 'activityAt'> | undefined>
  /** Issue meta / cwd ownership for stop/stopIssue. */
  /** The issue's installed projection for the auto-archive parent check: the
   *  NORMALIZED record only (POD-4971), read by key rather than out of every
   *  issue's (POD-6156). */
  installedIssueProjection(
    issueId: string,
  ): Promise<{ id: string; parentId?: string | null } | undefined>
}

export class SessionTeardown {
  constructor(private readonly ports: SessionTeardownPorts) {}

  /**
   * Settle mail orphaned by an unresumable park (POD-5284).
   *
   * A session parked as `exited` (non-shell, no resume ref) will never
   * deliver: the sweep never re-pushes `dispatched`, and teardown
   * abandonment skips durable rows for a next owner that will never come.
   * Fail those messages and drop their queue rows, like a removal does —
   * the row stays inspectable. Hibernated sessions (resumable) keep theirs.
   */
  private async failUnresumableMessages(
    writer: SessionWriter,
    sessionId: SessionId,
    opts: { notifyOwnersPrompt?: boolean } = {},
  ): Promise<void> {
    const parked = this.ports.sessions.get(sessionId)
    if (!parked || parked.status !== 'exited' || parked.agentKind === 'shell') return
    const fail = this.ports.failMessagesToRemovedSessions
    if (fail) {
      // Orphaned mail is part of the park's decision, including a client archive.
      await writer.commit({
        write: async (scope) => await fail(scope, [sessionId], opts),
      })
    }
    await this.ports.store.sync.deleteQueuedMessagesForSession(sessionId)
    // The session's turn hop goes with its queue (POD-7911, design POD-7834 D6).
    await this.ports.store.messages.clearTurnHop(sessionId)
  }

  /**
   * Archive also stops the process (POD-108). Archive used to be pure metadata,
   * so every archived-but-live session kept its durable host + agent resident
   * forever — dozens of idle agent processes with no way to reap them from the
   * UI. Same park as stopSession: 'hibernated' when a cold resume is possible
   * (resume ref kept), else 'exited'. Unlike hibernateSession this does not
   * refuse a working agent — the archive guard already made the user confirm
   * archiving a working session, and that confirmed intent is "stop it".
   * Unarchiving does NOT resurrect; that stays an explicit resume.
   */
  /** Written with the archive's own writer: the park is part of its decision. */
  async parkArchivedSession(writer: SessionWriter, sessionId: SessionId): Promise<void> {
    const session = this.ports.sessions.get(sessionId)
    if (!session) return
    const running = session.status === 'live' || session.status === 'starting'
    if (!running) return
    this.ports.autoContinue.onSessionGone(sessionId)
    // Unlike stopSession, readAt is left alone: archiving IS the acknowledgment —
    // resurfacing the session as unread would undo the tidy-up the user just did.
    // THE PARK IS ONE DRAFTED WRITE [POD-3330]: the status flip, the exit code
    // and the stop metadata are the same decision, and none of them is true
    // until the row says so. Assigning them onto the live session first — which
    // is what this did — published a stopped session to every reader before the
    // commit, and left it stopped if the commit failed.
    // THE PARK COMMAND IS PART OF THE SAME WRITE (POD-7756): an archive that
    // rolls back orders nothing, and one that commits cannot lose its stop to a
    // server that dies after the commit. Nothing waits for the machine.
    await this.ports.repository.write(
      writer,
      session,
      (draft) => {
        if (session.agentKind !== 'shell' && !draft.resume) {
          draft.status = 'exited'
          draft.exitCode = draft.exitCode ?? 0
        } else {
          draft.status = 'hibernated'
        }
        draft.stoppedAt = new Date(this.ports.now()).toISOString()
        draft.stopReason = 'parent'
      },
      async () => {
        await orderPark(this.ports.store, parkTarget(session))
      },
    )
    await this.failUnresumableMessages(writer, sessionId)
    this.ports.broadcastSessions()
  }

  /**
   * Retire the process of an ARCHIVED session whose row already says parked
   * but whose machine reports it still running [POD-6349]. Archive means
   * stopped, so unlike any other parked-but-alive row it is re-killed, never
   * revived. An archive park now stores its command with the row (POD-7756);
   * this stays for rows parked before that, and stores a park command when the
   * session has none open.
   */
  async retireArchivedSurvivor(sessionId: SessionId): Promise<void> {
    const session = this.ports.sessions.get(sessionId)
    if (!session?.archived) return
    if (session.status !== 'hibernated' && session.status !== 'exited') return
    await orderPark(this.ports.store, parkTarget(session))
  }

  /**
   * Idle-shell policy park (POD-565): kill the process, keep the row
   * inspectable as `hibernated`. A fresh spawn is a shell's recovery path, so
   * no resume ref is required. Worktrees are deliberately NOT freed — that
   * stays an explicit stop; auto free would yank a checkout under other work
   * that merely shares the path.
   */
  async parkShellSession(sessionId: SessionId): Promise<{ ok: boolean; reason?: string }> {
    const session = this.ports.sessions.get(sessionId)
    if (!session) return { ok: false, reason: 'unknown session' }
    if (session.agentKind !== 'shell') {
      return { ok: false, reason: 'not a shell session' }
    }
    const running = session.status === 'live' || session.status === 'starting'
    if (!running) return { ok: false, reason: 'not running' }
    this.ports.autoContinue.onSessionGone(sessionId)
    await this.ports.rearmUnread(sessionId)
    await this.ports.repository.write(
      this.ports.writer,
      session,
      (draft) => {
        draft.status = 'hibernated'
        draft.stoppedAt = new Date(this.ports.now()).toISOString()
        draft.stopReason = 'parent'
      },
      async () => {
        await orderPark(this.ports.store, parkTarget(session))
      },
    )
    this.ports.broadcastSessions()
    return { ok: true }
  }

  /** Authoritatively revalidate a stopped-session decay proposal. */
  async tryAutoArchiveStoppedObserved(
    observed: {
      sessionId: SessionId
      issueId: IssueId | null
      stoppedAt: string
      readerUserId: UserId
      archived: false
    },
    nowMs: number,
  ): Promise<'applied' | 'precondition' | 'not-due'> {
    const session = this.ports.sessions.get(observed.sessionId)
    if (!session || session.archived) return 'precondition'
    // WHOSE read (POD-1229). A session is private (POD-6283), so the one person
    // whose read can mean "done with it" is its owner, never the first admin,
    // who cannot read another member's session at all (POD-6285). A proposal
    // naming anyone else is refused outright.
    if (observed.readerUserId !== session.ownerUserId) return 'precondition'
    // NO compare-and-swap against an observed timestamp (POD-1229 removed it),
    // and no `readAt == null` clause here either: both cases the CAS caught are
    // refused by the checks below — a re-read lands inside the `not-due` window,
    // and a mark-unread makes `Date.parse(null ?? '')` NaN. A guard that can be
    // deleted with every test still green is indistinguishable from an absent
    // one, so the refusal lives in exactly one place.
    if (
      (session.issueId ?? null) !== observed.issueId ||
      session.stoppedAt !== observed.stoppedAt
    ) {
      return 'precondition'
    }
    const stoppedMs = Date.parse(session.stoppedAt ?? '')
    const readMs = Date.parse(
      (await this.ports.view.overlay(session.ownerUserId, observed.sessionId)).readAt ?? '',
    )
    if (!Number.isFinite(stoppedMs) || !Number.isFinite(readMs) || readMs < stoppedMs) {
      return 'precondition'
    }
    if (Math.max(stoppedMs, readMs) > nowMs - AUTO_ARCHIVE_READ_WINDOW_MS) return 'not-due'
    if (session.issueId) {
      const issue = await this.ports.installedIssueProjection(session.issueId)
      if (!issue || issue.parentId) return 'precondition'
    }
    await this.ports.setArchived({ sessionId: session.sessionId, archived: true })
    return 'applied'
  }

  /** Stop is rows only; the park's end frees the worktree on its machine. */
  async stopSession(
    input: StopRowsInput,
    _issues: SessionIssueWorkflowPort,
  ): Promise<StopRowsResult> {
    return await stopSessionRows(this.ports, input)
  }

  /** A self-stop stores its park after the relay reply, using only the stopped row. */
  async finalizeDeferredStopKill(sessionId: SessionId): Promise<void> {
    const row = await this.ports.store.sessions.getSession(sessionId)
    if (!row || row.deletedAt || (row.status !== 'hibernated' && row.status !== 'exited')) return
    await stopSessionRows(this.ports, {
      sessionId,
      force: row.stopReason === 'forced',
      askedBy: { actor: `session:${sessionId}`, onBehalfOf: row.ownerUserId ?? null },
    })
  }

  async stopIssue(
    input: {
      issueId: IssueId
      force?: boolean
      callerSessionId?: SessionId
      closing?: boolean
      principal?: CommandPrincipal
      ownedBy?: UserId
    },
    _issues: SessionIssueWorkflowPort,
  ) {
    return await stopIssueRows(this.ports, input)
  }

  /**
   * Park a live session: kill its process (and durable host) but keep the row,
   * its transcript, and the resume ref. One click brings it back. Returns false
   * when the session can't come back later (no resume ref) — we refuse rather
   * than silently turn "hibernate" into "kill". The refusals are decided here
   * from what the server stored; the row and its park command (POD-7756) are
   * one write, and the answer is a success once both are stored.
   */
  async hibernateSession({
    sessionId,
    atRevision,
  }: {
    sessionId: SessionId
    /** The lifecycle revision the controller acts on (POD-7832; `stopSessionRows`). */
    atRevision?: number
  }): Promise<{ ok: boolean; reason?: string; moved?: true }> {
    const session = this.ports.sessions.get(sessionId)
    if (!session) return { ok: false, reason: 'unknown session' }
    if (session.status !== 'live') return { ok: false, reason: 'not running' }
    if (!session.resume) {
      return { ok: false, reason: 'no resume ref yet — the agent has not reported one' }
    }
    // Never park an agent mid-work: hibernation kills the process, and a
    // working/compacting agent would lose its in-flight turn. Enforcing it here
    // makes the primitive (and the manual hibernate button) safe regardless of
    // caller.
    const phase = session.agentState?.phase
    if (phase === 'working' || phase === 'compacting') {
      return { ok: false, reason: 'agent is working — let it reach idle first' }
    }
    // THE PARK IS THE DRAFT'S [POD-3330]: a failed commit leaves a session that
    // was never parked, with nothing to put back. The park command is stored with
    // the row (POD-7756).
    // A pass that read an older row writes nothing (POD-7832): checked in the park's own write
    // transaction, under the workspace write lock, so it rolls the status back with it.
    try {
      await this.ports.repository.write(
        this.ports.writer,
        session,
        (draft) => {
          draft.status = 'hibernated'
        },
        async () => {
          if (atRevision !== undefined) {
            const row = await this.ports.store.sessions.getSession(sessionId)
            if (!row || !wishStillPending(row, atRevision)) throw new WishMovedError()
          }
          await orderPark(this.ports.store, parkTarget(session))
        },
      )
    } catch (error) {
      if (error instanceof WishMovedError) return { ok: false, reason: WISH_MOVED, moved: true }
      throw error
    }
    this.ports.autoContinue.onSessionGone(sessionId)
    this.ports.broadcastSessions()
    return { ok: true }
  }
}

/** What a park command names of a session. */
function parkTarget(session: Session): ParkTarget {
  return {
    sessionId: session.sessionId,
    machineId: session.machineId,
    durableLabel: session.durableLabel,
  }
}

/** The sessions of `sessions` that `owner` owns, by their stored owner
 *  (POD-6287): one read for the lot, in their order. */
export async function ownedSessions<T extends { sessionId: SessionId }>(
  store: Pick<SessionStore, 'sessions'>,
  sessions: readonly T[],
  owner: UserId,
): Promise<T[]> {
  if (sessions.length === 0) return []
  const rows = await store.sessions.getSessions(sessions.map((s) => s.sessionId))
  return sessions.filter((s) => rows.get(s.sessionId)?.ownerUserId === owner)
}
