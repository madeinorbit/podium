/**
 * BRINGING A SESSION BACK (POD-1396, from POD-1385's god-object audit).
 *
 * One job: take an existing session — parked, on another machine, or identified
 * only by a resume ref — and make it live again. Five methods, one concern:
 *
 *   resumeSession      find-or-mint by resume ref (reuse / resurrect / fresh)
 *   findLiveByResume   the canonical row for a conversation
 *   resurrectSession   ask for a parked row to run again: one `session.run`
 *                      machine command (POD-7680; `session-run.ts`)
 *   handoffSession     move a resumable worktree session to another machine
 *   handoffs           lazy factory for the single HandoffCoordinator
 *
 * They move together because resume calls resurrect, and handoffs wires
 * resume/resurrect as ports into the coordinator. Splitting them puts a call
 * across a boundary for no gain.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS MODULE DOES NOT DECIDE
 * ---------------------------------------------------------------------------
 *
 * `machineUseGate` stays on SessionLifecycle — it is the assignable use-verb
 * seam (POD-381 / POD-1079), not a revival concern. It arrives here as a port.
 *
 * `spawn` is owned by SessionStart and arrives as a port. Resume reuses it for
 * the fresh-mint path; it does not re-implement spawn.
 *
 * Handoff coordinator internals (POD-1399) are not restructured here — only the
 * port assembly moves. POD-1409's missing sleep assertion still holds; do not
 * treat a green oracle-handoff suite as proof of the rollback contract.
 *
 * Dispose: none. The coordinator holds a single-flight map only; no timer.
 *
 * Ambient: resumeSession's owner fallback (now `soleMemberFor`, POD-6285) moved here from
 * lifecycle. USAGE DELTA on the census must be 0.
 */

import { randomUUID } from 'node:crypto'
import type { IssueId, MachineId, ResumeRef, SessionId, UserId } from '@podium/model'
import { type AgentKind, asSessionId } from '@podium/model'
import type { SessionBindingAdoptLaunchInstruction } from '@podium/protocol'
import type { ControlMessage, SessionRunMove, SessionRunOrigin } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import type { AutoContinueController } from '../../auto-continue'
import { type ResolvedLaunchSelection, resolveLaunchSelection } from '../../model-validation'
import { soleMemberFor } from '../../sole-member'
import type { SessionStore } from '../../store'
import type { DurableIssueAccessIndex } from '../issues/access-index'
import type { DaemonRpcService } from '../machines/rpc'
import type { MachinesService, MachineUseResolver } from '../machines/service'
import type { SessionFacts } from './facts'
import { HandoffCoordinator } from './handoff/coordinator'
import type { AssertMachineUse, HandoffCaller, HandoffPorts } from './handoff/ports'
import type { PreparedSessionInstructions } from './instructions'
import type { SessionIssueWorkflowPort } from './issue-workflow-port'
import type { SessionLaunchConfig } from './launch-config'
import type { SessionObserverIdentity } from './observer-identity'
import type { SessionRecordReads, SessionSubject } from './records'
import type { SessionRepository } from './repository'
import type { Session } from './session'
import type { SessionWriter } from './session-lifecycle-types'
import { EXPLICIT_WAKE_ON_LIVE, type RunAnswer, SessionRun } from './session-run'
import type { SessionStart } from './session-start'
import type { SessionStateService } from './session-state/service'
import type { SessionWorkspace } from './workspace'

/** The explicit choices a wake may carry (`--model`, `--effort`, `--force-unknown-model`). */
export interface ExplicitWake {
  model?: string
  effort?: string
  forceUnknownModel?: boolean
}

export { EXPLICIT_WAKE_ON_LIVE }

export interface SessionRevivalPorts {
  store: SessionStore
  repository: SessionRepository
  /** Its writes are the server's, after a commit (`sessions.lifecycle`, POD-6601). */
  writer: SessionWriter
  state: SessionStateService
  observerIdentity: SessionObserverIdentity
  launchConfig: SessionLaunchConfig
  workspace: SessionWorkspace
  autoContinue: Pick<AutoContinueController, 'onSessionGone'>
  sessions: Map<SessionId, Session>
  /** The sessions of a conversation, parked ones read from the database (POD-6160). */
  records: Pick<SessionRecordReads, 'withResume'>
  /** Run `fn` with a session resident, restored from its row when parked. */
  withSession?<T>(
    sessionId: SessionId,
    reason: string,
    fn: (session: Session | undefined) => Promise<T>,
  ): Promise<T>
  machines: MachinesService
  rpc: DaemonRpcService
  /** THE CHEAP FLEET READ [POD-3857]. Revival's only fleet question is the
   *  handoff occupancy guard below — a target machine's sessions, running or
   *  parked — so it reads that machine's sessions, not the reader-scoped
   *  projection (POD-6160: from the database where they are not resident). */
  readSessionFactsByMachine(machineId: MachineId): Promise<SessionFacts[]>
  broadcastSessions(): void
  /** Awaited for a frame that carries a secret: its link is judged at the send. */
  toMachine(machineId: MachineId, message: ControlMessage): void | Promise<void>
  /** Fresh-mint path of resume — owned by SessionStart, task rule included. */
  spawn: SessionStart['spawn']
  startTask: SessionStart['startTask']
  discardDraft: SessionStart['discardDraft']
  machineUseGate(caller: HandoffCaller): Promise<AssertMachineUse>
  issueAccess: DurableIssueAccessIndex
  instructionsForStart(input: {
    sessionId: SessionId
    cwd: string
    agentKind: AgentKind
    issueId?: IssueId
    workflowRevisionId?: string
    agentProfileId?: string
    existingOnly?: boolean
    ownerUserId?: UserId
  }): Promise<PreparedSessionInstructions>
  onWorktreesChanged(repoPath: string, machineId?: MachineId): void
}

type ResurrectionResult = RunAnswer

export class SessionRevival {
  /** ONE coordinator for the life of this owner — its single-flight map is the
   *  guard. A per-call coordinator would start every dispatch with an empty map. */
  private handoffCoordinator: HandoffCoordinator | undefined
  /** The one way a parked session runs again (POD-7680). */
  readonly run: SessionRun

  constructor(private readonly ports: SessionRevivalPorts) {
    this.run = new SessionRun({
      store: ports.store,
      repository: ports.repository,
      writer: ports.writer,
      observerIdentity: ports.observerIdentity,
      launchConfig: ports.launchConfig,
      workspace: ports.workspace,
      sessions: ports.sessions,
      ...(ports.withSession ? { withSession: ports.withSession } : {}),
      machines: ports.machines,
      toMachine: (machineId, message) => ports.toMachine(machineId, message),
      broadcastSessions: () => ports.broadcastSessions(),
      instructionsForStart: (i) => ports.instructionsForStart(i),
      explicitSelectionFor: (session, wake) => this.explicitSelectionFor(session, wake),
    })
  }

  async resumeSession(
    input: {
      ownerUserId?: UserId
      agentKind: AgentKind
      cwd: string
      resume: ResumeRef
      /** UNBRANDED BY DECISION: the harness-native conversation id, not Podium's stable ConversationId. */
      conversationId: string
      title?: string
      machineId?: MachineId
      /** Provenance for the FRESH-SPAWN fallback only (issue #60). When the resume
       *  lands on an existing row (reuse/resurrect below), that row's original
       *  spawnedBy is kept — a resume never rewrites who created the session. */
      spawnedBy?: string
      /** The calling principal's `use` decision per machine — see createSession. */
      use?: MachineUseResolver
      /** The id a FRESH spawn takes: a `session.launch` record's target, minted on
       *  the device (POD-6416). A resume that lands on an existing row keeps
       *  that row's id. Absent: the server mints one. */
      sessionId?: SessionId
      /** An explicit wake selection for a PARKED row the resume lands on (a chat
       *  send with --model/--effort, POD-6415). A live row refuses it. */
      wake?: ExplicitWake
    },
    issues: SessionIssueWorkflowPort,
  ): Promise<{ sessionId: SessionId }> {
    // One row per conversation. A conversation is identified by its durable
    // resume ref (kind+value); resuming one that already has a row must REUSE
    // that row, never mint a parallel one. Each parallel row spawned its own
    // durable master and forked its own transcript, while the web only HID the
    // siblings (dedupeSessionsByResume) — so closing the visible row revealed a
    // masked duplicate with its own title/transcript/stage. Reuse kills that at
    // the source: a running row is focused as-is; a parked (hibernated/exited)
    // row is resurrected under its same id.
    const existing = await this.findLiveByResume(input.resume)
    // A conversation's row is its owner's (design §2.3, POD-6283): resuming
    // another person's conversation neither wakes their session nor mints a
    // parallel one. It answers as a conversation that does not exist.
    if (existing && input.ownerUserId !== undefined && existing.ownerUserId !== input.ownerUserId) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'session not found' })
    }
    if (existing) {
      if (existing.status === 'hibernated' || existing.status === 'exited') {
        const woke = await this.resurrectSession(
          { sessionId: existing.sessionId, ...input.wake },
          issues,
        )
        if (!woke.ok)
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: woke.reason ?? 'failed to resume parked session',
          })
      } else if (input.wake !== undefined) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: EXPLICIT_WAKE_ON_LIVE })
      } else {
        // Reopening a still-live but long-idle session also resets its hibernation
        // timer — the user is back on it even with no new message. (resurrectSession
        // already stamps this for the parked case above.) Stamped inside a session
        // write, which persists it (POD-7678).
        const live = this.ports.sessions.get(existing.sessionId)
        if (live) {
          await this.ports.repository.write(this.ports.writer, live, (draft) =>
            live.markResumed(draft),
          )
        }
      }
      return { sessionId: existing.sessionId }
    }
    // An explicit fresh-resume target may have reconnected a moment ago. Wait
    // before resolving its harness capability, and before preparing anything
    // that will be committed with the eventual spawn.
    if (input.machineId && input.agentKind !== 'shell') {
      await this.ports.machines.waitForInventory(input.machineId)
    }
    const machineId = await this.ports.machines.resolveMachineForAgent(
      input.machineId,
      input.cwd,
      input.agentKind,
      input.use,
    )
    // Only the authenticated owner may join or own a task; a caller without
    // one starts task-less, whatever owner the session itself falls back to.
    const task = await this.ports.startTask(this.ports.writer, {
      cwd: input.cwd,
      agentKind: input.agentKind,
      ownerUserId: input.ownerUserId,
      machineId,
    })
    const ownerUserId =
      input.ownerUserId ?? (await soleMemberFor(this.ports.store.users, 'a session resume'))
    try {
      return await this.mintResumed(input, ownerUserId, machineId, task?.issueId)
    } catch (error) {
      if (task?.draft) await this.ports.discardDraft(this.ports.writer, task.issueId)
      throw error
    }
  }

  /** A fresh session for a conversation no Podium row holds yet. */
  private async mintResumed(
    input: Parameters<SessionRevival['resumeSession']>[0],
    ownerUserId: UserId,
    machineId: MachineId,
    issueId: IssueId | undefined,
  ): Promise<{ sessionId: SessionId }> {
    // MINT SITE: a server-minted session id, unless a launch record named the
    // one its device minted. The brand belongs where the id is GENERATED —
    // nothing upstream had it, so this is not an adapter cast.
    // Its instructions are prepared when its process starts (the run's start material).
    const sessionId = input.sessionId ?? asSessionId(randomUUID())
    return await this.ports.spawn({
      agentKind: input.agentKind,
      ownerUserId,
      cwd: input.cwd,
      title: input.title,
      origin: { kind: 'resume', conversationId: input.conversationId },
      resume: input.resume,
      machineId,
      ...(input.spawnedBy ? { spawnedBy: input.spawnedBy } : {}),
      ...(issueId ? { issueId } : {}),
      sessionId,
    })
  }

  /**
   * The existing session for a resume ref, if any — the canonical row for that
   * conversation. Prefers a still-running row (live/starting/reconnecting) over a
   * parked one, breaking ties toward the most-recently-active so we land on the
   * row the user last touched.
   */
  async findLiveByResume(resume: ResumeRef): Promise<SessionSubject | undefined> {
    const running = (s: SessionSubject) => s.status === 'live' || s.status === 'starting'
    return (
      (await this.ports.records.withResume(resume, 'findLiveByResume'))
        // A HEADLESS session shares its harness's resume ref but is not a PTY
        // reuse target — "open in terminal" resumes the same ref as a real PTY
        // session alongside it, so headless rows never satisfy this lookup.
        .filter((s) => !s.headless)
        .sort((a, b) => {
          if (running(a) !== running(b)) return running(a) ? -1 : 1
          return (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? '')
        })
        .at(0)
    )
  }

  /**
   * Move one resumable worktree session to another machine.
   *
   * THE COMPOSITION ROOT for the `sessions.handoff` command (POD-642). The
   * choreography, the `use`-verb gate on both machines, the apply-time
   * re-authorization and the single-flight idempotency live in
   * {@link HandoffCoordinator}; this method's whole job is to build that
   * coordinator's ports and hand it the transport caller.
   *
   * `machineUseGate` arrives as a port — it is not decided here.
   */
  async handoffSession(
    input: { sessionId: SessionId; machineId: MachineId },
    caller: HandoffCaller,
    issues: SessionIssueWorkflowPort,
  ): Promise<{ ok: true; newCwd: string }> {
    return await this.handoffs(issues).handoff(
      input,
      caller,
      await this.ports.machineUseGate(caller),
    )
  }

  /**
   * ONE coordinator for the life of this owner, not one per call: its
   * single-flight map is the thing that stops a duplicate dispatch from forking
   * the session, and a per-call coordinator would start every dispatch with an
   * empty map — a guard that still looked implemented.
   */
  handoffs(issues: SessionIssueWorkflowPort): HandoffCoordinator {
    if (this.handoffCoordinator) return this.handoffCoordinator
    const ports: HandoffPorts = {
      rpc: this.ports.rpc,
      getSession: (sessionId) => this.ports.sessions.get(sessionId),
      sessionsOnMachine: async (machineId) =>
        (await this.ports.readSessionFactsByMachine(machineId)).map((facts) => ({
          sessionId: facts.sessionId,
          machineId: facts.machineId,
          cwd: facts.cwd,
          status: facts.status,
        })),
      listRepos: async () => await this.ports.store.repos.listRepos(),
      listMachines: async () => await this.ports.machines.listMachines(),
      waitForInventory: async (machineId) => await this.ports.machines.waitForInventory(machineId),
      issueMeta: async (issueId) => (await this.ports.issueAccess.getMeta(issueId)) ?? undefined,
      rehomeIssue: async (issueId, where) => {
        await issues.rehome(issueId, where)
      },
      ensureTargetRepo: async (sourceRepo, targetMachineId) =>
        await this.ports.workspace.ensureTargetRepo(sourceRepo, targetMachineId),
      write: (session, mutate) => this.ports.repository.write(this.ports.writer, session, mutate),
      mutateSessionView: (sessionId, mutate) => {
        this.ports.repository.mutateSessionView(sessionId, mutate)
      },
      broadcastSessions: () => this.ports.broadcastSessions(),
      onSessionGone: (sessionId) => this.ports.autoContinue.onSessionGone(sessionId),
      toMachine: (machineId, message) => this.ports.toMachine(machineId, message),
      onWorktreesChanged: (repoPath, machineId) =>
        this.ports.onWorktreesChanged(repoPath, machineId),
      resumeSession: async (resumeInput) => await this.resumeSession(resumeInput, issues),
      resurrectSession: async (resurrectInput) =>
        await this.resurrectSession(resurrectInput, issues),
      recordEvent: async (event) => {
        await this.ports.store.events.appendEvent(event)
      },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    }
    this.handoffCoordinator = new HandoffCoordinator(ports)
    return this.handoffCoordinator
  }

  /**
   * An explicit wake's selection, decided NOW without starting anything (POD-6415):
   * the write that asks for the wake checks it inside its unit of work, so an
   * invalid choice refuses the send before it queues input or creates a record.
   * The wake itself (a `session.launch` resume record's run) decides again.
   */
  async explicitWakeSelection(
    sessionId: SessionId,
    wake: ExplicitWake,
  ): Promise<
    { ok: true; selection: { model: string; effort: string } } | { ok: false; reason: string }
  > {
    const check = async () => {
      const session = this.ports.sessions.get(sessionId)
      if (!session) return { ok: false as const, reason: 'unknown session' }
      if (
        (session.status !== 'hibernated' && session.status !== 'exited') ||
        (await this.run.openRun(sessionId)) !== undefined
      ) {
        return { ok: false as const, reason: EXPLICIT_WAKE_ON_LIVE }
      }
      // An invalid choice throws its `ModelValidationError`, as the wake does.
      const selection = await this.explicitSelectionFor(session, wake)
      return { ok: true as const, selection: { model: selection.model, effort: selection.effort } }
    }
    if (!this.ports.withSession) return await check()
    return await this.ports.withSession(sessionId, 'wake-selection', check)
  }

  /** Wake overrides are explicit launches, but restart never inherits a
   *  Settings, start, requested or observed model/effort (POD-3911). */
  async explicitSelectionFor(
    session: Session,
    wake: ExplicitWake,
  ): Promise<ResolvedLaunchSelection> {
    const [settings, catalog] = await Promise.all([
      this.ports.store.settings.getSettingsFor(session.ownerUserId),
      this.ports.store.settings.getModelCatalog(session.machineId),
    ])
    return resolveLaunchSelection({
      agentKind: session.agentKind,
      explicit: { model: wake.model, effort: wake.effort },
      settings: {
        ...settings,
        roles: {
          ...settings.roles,
          coding: { ...settings.roles.coding, model: 'auto', effort: 'auto' },
        },
      },
      catalog,
      force: wake.forceUnknownModel,
    })
  }

  /**
   * ASK FOR A PARKED SESSION TO RUN AGAIN (POD-7680 part A): one `session.run` machine command,
   * created in one transaction under the session's own serialization. The daemon makes the work
   * folder, places the conversation, fetches the start material, starts the process and reports
   * one result; `session-run.ts` writes it. The answer says which case it was: refused with a
   * reason, nothing to do (the session is not parked), or requested (`requested: true`).
   */
  async resurrectSession(
    input: {
      sessionId: SessionId
      adoptedBinding?: SessionBindingAdoptLaunchInstruction
      model?: string
      effort?: string
      forceUnknownModel?: boolean
      origin?: SessionRunOrigin
      revision?: number
      onBehalfOf?: UserId
      whenNotParked?: 'nothing' | 'run'
      /** A restart of a live session (POD-7759), and a switch's move of its conversation. */
      replace?: true
      move?: SessionRunMove
    },
    _issues?: SessionIssueWorkflowPort,
  ): Promise<ResurrectionResult> {
    const request = async (): Promise<ResurrectionResult> =>
      await this.run.request({
        sessionId: input.sessionId,
        origin: input.origin ?? 'request',
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        ...(input.adoptedBinding ? { adoptedBinding: input.adoptedBinding } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.forceUnknownModel ? { forceUnknownModel: true } : {}),
        ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}),
        ...(input.whenNotParked ? { whenNotParked: input.whenNotParked } : {}),
        ...(input.replace ? { replace: true as const } : {}),
        ...(input.move ? { move: input.move } : {}),
      })
    // A parked session is out of memory: restore it from its row for the request (POD-6160).
    if (!this.ports.withSession) return await request()
    return await this.ports.withSession(input.sessionId, 'resurrect', request)
  }
}
