/**
 * BRINGING A SESSION BACK (POD-1396, from POD-1385's god-object audit).
 *
 * One job: take an existing session — parked, on another machine, or identified
 * only by a resume ref — and make it live again. Six methods, one concern:
 *
 *   resumeSession      find-or-mint by resume ref (reuse / resurrect / fresh)
 *   findLiveByResume   the canonical row for a conversation
 *   resurrectSession   wake a hibernated/exited row under the same id
 *   finishResurrect    commit the wake before fencing and sending the spawn frame
 *   handoffSession     move a resumable worktree session to another machine
 *   handoffs           lazy factory for the single HandoffCoordinator
 *
 * They move together because resume calls resurrect, resurrect calls
 * finishResurrect, and handoffs wires resume/resurrect as ports into the
 * coordinator. Splitting them puts a call across a boundary for no gain.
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
import { createLogger } from '@podium/logger'
import type { IssueId, MachineId, ResumeRef, SessionId, SessionMeta, UserId } from '@podium/model'
import { type AgentKind, asSessionId } from '@podium/model'
import type { SessionBindingAdoptLaunchInstruction } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import type { AutoContinueController } from '../../auto-continue'
import { type ResolvedLaunchSelection, resolveLaunchSelection } from '../../model-validation'
import { soleMemberFor } from '../../sole-member'
import type { SessionStore } from '../../store'
import { ACCESS_REFUSAL_MESSAGES } from '../credentials/access'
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
import { cancelOpenParks } from './park-command'
import type { SessionRecordReads, SessionSubject } from './records'
import type { SessionRepository } from './repository'
import type { Session } from './session'
import type { SessionWriter } from './session-lifecycle-types'
import type { SessionStart } from './session-start'
import type { SessionStateService } from './session-state/service'
import { homeIdOfDelivery, type Placement, placeConversation } from './switch-credential'
import type { SessionWorkspace } from './workspace'

const log = createLogger('server:session-revival')

/** The explicit choices a wake may carry (`--model`, `--effort`, `--force-unknown-model`). */
export interface ExplicitWake {
  model?: string
  effort?: string
  forceUnknownModel?: boolean
}

/** An explicit wake asked of a session that is running, or already being woken. */
export const EXPLICIT_WAKE_ON_LIVE =
  '--model/--effort apply only when the session is woken; this session is already running or being woken and will not respawn with these flags.'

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
    agentProfileId?: string
    existingOnly?: boolean
  }): Promise<PreparedSessionInstructions>
  onWorktreesChanged(repoPath: string, machineId?: MachineId): void
}

type ResurrectionResult = {
  ok: boolean
  reason?: string
  /** The pair applied to this wake, echoed so an older server cannot ignore flags silently. */
  wakeSelection?: { model: string; effort: string }
}

export class SessionRevival {
  /** ONE coordinator for the life of this owner — its single-flight map is the
   *  guard. A per-call coordinator would start every dispatch with an empty map. */
  private handoffCoordinator: HandoffCoordinator | undefined
  /** One resurrection transition per session, including async workspace repair. */

  private readonly pendingResurrections = new Map<SessionId, Promise<ResurrectionResult>>()
  constructor(private readonly ports: SessionRevivalPorts) {}

  /** A resurrection of this session is in flight (POD-6160 D2f). */
  resurrecting(sessionId: SessionId): boolean {
    return this.pendingResurrections.has(sessionId)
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
        // already stamps this for the parked case above.)
        this.ports.sessions.get(existing.sessionId)?.markResumed()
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
    const sessionId = input.sessionId ?? asSessionId(randomUUID())
    const preparedInstructions = await this.ports.instructionsForStart({
      sessionId,
      cwd: input.cwd,
      agentKind: input.agentKind,
      ...(issueId ? { issueId } : {}),
    })
    const spawned = await this.ports.spawn({
      agentKind: input.agentKind,
      ownerUserId,
      cwd: input.cwd,
      title: input.title,
      origin: { kind: 'resume', conversationId: input.conversationId },
      resume: input.resume,
      machineId,
      ...(preparedInstructions.instructions.length
        ? { instructions: preparedInstructions.instructions }
        : {}),
      ...(input.spawnedBy ? { spawnedBy: input.spawnedBy } : {}),
      ...(issueId ? { issueId } : {}),
      sessionId,
    })
    await preparedInstructions.commit()
    return spawned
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
        this.pendingResurrections.has(sessionId) ||
        (session.status !== 'hibernated' && session.status !== 'exited')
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
  private async explicitSelectionFor(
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

  /** Wake a hibernated session: respawn under the same id with its resume ref.
   *  If stop freed the worktree, recreates it from the preserved branch first
   */
  async resurrectSession(
    input: {
      sessionId: SessionId
      adoptedBinding?: SessionBindingAdoptLaunchInstruction
      model?: string
      effort?: string
      forceUnknownModel?: boolean
    },
    issues: SessionIssueWorkflowPort,
  ): Promise<ResurrectionResult> {
    // A parked session is out of memory: restore it from its row for the wake
    // (POD-6160). Every wake comes through here, the resume path included.
    if (!this.ports.withSession) return await this.resurrectResident(input, issues)
    return await this.ports.withSession(input.sessionId, 'resurrect', () =>
      this.resurrectResident(input, issues),
    )
  }

  private async resurrectResident(
    {
      sessionId,
      adoptedBinding,
      model,
      effort,
      forceUnknownModel,
    }: {
      sessionId: SessionId
      adoptedBinding?: SessionBindingAdoptLaunchInstruction
      model?: string
      effort?: string
      forceUnknownModel?: boolean
    },
    issues: SessionIssueWorkflowPort,
  ): Promise<ResurrectionResult> {
    const session = this.ports.sessions.get(sessionId)
    if (!session) return await Promise.resolve({ ok: false, reason: 'unknown session' })
    if (session.archived) return await Promise.resolve({ ok: false, reason: 'session is archived' })
    const explicitWake = model !== undefined || effort !== undefined || forceUnknownModel === true
    const noOverride = {
      ok: false,
      reason: EXPLICIT_WAKE_ON_LIVE,
    }
    const pending = this.pendingResurrections.get(sessionId)
    if (pending) return explicitWake ? noOverride : pending
    // Hibernated (parked on purpose) and exited (process died or was killed
    // externally) are the same situation here: no process, but the row and the
    // resume ref are intact — both come back with one spawn.
    if (session.status !== 'hibernated' && session.status !== 'exited') {
      if (explicitWake) return noOverride
      // The banner may be based on an older client snapshot than this
      // authoritative row. A previous click can already have moved the row to
      // `starting`, or a daemon reattach can have made it `live`; in either
      // case there is nothing else to spawn. Resurrection is intentionally
      // idempotent so a stale banner does not turn a successful wake into a
      // misleading "process still running" error. Republish the current row so
      // the client converges immediately.
      this.ports.broadcastSessions()
      return await Promise.resolve({ ok: true })
    }
    // A shell has no conversation to lose — a fresh spawn in the same cwd IS
    // full recovery, so it never needs a resume ref. Agents do: respawning one
    // without its ref would silently discard the conversation.
    //
    // …UNLESS THERE IS PROVABLY NO CONVERSATION (POD-2392). An agent that dies
    // during startup — Codex showing its own updater prompt before it opens a
    // thread, and failing the install — leaves a row with no ref and nothing to
    // resume INTO, so the safeguard above was refusing to protect anything while
    // the panel's only remaining offer was to delete the row. `neverBound` is
    // the durable proof that this launch never had a conversation; on it, and
    // only on it, the spawn below goes out without a resume ref, which for a
    // never-bound launch is not a discarded conversation but the same start
    // over again.
    //
    // The safeguard is UNCHANGED for everything else, and that includes every
    // ambiguous case: a session whose ref was taken away by identity
    // arbitration, a harness whose id we never learned, and any row written
    // before the proof existed all still refuse. "No ref" never became the
    // condition; "proven never bound" is a strictly narrower one.
    //
    // The message-wake path (`SessionInbox.queueText`) deliberately keeps
    // refusing on `!resume` alone: an addressed message wants an agent primed
    // with it, which is what spawn-on-wake already builds. This verb is the
    // operator's retry, not that one.
    if (session.agentKind !== 'shell' && !session.resume && !session.neverBound) {
      return await Promise.resolve({ ok: false, reason: 'no resume ref' })
    }

    let selection: ResolvedLaunchSelection | undefined
    if (explicitWake) {
      selection = await this.explicitSelectionFor(session, { model, effort, forceUnknownModel })
      // Catalog/settings reads suspend. Another wake may have claimed this
      // session meanwhile; never silently discard a caller's explicit choice.
      if (
        this.pendingResurrections.has(sessionId) ||
        (session.status !== 'hibernated' && session.status !== 'exited')
      )
        return noOverride
    }

    // Recreate a worktree freed by stop (or deleted out-of-band) before spawn
    // so the agent has a real cwd. Transcript inspection does not need this.
    // Queue-driven wakes may run in the background, but this promise covers
    // workspace preparation, the durable starting state, fencing and spawn.
    // Handoff already imported the source workspace and set session.cwd to the
    // target path. The issue is deliberately rehomed only after this spawn
    // succeeds, so consulting its still-source-machine worktree here would
    // mistake the ordered handoff transition for stale resume state.
    const resurrection = this.prepareResumeWorkspace(session, issues, adoptedBinding)
      .then(
        async (result) => await this.finishResurrect(session, result, adoptedBinding, selection),
      )
      .finally(() => {
        this.pendingResurrections.delete(sessionId)
      })
    this.pendingResurrections.set(sessionId, resurrection)
    return await resurrection
  }

  private async prepareResumeWorkspace(
    session: Session,
    issues: SessionIssueWorkflowPort,
    adoptedBinding?: SessionBindingAdoptLaunchInstruction,
  ): Promise<{ ok: boolean; reason?: string; cwd?: string }> {
    if (adoptedBinding) return { ok: true, cwd: session.cwd }
    // Daemon RPCs have individual deadlines. A cross-machine repair can make
    // several requests, so bound the full preparation too. A late Git result
    // can leave a worktree for the next retry to adopt; it cannot launch the agent.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.ports.workspace.ensureSessionWorktree(session, issues),
        new Promise<{ ok: false; reason: string }>((resolve) => {
          timer = setTimeout(
            () => resolve({ ok: false, reason: 'timed out preparing the workspace for resume' }),
            90_000,
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async finishResurrect(
    session: Session,
    ensured: { ok: boolean; reason?: string; cwd?: string },
    adoptedBinding?: SessionBindingAdoptLaunchInstruction,
    selection?: ResolvedLaunchSelection,
  ): Promise<ResurrectionResult> {
    const sessionId = session.sessionId
    // `ensureSessionWorktree` may be asynchronous. Re-check the retirement
    // boundary after it resolves so an archive racing the ensure cannot spawn.
    if (session.archived) return { ok: false, reason: 'session is archived' }
    if (!ensured.ok) return { ok: false, reason: ensured.reason }
    // THE CWD IS A VALUE HERE AND A DRAFT FIELD AT THE WRITE [POD-3330]. It is
    // read back twice before this method's own write — by the instruction
    // preparation below and by the spawn frame after it — and the ensure that
    // produced it may have been AWAITED, so hoisting it is what keeps the draft
    // from having to span that suspension (spec rule 26).
    const cwd = ensured.cwd || session.cwd
    // The credential STORED ON THE SESSION, never today's default: a session
    // revives on what it ran on (credential management §9). Resolved before
    // the session is marked starting, so a refusal leaves it where it was and
    // sends nothing; it never falls back to another login.
    const stored = await this.ports.launchConfig.storedCredential({
      harness: session.agentKind,
      credentialId: session.credentialId,
      accountId: session.accountId,
      ownerUserId: session.ownerUserId,
      machineId: session.machineId,
      sessionId,
    })
    if (!stored.ok) return { ok: false, reason: stored.message }
    const access = await this.ports.launchConfig.access({
      harness: session.agentKind,
      ...(session.lifecycleDriverRequest() ? { driverId: session.lifecycleDriverRequest() } : {}),
      credentialId: stored.credentialId,
      owner: session.ownerUserId,
      machineId: session.machineId,
      sessionId,
    })
    if (!access.ok) return { ok: false, reason: access.message }
    // THE CONVERSATION WHERE THIS RESUME LOOKS (credential management §9): a
    // session switched while it was stopped wakes in its new credential's
    // home, so the daemon first places the newest copy there. Before the row
    // is marked starting; a failure is logged and the wake goes on, and the
    // harness then says what it cannot find.
    if (session.resume) {
      const placed = await placeConversation(
        {
          daemonSupports: (machineId, cap) => this.ports.machines.daemonSupports(machineId, cap),
          conversationPrepare: async (request, machineId) =>
            await this.ports.rpc.conversationPrepare(request, machineId),
        },
        {
          sessionId,
          agentKind: session.agentKind,
          machineId: session.machineId,
          cwd,
          resume: session.resume,
        },
        {
          credentialId: access.credentialId,
          homeId: homeIdOfDelivery(access.access?.delivery),
          ...(access.access?.delivery ? { delivery: access.access.delivery.kind } : {}),
        },
      ).catch(
        (err: unknown): Placement => ({
          kind: 'failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      )
      if (placed.kind === 'failed') {
        log.warn('the conversation was not placed before a wake', {
          sessionId,
          error: placed.error,
        })
      }
    }
    // Name the allowed companions so model defaults can never leak into a
    // restart frame, even if the launch-config API later grows new fields.
    const { subagentModel, seedCliTheme } = await this.ports.launchConfig.modelDefaults(
      session.agentKind,
      session.ownerUserId,
    )

    const preparedInstructions = await this.ports.instructionsForStart({
      sessionId,
      cwd,
      agentKind: session.agentKind,
      ...(session.issueId ? { issueId: session.issueId } : {}),
      ...(session.agentProfileId ? { agentProfileId: session.agentProfileId } : {}),
      existingOnly: true,
    })
    // A revival in flight across its owner's leaving (POD-7594, security review
    // F6): its access may have been resolved before a removal or a disable
    // committed. Read again right before the row becomes `starting`, from which
    // on that change stops it; nothing is sent for someone who is no longer a
    // member, with a secret or without (final review N4), and nothing is left
    // to undo.
    if (!(await this.ports.store.users.get(session.ownerUserId))) {
      return { ok: false, reason: ACCESS_REFUSAL_MESSAGES['not-yours'] }
    }
    await this.ports.repository.write(
      this.ports.writer,
      session,
      (draft) => {
        draft.cwd = cwd
        draft.status = 'starting'
        draft.exitCode = undefined
        // A session from before credentials revives on the credential its old
        // account reads as now; the row names it from here on, so a removal, an
        // unshare or a member leaving finds this process by it (POD-7594, F5).
        if (!draft.credentialId && access.credentialId) draft.credentialId = access.credentialId
        if (selection) session.setRequestedModel(selection, draft)
        // Waking a session resets its hibernation idle timer — otherwise a stale
        // lastActiveAt makes it immediately eligible to be parked again.
        session.markResumed(draft)
      },
      // A WAKE CANCELS THE PARK (POD-7756): the session's park commands that
      // have not ended are cancelled with the wake's own write, so one still
      // waiting on the server is never sent after it.
      async () => {
        await cancelOpenParks(this.ports.store, session)
      },
    )
    // The durable commit suspends; retirement must still prevent a launch.
    if (session.archived) return { ok: false, reason: 'session is archived' }
    const observationLease = await this.ports.observerIdentity.fence(session)
    // Awaited: a spawn carrying a secret is judged against the link at the send.
    await this.ports.toMachine(session.machineId, {
      type: 'spawn',
      sessionId,
      durableLabel: session.durableLabel,
      agentKind: session.agentKind,
      cwd: session.cwd,
      // EVERY spawn frame carries a server-minted binding instruction; the daemon
      // refuses one that carries neither (POD-1647). A handoff-adopted launch
      // brings its own; every other resurrect mints a RELAUNCH spawn instruction
      // — it re-launches the process under the binding this session already has,
      // and mints that binding for a session born before the store existed.
      // The generation makes each attempt its own transition while a redelivered
      // frame stays idempotent.
      ...(adoptedBinding
        ? { adoptedBinding }
        : {
            binding: {
              delegation: session.delegation,
              transitionId: `relaunch:${sessionId}:${observationLease?.observationGeneration ?? 0}`,
              machineAccess: 'allowed' as const,
              principal: { kind: 'user' as const, userId: session.ownerUserId },
              ...(session.issueId ? { issueId: session.issueId } : {}),
              relaunch: true,
            },
          }),
      ...(observationLease
        ? {
            observationGeneration: observationLease.observationGeneration,
            observationBindingVersion: observationLease.bindingVersion,
            observationProviderSessionId: observationLease.providerSessionId,
          }
        : {}),
      // The working time total the daemon reported last (POD-7682): a daemon that holds no
      // state for this session starts its own from it.
      ...(session.workingMsTotal !== undefined ? { workingMsTotal: session.workingMsTotal } : {}),
      ...(session.resume ? { resume: session.resume } : {}),
      ...(session.lifecycleDriverRequest()
        ? { requestedDriverId: session.lifecycleDriverRequest() }
        : {}),
      ...(preparedInstructions.instructions.length
        ? { instructions: preparedInstructions.instructions }
        : {}),
      geometry: session.terminal.geometry,
      ...(subagentModel !== undefined ? { subagentModel } : {}),
      ...(seedCliTheme !== undefined ? { seedCliTheme } : {}),
      // Omission is intentional: the harness owns resume behaviour. Only a
      // selection supplied on this wake may set model or effort.
      ...(selection && selection.model !== 'auto' ? { model: selection.model } : {}),
      ...(selection && selection.effort !== 'auto' ? { effort: selection.effort } : {}),
      // THE CREDENTIAL, in its own field and nowhere else (credential
      // management §8): read from the vault above, before the row was
      // written, and held in memory until this frame goes out.
      ...(access.access ? { access: access.access } : {}),
    })
    await preparedInstructions.commit()
    if (selection?.forced) {
      await this.ports.store.events.appendEvent({
        ts: new Date().toISOString(),
        kind: 'agent.model_forced',
        subject: sessionId,
        payload: {
          sessionId,
          harness: session.agentKind,
          model: selection.model,
          ...(session.issueId ? { issueId: session.issueId } : {}),
        },
      })
    }
    this.ports.broadcastSessions()
    return {
      ok: true,
      ...(selection ? { wakeSelection: { model: selection.model, effort: selection.effort } } : {}),
    }
  }
}
