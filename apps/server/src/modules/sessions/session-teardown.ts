import type { GitReader } from '../git/read'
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
import { buildShellLifetimeInputs, decideShellLifetime, isIssueClosed } from '@podium/model'
import { AUTO_ARCHIVE_READ_WINDOW_MS } from '@podium/protocol'
import type { WriteScope } from '@podium/sync'
import type { AutoContinueController } from '../../auto-continue'
import { type CommandPrincipal, systemPrincipal } from '../../command-principal'
import type { ClientRegistry } from '../../gateway/client-registry'
import { liveSessionsUsingWorktree, sessionsForIssue } from '../../issue-util'
import type { SessionStore } from '../../store'
import type { EventBus } from '../bus'
import type { DurableIssueAccessIndex } from '../issues/access-index'
import type { DaemonRpcService } from '../machines/rpc'
import type { MachinesService } from '../machines/service'
import { resolveShellOwningIssue } from '../shells/service'
import type { SessionFacts } from './facts'
import type { SessionIssueWorkflowPort } from './issue-workflow-port'
import type { SessionObserverIdentity } from './observer-identity'
import { orderPark, type ParkTarget } from './park-command'
import type { SessionRepository } from './repository'
import type { SessionResidency } from './residency'
import type { Session } from './session'
import { type SessionActivity, shellActivityInputs } from './session-activity'
import type { SessionWriter } from './session-lifecycle-types'
import type { SessionStateService } from './session-state/service'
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
  residency: Pick<SessionResidency, 'withSession'>
  view: SessionView
  repository: SessionRepository
  /** Its writes are the server's, after a commit (`sessions.lifecycle`, POD-6601). */
  writer: SessionWriter
  state: SessionStateService
  autoContinue: Pick<AutoContinueController, 'onSessionGone'>
  /** Live session map. Shared by reference with lifecycle; this module deletes. */
  sessions: Map<SessionId, Session>
  clients: ClientRegistry
  bus: EventBus
  machines: Pick<MachinesService, 'defaultMachine'>
  rpc: DaemonRpcService
  readRepo: GitReader
  now(): number
  /** Worktree occupancy, from memory [POD-3857]: the free guard asks which
   *  RUNNING sessions sit inside a path, and every running session is resident
   *  (POD-6160). */
  runningSessionFacts(): SessionFacts[]
  setArchived(input: { sessionId: SessionId; archived: boolean }): Promise<void>
  rearmUnread(sessionId: SessionId): Promise<void>
  broadcastSessions(): void
  /** Row-tombstone kill for the shell policy's kill verdict (POD-4435). The
   *  teardown owns the trigger (issue close / worktree free); the kill verb
   *  stays in SessionKill — this port is the only line between them. */
  killSession(input: { sessionId: SessionId }): Promise<void>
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
  /** The saved reading `session.activity`'s value, whatever its state (POD-8050). */
  sessionActivity(sessionId: SessionId): Promise<SessionActivity | undefined>
  /** Issue meta / cwd ownership for stop/stopIssue. */
  issueAccess: DurableIssueAccessIndex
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

  /**
   * Cleanly end a session: stop its process, free the issue
   * worktree when safe, KEEP branch + transcript + session row (reversible —
   * resume recreates the worktree from the branch). Distinct from hibernate
   * (keeps worktree) and kill/delete (removes the row).
   *
   * Unsaved-work guard: dirty/conflicted working tree refuses without `force`.
   * Self-stop (`selfStop`) defers the park command so the CLI/relay reply
   * lands before the agent dies.
   *
   * THE PROCESS ENDS BY ONE PARK COMMAND (POD-7756). With no worktree to free,
   * it is stored in the row's transaction. With one, it is stored after the
   * free step, so the free runs while the agent is still alive.
   */
  async stopSession(
    input: {
      sessionId: SessionId
      force?: boolean
      /** True when the CALLER is stopping itself — defer process kill. */
      selfStop?: boolean
      /**
       * The issue's close (POD-7674): park the row and store its park command, and run the shell
       * table for a closed issue, without looking at the worktree. Unsaved changes do not keep the
       * session running: parking loses nothing, and the worktree is left to the close's free
       * command, whose own check keeps a dirty worktree.
       */
      closing?: boolean
      /** Parent-close/issue-stop provenance; direct forced stops derive below. */
      stopReason?: 'self' | 'parent' | 'forced'
      /**
       * Who asked for the stop (POD-1344). Stamped onto the free-worktree audit
       * comment. Absent only on genuinely caller-less paths (tests, in-process
       * jobs) — those fall back to `systemPrincipal('stop')`.
       */
      principal?: CommandPrincipal
      /**
       * End the process and park the row, and leave the worktree as it is: no
       * unsaved-work guard, because nothing is freed or discarded. A stop the
       * server makes for a withdrawn credential (POD-7591) must not be refused
       * by a dirty tree, nor free an issue's worktree.
       */
      keepWorktree?: boolean
      /**
       * The stop is not the owner's doing (a withdrawn credential, POD-7594):
       * a task the owner started the session with that is still queued fails
       * with a notice to them too, not silently.
       */
      notifyOwner?: boolean
      /**
       * The daemon already ended the process (an access stop, POD-7880): park the row and store
       * no park command.
       */
      processEnded?: boolean
    },
    issues: SessionIssueWorkflowPort,
  ): Promise<{
    ok: boolean
    reason?: string
    worktreeFreed?: boolean
    deferredKill?: boolean
  }> {
    const session = this.ports.sessions.get(input.sessionId)
    if (!session) return { ok: false, reason: 'unknown session' }

    // The policy's owning issue is the one resolver (POD-4526, mapping-first):
    // session id → worktree key is exact, while containing a cwd string is a
    // guess. The same mapping-first answer targets `freeWorktreeKeepBranch`
    // below AND feeds the policy: the shell serves its mapped worktree, so
    // freeing the bound issue's worktree instead would free the wrong path.
    // That is intended and pinned by the owner-precedence test. Only shells
    // with neither a mapping owner nor a bound issue keep the old cwd guess.
    const ownerIssueId = await resolveShellOwningIssue(
      {
        worktreeForSession: (id) => this.ports.store.dockShells.worktreeForSession(id),
        issueForCwd: (cwd) => this.ports.issueAccess.issueForCwd(cwd),
      },
      session,
    )
    const issueId = input.keepWorktree
      ? undefined
      : (ownerIssueId ?? (await this.ports.issueAccess.issueForCwd(session.cwd)))
    const issue = issueId ? await this.ports.issueAccess.getMeta(issueId) : undefined
    const worktreePath = input.closing ? null : (issue?.worktreePath ?? null)

    // Unsaved-work guard: inspect the working copy when present. Branch commits
    // alone are not a refusal — the branch is always kept.
    if (worktreePath && !input.force) {
      const st = await this.ports.readRepo('status', worktreePath, undefined, session.machineId)
      if (st.ok) {
        const dirty = st.output.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('## '))
        if (dirty.length > 0) {
          return {
            ok: false,
            reason: `refusing stop: unsaved changes in the working tree (re-run with --force to free the worktree and discard them; branch is kept either way):\n${dirty.join('\n')}`,
          }
        }
      } else if (!/cannot change to .*: no such file or directory/i.test(st.output)) {
        return {
          ok: false,
          reason: `refusing stop: cannot inspect worktree: ${st.output}`,
        }
      }
    }

    const wasRunning = session.status === 'live' || session.status === 'starting'
    const freesWorktree = Boolean(issueId && worktreePath)
    // The shell rule reads the saved activity as it stood before the stop (POD-8050).
    const activity =
      wasRunning && session.agentKind === 'shell' && !input.selfStop
        ? await this.ports.sessionActivity(session.sessionId)
        : undefined
    // With no worktree to free, the shell lifetime policy's answer (below) is
    // known before the write, so the park command can join the row's write
    // unless the policy deletes the shell instead.
    const killsShellNow =
      !freesWorktree && this.shellPolicyKills(session, wasRunning, input, issue, false, activity)
    const ordersPark = wasRunning && !input.selfStop && input.processEnded !== true
    const parkInWrite = ordersPark && !freesWorktree && !killsShellNow

    // Park the row first (keep resume ref + transcript). Shells have no resume
    // ref — stop still parks them as exited so they stay inspectable.
    if (wasRunning) {
      this.ports.autoContinue.onSessionGone(input.sessionId)
      await this.ports.rearmUnread(input.sessionId)
      await this.ports.repository.write(
        this.ports.writer,
        session,
        (draft) => {
          if (session.agentKind !== 'shell' && !draft.resume) {
            // No resume ref yet: still stop the process but mark exited rather than
            // hibernated (same inspectability; resume may not recover conversation).
            draft.status = 'exited'
            draft.exitCode = draft.exitCode ?? 0
          } else {
            draft.status = 'hibernated'
          }
          // A terminal transition is new unread information; acknowledgment begins
          // only after the operator opens it again.
          draft.stoppedAt = new Date(this.ports.now()).toISOString()
          // 'forced' is reserved for --force (work may be discarded); a plain
          // operator/parent stop is an orderly park, labeled 'parent'.
          draft.stopReason = input.force
            ? 'forced'
            : (input.stopReason ?? (input.selfStop ? 'self' : 'parent'))
        },
        async () => {
          if (parkInWrite) await orderPark(this.ports.store, parkTarget(session))
        },
      )
      this.ports.broadcastSessions()
      await this.failUnresumableMessages(this.ports.writer, input.sessionId, {
        ...(input.notifyOwner ? { notifyOwnersPrompt: true } : {}),
      })
    } else if (session.status !== 'hibernated' && session.status !== 'exited') {
      return { ok: false, reason: `cannot stop session in status '${session.status}'` }
    }

    // Free worktree only when no OTHER live session still uses the path —
    // including sessions attached to a different issue but running in this
    // worktree. Free BEFORE the park command is stored so work completes
    // while the agent is still alive; a self-stop's park is stored only after
    // the relay reply (finalizeDeferredStopKill), not via a timer.
    let worktreeFreed = false
    if (issueId && worktreePath) {
      const stillUsing = liveSessionsUsingWorktree(
        worktreePath,
        this.ports.runningSessionFacts(),
        issue?.machineId,
        input.sessionId,
      )
      if (stillUsing.length === 0) {
        const freed = await issues.freeWorktreeKeepBranch(
          issueId,
          input.principal ?? systemPrincipal(this.ports.store.workspaceId, 'stop'),
          {
            force: input.force === true,
          },
        )
        if (!freed.ok) {
          if (ordersPark) await orderPark(this.ports.store, parkTarget(session))
          return {
            ok: true,
            reason: `session stopped but worktree not freed: ${freed.output}`,
            worktreeFreed: false,
            deferredKill: input.selfStop === true && wasRunning,
          }
        }
        worktreeFreed = freed.worktreeFreed
      }
    }

    // Peer/operator: the park command now (or in the row's write above).
    // Self-stop: stored only once the relay has delivered agentRelayResult
    // (finalizeDeferredStopKill).
    //
    // SHELL LIFETIME POLICY: the issue-close / worktree-free trigger (POD-4435).
    // The row above already parked a live shell as hibernated; the policy now
    // answers park vs kill for it, and this is its one call site for these two
    // triggers (issue close reaches here through stopIssue, worktree free
    // through the section above — they converge here already). Touched shells
    // and login panes stay parked: an explicit close always stops what it
    // finds. An untouched shell nobody holds, whose owner is gone, dies
    // instead of lingering as a hibernated row nobody will ever resume.
    //
    // No release edge and no grace here: this trigger answers the close, not a
    // tab, and the backstop stays with the reaper. Self-stop is excluded: its
    // process kill is deferred until after the relay reply, and tombstoning
    // the caller mid-reply would break exactly what the deferral protects.
    const killsShell = freesWorktree
      ? this.shellPolicyKills(session, wasRunning, input, issue, worktreeFreed, activity)
      : killsShellNow
    if (killsShell) {
      try {
        await this.ports.killSession({ sessionId: session.sessionId })
      } catch (err) {
        // The policy's kill deletes the shell (`killSession`); this is its failure, not a park's.
        const why = err instanceof Error ? err.message : String(err)
        return { ok: false, reason: `the shell could not be deleted: ${why}`, worktreeFreed }
      }
      return { ok: true, worktreeFreed }
    }
    // The park command of a stop that was not stored with the row: after a free step.
    if (!parkInWrite && ordersPark) {
      await orderPark(this.ports.store, parkTarget(session))
    }

    return {
      ok: true,
      worktreeFreed,
      deferredKill: input.selfStop === true && wasRunning,
    }
  }

  /**
   * The shell lifetime policy's answer for a live shell a stop parks (POD-4435):
   * true when it deletes the shell instead. Self-stop is excluded, and so is
   * anything that is not a running shell.
   */
  private shellPolicyKills(
    session: Session,
    wasRunning: boolean,
    input: { selfStop?: boolean },
    issue: Awaited<ReturnType<DurableIssueAccessIndex['getMeta']>> | undefined,
    worktreeFreed: boolean,
    activity: SessionActivity | undefined,
  ): boolean {
    if (!wasRunning || session.agentKind !== 'shell' || input.selfStop) return false
    const decision = decideShellLifetime(
      buildShellLifetimeInputs({
        purpose: session.loginHarness !== undefined ? 'login' : 'shell',
        // The saved activity report (POD-7679, POD-8050): an input ever reported, the quiet time.
        ...shellActivityInputs(this.ports.now(), session, activity),
        heldByTab: this.ports.state.isHeld(session.sessionId),
        watched: this.ports.state.isWatched(session.sessionId),
        lastTabReleased: false,
        issueClosed: issue ? isIssueClosed(issue) || issue.deletedAt != null : false,
        worktreeFreed,
        unheldMs: undefined,
        backstopMs: undefined,
        idleGraceMs: undefined,
      }),
    )
    return decision.verdict === 'kill'
  }

  /**
   * Store the park command of a self-stop AFTER the relay reply has been sent.
   * Called from AgentRelayGate once agentRelayResult is on the wire — not a
   * fixed timer.
   */
  async finalizeDeferredStopKill(sessionId: SessionId): Promise<void> {
    const session = this.ports.sessions.get(sessionId)
    if (!session) return
    // Only if still parked from stop (hibernated/exited) — never a live row.
    if (session.status !== 'hibernated' && session.status !== 'exited') return
    await orderPark(this.ports.store, parkTarget(session))
  }

  /**
   * Stop every session on an issue, then free the issue worktree (keep branch)
   */
  async stopIssue(
    input: {
      issueId: IssueId
      force?: boolean
      /** Session performing the stop (for self-stop deferral when it is a member). */
      callerSessionId?: SessionId
      /** The issue's close (POD-7674): park without looking at the worktree, and free nothing;
       *  the close stores the worktree's free command itself. */
      closing?: boolean
      /**
       * Who asked for the stop (POD-1344). Stamped onto free-worktree audit
       * comments. Absent only on genuinely caller-less paths — those fall back
       * to `systemPrincipal('stop')`.
       */
      principal?: CommandPrincipal
      /**
       * Stop only this member's sessions (POD-6287, MU-24). Stopping a task or
       * closing it is never a way to stop another person's work: a session
       * belongs to whoever started it, whoever's task it sits on. The worktree
       * pass below then frees the worktree only if nobody else's session still
       * runs in it. Absent, for a caller with no human: every member session.
       */
      ownedBy?: UserId
    },
    issues: SessionIssueWorkflowPort,
  ): Promise<{
    ok: boolean
    reason?: string
    stopped: string[]
    worktreeFreed: boolean
    deferredKill?: boolean
  }> {
    const issue = await this.ports.issueAccess.getMeta(input.issueId)
    if (!issue) return { ok: false, reason: 'unknown issue', stopped: [], worktreeFreed: false }
    // sessionsForIssue matches on the canonical issue id; input.issueId may be a
    // human ref/seq that getMeta resolved above but a raw string compare would miss [POD-985].
    const all = await this.ports.view.listForIssue(issue.worktreePath ?? null, issue.id)
    const members =
      input.ownedBy === undefined ? all : await ownedSessions(this.ports.store, all, input.ownedBy)
    const stopped: string[] = []
    let deferredKill = false
    const principal = input.principal ?? systemPrincipal(this.ports.store.workspaceId, 'stop')
    // Non-self members first (immediate kill). Self last so sibling stops + free
    // finish before the caller's deferred kill is armed after the relay reply.
    const ordered = [
      ...members.filter((m) => m.sessionId !== input.callerSessionId),
      ...members.filter((m) => m.sessionId === input.callerSessionId),
    ]
    for (const m of ordered) {
      const r = await this.ports.residency.withSession(m.sessionId, 'stopIssue', () =>
        this.stopSession(
          {
            sessionId: m.sessionId,
            force: input.force,
            selfStop: input.callerSessionId === m.sessionId,
            ...(input.closing ? { closing: true } : {}),
            stopReason: input.force ? 'forced' : 'parent',
            principal,
          },
          issues,
        ),
      )
      if (!r.ok) {
        return {
          ok: false,
          reason: r.reason ?? `failed to stop session ${m.sessionId}`,
          stopped,
          worktreeFreed: false,
        }
      }
      stopped.push(m.sessionId)
      if (r.deferredKill) deferredKill = true
    }
    if (input.closing) {
      return {
        ok: true,
        stopped,
        worktreeFreed: false,
        ...(deferredKill ? { deferredKill: true } : {}),
      }
    }
    // Final free pass: only when no live cwd still uses the worktree (any issue).
    let worktreeFreed = false
    const current = await this.ports.issueAccess.getMeta(input.issueId)
    const wt = current?.worktreePath ?? null
    if (wt) {
      const stillUsing = liveSessionsUsingWorktree(
        wt,
        this.ports.runningSessionFacts(),
        current?.machineId,
      )
      if (stillUsing.length === 0) {
        const freed = await issues.freeWorktreeKeepBranch(input.issueId, principal, {
          force: input.force === true,
        })
        if (!freed.ok) {
          return {
            ok: true,
            reason: `sessions stopped but worktree not freed: ${freed.output}`,
            stopped,
            worktreeFreed: false,
            ...(deferredKill ? { deferredKill: true } : {}),
          }
        }
        worktreeFreed = freed.worktreeFreed
      }
    } else {
      worktreeFreed = Boolean(current?.branch && !current.worktreePath)
    }
    return {
      ok: true,
      stopped,
      worktreeFreed,
      ...(deferredKill ? { deferredKill: true } : {}),
    }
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
  }: {
    sessionId: SessionId
  }): Promise<{ ok: boolean; reason?: string }> {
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
    await this.ports.repository.write(
      this.ports.writer,
      session,
      (draft) => {
        draft.status = 'hibernated'
      },
      async () => {
        await orderPark(this.ports.store, parkTarget(session))
      },
    )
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
