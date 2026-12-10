import { createLogger } from '@podium/logger'
import type {
  AgentKind,
  CredentialId,
  IssueId,
  MachineId,
  ResumeRef,
  SessionDesired,
  SessionId,
  SessionMeta,
  TranscriptItem,
  UserId,
  WorkspaceId,
} from '@podium/model'

/**
 * WHO a session wire projection is being built for — the explicit argument
 * `sessionWire()` takes so a future suppression rule has exactly one home
 * (POD-366; policy is Phase 3 / POD-290).
 *
 * It is POD-365's `ActorRef` and NOT a new type, deliberately. ActorRef is
 * already the closed discriminated union over ADR 9 D1's four principal kinds
 * (user / agent / machine / system), and this issue's brief forbids introducing a
 * parallel identity field ahead of POD-323. Reusing it also means a scoped
 * projection can later distinguish "a human reading their own session" from "an
 * agent reading on someone's behalf" without a second vocabulary — and, per
 * `fields/README.md` rule 2, a redacted arm can be added to the union rather than
 * overloading `null`.
 */
export type SessionWirePrincipal = SessionStatePrincipal

const log = createLogger('server:sessions')

import { buildShellLifetimeInputs, decideShellLifetime, isIssueClosed } from '@podium/model'
import type {
  DaemonPtyInputBatch,
  DaemonPtyOutputBatch,
  InteractionEvent,
  LiveServerMessage,
  MachinePrincipal,
  PendingInteraction,
} from '@podium/protocol'
import type {
  ControlMessage,
  MachineReportBody,
  TurnEvent,
  TurnReceipt,
} from '@podium/protocol/daemon'
import type { MutationLedgerPort } from '@podium/sync'
import type { AutoContinueController } from '../../auto-continue'
import type { CommandPrincipal } from '../../command-principal'
import type { BrowserOpenGateway } from '../../gateway/browser-open'
import type { ClientPrincipal } from '../../gateway/client-principal'
import type {
  ClientBroadcastOptions,
  ClientConn,
  ClientRegistry,
} from '../../gateway/client-registry'
import type { SessionsDaemonFrame } from '../../gateway/daemon-frame-routing'
import type { Capability } from '../../issue-authz'
import { ownershipSnapshotFromMachines } from '../../machine-access'
import type { SessionStore } from '../../store'
import { NO_LIFECYCLE } from '../../store/types'
import type { EventBus } from '../bus'
import { credentialIdForRef } from '../credentials/credential-ref'
import type { WriteFunnel } from '../funnel'
import type { DaemonRpcService } from '../machines/rpc'
import type { MachinesService, MachineUseResolver } from '../machines/service'
import { resolveShellOwningIssue } from '../shells/service'
import type { SessionClientControl } from './client-control'
import type { ReportAfterCommit, SessionDaemonLifecycle } from './daemon-lifecycle'
import type { SessionDaemonProjection } from './daemon-projection'
import { type SessionFacts, SessionFactsReader, type SessionSeatFacts } from './facts'
import { machineUseGateFor } from './handoff/access'
import type { AssertMachineUse, HandoffCaller } from './handoff/ports'
import type { AnswerChoice, InboxPrincipalReference, SessionInbox } from './inbox'
import type { SessionIssueWorkflowPort } from './issue-workflow-port'
import type { LifecycleSnapshot } from './lifecycle-controller'
import type { ReceiptSender, ReceiptSendInput, ReceiptSendVia } from './receipt-send'
import type { RuntimeEventGate } from './runtime-event-gate'
import type { SessionRuntimeGateway } from './runtime-gateway'
import { DEFAULT_GEOMETRY } from './session-shared'
import type { SessionSpawnResult } from './session-start'
import type { SessionOwnerMemo } from './session-state/service'
import type { TurnPreviewAccumulator } from './turn-preview'

export { APPLIED_MUTATIONS_MAX_AGE_MS } from './session-shared'
export type { SessionSpawnResult }
// Re-exported for `relay.ts`, which imports both from here. Neither is
// DECLARED here: DEFAULT_GEOMETRY lives in session-shared.ts (three
// consumers, no single owner) and SessionSpawnResult lives with the module
// that produces it. POD-302's registry names declaration SITES, so pointing
// it at a re-export is what went stale after the extraction.
export { DEFAULT_GEOMETRY }

import type { SessionActivityHistory, SessionActivityHistoryResult } from './activity-history'
import type { AgentConcurrencyHistory, AgentConcurrencyHistoryResult } from './concurrency-history'
import type { SessionLaunchConfig } from './launch-config'
import type { SessionLiveTopics } from './live-topics'
import type { SessionMachineReconciler } from './machine-reconciler'
import type { SessionNaming } from './naming'
import type { ParkedRuntimeEvent } from './projection-failure'
import type { SessionBroadcastCoordinator } from './publication/broadcast'
import type { SeatFactsQuery, SessionRecords } from './records'
import type {
  SessionAdditionalWrite,
  SessionProjectionEvent,
  SessionRepository,
} from './repository'
import type { SessionResidency } from './residency'
import type { Session } from './session'
import { shellActivityInputs } from './session-activity'
import type { SessionAuthz } from './session-authz'
import type { SessionBindingReceipts } from './session-binding'
import type { SessionClientPlane } from './session-client-plane'
import { emitSessionExited } from './session-exited'
import type { SessionKill } from './session-kill'
import type { SessionWriter } from './session-lifecycle-types'
import type { SessionMetaOps } from './session-meta-ops'
import type { ExplicitWake, SessionRevival } from './session-revival'
import type { SessionStart } from './session-start'
import { SessionStateRegistry } from './session-state/registry'
import type { SessionStatePrincipal, SessionStateService } from './session-state/service'
import type { SessionTeardown } from './session-teardown'
import { wireSessionLifecycle } from './session-wiring'
import type { SessionListCaller, SessionView } from './view'
import type { SessionWorkspace } from './workspace'

/** Composition types — live in session-lifecycle-types.ts (POD-1396). */
export type {
  SessionDeletePlan,
  SessionLedger,
  SessionLifecycleDeps,
  SessionRestorePlan,
  SessionWriter,
  SessionWriters,
} from './session-lifecycle-types'

import type { SessionLifecycleDeps, SessionRestorePlan } from './session-lifecycle-types'

/** Daemon frames that may concern a parked session (POD-6160 D2f). */
const DAEMON_FRAMES_FOR_PARKED: ReadonlySet<string> = new Set([
  'runtimeQueueDrainAbandoned',
  'agentExit',
  'bind',
  'reattachFailed',
  'sessionKillResult',
])

/** Session lifecycle runtime + composition boundary (POD-1396 facade). */
/** What the machine report mechanism knows about a reported session's row (POD-7725). */
export interface SessionReportRow {
  readonly status: Session['status']
}

/** The session side of machine reports (POD-7725); see {@link SessionLifecycle.machineReports}. */
export interface SessionMachineReports {
  /** The sessions among `sessionIds` whose row exists, is not deleted and is this machine's. */
  owned(
    machineId: MachineId,
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, SessionReportRow>>
  /**
   * Make `load` resident, hold the write turns of `write` while `inTurns` runs, then run
   * `afterTurns` with its result while `load` is still resident.
   */
  hold<T>(
    load: readonly SessionId[],
    write: readonly SessionId[],
    inTurns: () => Promise<T>,
    afterTurns: (result: T) => Promise<void>,
  ): Promise<void>
  /** Put back on these live sessions what a rolled-back transaction installed. */
  freshen(sessionIds: readonly SessionId[]): void
  agentState(
    machineId: MachineId,
    body: MachineReportBody<'sessionAgentState'>,
  ): Promise<ReportAfterCommit | undefined>
  observerIdentity(
    machineId: MachineId,
    body: MachineReportBody<'sessionObserverIdentity'>,
  ): Promise<undefined>
  providerRebound(
    machineId: MachineId,
    body: MachineReportBody<'sessionProviderRebound'>,
  ): Promise<ReportAfterCommit | undefined>
  sessionEnded(
    machineId: MachineId,
    body: MachineReportBody<'sessionEnded'>,
  ): Promise<ReportAfterCommit | undefined>
  title(machineId: MachineId, body: MachineReportBody<'sessionTitle'>): Promise<undefined>
  /** The model, mode and colour (POD-8002): written only when moved; broadcast after commit. */
  model(
    machineId: MachineId,
    body: MachineReportBody<'sessionModel'>,
  ): Promise<ReportAfterCommit | undefined>
  mode(
    machineId: MachineId,
    body: MachineReportBody<'sessionMode'>,
  ): Promise<ReportAfterCommit | undefined>
  color(
    machineId: MachineId,
    body: MachineReportBody<'sessionColor'>,
  ): Promise<ReportAfterCommit | undefined>
  /** The sign-in reading (POD-8003): judgement stays here; broadcast after a changed row. */
  auth(
    machineId: MachineId,
    body: MachineReportBody<'sessionAuth'>,
  ): Promise<ReportAfterCommit | undefined>
  /** The folder (POD-8004): saved when moved, adopted by the issue in the same transaction. */
  cwd(
    machineId: MachineId,
    body: MachineReportBody<'sessionCwd'>,
  ): Promise<ReportAfterCommit | undefined>
  activity(
    machineId: MachineId,
    body: MachineReportBody<'sessionActivity'>,
  ): Promise<ReportAfterCommit | undefined>
  lastActive(machineId: MachineId, body: MachineReportBody<'sessionLastActive'>): Promise<undefined>
}

export class SessionLifecycle {
  /** Live maps — public: the composition root's cross-module closures (and the
   *  relay tests, via `(reg as any).sessions/.clients`) reach them directly. */
  readonly sessions!: Map<SessionId, Session>
  /** THE CLIENT CONNECTION SET — OWNED BY THE GATEWAY (POD-390). */
  readonly clients!: ClientRegistry
  /** Daemon presence reconciliation for one machine (POD-1396). */
  private readonly machineReconciler!: SessionMachineReconciler
  /** The curated name slot and its provenance rule (POD-1396). */
  private readonly naming!: SessionNaming
  /** Model/effort/credential resolution for a spawn frame (POD-1396). */
  private readonly launchConfig!: SessionLaunchConfig
  /** Request resolution + spawn-frame construction (POD-1396). */
  private readonly sessionStart!: SessionStart
  /** Ending a session in one of four survival shapes (POD-1396). */
  private readonly sessionTeardown!: SessionTeardown
  private readonly sessionKill!: SessionKill
  private readonly sessionClientPlane!: SessionClientPlane
  private readonly sessionAuthz!: SessionAuthz
  private readonly sessionMetaOps!: SessionMetaOps
  /** Resume / resurrect / handoff (POD-1396). */
  private readonly sessionRevival!: SessionRevival
  private readonly store!: SessionStore
  private readonly now!: () => number
  private readonly bus!: EventBus
  private readonly machines!: MachinesService
  private readonly toMachine = (machineId: MachineId, msg: ControlMessage): Promise<void> =>
    this.machines.toMachine(machineId, msg)
  private readonly rpc!: DaemonRpcService
  private readonly toPtyInput = (machineId: MachineId, input: DaemonPtyInputBatch): void =>
    this.machines.toPtyInput(machineId, input)
  /** Durable viewer/shared-surface state, isolated behind explicit ports. */
  readonly state!: SessionStateService
  /** Backend auto-continue loop — re-arms retryable errored agents. */
  private readonly autoContinue!: AutoContinueController
  private readonly autoContinueSettings!: import('./settings-refresh').AutoContinueSettingsRefresh
  /** Attributed inbound text, answers, FIFO queueing and controller gating. */
  readonly inbox!: SessionInbox
  readonly sendText!: SessionInbox['sendText']
  readonly interruptText!: SessionInbox['interruptText']
  readonly interruptTurn!: SessionInbox['interruptTurn']
  readonly queueText!: SessionInbox['queueText']
  readonly retractQueuedMessage!: SessionInbox['retract']
  readonly hasQueuedMessage!: SessionInbox['hasQueuedMessage']
  readonly queuedMessagePosition!: SessionInbox['queuedMessagePosition']
  readonly resumeAndSend!: SessionInbox['resumeAndSend']
  readonly answerAskUserQuestion!: (input: {
    /** Whose write the answer's admission is (POD-6602). */
    writer: SessionWriter
    interactionId?: string
    sessionId: SessionId
    choices?: AnswerChoice[]
    skip?: boolean
    principal?: InboxPrincipalReference
  }) => Promise<{ ok: boolean; reason?: string }>
  readonly setSessionDraft!: (
    input: { sessionId: SessionId; text: string },
    fromClientId?: string,
  ) => void
  readonly draftRevision!: SessionStateService['draftRevision']
  /** The `sessions.handoff` handler (POD-642), built on first use. It holds the
   *  single-flight registry that stops a duplicate dispatch from forking a
   *  session, so it must outlive one call — see `handoffs()`. */
  /** The write funnel — owns the durable metadata oplog (docs/spec/oplog-read-path.md). */
  private readonly funnel!: WriteFunnel
  readonly clientControl!: SessionClientControl
  readonly daemonProjection!: SessionDaemonProjection
  /** The Agent Runtime contract's server half (POD-1761 W3): the pass-through
   *  for the five machine verbs, the durable completion of `queue`, and the sink
   *  for the driver's causal stream. Routed through by the daemon projection and
   *  the delivery gate in `session-wiring.ts` (POD-4414 Phase 0 removed the flag
   *  this comment used to wait on). */
  readonly runtimeEventGate!: RuntimeEventGate
  readonly runtimeGateway!: SessionRuntimeGateway
  /** The in-progress turn's preview fold (POD-2293). Absent when the machine
   *  switch is off — the plane is not constructed at all, so an unflagged server
   *  runs no listener and holds no per-session preview state. */
  turnPreviews?: TurnPreviewAccumulator
  /** The send seam W4's migrated callers route through: one legacy-shaped answer
   *  now, one honest receipt to reconcile with later, and the single place the
   *  per-session contract flag is read. */
  readonly receiptSender!: ReceiptSender
  /**
   * THE MIGRATED SEND VERB (POD-1761 W4) — what `sendText` / `queueText` /
   * `interruptText` / `resumeAndSend` above collapse into.
   *
   * An arrow rather than a bound field because `receiptSender` is assigned by
   * the composition function below this declaration: reading it inside the
   * closure defers the read to call time, which is what keeps the construction
   * -order audit satisfied without reordering the wiring.
   *
   * The four verbs stay exported beside it, and not only for the legacy path —
   * `ReceiptSender` itself calls them when a session has no driver behind it.
   * They are the driverless-session implementation, not dead weight awaiting
   * deletion.
   */
  readonly receiptSend = async (
    via: ReceiptSendVia,
    input: ReceiptSendInput,
    onReceipt?: (receipt: TurnReceipt) => void,
  ): Promise<{ ok: boolean; queued?: boolean; position?: number; reason?: string }> =>
    await this.leased(input.sessionId, 'receiptSend', () =>
      this.receiptSender.send(via, input, onReceipt ? (receipt) => onReceipt(receipt) : undefined),
    )
  /**
   * THE PROTOCOL ASK SINK (POD-2023), assigned by the composition root once the
   * interactions aggregate exists.
   *
   * LATE-BOUND, and it has to be: the aggregate is built after session wiring
   * (it takes `sessionById` and the delivery gate, which are session-owned), so
   * a constructor argument here would be a cycle. The daemon lifecycle reads it
   * through a closure, which the construction-order audit permits precisely
   * because a deferred read cannot observe the unassigned value.
   *
   * `undefined` until then, and a frame that arrives first is dropped rather
   * than queued — a server-family session cannot exist before the aggregate
   * does, because nothing can spawn one until the server is serving.
   */
  interactionAnswer?: NonNullable<import('./inbox').SessionInboxDeps['contractAnswer']>
  pendingQuestion?: (
    sessionId: SessionId,
  ) => Promise<import('@podium/protocol').PendingInteractionWire | null>
  interactionAsk?: (msg: { sessionId: SessionId; interaction: PendingInteraction }) => void
  /**
   * THE FAILURE SINK (POD-2414), late-bound for the same reason and on the same
   * terms as {@link interactionAsk} above.
   *
   * Every coarse turn boundary the runtime event gate commits is handed over,
   * not only the failures: the aggregate opens an ask on a needs-human failure
   * AND closes the stale one when a turn proves the session is running again,
   * and both halves have to see the same stream to stay in step.
   *
   * The returned promise is awaited by the gate's projector before its durable
   * cursor advances, so this must be safe to repeat.
   */
  interactionTurn?: (msg: { sessionId: SessionId; ev: TurnEvent; at: string }) => Promise<void>
  /**
   * THE RESOLUTION SINK (POD-2414), late-bound like its two siblings.
   *
   * `runtimeInteractionAsked` carries only the `asked` arm, so a protocol ask
   * resolved inside the harness's own UI had nothing to retire it. The coarse
   * stream's `interaction` events carry `answered` and `expired` too, and this
   * is where they reach the aggregate.
   */
  interactionResolved?: (msg: { sessionId: SessionId; ev: InteractionEvent }) => Promise<void>
  /**
   * A RUNTIME EVENT THE BOARD PROJECTION SET ASIDE (POD-7763), late-bound like
   * its siblings: the composition root tells the operator through the notice
   * inbox. Awaited before the projection's cursor moves past the record, and
   * called again for the same record after a crash, so it must be safe to repeat.
   */
  runtimeProjectionParked?: (record: ParkedRuntimeEvent) => Promise<void>
  private readonly daemonLifecycle!: SessionDaemonLifecycle
  readonly workspace!: SessionWorkspace
  readonly view!: SessionView
  readonly repository!: SessionRepository
  /** Durable session records read from the database (POD-6160). */
  readonly records!: SessionRecords
  /** Which parked sessions stay in memory: leases and viewers (POD-6160 D2f). */
  readonly residency!: SessionResidency
  readonly broadcasts!: SessionBroadcastCoordinator
  /** The `session.terminalState` and `session.condition` producers (POD-6764). */
  readonly liveTopics!: SessionLiveTopics
  private readonly browserOpen!: BrowserOpenGateway
  private readonly bindingReceipts!: SessionBindingReceipts
  /** Durable 12-hour fleet-concurrency read model for the global status strip. */
  private readonly concurrencyHistory!: AgentConcurrencyHistory
  readonly contextReads!: import('./context-reads').SessionContextReads
  /** Durable per-session phase-transition log for the waterfall's segments. */
  private readonly activityHistory!: SessionActivityHistory
  /**
   * The server's own account for a session write (`sessions.lifecycle`, ADR 12
   * D9, POD-6601): for the server's own callers that act on a session outside
   * any command, and for tests. A command writes with its own writer.
   */
  get serverWriter(): SessionWriter {
    return this.deps.writers.lifecycle
  }
  /** The saved reading `session.activity`'s value, whatever its state (POD-8050). */
  private async sessionActivity(sessionId: SessionId) {
    return (await this.deps.savedReadings.readSavedReading('session.activity', sessionId))?.value
  }

  constructor(private readonly deps: SessionLifecycleDeps) {
    // ORDER UNCHANGED — body lives in session-wiring.ts as a verbatim move.
    // scripts/server-construction-order.ts walks that interior (POD-1411).
    wireSessionLifecycle(this, deps)
  }
  prepareInboxSend(...args: Parameters<SessionMetaOps['prepareInboxSend']>): Promise<void> {
    return this.sessionMetaOps.prepareInboxSend(...args)
  }
  authorizeQueuedInputAtApply(
    input: Parameters<SessionAuthz['authorizeQueuedInputAtApply']>[0],
  ): Promise<import('./inbox').InboxAuthorizationDecision> {
    const authorization: Promise<import('./inbox').InboxAuthorizationDecision> =
      this.sessionAuthz.authorizeQueuedInputAtApply(input)
    return authorization
  }
  async dispose(): Promise<void> {
    // Ahead of everything else: it owns coalescing timers, and a timer that
    // fires into a half-disposed registry publishes into sessions that are gone.
    this.turnPreviews?.dispose()
    this.residency.dispose()
    // Same hazard, one step further out (POD-2842): the outbox drain re-arms
    // itself on a timer and every wake-up reads the queue table, so a shutdown
    // taken while a row is in flight woke into the store `server.ts` closes
    // right after this call. Stopping it loses nothing — the row is durable and
    // the next bind re-drains it.
    this.inbox.dispose()
    this.concurrencyHistory.dispose()
    this.contextReads.dispose()
    this.activityHistory.dispose()
    this.autoContinueSettings.close()
    this.autoContinue.dispose()
    this.browserOpen.dispose()
    // Run any coalesced session broadcast + pending delta batch. The durable
    // change log is already complete (commits happen at persist time, #256);
    // this just drains the in-flight fan-out tail deterministically.
    await this.flushBroadcasts()
  }
  sessionsGeneration(): number {
    return this.repository.sessionsGeneration()
  }
  onSessionProjection(listener: (event: SessionProjectionEvent) => void): () => void {
    return this.repository.onSessionProjection(listener)
  }
  async persist(
    writer: SessionWriter,
    session: Session,
    additionalWrite: SessionAdditionalWrite = () => {},
  ): Promise<void> {
    await this.repository.persist(writer, session, additionalWrite)
  }
  registerSession(session: Session): void {
    this.repository.registerSession(session)
  }

  async loadFromStore(): Promise<void> {
    await this.repository.loadFromStore()
    await this.autoContinueSettings.load()
  }

  onMachineAttached(principal: MachinePrincipal): Promise<void> {
    return this.sessionClientPlane.onMachineAttached(principal)
  }
  onMachineDetached(...args: any[]): void {
    ;(this.sessionClientPlane as any).onMachineDetached(...args)
  }
  private pushPriorities(): void {
    this.state.pushPriorities()
  }
  /**
   * THE FULL READER-SCOPED PROJECTION. Three callers, and the label names which
   * one [POD-3857] — see {@link SessionListCaller}. Everything else on the
   * server wants {@link sessionFacts}.
   */
  async listSessions(
    forPrincipal: SessionWirePrincipal | undefined,
    caller: SessionListCaller,
  ): Promise<SessionMeta[]> {
    return await this.view.list(forPrincipal, caller)
  }
  async agentConcurrencyHistory(): Promise<AgentConcurrencyHistoryResult> {
    return await this.concurrencyHistory.history()
  }
  async sessionActivityHistory(
    sessionIds: readonly SessionId[],
  ): Promise<SessionActivityHistoryResult> {
    return await this.activityHistory.history(sessionIds)
  }
  /** The member sessions of ONE issue, without wiring the rest [POD-1639].
   *  Same set and same fields as `sessionsForIssue(path, listSessions(), id)`;
   *  see {@link SessionView.listForIssue}. */
  async listSessionsForIssue(
    worktreePath: string | null,
    issueId: IssueId | undefined,
    forPrincipal?: SessionWirePrincipal,
  ): Promise<SessionMeta[]> {
    return await this.view.listForIssue(worktreePath, issueId, forPrincipal)
  }
  /** ONE session by id, without wiring the rest [POD-1646]. Same value as
   *  `listSessions(p).find((s) => s.sessionId === id)`; see
   *  {@link SessionView.byId}. */
  async sessionById(
    sessionId: SessionId,
    forPrincipal?: SessionWirePrincipal,
  ): Promise<SessionMeta | undefined> {
    return await this.view.byId(sessionId, forPrincipal)
  }
  /** A known set of sessions, without wiring the rest [POD-2322]. Same rows
   *  and source order as `listSessions(p).filter((s) => ids.has(s.sessionId))`;
   *  see {@link SessionView.byIds}. */
  async sessionsById(
    sessionIds: Iterable<SessionId>,
    forPrincipal?: SessionWirePrincipal,
  ): Promise<SessionMeta[]> {
    return await this.view.byIds(sessionIds, forPrincipal)
  }
  /** One session's `spawnedBy`, skipping the wire entirely [POD-1646];
   *  see {@link SessionView.spawnedByOf}. */
  async sessionSpawnedBy(
    sessionId: SessionId,
    forPrincipal?: SessionWirePrincipal,
  ): Promise<string | undefined> {
    return await this.view.spawnedByOf(sessionId, forPrincipal)
  }
  /**
   * THE RUNNING SESSIONS' FACTS (POD-6160): the resident sessions whose process
   * runs or is expected back. Synchronous and free of I/O: a running session is
   * always resident. For the readers that only ever act on running sessions
   * (nudge targets, worktree guards, live counts).
   */
  runningSessionFacts(): SessionFacts[] {
    return this.facts.running()
  }

  /** Every live (not deleted) session's facts, from the database (POD-6160). */
  async readSessionFacts(): Promise<SessionFacts[]> {
    return await this.facts.readAll()
  }

  /** These sessions' facts, from the database where they are not resident;
   *  unknown and deleted ids are absent (POD-6160). */
  async readSessionFactsByIds(sessionIds: Iterable<SessionId>): Promise<SessionFacts[]> {
    return await this.facts.readByIds(sessionIds)
  }

  async readSessionFactsById(sessionId: SessionId): Promise<SessionFacts | undefined> {
    return (await this.facts.readByIds([sessionId]))[0]
  }

  /** The member sessions of ONE issue, from the database (POD-6160). */
  async readSessionFactsByIssue(
    worktreePath: string | null,
    issueId: IssueId | undefined,
  ): Promise<SessionFacts[]> {
    return await this.facts.readByIssue(worktreePath, issueId)
  }

  /** {@link readSessionFactsByIssue} for a set of issues, read together (POD-7036). */
  async readSessionFactsByIssues(
    issues: readonly { worktreePath: string | null; issueId: IssueId }[],
  ): Promise<Map<IssueId, SessionFacts[]>> {
    return await this.facts.readByIssues(issues)
  }

  /** Every session at or below a path, whatever issue it is on (POD-6160). */
  async readSessionFactsByWorktree(worktreePath: string | null): Promise<SessionFacts[]> {
    return await this.facts.readByWorktree(worktreePath)
  }

  async readSessionFactsByMachine(machineId: MachineId): Promise<SessionFacts[]> {
    return await this.facts.readByMachine(machineId)
  }

  /** Sessions in one of these statuses, from the database (POD-6160). */
  async readSessionFactsWithStatuses(
    statuses: readonly SessionFacts['status'][],
  ): Promise<SessionFacts[]> {
    return await this.facts.readWithStatuses(statuses)
  }

  /** Sessions whose id starts with a short id (POD-4536), from the database. */
  async readSessionFactsByIdPrefix(prefix: string): Promise<SessionFacts[]> {
    return await this.facts.readByIdPrefix(prefix)
  }

  /** The candidates a birth ref can name, from the database (POD-6160). */
  async readSessionFactsByBirthRef(
    ref: { seq: number; letter: string } | { draft: number },
  ): Promise<SessionFacts[]> {
    return await this.facts.readBirthRefCandidates(ref)
  }

  /** A flight deck's seat candidates (POD-7431): the live sessions on these
   *  issues, with these ids or on these resume refs, without satellites. */
  async readSessionSeatFacts(query: SeatFactsQuery): Promise<SessionSeatFacts[]> {
    return await this.facts.readSeatFacts(query)
  }

  /** The sessions spawned by any of these sessions, from the database. */
  async readSessionFactsSpawnedBy(parentIds: readonly SessionId[]): Promise<SessionFacts[]> {
    return await this.facts.readChildren(parentIds)
  }

  /** Built lazily: `sessions` is assigned by the wiring pass, so a field
   *  initializer here would capture `undefined`. */
  private factsReader: SessionFactsReader | undefined
  private get facts(): SessionFactsReader {
    this.factsReader ??= new SessionFactsReader(
      this.sessions,
      this.records,
      this.deps.savedReadings,
    )
    return this.factsReader
  }
  // RETIRED at POD-309 (ADR 5 D8): the hub-mirror apply path lived here —
  // `upstreamSessions` / `upstreamStale` / `upstreamOwnMachineIds`, the
  // `setUpstreamSessions` ingest that stamped `viaHub`, the stale-visible flip, and
  // the `upstreamRejection` guard that refused commands against a mirrored session.
  // Federation is deferred and `UpstreamSync` — the ONLY producer of
  // any of it — is deleted, so every one of those maps was permanently empty and every
  // guard reading them was permanently false. What survives is the SEAM, and it is not
  // here: authority/feed identity (packages/sync/src/feed), the change envelope's
  // origin/causation/mutation identity (packages/model/src/provenance), and the
  // reserved node-peer capabilities (packages/protocol/src/handshake).
  setSnooze(
    writer: SessionWriter,
    input: { userId: UserId; sessionId: SessionId; until: string | null },
  ): Promise<void> {
    return this.leased(input.sessionId, 'setSnooze', () =>
      this.sessionMetaOps.setSnooze(writer, input),
    )
  }
  clearSnooze(writer: SessionWriter, userId: UserId, sessionId: SessionId): Promise<void> {
    return this.leased(sessionId, 'clearSnooze', () =>
      this.sessionMetaOps.clearSnooze(writer, userId, sessionId),
    )
  }
  /**
   * SPELLED OUT, NOT `(...args: any[]): any` [POD-3507].
   *
   * These four delegate to `SessionAuthz`, whose store reads all became async.
   * An `any` shim here is the second half of what made that invisible: even
   * after `SessionAuthzPorts` was widened, every consumer reached these through
   * `Pick<SessionLifecycle, 'sessionOwner'>` and got `any` back, so a caller
   * that dropped the await stayed green. The signatures below are the port —
   * do not collapse them back.
   */
  primeOwnerMemo(memo: SessionOwnerMemo, sessionIds: readonly SessionId[]): Promise<void> {
    return this.sessionAuthz.primeOwnerMemo(memo, sessionIds)
  }

  sessionOwner(
    sessionId: SessionId,
    memo?: SessionOwnerMemo,
  ): Promise<{ owner: UserId } | undefined> {
    return this.sessionAuthz.sessionOwner(sessionId, memo)
  }
  /** The principal behind a capability, resolved in this store (POD-7558);
   *  see {@link SessionAuthz.principalFor}. */
  principalFor(capability: Capability): Promise<CommandPrincipal> {
    return this.sessionAuthz.principalFor(capability)
  }
  /** Sessions are private (POD-6283): does this caller's human own it? */
  mayReachSession(capability: Capability, sessionId: SessionId): Promise<boolean> {
    return this.sessionAuthz.mayReachSession(capability, sessionId)
  }
  machineUseForClient(
    principal: ClientPrincipal,
    sessionId: SessionId,
  ): Promise<'granted' | 'denied' | 'absent'> {
    return this.sessionAuthz.machineUseForClient(principal, sessionId)
  }
  authorizeClientDrive(principal: ClientPrincipal, sessionId: SessionId): Promise<boolean> {
    return this.sessionAuthz.authorizeClientDrive(principal, sessionId)
  }
  setOffer(...args: Parameters<SessionMetaOps['setOffer']>): Promise<void> {
    return this.leased(args[1].sessionId, 'setOffer', () => this.sessionMetaOps.setOffer(...args))
  }
  clearOffer(writer: SessionWriter, sessionId: SessionId): Promise<void> {
    return this.leased(sessionId, 'clearOffer', () =>
      this.sessionMetaOps.clearOffer(writer, sessionId),
    )
  }
  dismissOffer(
    writer: SessionWriter,
    sessionId: SessionId,
    offerCreatedAt: string,
  ): Promise<boolean> {
    return this.leased(sessionId, 'dismissOffer', () =>
      this.sessionMetaOps.dismissOffer(writer, sessionId, offerCreatedAt),
    )
  }
  /**
   * Run `fn` with this session resident (POD-6160 D2f, `residency.ts`): a parked
   * session out of memory is restored from its row for the operation, and may
   * leave again once the operation has settled. Leases nest, so an operation
   * that calls another leased one holds the session twice, never loads it twice.
   */
  private leased<T>(sessionId: SessionId, reason: string, fn: () => Promise<T>): Promise<T> {
    return this.residency.withSession(sessionId, reason, () => fn())
  }

  async createSession(input: Parameters<SessionStart['create']>[0]): Promise<SessionSpawnResult> {
    return await this.sessionStart.create(input)
  }
  /**
   * The credential a launch names (credential management §9, epic Task 10),
   * checked for the person the session runs for BEFORE anything is prepared,
   * created or started: an id they cannot use, or a label that matches none or
   * several of theirs, throws `CredentialRefError` with its sentence. `none`
   * is `null` (the harness's own login); nothing named is `undefined`.
   */
  async launchCredential(
    ref: string | undefined,
    owner: UserId,
  ): Promise<CredentialId | null | undefined> {
    return await credentialIdForRef(this.store, { ref, actingUserId: owner })
  }
  capabilityForSession(
    sessionId: SessionId,
    senderMachineId?: MachineId,
    /** The sending socket's bound workspace; see {@link SessionAuthz.capabilityForSession}. */
    boundWorkspace?: WorkspaceId,
  ): Promise<Capability> {
    return this.sessionAuthz.capabilityForSession(sessionId, senderMachineId, boundWorkspace)
  }
  inboxPrincipalForCapability(capability: Capability): Promise<InboxPrincipalReference> {
    return this.sessionAuthz.inboxPrincipalForCapability(capability)
  }
  async inboxPrincipalForSession(
    sessionId: SessionId,
  ): Promise<InboxPrincipalReference | undefined> {
    return (await this.records.ownershipOf(sessionId, 'inboxPrincipalForSession'))
      ? await this.inboxPrincipalForCapability(await this.capabilityForSession(sessionId))
      : undefined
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
      spawnedBy?: string
      use?: MachineUseResolver
      /** The id a FRESH spawn takes (a `session.launch` record's target, POD-6416). */
      sessionId?: SessionId
      /** An explicit wake selection for the parked row it lands on (POD-6415). */
      wake?: ExplicitWake
    },
    issues: SessionIssueWorkflowPort,
  ): Promise<{ sessionId: SessionId }> {
    return await this.sessionRevival.resumeSession(input, issues)
  }
  /** An explicit wake's selection, decided now without starting anything (POD-6415). */
  explicitWakeSelection(
    sessionId: SessionId,
    wake: ExplicitWake,
  ): ReturnType<SessionRevival['explicitWakeSelection']> {
    return this.sessionRevival.explicitWakeSelection(sessionId, wake)
  }
  /** The canonical PTY row for a conversation, or undefined: the row a
   *  {@link resumeSession} of `resume` lands on. A read (POD-6419). */
  async findLiveByResume(resume: ResumeRef): Promise<{ sessionId: SessionId } | undefined> {
    return await this.sessionRevival.findLiveByResume(resume)
  }
  continueSession(...args: any[]): any {
    return (this.sessionMetaOps as any).continueSession(...args)
  }
  private sessionStateRegistry: SessionStateRegistry | undefined
  private sessionStateEnvelope(): SessionStateRegistry {
    this.sessionStateRegistry ??= new SessionStateRegistry(
      {
        sessions: this,
        state: this.state,
        mutations: this.mutations,
      },
      this.deps.writers.live,
    )
    return this.sessionStateRegistry
  }
  private readonly mutations!: MutationLedgerPort
  /** Idempotency is MutationLedger's (POD-382); not re-exposed here. */
  /** The write funnel's session-metadata face: apply the field write, persist the */
  private mutateSessionMeta(
    ...args: Parameters<SessionMetaOps['mutateSessionMeta']>
  ): Promise<void> {
    return this.leased(args[1], 'mutateSessionMeta', () =>
      this.sessionMetaOps.mutateSessionMeta(...args),
    )
  }
  renameSession(
    writer: SessionWriter,
    input: { sessionId: SessionId; name: string },
  ): Promise<void> {
    return this.leased(input.sessionId, 'rename', () => this.naming.rename(writer, input))
  }
  /** The AGENT names its own session; refused against a user-set name. */
  setAgentName(
    writer: SessionWriter,
    input: { sessionId: SessionId; name: string },
  ): ReturnType<SessionNaming['setAgentName']> {
    return this.leased(input.sessionId, 'setAgentName', () =>
      this.naming.setAgentName(writer, input),
    )
  }
  setArchived(...args: Parameters<SessionMetaOps['setArchived']>): Promise<void> {
    return this.leased(args[1].sessionId, 'setArchived', () =>
      this.sessionMetaOps.setArchived(...args),
    )
  }
  private parkArchivedSession(writer: SessionWriter, sessionId: SessionId): Promise<void> {
    return this.sessionTeardown.parkArchivedSession(writer, sessionId)
  }
  private retireArchivedSurvivor(sessionId: SessionId): Promise<void> {
    return this.sessionTeardown.retireArchivedSurvivor(sessionId)
  }
  tryAutoArchiveStoppedObserved(
    ...args: Parameters<SessionMetaOps['tryAutoArchiveStoppedObserved']>
  ): ReturnType<SessionMetaOps['tryAutoArchiveStoppedObserved']> {
    return this.leased(args[0].sessionId, 'autoArchive', () =>
      this.sessionMetaOps.tryAutoArchiveStoppedObserved(...args),
    )
  }
  markSessionRead(writer: SessionWriter, userId: UserId, sessionId: SessionId): Promise<void> {
    return this.leased(sessionId, 'markRead', () =>
      this.sessionMetaOps.markSessionRead(writer, userId, sessionId),
    )
  }
  markSessionUnread(writer: SessionWriter, userId: UserId, sessionId: SessionId): Promise<void> {
    return this.leased(sessionId, 'markUnread', () =>
      this.sessionMetaOps.markSessionUnread(writer, userId, sessionId),
    )
  }
  private async rearmUnread(writer: SessionWriter, sessionId: SessionId): Promise<void> {
    await this.state.rearmUnreadForAll(writer, sessionId)
  }
  setSessionIssueId(...args: Parameters<SessionMetaOps['setSessionIssueId']>): Promise<void> {
    return this.leased(args[1], 'setSessionIssueId', () =>
      this.sessionMetaOps.setSessionIssueId(...args),
    )
  }
  /** A session's explicit issue, running or parked (POD-6160: from its row
   *  where it is not resident). */
  async readSessionIssueId(sessionId: SessionId): Promise<IssueId | null> {
    return (await this.records.ownershipOf(sessionId, 'sessionIssueId'))?.issueId ?? null
  }
  setSessionCwd(...args: Parameters<SessionMetaOps['setSessionCwd']>): Promise<void> {
    return this.leased(args[1], 'setSessionCwd', () => this.sessionMetaOps.setSessionCwd(...args))
  }
  setWorkState(...args: Parameters<SessionMetaOps['setWorkState']>): Promise<void> {
    return this.leased(args[1].sessionId, 'setWorkState', () =>
      this.sessionMetaOps.setWorkState(...args),
    )
  }
  setConcertmaster(...args: Parameters<SessionMetaOps['setConcertmaster']>): Promise<void> {
    return this.leased(args[1].sessionId, 'setConcertmaster', () =>
      this.sessionMetaOps.setConcertmaster(...args),
    )
  }
  /** Whether any row, deleted ones included, holds this id (POD-6398). */
  async sessionRowExists(sessionId: SessionId): Promise<boolean> {
    return (await this.store.sessions.getSession(sessionId)) !== undefined
  }
  /**
   * A session's lifecycle as its ROW holds it (POD-6356), what the lifecycle
   * controller and the generic edit's revision check decide on. A deleted
   * session has none.
   */
  async desiredStateOf(sessionId: SessionId): Promise<LifecycleSnapshot | undefined> {
    const row = await this.store.sessions.getSession(sessionId)
    if (!row || row.deletedAt) return undefined
    return {
      sessionId,
      machineId: row.machineId,
      status: row.status,
      lifecycle: row.lifecycle ?? NO_LIFECYCLE,
    }
  }
  /**
   * EDIT WHAT THE SESSION SHOULD BE (ADR 12 D5 E1, POD-6356): the spec half of
   * its lifecycle, one spec revision further. `force` qualifies a `stopped`
   * edit only, and an edit that omits it clears it, so a force never outlives
   * the stop it was given for. The previous refusal goes: it answered the
   * revision this edit supersedes. Runs inside the caller's unit of work (the
   * entry point's); the controller acts after it commits. `writer` is recorded
   * with the revision: before it STARTS anything for it, the controller
   * re-checks that this writer may still use the machine. Returns the new
   * revision, or undefined when the session is gone.
   */
  editDesiredState(
    writer: SessionWriter,
    sessionId: SessionId,
    desired: SessionDesired,
    force: boolean,
    by: { readonly user: UserId | null; readonly agent: SessionId | null },
  ): Promise<number | undefined> {
    return this.leased(sessionId, 'editDesiredState', async () => {
      if (!this.sessions.has(sessionId)) return undefined
      let revision: number | undefined
      await this.sessionMetaOps.mutateSessionMeta(writer, sessionId, (draft) => {
        revision = draft.lifecycle.revision + 1
        draft.lifecycle = {
          desired,
          force: desired === 'stopped' && force,
          revision,
          observedRevision: draft.lifecycle.observedRevision,
          failure: null,
          byUser: by.user,
          byAgent: by.agent,
        }
      })
      return revision
    })
  }
  /**
   * The controller's acknowledgement of one revision (POD-6356): done, or
   * refused with `failure`. Nothing is written when the record has moved past
   * `revision` (a newer edit is what the controller answers next) or already
   * says this.
   */
  acknowledgeDesiredState(
    writer: SessionWriter,
    sessionId: SessionId,
    revision: number,
    failure?: string,
  ): Promise<void> {
    return this.store.transact(async () => {
      const row = await this.store.sessions.getSession(sessionId)
      const current = row?.lifecycle
      if (!row || row.deletedAt || !current || current.revision !== revision) return
      if (current.observedRevision === revision && current.failure?.reason === failure) return
      await writer.commit({
        write: async (scope) => {
          await this.store.sessions.updateColumns(
            scope,
            sessionId,
            {
              observedRevision: revision,
              lifecycleFailure:
                failure === undefined ? null : JSON.stringify({ revision, reason: failure }),
            },
            { revision, machineId: row.machineId },
          )
        },
      })
    })
  }
  async stopSession(
    input: {
      sessionId: SessionId
      force?: boolean
      selfStop?: boolean
      closing?: boolean
      stopReason?: 'self' | 'parent' | 'forced'
      principal?: CommandPrincipal
      keepWorktree?: boolean
      notifyOwner?: boolean
      processEnded?: boolean
    },
    issues: SessionIssueWorkflowPort,
  ): Promise<{
    ok: boolean
    reason?: string
    worktreeFreed?: boolean | 'asked'
    deferredKill?: boolean
  }> {
    return await this.sessionTeardown.stopSession(input, issues)
  }
  finalizeDeferredStopKill(sessionId: SessionId): Promise<void> {
    return this.sessionTeardown.finalizeDeferredStopKill(sessionId)
  }
  async stopIssue(
    input: {
      issueId: IssueId
      force?: boolean
      callerSessionId?: SessionId
      closing?: boolean
      principal?: CommandPrincipal
      /** Only this member's sessions (POD-6287). */
      ownedBy?: UserId
    },
    issues: SessionIssueWorkflowPort,
  ): Promise<{
    ok: boolean
    reason?: string
    stopped: string[]
    worktreeFreed: boolean | 'asked'
    deferredKill?: boolean
  }> {
    return await this.sessionTeardown.stopIssue(input, issues)
  }
  /** Park a live session: kill process, keep row/transcript/resume ref. */
  async hibernateSession(input: { sessionId: SessionId }): Promise<{
    ok: boolean
    reason?: string
  }> {
    return await this.leased(input.sessionId, 'hibernate', () =>
      this.sessionTeardown.hibernateSession(input),
    )
  }

  /** Idle-shell policy park — process killed, row inspectable, no worktree free. */
  parkShellSession(input: { sessionId: SessionId }): Promise<{ ok: boolean; reason?: string }> {
    return this.sessionTeardown.parkShellSession(input.sessionId)
  }

  /**
   * THE TAB-RELEASE TRIGGER (POD-4435): a client closed its last tab for a
   * shell. One call site of decideShellLifetime for this trigger; the reaper
   * tick and the issue-close / worktree-free path own theirs.
   *
   * Only a kill verdict acts here — a release never parks. Anything else
   * leaves the shell exactly as it was: a used shell stays with its issue and
   * reopens with scrollback via host replay.
   */
  async releaseShellTab(sessionId: SessionId, reporterClientId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session || session.agentKind !== 'shell') return
    if (session.status !== 'live' && session.status !== 'starting') {
      return
    }
    const cfg = (await this.store.settings.getSettings()).hibernation
    // The policy's owning issue is the one resolver (POD-4526, mapping-first):
    // a dock shell belongs to its worktree's top-level issue even when its
    // bound issue differs. Unmapped shells fall back to the bound issue inside
    // the resolver, exactly as before.
    const ownerIssueId = await resolveShellOwningIssue(
      {
        worktreeForSession: (id) => this.store.dockShells.worktreeForSession(id),
        issueForCwd: (cwd) => this.deps.issueAccess.issueForCwd(cwd),
      },
      session,
    )
    const issue = ownerIssueId ? await this.deps.issueAccess.getMeta(ownerIssueId) : undefined
    const lastHeld = this.state.lastHeldAtMs(sessionId)
    const activity = await this.sessionActivity(sessionId)
    const decision = decideShellLifetime(
      buildShellLifetimeInputs({
        purpose: session.loginHarness !== undefined ? 'login' : 'shell',
        // The saved activity report (POD-7679, POD-8050): an input ever reported, the quiet time.
        ...shellActivityInputs(this.now(), session, activity),
        heldByTab: this.state.isHeld(sessionId, reporterClientId),
        watched: this.state.isWatched(sessionId, reporterClientId),
        lastTabReleased: true,
        issueClosed: issue ? isIssueClosed(issue) || issue.deletedAt != null : false,
        worktreeFreed: false,
        unheldMs: lastHeld === undefined ? undefined : Math.max(0, this.now() - lastHeld),
        backstopMs: cfg.backstopMinutes ?? undefined,
        idleGraceMs: cfg.idleShellMinutes ?? undefined,
      }),
    )
    if (decision.verdict !== 'kill') return
    log.info('tab release retired an untouched shell', { sessionId, reason: decision.reason })
    await this.sessionKill.killSession(this.deps.writers.lifecycle, { sessionId })
  }
  /** Move one resumable worktree session to another machine. */
  async handoffSession(
    input: { sessionId: SessionId; machineId: MachineId },
    caller: HandoffCaller,
    issues: SessionIssueWorkflowPort,
  ): Promise<{ ok: true; newCwd: string }> {
    return await this.leased(input.sessionId, 'handoff', () =>
      this.sessionRevival.handoffSession(input, caller, issues),
    )
  }
  /** HOW A CALLER'S `use` RIGHTS ON A MACHINE ARE RESOLVED — the seam, deliberately */
  machineUseGate: (caller: HandoffCaller) => Promise<AssertMachineUse> = async (caller) =>
    machineUseGateFor({
      principal: await this.principalFor(caller.capability),
      ownership: await ownershipSnapshotFromMachines(this.machines),
    })
  /** Wake a hibernated/exited session under the same id. */
  async resurrectSession(
    input: Parameters<SessionRevival['resurrectSession']>[0],
    issues: SessionIssueWorkflowPort,
  ): ReturnType<SessionRevival['resurrectSession']> {
    // SessionRevival holds the session for the request (every wake path goes there).
    return await this.sessionRevival.resurrectSession(input, issues)
  }

  /** The one way a parked session runs again: the `session.run` command (POD-7680). */
  get sessionRun(): SessionRevival['run'] {
    return this.sessionRevival.run
  }

  prepareIssueSessionDelete(
    ...args: Parameters<SessionMetaOps['prepareIssueSessionDelete']>
  ): ReturnType<SessionMetaOps['prepareIssueSessionDelete']> {
    return this.sessionMetaOps.prepareIssueSessionDelete(...args)
  }
  prepareIssueSessionRestore(issueId: IssueId): Promise<SessionRestorePlan> {
    return this.sessionMetaOps.prepareIssueSessionRestore(issueId)
  }
  /**
   * Delete a session: rows only, no resident copy is read or held (POD-8066); the machine
   * process's follower tears its copy down from the tombstone.
   */
  async killSession(writer: SessionWriter, input: { sessionId: SessionId }): Promise<void> {
    await this.sessionKill.killSession(writer, input)
  }
  private async emitSessionExited(
    sessionId: SessionId,
    code: number,
    spawnedBy?: string | null,
    turnHadEnded?: boolean,
  ): Promise<void> {
    await emitSessionExited(
      { bus: this.bus, store: this.store, now: () => this.now() },
      sessionId,
      code,
      spawnedBy,
      turnHadEnded,
    )
  }
  /**
   * A deleted session's resident copy leaves this process (POD-8066): the session follower's
   * reaction to its tombstone. The working-agent count is taken again without it (the delete
   * emits no in-process exit any more).
   */
  async tearDownDeleted(session: Session): Promise<void> {
    this.sessionKill.tearDownResident(session)
    await this.concurrencyHistory.capture()
  }
  private async spawn(input: Parameters<SessionStart['spawn']>[0]): Promise<SessionSpawnResult> {
    return await this.sessionStart.spawn(input)
  }
  onClientAttached(principal: ClientPrincipal, client: ClientConn): Promise<void> {
    return this.sessionClientPlane.onClientAttached(principal, client)
  }
  onRoomJoined(...args: any[]): void {
    ;(this.sessionClientPlane as any).onRoomJoined(...args)
  }
  onClientReclaim(...args: any[]): void {
    ;(this.sessionClientPlane as any).onClientReclaim(...args)
  }
  onClientDetached(...args: Parameters<SessionClientPlane['onClientDetached']>): Promise<void> {
    return this.sessionClientPlane.onClientDetached(...args)
  }
  onOpenUrl(...args: any[]): void {
    ;(this.sessionClientPlane as any).onOpenUrl(...args)
  }
  onSessionClientFrame(
    ...args: Parameters<SessionClientPlane['onSessionClientFrame']>
  ): Promise<void> {
    return this.sessionClientPlane.onSessionClientFrame(...args)
  }
  onSessionClientInput(
    ...args: Parameters<SessionClientPlane['onSessionClientInput']>
  ): Promise<void> {
    return this.sessionClientPlane.onSessionClientInput(...args)
  }
  async onSessionDaemonFrame(principal: MachinePrincipal, msg: SessionsDaemonFrame): Promise<void> {
    // A frame that can concern a parked session holds it while it is handled
    // (POD-6160 D2f): a late exit, a reattach or kill result, a bind reviving
    // it. Runtime events acquire only after admission (POD-6713). A resident one
    // is held without an await, so a bind still reaches it before yielding.
    const sessionId = DAEMON_FRAMES_FOR_PARKED.has(msg.type)
      ? (msg as { sessionId?: SessionId }).sessionId
      : undefined
    // A REATTACH PROBE'S REFUSAL FOR A ROW STILL EXITED NEEDS NOTHING RESTORED
    // (POD-7036). Every daemon attach probes each exited session on its machine,
    // and the answer for one whose process is gone is `reattachFailed`. Its
    // handler leaves an exited row as it is and only re-arms a queued wake, so
    // when the row is exited and holds no queued input there is nothing to do;
    // restoring it for that was the second of two materializations per exited
    // session per attach (the POD-7027 audit's finding 11). A row in any other
    // state, or with queued input, goes through the handler as before.
    if (
      msg.type === 'reattachFailed' &&
      sessionId !== undefined &&
      !this.sessions.has(sessionId) &&
      (await this.exitedWithNothingQueued(sessionId))
    )
      return
    const held =
      sessionId !== undefined &&
      (this.residency.hold(sessionId) ||
        (await this.residency.acquire(sessionId, `daemon.${msg.type}`)) !== undefined)
    try {
      await this.daemonLifecycle.handle(principal, msg)
    } finally {
      if (held && sessionId !== undefined) this.residency.release(sessionId)
    }
  }
  /**
   * THE SESSION SIDE OF MACHINE REPORTS (POD-7725), for `modules/machine-reports`. The
   * mechanism checks ownership with {@link SessionMachineReports.owned}, holds the sessions of a
   * batch with {@link SessionMachineReports.hold} and applies each report through its kind.
   */
  readonly machineReports: SessionMachineReports = {
    owned: async (machineId, sessionIds) => {
      const rows = await this.store.sessions.getSessions(sessionIds)
      const out = new Map<SessionId, SessionReportRow>()
      for (const [id, row] of rows) {
        if (row.deletedAt || row.machineId !== machineId) continue
        out.set(id as SessionId, { status: row.status as Session['status'] })
      }
      return out
    },
    hold: async (load, write, inTurns, afterTurns) => {
      const held: SessionId[] = []
      try {
        for (const sessionId of load) {
          if (
            this.residency.hold(sessionId) ||
            (await this.residency.acquire(sessionId, 'machine.report')) !== undefined
          )
            held.push(sessionId)
        }
        const result = await this.repository.holdSessionWrites(write, inTurns)
        await afterTurns(result)
      } finally {
        for (const sessionId of held) this.residency.release(sessionId)
      }
    },
    freshen: (sessionIds) => {
      for (const sessionId of sessionIds) this.sessions.get(sessionId)?.freshenDurable()
    },
    agentState: (machineId, body) => this.daemonLifecycle.reportAgentState(machineId, body),
    observerIdentity: (machineId, body) =>
      this.daemonLifecycle.reportObserverIdentity(machineId, body),
    providerRebound: (machineId, body) =>
      this.daemonLifecycle.reportProviderRebound(machineId, body),
    sessionEnded: (machineId, body) => this.daemonLifecycle.reportSessionEnded(machineId, body),
    title: (machineId, body) => this.daemonLifecycle.reportTitle(machineId, body),
    model: (machineId, body) => this.daemonLifecycle.reportModel(machineId, body),
    mode: (machineId, body) => this.daemonLifecycle.reportMode(machineId, body),
    color: (machineId, body) => this.daemonLifecycle.reportColor(machineId, body),
    auth: (machineId, body) => this.daemonLifecycle.reportAuth(machineId, body),
    cwd: (machineId, body) => this.daemonLifecycle.reportCwd(machineId, body),
    activity: (machineId, body) => this.daemonLifecycle.reportActivity(machineId, body),
    lastActive: (machineId, body) => this.daemonLifecycle.reportLastActive(machineId, body),
  }
  /** A parked row that is exited, not deleted, and has no queued input. */
  private async exitedWithNothingQueued(sessionId: SessionId): Promise<boolean> {
    const row = await this.store.sessions.loadSession(sessionId)
    if (!row || row.deletedAt || row.status !== 'exited') return false
    return ((await this.store.sync.queuedMessageCounts(sessionId)).get(sessionId) ?? 0) === 0
  }
  onSessionDaemonOutput(principal: MachinePrincipal, batch: DaemonPtyOutputBatch): void {
    this.daemonLifecycle.handleOutput(principal, batch)
  }
  transcriptFor(...args: any[]): TranscriptItem[] {
    return (this.sessionMetaOps as any).transcriptFor(...args)
  }
  broadcastToClients(msg: LiveServerMessage, opts: ClientBroadcastOptions = {}): void {
    this.clients.broadcast(msg, opts)
  }
  broadcastSessions(): void {
    this.broadcasts.broadcast()
    // Whatever changed may have moved a held live reading too (an exit, a
    // context reading, a session leaving the map).
    this.liveTopics.recheck()
  }
  flushBroadcasts(): Promise<void> {
    return this.broadcasts.flush()
  }
}
