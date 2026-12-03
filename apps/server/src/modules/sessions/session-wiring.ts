/**
 * SESSION LIFECYCLE WIRING (POD-1396).
 *
 * Constructor body, moved verbatim — ORDER UNCHANGED.
 *
 * This function is an ENROLLED composition site in
 * scripts/server-construction-order.ts (POD-1411). Because the write surface is
 * an any-cast, TypeScript's definite-assignment analysis does NOT cover this
 * body; that audit is what checks its order instead. It fails when a value read
 * eagerly here — a direct `bag.x` argument — is assigned further down. Reads
 * inside a closure are deferred and stay legal.
 *
 * Private fields written through a single any-cast. Dispose: none here
 * (activityFlushTimer is installed by SessionLifecycle before wiring).
 */

import { type AgentStateEvent, initialAgentState, reduceAgentState } from '@podium/harness/metadata'
import { createLogger } from '@podium/logger'
import {
  AgentKind,
  asUserId,
  computePriorities,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { asDelegationRef } from '@podium/protocol'
import {
  CAP_CONTEXT_OBSERVATION_V1,
  CAP_CONTEXT_READ_V1,
  RuntimeAttachmentRef,
  type RuntimeEvent,
} from '@podium/protocol/daemon'
import { MutationLedger, type SyncRepository } from '@podium/sync'
import { AutoContinueController } from '../../auto-continue'
import { systemPrincipal, userCommandPrincipal } from '../../command-principal'
import { BrowserOpenGateway } from '../../gateway/browser-open'
import { ClientRegistry } from '../../gateway/client-registry'
import { harnessDisplayName, harnessInterrupt } from '../../harness-manifest'
import { machineUseDecision, ownershipSnapshotFromMachines } from '../../machine-access'
import type { SessionStore } from '../../store'
import { applyAfterCommit, spanOpen } from '../../store/executor/executor'
import { HeadlessService } from '../superagent/headless'
import { SessionActivityHistory } from './activity-history'
import { SessionActivityPublication } from './activity-publication'
import { SessionClientControl } from './client-control'
import { AgentConcurrencyHistory } from './concurrency-history'
import { SessionContextReads } from './context-reads'
import { SessionDaemonLifecycle } from './daemon-lifecycle'
import { SessionDaemonProjection } from './daemon-projection'
import {
  archivedSessionSendReason,
  chatUploadStageAnswer,
  inboxActorColumns,
  inboxActorFromColumns,
  SessionInbox,
  SYSTEM_INBOX_PRINCIPAL,
} from './inbox'
import { credentialNamedBy, SessionLaunchConfig } from './launch-config'
import type { SessionLifecycle, SessionLifecycleDeps } from './lifecycle'
import type { Session, SessionDurableState } from './session'

type QueuedMessageRow = Awaited<ReturnType<SyncRepository['listQueuedMessages']>>[number]

/** The message ledger's end for removed sessions (POD-4816), shared by kill and
 *  issue deletion. A lifecycle built without a message ledger (a fixture) has
 *  no messages to strand. */
function failMessagesToRemovedSessions(
  deps: SessionLifecycleDeps,
): SessionKillPorts['failMessagesToRemovedSessions'] {
  return async (scope, sessionIds, opts) => {
    await deps.failMessagesToRemovedSessions?.(scope, sessionIds, opts)
  }
}

/** A queued row's stored file refs (POD-4795). Only this module writes the
 *  column, from refs already checked against the session; a value that no
 *  longer decodes is reported, and the row goes on as text alone rather than
 *  blocking the session's whole queue. */
const log = createLogger('server:session-wiring')
function storedQueueAttachments(json: string | null): {
  attachments?: readonly RuntimeAttachmentRef[]
} {
  if (json === null) return {}
  try {
    const parsed = RuntimeAttachmentRef.array().safeParse(JSON.parse(json))
    if (parsed.success) return parsed.data.length ? { attachments: parsed.data } : {}
  } catch {}
  log.error('queued row file refs do not decode; typing its text only')
  return {}
}

import { SessionLiveTopics } from './live-topics'
import { SessionMachineReconciler } from './machine-reconciler'
import { SessionNaming } from './naming'
import { SessionBroadcastCoordinator } from './publication/broadcast'
import { ReceiptSender } from './receipt-send'
import { SessionRecords, type SessionSubject } from './records'
import { SessionRepository } from './repository'
import { SessionResidency } from './residency'
import { RuntimeEventGate } from './runtime-event-gate'
import type { RuntimeDurableQueuePort } from './runtime-gateway'
import { SessionRuntimeGateway } from './runtime-gateway'
import { runtimeTranscriptDeltaFromEvent } from './runtime-transcript'
import { SessionAuthz } from './session-authz'
import { SessionBindingReceipts } from './session-binding'
import { SessionClientPlane } from './session-client-plane'
import { SessionKill, type SessionKillPorts } from './session-kill'
import { SessionMetaOps } from './session-meta-ops'
import { isRunningStatus } from './session-record'
import { SessionRevival } from './session-revival'
import { DEFAULT_GEOMETRY } from './session-shared'
import { SessionStart } from './session-start'
import { sessionStatePrincipalFor } from './session-state/registry'
import { SessionStateService } from './session-state/service'
import { SessionTeardown } from './session-teardown'
import { SessionTerminalProof } from './terminal-proof'
import { TurnPreviewAccumulator } from './turn-preview'
import { turnPreviewEnabled } from './turn-preview-flag'
import { SessionView } from './view'
import { SessionWorkspace } from './workspace'

export function wireSessionLifecycle(life: SessionLifecycle, deps: SessionLifecycleDeps): void {
  // Private-field write surface for this composition function only.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const bag = life as any
  // The store is read through its own typed binding, not through `bag`: every
  // repository call below is then checked by the compiler (POD-3515).
  const machines: SessionLifecycleDeps['machines'] = deps.machines
  const store: SessionStore = deps.store
  const ownership: Pick<
    SessionLifecycle,
    'sessionOwner' | 'machineUseForClient' | 'authorizeClientDrive'
  > = life

  bag.store = deps.store
  bag.sessions = deps.sessions ?? new Map()
  bag.now = deps.now
  bag.mutations = deps.mutations ?? new MutationLedger(store.sync, () => bag.now())
  bag.clients = deps.clients ?? new ClientRegistry()
  bag.bus = deps.bus
  bag.machines = machines
  bag.rpc = deps.rpc
  bag.contextReads = new SessionContextReads({
    session: (id) => bag.sessions.get(id),
    connected: (id) => machines.hasDaemon(id),
    supported: (id) => machines.daemonSupports(id, CAP_CONTEXT_READ_V1),
    read: (input, machineId, signal) => deps.rpc.contextRead(input, machineId, signal),
  })
  bag.activityFlushTimer?.unref?.()
  bag.funnel = deps.funnel
  bag.concurrencyHistory = new AgentConcurrencyHistory({
    sessions: () => bag.sessions.values(),
    events: store.events,
    bus: bag.bus,
    now: () => bag.now(),
  })
  bag.activityHistory = new SessionActivityHistory({
    events: store.events,
    bus: bag.bus,
    now: () => bag.now(),
  })
  bag.activityPublication = new SessionActivityPublication({
    store,
    writer: bag.deps.writers.live,
    now: () => bag.now(),
  })
  bag.terminalProof = new SessionTerminalProof({
    now: () => bag.now(),
    checkpoints: store.observationCheckpoints,
    sessions: () => bag.sessions.values(),
    session: (sessionId) => bag.sessions.get(sessionId),
    pendingForProof: (sessionId, atIso) => store.messages.pendingForSessionProof(sessionId, atIso),
    pendingForProofMany: (sessionIds, atIso) =>
      store.messages.pendingForSessionsProof(sessionIds, atIso),
    queuedInputCount: async (sessionId) =>
      (await store.sync.queuedMessageCounts(sessionId)).get(sessionId) ?? 0,
    queuedInputCounts: async (sessionIds) => await store.sync.queuedMessageCounts(sessionIds),
    isDraining: (sessionId) => bag.inbox.isDraining(sessionId),
    autoContinueActive: (sessionId) => bag.autoContinue.isActive(sessionId),
  })
  bag.launchConfig = new SessionLaunchConfig({
    store,
    daemonSupports: (machineId, cap) => machines.daemonSupports(machineId, cap),
    daemonLinkKind: async (machineId) => await deps.daemonLinkKind?.(machineId),
    ...(deps.issueToken ? { issueToken: deps.issueToken } : {}),
  })
  bag.naming = new SessionNaming({
    session: (sessionId) => bag.sessions.get(sessionId),
    mutate: (writer, sessionId, write) => {
      const metadata: SessionMetaOps = bag.sessionMetaOps
      return metadata.mutateSessionMeta(writer, sessionId, write)
    },
  })
  const machineReconciler = new SessionMachineReconciler({
    sessions: () => bag.sessions.values(),
    queuedMessageCounts: (sessionIds) => store.sync.queuedMessageCounts(sessionIds),
    drainInbox: (sessionId) => bag.inbox.drain(sessionId),
    triggerLakeSweep: (machineId) => bag.deps.memory.triggerLakeSweep(machineId),
    resetPriorities: () => bag.state.resetPriorities(),
    pushPriorities: () => bag.pushPriorities(),
    parkArchivedSession: (sessionId) => bag.parkArchivedSession(bag.deps.writers.daemon, sessionId),
    retireArchivedSurvivor: (sessionId) => bag.retireArchivedSurvivor(sessionId),
    reattachMessage: (session, machineId) =>
      sessionClientPlane.reattachMessageFor(session, machineId),
    reattachMessages: (sessions, machineId) =>
      sessionClientPlane.reattachMessagesFor(sessions, machineId),
    // The survivor's credential, resolved again for its owner now (a grant
    // may have ended while the daemon was away) and attached for the daemon
    // that just connected (credential management §8).
    accessRefresh: async (session, machineId) => {
      if (!session.credentialId && !session.accountId) return undefined
      const stored = await bag.launchConfig.storedCredential({
        harness: session.agentKind,
        credentialId: session.credentialId,
        accountId: session.accountId,
        ownerUserId: session.ownerUserId,
        machineId,
        sessionId: session.sessionId,
      })
      if (!stored.ok) return { refused: stored.refusal, credentialId: null }
      if (stored.credentialId === null) return undefined
      // LEGACY(remove-after: 2027-02): names the credential an old account reads as on its row; removing it drops the write-back for sessions from before credentials
      // The process holds this credential's secret from here on, so the row
      // names it: a removal, an unshare or a member leaving finds the session by
      // it, and its input hold is keyed by it (POD-7594, F5). A headless row
      // keeps its account; it is found by that.
      if (!session.credentialId && !session.headless) {
        const credentialId = stored.credentialId
        await bag.repository.write(
          bag.deps.writers.daemon,
          session,
          (draft: SessionDurableState) => {
            if (!draft.credentialId) draft.credentialId = credentialId
          },
        )
      }
      const resolved = await bag.launchConfig.access({
        harness: session.agentKind,
        ...(session.lifecycleDriverRequest() ? { driverId: session.lifecycleDriverRequest() } : {}),
        credentialId: stored.credentialId,
        owner: session.ownerUserId,
        machineId,
        sessionId: session.sessionId,
        refresh: true,
      })
      if (!resolved.ok) return { refused: resolved.refusal, credentialId: stored.credentialId }
      if (!resolved.access) return undefined
      return { type: 'sessionAccessRefresh', sessionId: session.sessionId, access: resolved.access }
    },
    // A bound process whose credential was refused (POD-7591): credential
    // health flags and stops it when the refusal withdraws its right, at once
    // or at its next turn boundary. A legacy account that resolved to no Podium
    // credential holds no Podium secret, so nothing is stopped or held for it.
    accessRefused: async (session, refused) => {
      if (refused.credentialId === null) return
      await deps.credentialAccessRefused?.(session.sessionId, refused.credentialId, refused.refused)
    },
    holdOnRefusal: (session, refused) => {
      if (refused.credentialId === null) return
      deps.credentialHoldOnRefusal?.(session.sessionId, refused.credentialId, refused.refused)
    },
    holdWhileJudged: (session) => {
      if (session.credentialId) deps.credentialHold?.(session.sessionId, session.credentialId)
    },
    releaseRefusalHold: (sessionId, credentialId) => {
      if (credentialId !== null) deps.credentialReleaseHold?.(sessionId, credentialId)
    },
    parkedOn: async (machineId) =>
      (await bag.records.onMachine(machineId, 'machineReconciler')).filter(
        (s: SessionSubject) => !isRunningStatus(s.status),
      ),
    withSession: (sessionId, reason, fn) => bag.residency.withSession(sessionId, reason, fn),
    acquireMany: (sessionIds, reason) => bag.residency.acquireMany(sessionIds, reason),
    release: (sessionId) => bag.residency.release(sessionId),
    toMachine: (machineId, message) => bag.toMachine(machineId, message),
    viewTiers: (sessionIds) => computePriorities([...bag.clients.values()], sessionIds),
    rebindHeadless: (session) => bag.rebindHeadless(session),
    reestablishHeadless: (session) => bag.reestablishHeadless(session),
    markVolatileSessionDirty: (sessionId, fields) =>
      bag.repository.markVolatileSessionDirty(sessionId, fields),
    write: (session, mutate) => bag.repository.write(bag.deps.writers.daemon, session, mutate),
    broadcastSessions: () => bag.broadcastSessions(),
  })
  bag.machineReconciler = machineReconciler
  // Emergency rollback for the bridge rollout; sampled once at composition.
  const unslicedVolatile = process.env.PODIUM_UNSLICED_VOLATILE === '1'
  bag.broadcasts = new SessionBroadcastCoordinator({
    hasPendingVolatile: () => bag.repository.hasPendingVolatile(),
    scheduleVolatileCapture: () => bag.repository.scheduleVolatileSessionCapture(),
    drainVolatileSlice: async () => {
      if (unslicedVolatile) {
        await bag.repository.flushVolatileSessionCaptures()
        return { remaining: 0 }
      }
      const result = await bag.repository.drainVolatileCaptureSlice()
      return { remaining: result.remaining }
    },
    flushVolatileCaptures: () => bag.repository.flushVolatileSessionCaptures(),
    flushDeltas: () => bag.funnel.flushDeltas(),
  })
  bag.browserOpen = new BrowserOpenGateway({
    now: () => bag.now(),
    clients: bag.clients,
    subscriptions: bag.deps.subscriptions,
    session: (sessionId) => bag.sessions.get(sessionId),
    sessionOwner: (sessionId) => ownership.sessionOwner(sessionId),
    toMachine: (machineId, message) => bag.toMachine(machineId, message),
  })
  bag.bindingReceipts = new SessionBindingReceipts({
    memory: bag.deps.memory,
    now: () => bag.now(),
    sessions: () => bag.sessions.values(),
    session: (sessionId) => bag.sessions.get(sessionId),
    sessionOwner: (sessionId) => ownership.sessionOwner(sessionId),
    write: (session, mutate) => bag.repository.write(bag.deps.writers.daemon, session, mutate),
    broadcastSessions: () => bag.broadcastSessions(),
    toMachine: (machineId, message) => bag.toMachine(machineId, message),
  })
  let runtimeEventGate: RuntimeEventGate | undefined
  bag.daemonProjection = new SessionDaemonProjection({
    sessions: bag.sessions,
    ensureTranscript: (session) => bag.repository.ensureTranscript(session),
    recordSessionGitActivity: (sessionId, input) => {
      if (
        bag.sessions.get(sessionId)?.hasBoundDriver ||
        runtimeEventGate?.ready(sessionId) === true
      )
        return
      bag.bus.emit('issue.sessionDerived', { kind: 'gitActivity', sessionId, ...input })
    },
    binding: bag.bindingReceipts,
    persist: (session) => bag.repository.persist(bag.deps.writers.daemon, session),
    write: (session, mutate) => bag.repository.write(bag.deps.writers.daemon, session, mutate),
    draft: (session) => bag.repository.draft(session),
    persistDraft: (session, draft) =>
      bag.repository.persistDraft(bag.deps.writers.daemon, session, draft),
    broadcastSessions: () => bag.broadcastSessions(),
    credentialOf: async (id) => await bag.store.credentials.get(id),
    transcriptDelta: (sessionId, items, reset) =>
      bag.bus.emit('transcript.delta', {
        sessionId,
        items,
        ...(reset !== undefined ? { reset } : {}),
      }),
    adoptWorktree: (issueId, machineId, message) =>
      bag.bus.emit('issue.sessionDerived', { kind: 'adoptWorktree', issueId, machineId, message }),
  })

  bag.workspace = new SessionWorkspace({
    store,
    readSession: (sessionId) => bag.residency.ensure(sessionId, 'workspace'),
    rpc: bag.rpc,
    machines,
    issueAccess: bag.deps.issueAccess,
    getSession: (sessionId) => bag.sessions.get(sessionId),
    onWorktreesChanged: (repoPath, machineId) => bag.deps.onWorktreesChanged(repoPath, machineId),
    ...(bag.deps.commitRepoWrite ? { commitRepoWrite: bag.deps.commitRepoWrite } : {}),
  })
  bag.state = new SessionStateService({
    store,
    now: () => bag.now(),
    getSession: (sessionId) => bag.sessions.get(sessionId),
    sessionIds: () => bag.sessions.keys(),
    clients: () => bag.clients.values(),
    // One object, so the memo CANNOT be dropped here again [POD-1653] — see
    // the port's own comment for why the two-parameter form was unsafe.
    sessionOwner: ({ sessionId, memo }) => ownership.sessionOwner(sessionId, memo),
    primeOwnerMemo: (memo, sessionIds) => bag.primeOwnerMemo(memo, sessionIds),
    persistSession: async (writer, sessionId, additionalWrite) => {
      const session = bag.sessions.get(sessionId)
      if (session) return bag.repository.persist(writer, session, additionalWrite)
    },
    writeSession: async (writer, sessionId, mutate) => {
      const session = bag.sessions.get(sessionId)
      if (session) await bag.repository.write(writer, session, mutate)
    },
    mutateSession: (writer, sessionId, mutate) => {
      return bag.mutateSessionMeta(writer, sessionId, (draft: SessionDurableState) => mutate(draft))
    },
    liveWriter: bag.deps.writers.live,
    broadcastSessions: () => bag.broadcastSessions(),
    broadcastToClients: (message, options) => bag.broadcastToClients(message, options),
    deliverToClient: (clientId, message) => {
      const client = bag.clients.get(clientId)
      if (client) bag.clients.deliver(client, message)
    },
    toMachine: (machineId, message) => bag.toMachine(machineId, message),
    onNativeViewReleased: (sessionId) => bag.inbox?.drain(sessionId),
    onArchived: async (writer, sessionId) => {
      bag.bus.emit('issue.sessionDerived', { kind: 'removedOrArchived', sessionId })
      await bag.parkArchivedSession(writer, sessionId)
    },
  })
  // The durable records of sessions read from the database (POD-6160).
  bag.records = new SessionRecords({ store, sessions: bag.sessions })
  bag.view = new SessionView({ records: bag.records, store, state: bag.state })
  // A session's live readings, as topics (POD-6764). A session nothing here
  // runs answers from its row, read once per snapshot and never made resident.
  bag.liveTopics = new SessionLiveTopics({
    session: (sessionId) => bag.sessions.get(sessionId),
    stored: async (sessionId) => {
      const row = await store.sessions.loadSession(sessionId)
      return row && !row.deletedAt
        ? {
            geometry: row.geometry,
            lastInputAt: row.lastInputAt,
            status: row.status,
            exitCode: row.exitCode,
          }
        : undefined
    },
    publish: (kind, sessionId, value) => bag.deps.publishSessionLive?.(kind, sessionId, value),
    // POD-7657: a stopped session's last measurement, from its transcript.
    // The row, as `stored` reads it: watching never makes a session resident.
    transcriptContext: async (sessionId) => {
      const row = await store.sessions.loadSession(sessionId)
      if (!row || row.deletedAt || !row.resumeKind || !row.resumeValue) return undefined
      const agentKind = AgentKind.safeParse(row.agentKind)
      if (!agentKind.success) return undefined
      const observation = await bag.rpc.transcriptContext(
        {
          sessionId,
          agentKind: agentKind.data,
          cwd: row.cwd,
          resume: { kind: row.resumeKind, value: row.resumeValue },
        },
        row.machineId,
      )
      return observation?.context
    },
  })
  bag.repository = new SessionRepository({
    sessions: bag.sessions,
    store,
    memory: bag.deps.memory,
    writers: { live: bag.deps.writers.live, boot: bag.deps.writers.boot },
    // The same wiring `relay.ts` gives the change baseline (POD-3328): the
    // session's committed durable baseline is mechanism 1 on the OUTERMOST
    // commit, so an enclosing span that rolls back takes it with it [POD-3361].
    applyCommit: { spanOpen, onCommit: applyAfterCommit },
    funnel: bag.funnel,
    view: bag.view,
    state: bag.state,
    autoContinue: () => bag.autoContinue,
    toMachine: (machineId, message) => bag.toMachine(machineId, message),
    toPtyInput: (machineId, input) => bag.toPtyInput(machineId, input),
    broadcastSessions: () => bag.broadcastSessions(),
    flushBroadcasts: () => bag.broadcasts.flush(),
    runScheduledBroadcast: () => bag.broadcasts.runScheduled(),
    sessionLiveChanged: (sessionId) => bag.liveTopics.changed(sessionId),
    now: () => bag.now(),
    onRoutingChanged: (sessionId, previous) =>
      bag.bus.emit('session.routingChanged', { sessionId, previous }),
    records: bag.records,
    withSession: (sessionId, reason, fn) => bag.residency.withSession(sessionId, reason, fn),
  })
  // Which parked sessions stay in memory (POD-6160): those an operation leases
  // or a client views; every other stopped session is its row.
  bag.residency = new SessionResidency({
    sessions: bag.sessions,
    store,
    materialize: (row) => bag.repository.materializeStoredSession(row),
    materializeMany: (rows) => bag.repository.materializeStoredSessions(rows),
    settled: (sessionId) => bag.repository.settled(sessionId),
    viewed: (sessionId) => {
      for (const client of bag.clients.values()) {
        if (client.attached.has(sessionId) || client.transcriptSubs.has(sessionId)) return true
      }
      return false
    },
    holdsWork: (sessionId) =>
      bag.state.holdsWork(sessionId) ||
      bag.repository.replayingTranscript(sessionId) ||
      bag.inbox?.holdsWork(sessionId) === true ||
      bag.sessionRevival?.resurrecting(sessionId) === true,
    evict: (session) => bag.repository.evictResident(session),
    evictParked: deps.residency?.evictParked !== false,
    ...(deps.residency?.sweepIntervalMs !== undefined
      ? { sweepIntervalMs: deps.residency.sweepIntervalMs }
      : {}),
  })
  // CONSTRUCTED HERE, NOT EARLIER, AND THE POSITION IS LOAD-BEARING.
  // SessionStart takes view, repository and state as direct references, so it
  // must be built after all three exist. The compiler caught this when it was
  // placed with the other POD-1396 modules near the top of the constructor
  // ("Property 'view' is used before being assigned"). That compiler check no
  // longer runs here — the any-cast write surface disabled it — so the
  // construction-order audit now enforces the same rule (POD-1411). Moving this
  // block above `bag.view` fails `bun scripts/server-construction-order.ts`.
  bag.sessionStart = new SessionStart({
    now: () => bag.now(),
    writer: bag.deps.writers.lifecycle,
    store,
    view: bag.view,
    repository: bag.repository,
    state: bag.state,
    launchConfig: bag.launchConfig,
    terminalProof: bag.terminalProof,
    durableLabelFor: (sessionId) => bag.deps.durableLabelFor(sessionId),
    hasSession: async (sessionId) =>
      bag.sessions.has(sessionId) ||
      (await store.sessions.getSession(sessionId))?.deletedAt === null,
    registerSession: (session) => {
      bag.registerSession(session)
    },
    sessionMachineId: (sessionId) => bag.sessions.get(sessionId)?.machineId,
    defaultMachine: () => machines.defaultMachine(),
    machineName: (machineId) => machines.machineName(machineId),
    resolveMachineForAgent: (requested, cwd, agentKind, use) =>
      machines.resolveMachineForAgent(requested, cwd, agentKind, use),
    onSpawnTargetLogin: (input) => bag.deps.onSpawnTargetLogin?.(input),
    toMachine: (machineId, message) => bag.toMachine(machineId, message),
    toPtyInput: (machineId, input) => bag.toPtyInput(machineId, input),
    broadcastSessions: () => bag.broadcastSessions(),
    soleOwnerForCwd: async (cwd, machineId) =>
      (await bag.deps.issueAccess.soleOwnerForCwd(cwd, machineId)) ?? undefined,
    // Every active member may put work into every task (design §2.2,
    // POD-6288); issue grants decide nothing.
    mayJoinIssue: async (issueId, userId) =>
      (await bag.deps.issueAccess.has(issueId)) && (await store.users.roleOf(userId)) !== undefined,
    instructionsForStart: (i) => bag.deps.instructionsForStart(i),
    ...(bag.deps.agentLaunch ? { agentLaunch: bag.deps.agentLaunch } : {}),
    ...(bag.deps.draftForStart ? { draftForStart: bag.deps.draftForStart } : {}),
    ...(bag.deps.discardUnlaunchedDraft
      ? { discardUnlaunchedDraft: bag.deps.discardUnlaunchedDraft }
      : {}),
    ...(bag.deps.recordIssueParticipation
      ? { recordIssueParticipation: bag.deps.recordIssueParticipation }
      : {}),
    sessionOwner: (sessionId) => ownership.sessionOwner(sessionId),
    queueInitialPrompt: (i) => bag.inbox.queueInitialPrompt(i),
    ...(bag.deps.recordSpawnPrompt ? { recordSpawnPrompt: bag.deps.recordSpawnPrompt } : {}),
    ...(bag.deps.recordOwnerPrompt ? { recordOwnerPrompt: bag.deps.recordOwnerPrompt } : {}),
    emitSessionCreated: (payload) => bag.bus.emit('session.created', payload),
  })
  bag.headless = new HeadlessService({
    readSession: (sessionId) => bag.residency.ensure(sessionId, 'headless'),
    durableLabelFor: (sessionId) => bag.deps.durableLabelFor(sessionId),
    getSession: (sessionId) => bag.sessions.get(sessionId),
    registerSession: (session) => bag.registerSession(session),
    resolveMachine: (requested, cwd, agentKind) =>
      bag.machines.resolveMachineForAgent(requested, cwd, agentKind),
    // Headless selection ports remain tracked separately in POD-3605.
    defaultMachine: () => bag.machines.defaultMachine(),
    toMachine: (machineId, message) => machines.toMachine(machineId, message),
    nextRequestId: (prefix) => bag.rpc.nextRequestId(prefix),
    defaultGeometry: () => ({ ...DEFAULT_GEOMETRY }),
    // The headless row commits through the writer of whoever asked (POD-6606).
    persist: (writer, session) => bag.persist(writer, session),
    write: (writer, session, mutate) => bag.repository.write(writer, session, mutate),
    broadcastSessions: () => bag.broadcastSessions(),
    clients: () => bag.clients.values(),
    // Fenced per frame like the headed paths, so every headless spawn and
    // reattach carries its own observation generation (POD-4806 review).
    fenceObservation: (session) => bag.terminalProof.fence(session),
    // The same allowed/denied answer the headed reattach probe computes.
    reattachMachineAccess: async (machineId) =>
      machineUseDecision(
        systemPrincipal(store.workspaceId, 'session-rebind'),
        machineId,
        await ownershipSnapshotFromMachines(machines),
      ) === 'granted'
        ? 'allowed'
        : 'denied',
    // The resolver, as a headed launch uses it, for a headless turn's owner
    // on its machine (POD-6733): the session's account id read as a credential.
    credentialAccess: async ({ agentKind, accountId, ownerUserId, machineId, sessionId }) => {
      const stored = await bag.launchConfig.storedCredential({
        harness: agentKind,
        accountId,
        ownerUserId,
        machineId,
        sessionId,
      })
      if (!stored.ok) return stored
      return await bag.launchConfig.access({
        harness: agentKind,
        credentialId: stored.credentialId,
        owner: ownerUserId,
        machineId,
        sessionId,
      })
    },
    // Late-bound: the gateway is constructed further down; reads inside the
    // closure stay legal per the file header.
    relay: () => bag.runtimeGateway,
    store: () => ({
      history: (input) =>
        bag.rpc.readTranscript(input, { kind: 'system', id: 'superagent-headless-turn' }),
      snapshot: (sessionId, machineId) => bag.rpc.runtimeSnapshot(sessionId, machineId),
    }),
  })
  const inbox = new SessionInbox({
    getSession: (sessionId) => bag.sessions.get(sessionId),
    // Rows to a session whose credential was withdrawn stay queued (POD-7591).
    inputHeld: (session) =>
      deps.credentialInputHeld?.(session.sessionId, credentialNamedBy(session)) ?? false,
    queue: {
      enqueue: (row) => {
        const actor = inboxActorColumns(row.principal.attribution.actor)
        return store.sync.enqueueMessage({
          id: row.id,
          sessionId: row.sessionId,
          text: row.text,
          queuedAt: row.queuedAt,
          inputOrigin: row.inputOrigin,
          principalKind: row.principal.kind,
          principalRef: row.principal.principalRef,
          delegationRef: row.principal.delegation,
          actorKind: actor.actorKind,
          actorId: actor.actorId,
          onBehalfOf: row.principal.attribution.onBehalfOf,
          sourceMessageId: row.sourceMessageId,
          delivery: row.delivery,
          attachmentsJson: row.attachments?.length ? JSON.stringify(row.attachments) : null,
        })
      },
      count: async (sessionId) =>
        (await store.sync.queuedMessageCounts(sessionId)).get(sessionId) ?? 0,
      list: async (sessionId) => {
        const rows: Promise<QueuedMessageRow[]> = store.sync.listQueuedMessages(sessionId)
        return (await rows).map((row: QueuedMessageRow) => ({
          id: row.id,
          text: row.text,
          queuedAt: row.queuedAt,
          attempts: row.attempts,
          deliveryOwner: row.deliveryOwner,
          inputOrigin: row.inputOrigin,
          principal: {
            kind: row.principalKind,
            principalRef: row.principalRef,
            delegation: row.delegationRef ? asDelegationRef(row.delegationRef) : null,
            attribution: {
              actor: inboxActorFromColumns(row.actorKind, row.actorId),
              onBehalfOf: row.onBehalfOf ? asUserId(row.onBehalfOf) : null,
            },
          },
          sourceMessageId: row.sourceMessageId,
          delivery: row.delivery,
          ...storedQueueAttachments(row.attachmentsJson),
          ...(row.retractRequestedAt != null ? { retractRequestedAt: row.retractRequestedAt } : {}),
        }))
      },
      reserveDelivery: (id) => store.sync.reserveQueuedDelivery(id),
      releaseDelivery: (id, attempts) => store.sync.releaseQueuedDelivery(id, attempts),
      delete: (id) => store.sync.deleteQueuedMessage(id),
      deleteUnreserved: (id) => store.sync.deleteUnreservedQueuedMessage(id),
      requestRetract: (id, at) => store.sync.requestQueuedRetract(id, at),
      clearRetract: (id) => store.sync.clearQueuedRetract(id),
      // The per-session tally of the durable queue, read as a work list for
      // the queue sweep (POD-1703).
      sessionsWithPending: async () => {
        const counts: Promise<Map<SessionId, number>> = store.sync.queuedMessageCounts()
        return [...(await counts).keys()]
      },
    },
    daemon: {
      canSendInput: (sessionId) => {
        const session: Session | undefined = bag.sessions.get(sessionId)
        return session?.terminal.hasBoundPty === true && machines.hasDaemon(session.machineId)
      },
      sendInput: (machineId, input) => bag.toPtyInput(machineId, input),
    },
    authorization: {
      authorizeAtDrain: (input) => life.authorizeQueuedInputAtApply(input),
      handingOn: async ({ sourceMessageId, sessionId, writer }) =>
        (await deps.handOffQueuedMessage?.(writer, sourceMessageId, sessionId)) ?? true,
      applied: async ({ sourceMessageId, sessionId }) => {
        const completion: Promise<void> | undefined = deps.confirmQueuedMessageApplied?.(
          sourceMessageId,
          sessionId,
        )
        await completion
      },
      injected: async ({ sourceMessageId, sessionId }) => {
        const completion: Promise<void> | undefined = deps.noteQueuedMessageInjected?.(
          sourceMessageId,
          sessionId,
        )
        await completion
      },
      interrupted: async ({ sourceMessageId }) => {
        if (sourceMessageId) {
          const completion: Promise<void> | undefined =
            deps.interruptQueuedMessage?.(sourceMessageId)
          await completion
        }
      },
      typing: async ({ sourceMessageId, sessionId }) => {
        const completion: Promise<void> | undefined = deps.noteQueuedMessageTyping?.(
          sourceMessageId,
          sessionId,
        )
        await completion
      },
      interruptedPending: async ({ sessionId, sourceMessageId }) => {
        const retraction: Promise<void> | undefined = deps.interruptPendingMessage?.(
          sessionId,
          sourceMessageId,
        )
        await retraction
      },
      rejected: async ({ sourceMessageId, reason, cause }) => {
        if (sourceMessageId) {
          const completion: Promise<void> | undefined = deps.rejectQueuedMessage?.(
            sourceMessageId,
            reason,
            cause,
          )
          await completion
        }
      },
      unconfirmed: async ({ sourceMessageId, sessionId, reason }) => {
        const completion: Promise<void> | undefined = deps.noteQueuedMessageUnconfirmed?.(
          sourceMessageId,
          sessionId,
          reason,
        )
        await completion
      },
      accepted: async ({ sourceMessageId, sessionId, held }) => {
        const completion: Promise<void> | undefined = deps.noteQueuedMessageAccepted?.(
          sourceMessageId,
          sessionId,
          held,
        )
        await completion
      },
      held: async ({ sourceMessageId }) => await deps.queuedMessageHeld?.(sourceMessageId),
      provenLate: async ({ messageId, sessionId }) => {
        const completion: Promise<void> | undefined = deps.confirmQueuedMessageLate?.(
          messageId,
          sessionId,
        )
        await completion
      },
      disprovenLate: async ({ messageId, sessionId, reason, cause }) => {
        const completion: Promise<void> | undefined = deps.failQueuedMessageLate?.(
          messageId,
          sessionId,
          reason,
          cause,
        )
        await completion
      },
      named: async ({ messageId, sessionId, transcriptItem }) => {
        const completion: Promise<void> | undefined = deps.nameQueuedMessageEntry?.(
          messageId,
          sessionId,
          transcriptItem,
        )
        await completion
      },
      idMatched: async ({ messageId, sessionId, transcriptItem, harnessRef }) => {
        await deps.reportQueuedMessageIdMatch?.(messageId, sessionId, {
          transcriptItem,
          harnessRef,
        })
      },
      harnessIds: async ({ messageId, sessionId, harnessRef }) => {
        const completion: Promise<void> | undefined = deps.keepQueuedMessageHarnessIds?.(
          messageId,
          sessionId,
          harnessRef,
        )
        await completion
      },
    },
    attention: {
      stateChanged: (input) => bag.bus.emit('session.stateChanged', input),
      answered: async ({ ownerUserId, sessionId, attribution }) => {
        await store.events.appendEvent({
          ts: new Date(bag.now()).toISOString(),
          kind: 'session.inbox.answered',
          subject: sessionId,
          payload: { sessionId, ownerUserId, attribution },
        })
      },
      promptFailed: async ({
        ownerUserId,
        sessionId,
        text,
        reason,
        initialPrompt,
        unconfirmed,
      }) => {
        const title = initialPrompt
          ? unconfirmed
            ? 'Initial prompt unconfirmed'
            : 'Initial prompt not delivered'
          : unconfirmed
            ? 'Input delivery unconfirmed'
            : 'Input not delivered'
        // NEVER "SEND IT AGAIN" FOR AN UNCONFIRMED ROW (POD-4775): it may still
        // arrive, and that invitation is how one message became two. Only a
        // row the daemon says was never typed is safe to send again.
        const body = unconfirmed
          ? `${reason}. It may still reach the agent; check the session before sending anything again.`
          : `${reason}. It was never typed into the agent.`
        // Persist first. The bus attention event is intentionally only a live
        // notification; the event and queue are the recovery record even when
        // there is no owner or no connected client.
        await store.events.appendEvent({
          ts: new Date(bag.now()).toISOString(),
          kind: initialPrompt ? 'session.initial_prompt_failed' : 'session.input_unconfirmed',
          subject: sessionId,
          payload: {
            sessionId,
            ownerUserId: ownerUserId ?? null,
            text,
            reason,
            unconfirmed,
          },
        })
        if (ownerUserId) {
          bag.bus.emit('attention.raised', { sessionId, ownerUserId, title, body })
        }
      },
    },
    now: () => bag.now(),
    // The writer of whoever asked, per call (POD-6602).
    persist: (writer, session, options) =>
      life.repository.persist(
        writer,
        session,
        options?.cancelTerminalCandidate
          ? () => store.observationCheckpoints.cancelTerminalCandidate(session.sessionId)
          : undefined,
      ),
    draft: (session) => life.repository.draft(session),
    persistDraft: (writer, session, draft) => life.repository.persistDraft(writer, session, draft),
    broadcast: () => bag.broadcastSessions(),
    harnessInterrupt,
    harnessName: harnessDisplayName,
    prepareSend: (writer, sessionId, attribution, kind, origin) =>
      life.prepareInboxSend(writer, sessionId, attribution, kind, origin),
    ownerOf: async (sessionId) => (await ownership.sessionOwner(sessionId))?.owner,
    setSessionDraft: (input) => life.state.setDraft(input),
    draftText: (sessionId) => bag.state.draftText(sessionId),
    resurrect: (sessionId, principal) => {
      bag.bus.emit('session.wakeRequested', { sessionId, principal })
    },
    // Take-control / hold-control re-auth at every apply (POD-1081).
    authorizeDrive: (principal, sessionId) => ownership.authorizeClientDrive(principal, sessionId),
    // There is one route (POD-4427): agents go through the runtime gateway and
    // only plain-terminal shells keep the server's raw transport. The
    // contractDelivery predicate this replaced is deleted with the routing gate.
    contractAnswer: (input) =>
      bag.interactionAnswer?.(input) ??
      Promise.resolve({ ok: false, reason: 'unknown-interaction' }),
    // Late-bound on purpose: `bag.runtimeGateway` is constructed further down
    // this function, and the first drain that can need it runs strictly after
    // a bind frame — long past composition.
    contractCancel: (sessionId, rowId) => bag.runtimeGateway.cancelDelivery(sessionId, rowId),
    contractDeliver: (input) =>
      bag.runtimeGateway.send({
        sessionId: input.sessionId,
        turnId: input.turnId,
        rowId: input.turnId,
        deliveryRecovery: input.deliveryRecovery,
        ...(input.held ? { held: input.held } : {}),
        initialPrompt: input.initialPrompt,
        text: input.text,
        origin: input.origin,
        delivery: input.delivery,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        principal: input.principal,
      }),
    // A chat upload held on the server is staged under its own id on the
    // machine the session runs on NOW (POD-2148). Late-bound like the rest.
    stageChatUpload: async ({ sessionId, attachment }) => {
      const issueId = bag.sessions.get(sessionId)?.issueId
      const bytes =
        issueId && deps.chatUploads
          ? await deps.chatUploads.bytes(issueId, attachment.id)
          : undefined
      if (!bytes)
        return { fail: `${attachment.filename} is no longer stored with this session's issue` }
      const staged = await bag.runtimeGateway.stageAttachment({
        sessionId,
        source: {
          bytes,
          filename: attachment.filename,
          mediaType: attachment.mediaType,
          id: attachment.id,
        },
      })
      return chatUploadStageAnswer(attachment, staged)
    },
    // Stop follows the same contract delivery route, including headed sessions.
    contractInterrupt: (sessionId, turn) => bag.runtimeGateway.interrupt(sessionId, turn),
    // Late-bound for the same reason the two above it are.
    contractConfigure: (input) => bag.runtimeGateway.configure(input),
  })
  // A send to a parked session holds it resident while the send is handled
  // (POD-6160 D2f): the queue, the wake it asks for and the receipt read it.
  const leased = <T>(sessionId: SessionId, reason: string, fn: () => Promise<T>): Promise<T> =>
    bag.residency.withSession(sessionId, reason, fn)
  bag.sendText = (input: any) =>
    leased(input.sessionId, 'sendText', () => bag.inbox.sendText(input))
  bag.interruptText = (input: any) => bag.inbox.interruptText(input)
  bag.interruptTurn = (input: any) => bag.inbox.interruptTurn(input)
  bag.configureSession = (input: any) => bag.inbox.configureSession(input)
  bag.queueText = (input: any) =>
    leased(input.sessionId, 'queueText', () => bag.inbox.queueText(input))
  bag.retractQueuedMessage = (sessionId: SessionId, sourceMessageId: string) =>
    leased(sessionId, 'retract', () => bag.inbox.retract(sessionId, sourceMessageId))
  bag.hasQueuedMessage = (sessionId: SessionId, sourceMessageId: string) =>
    bag.inbox.hasQueuedMessage(sessionId, sourceMessageId)
  bag.queuedMessagePosition = (sessionId: SessionId, sourceMessageId: string) =>
    bag.inbox.queuedMessagePosition(sessionId, sourceMessageId)
  bag.resumeAndSend = (input: any) =>
    leased(input.sessionId, 'resumeAndSend', () => bag.inbox.resumeAndSend(input))
  bag.answerAskUserQuestion = (input: any) =>
    bag.inbox.answerAskUserQuestion({
      ...input,
      principal: input.principal ?? SYSTEM_INBOX_PRINCIPAL,
    })
  bag.setSessionDraft = (input: any, fromClientId: string) =>
    bag.state.setDraft(input, fromClientId)
  bag.draftRevision = (sessionId: SessionId) => bag.state.draftRevision(sessionId)
  bag.inbox = inbox
  bag.clientControl = new SessionClientControl({
    sessions: bag.sessions,
    residency: bag.residency,
    ensureTranscript: (session) => bag.repository.ensureTranscript(session),
    state: bag.state,
    inbox,
    browserOpen: bag.browserOpen,
    mutate: (sessionId, change, issueRelevant) =>
      bag.repository.mutateSessionView(sessionId, change, issueRelevant),
    broadcastSessions: () => bag.broadcastSessions(),
    pushPriorities: () => bag.pushPriorities(),
    setDraft: async (principal, client, sessionId, text) => {
      await bag.sessionStateEnvelope().execute(
        'sessions.setDraft',
        { sessionId, edit: { kind: 'replace', text } },
        // The connection's workspace, not this registry's (POD-7483): the
        // envelope refuses a client admitted by another workspace's gateway.
        sessionStatePrincipalFor(
          userCommandPrincipal(client.workspaceId, asUserId(principal.user), principal.role),
          client.id,
        ),
        'ws',
      )
    },
    // Checked in the service against the connection's principal (POD-7561):
    // its workspace, and read rights on the session.
    editDraft: (principal, client, message) =>
      bag.state.handleDraftEdit(
        sessionStatePrincipalFor(
          userCommandPrincipal(client.workspaceId, asUserId(principal.user), principal.role),
          client.id,
        ),
        message,
      ),
    sessionOwner: (sessionId) => ownership.sessionOwner(sessionId),
    machineUseFor: (principal, sessionId) => ownership.machineUseForClient(principal, sessionId),
    sessionRoomJoin: bag.deps.sessionRoomJoin
      ? async (client, sessionId) => (await bag.deps.sessionRoomJoin?.(client, sessionId)) === true
      : undefined,
    sessionRoomLeave: bag.deps.sessionRoomLeave
      ? (client, sessionId) => bag.deps.sessionRoomLeave?.(client, sessionId)
      : undefined,
    onTabRelease: (sessionId, reporterClientId) => bag.releaseShellTab(sessionId, reporterClientId),
  })

  bag.autoContinue = new AutoContinueController({
    // PERSONAL (POD-1213): auto-continue is the session OWNER's preference
    // (POD-6285), so Alice's switch never retries Bob's agent.
    isEnabled: async (sessionId) => {
      const owner = (await store.sessions.getSession(sessionId))?.ownerUserId
      return owner ? (await store.settings.getSettingsFor(owner)).autoContinue.enabled : false
    },
    sendContinue: (sessionId) => {
      void bag.continueSession(bag.deps.writers.lifecycle, { sessionId })
    },
    getSession: (sessionId) => {
      // The controller re-arms off fresh agentState events, so overnight recovery
      // after a daemon reattach relies on reattach re-seeding agentState (seedBootState).
      const s = bag.sessions.get(sessionId)
      if (!s) return undefined
      return { live: s.status === 'live' || s.status === 'starting', state: s.agentState }
    },
  })
  /**
   * THE DURABLE FIFO, BUILT ONCE AND SHARED (POD-1761 W3, extracted by W4).
   *
   * Both the gateway and the send seam complete `queue` through this port, and
   * they must complete it through the SAME one: two enqueues that agreed today
   * and drifted tomorrow would be two queues with one name, differing in exactly
   * the place — position, refusal vocabulary, resurrect — where callers read a
   * promise about ordering.
   *
   * It is the reason `queue` never crosses the socket at all: the table survives
   * a daemon restart, a machine going offline and a parked session, and
   * forwarding it would move that promise to the one place that cannot keep it.
   */
  const durableQueue: RuntimeDurableQueuePort = {
    enqueue: async (input) => {
      const inbox: SessionInbox = bag.inbox
      const queued = await inbox.queueText({
        writer: input.writer,
        sessionId: input.sessionId,
        text: input.text,
        inputOrigin: input.origin,
        // THE SENDER'S OWN PRINCIPAL, carried into the durable row so
        // `authorizeAtDrain` re-resolves the right delegation immediately
        // before the bytes cross. Hardcoding the system principal here — which
        // this did until POD-2021's review — authorized every contract-routed
        // turn as system, which is a privilege escalation the moment W4 routes
        // a real caller.
        principal: input.principal,
        // CARRIED THROUGH, not defaulted away: the idempotency key that makes a
        // steward/automation retry a no-op, and the ledger id the messages
        // module confirms, cancels and sweep-guards a queued row by.
        ...(input.mutationId ? { mutationId: input.mutationId } : {}),
        ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
        ...(input.delivery ? { delivery: input.delivery } : {}),
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      })
      if (!queued.ok) {
        return {
          ok: false as const,
          reason:
            queued.reason === 'no resume ref'
              ? ('no_resume_ref' as const)
              : ('not_running' as const),
          ...(queued.reason ? { detail: queued.reason } : {}),
        }
      }
      return {
        ok: true as const,
        // The position is the table's real depth, read back rather than counted
        // here — a number that drifted from the table would be a promise about
        // ordering that nothing kept.
        position: (await store.sync.listQueuedMessages(input.sessionId)).length,
      }
    },
  }
  const initializeRuntimeMetadata = async (
    sessionId: SessionId,
    machineId: MachineId,
  ): Promise<void> => {
    const session = bag.sessions.get(sessionId)
    if (!session || session.machineId !== machineId || !session.hasBoundDriver) return
    const ticket = session.beginContextBootstrap()
    try {
      if (ticket.changed) bag.broadcastSessions()
      const reply = await bag.rpc.runtimeSnapshot(sessionId, machineId)
      if (
        !session ||
        bag.sessions.get(sessionId) !== session ||
        session.machineId !== machineId ||
        !session.hasBoundDriver
      )
        return
      if ('snapshot' in reply.result) {
        const snapshot = reply.result.snapshot
        const lease = await store.observationCheckpoints.get(sessionId)
        if (
          lease &&
          (snapshot.observerGeneration !== lease.observationGeneration ||
            snapshot.binding.bindingVersion !== lease.bindingVersion)
        )
          return
        if (
          snapshot.binding.sessionId !== sessionId ||
          !session.confirmContextBootstrap(
            ticket.epoch,
            snapshot.binding.bindingVersion,
            snapshot.observerGeneration,
          )
        )
          return
        await bag.daemonProjection.metadataSnapshot(sessionId, snapshot, {
          contextReplay: machines.daemonSupports(machineId, CAP_CONTEXT_OBSERVATION_V1),
        })
        // Reconnect: the driver's snapshot binding carries its current
        // worktree root (session.cwd is kept current on every sessionCwd).
        // Restamp the row so grouping survives a daemon restart without
        // waiting for the next move. Adoption itself already happened via the
        // workspace oplog before the restart (the row and issue worktreePath
        // persist), and the snapshot carries no kind/branch to re-adopt
        // safely, so this is grouping only.
        const workdir = reply.result.snapshot.binding.workdir
        if (typeof workdir === 'string' && workdir !== '' && session.cwd !== workdir) {
          await bag.repository.write(
            bag.deps.writers.daemon,
            session,
            (draft: SessionDurableState) => {
              draft.cwd = workdir
            },
          )
          bag.broadcastSessions()
        }
      }
    } finally {
      session.finishContextBootstrap(ticket.epoch)
    }
  }
  /**
   * THE ONE COARSE-EVENT SIDE-EFFECT GATE (POD-2411).
   *
   * The durable event row, restart head and session recency all commit through
   * the session ledger before board effects fan out. Other product consumers
   * stay on compatibility frames until their own vertical slices migrate.
   */
  runtimeEventGate = new RuntimeEventGate({
    contextAdmissionTransition: (sessionId, event) => {
      const session: Session | undefined = bag.sessions.get(sessionId)
      if (!session?.contextAuthorityNeedsRefresh(event)) return
      if (
        !session.contextObservation &&
        !machines.daemonSupports(session.machineId, CAP_CONTEXT_OBSERVATION_V1)
      )
        return
      void initializeRuntimeMetadata(sessionId, session.machineId).catch((error: unknown) =>
        log.warn('context binding bootstrap failed', { sessionId, err: error }),
      )
    },
    metadata: (sessionId, event) => bag.daemonProjection.runtimeEvent(sessionId, event),
    binding: async (sessionId, event) => {
      const session = bag.sessions.get(sessionId)
      if (!session) return
      const lease = await store.observationCheckpoints.get(sessionId)
      if (
        lease &&
        (lease.observationGeneration !== event.observerGeneration ||
          lease.bindingVersion !== event.bindingVersion)
      )
        return
      await bag.bindingReceipts.observeResumeRef(session.machineId, {
        type: 'sessionResumeRef',
        sessionId,
        resume: event.resume,
        confidence: event.confidence,
        ackRequested: event.ackRequested,
        receipt: event.receipt,
      })
    },
    delivery: (sessionId, event) =>
      bag.residency.withSession(
        sessionId,
        'runtime.delivery',
        async () => await bag.inbox.deliveryOutcome(sessionId, event),
      ),
    events: store.events,
    session: (sessionId) => bag.sessions.get(sessionId),
    readSession: async (sessionId) => {
      const row = await store.sessions.loadSession(sessionId)
      return row && !row.deletedAt ? { status: row.status as Session['status'] } : undefined
    },
    withSession: (sessionId, fn) => bag.residency.withSession(sessionId, 'runtime.event', fn),
    persist: (sessionId, additionalWrite) => {
      const session = bag.sessions.get(sessionId)
      if (!session) throw new Error(`runtime event session disappeared: ${sessionId}`)
      return bag.repository.persist(bag.deps.writers.daemon, session, additionalWrite)
    },
    write: (sessionId, mutate, additionalWrite) => {
      const session = bag.sessions.get(sessionId)
      if (!session) throw new Error(`runtime event session disappeared: ${sessionId}`)
      // The transaction body runs against the SAME draft [POD-3330] — the state
      // projection below writes the session from inside it, and the row is built
      // from the draft, so a projection that assigned onto the live object would
      // commit an event whose session write never reached the row.
      return bag.repository.write(
        bag.deps.writers.daemon,
        session,
        (draft: SessionDurableState) => {
          mutate(draft)
          return () => additionalWrite(draft)
        },
      )
    },
    board: (event) => bag.bus.emitDurable('issue.runtimeDerived', event),
    // Contract-only workspace moves: the single projection that updates the
    // row and adopts the issue worktree without the legacy sessionCwd frame.
    // Mirrors SessionDaemonProjection's sessionCwd handling (cwd ask-before-
    // write, broadcast, adoptWorktree) so contract-only external projections
    // reproduce the user-visible effect. Safe to repeat: row write asks first,
    // adoption is guarded on worktreePath null.
    workspace: async (input) => {
      const session = bag.sessions.get(input.sessionId)
      if (!session) return
      if (input.cwd && session.cwd !== input.cwd) {
        const cwd = input.cwd
        await bag.repository.write(
          bag.deps.writers.daemon,
          session,
          (draft: SessionDurableState) => {
            draft.cwd = cwd
          },
        )
        bag.broadcastSessions()
      }
      if (input.cwd && session.issueId) {
        bag.bus.emit('issue.sessionDerived', {
          kind: 'adoptWorktree',
          issueId: session.issueId,
          machineId: session.machineId,
          message: {
            type: 'sessionCwd',
            sessionId: input.sessionId,
            cwd: input.cwd,
            ...(input.kind ? { kind: input.kind } : {}),
            ...(input.branch ? { branch: input.branch } : {}),
            ...(input.repoRoot ? { repoRoot: input.repoRoot } : {}),
            ...(input.explicit ? { explicit: true } : {}),
          },
        })
      }
    },
    // Contract-only browser opens: how the gateway learns the request without
    // the legacy sessionOpenUrl frame. The daemon's BrowserOpenManager still
    // owns the pending capability and executes the callback; this only routes
    // the offer to clients. Gateway dedupes by sessionId:requestId, so oplog
    // replay is safe. Missing requestId (rolling upgrade) falls back to a
    // link-only offer keyed by the durable event id.
    openUrl: async (input) => {
      const session = bag.sessions.get(input.sessionId)
      if (!session) return
      const requestId = input.requestId ?? `contract:${input.eventId}`
      const expiresAt = input.expiresAt ?? bag.now() + 10 * 60 * 1_000
      bag.browserOpen.onOpenUrl({
        type: 'sessionOpenUrl',
        sessionId: input.sessionId,
        requestId,
        url: input.url,
        ...(input.intent ? { intent: input.intent } : {}),
        ...(input.callbackTarget ? { callbackTarget: input.callbackTarget } : {}),
        expiresAt,
      })
    },
    // DEFERRED READ, on the same terms as `runtimeInteractions.ask` below: the
    // interactions aggregate is built by the composition root after this
    // function runs, so the sink is read through the closure rather than
    // captured. A turn event that arrives before the aggregate exists is
    // dropped, which cannot happen — nothing can spawn a session before the
    // server is serving.
    turn: async (input) => {
      // A turn OPENING with a human origin means a person touched the session
      // (POD-3995): contract sessions never see PTY keystrokes, so without this
      // their input recency never moves and the boot-time offer-staleness rule
      // plus the userOpenedTurn fallback can never fire for them. The origin
      // rides the turn event from the send; non-human origins advance
      // last-input only, exactly like the terminal path does.
      if (input.ev.ev === 'started') {
        const session = bag.sessions.get(input.sessionId)
        const atMs = Date.parse(input.at)
        if (session && Number.isFinite(atMs)) {
          session.terminal.recordInputActivity(atMs, input.ev.origin)
        }
      }
      await bag.interactionTurn?.(input)
    },
    interaction: async (input) => {
      await bag.interactionResolved?.(input)
    },
    // A record the board projection set aside (POD-7763): late-bound like the
    // interaction sink, to the composition root's notice inbox.
    projectionParked: async (record) => {
      await bag.runtimeProjectionParked?.(record)
    },
    state: ({ sessionId, change, at, draft }) => {
      const session = bag.sessions.get(sessionId)
      if (!session) return undefined
      const prev = draft.agentState
      const base = prev ?? { ...initialAgentState(at), workingMsTotal: draft.workingMsTotal ?? 0 }
      const next = reduceAgentState(base, change as AgentStateEvent, at)
      if (next === base) return undefined
      // The reducer starts from our durable total: it is not a resettable
      // daemon counter. Commit it directly on the transaction's session draft.
      // recordRuntimeActivity owns recency for this same event envelope.
      draft.agentState = next
      draft.workingMsTotal = next.workingMsTotal
      draft.incomingWorkingMsTotal = undefined
      return { prev, next: draft.agentState ?? next }
    },
    stateChanged: async ({ sessionId, prev, next }) => {
      const session = bag.sessions.get(sessionId)
      if (!session) return
      const offer = session.offer
      const retireOffer =
        offer !== undefined &&
        prev?.phase !== 'working' &&
        next.phase === 'working' &&
        Date.parse(next.since) > Date.parse(offer.createdAt) &&
        session.terminal.lastUserInputAtMs > Date.parse(offer.createdAt)
      await bag.autoContinue.onStateChange(sessionId, next)
      // These are the same unmigrated consumers fed by a compatibility
      // agentState frame. The causal event gate remains the single ingress;
      // this callback only publishes its committed projection.
      bag.bus.emit('issue.sessionDerived', { kind: 'activity', sessionId })
      await inbox.stateChanged({ sessionId, prev, next })
      if (retireOffer && session.offer?.createdAt === offer?.createdAt) {
        await life.clearOffer(bag.deps.writers.daemon, sessionId)
      }
      if (prev?.phase === 'needs_user' || prev?.phase === 'errored') {
        if (next.phase !== 'needs_user' && next.phase !== 'errored') {
          await bag.state.clearAllSnoozes(bag.deps.writers.daemon, sessionId)
        }
      }
    },
    now: () => bag.now(),
  })
  bag.runtimeEventGate = runtimeEventGate
  bag.runtimeGateway = new SessionRuntimeGateway({
    rpc: bag.rpc,
    queue: durableQueue,
    machineOf: (sessionId: SessionId) => bag.sessions.get(sessionId)?.machineId,
    // The one place "an unattributed turn acts as the system" is written down.
    systemPrincipal: () => SYSTEM_INBOX_PRINCIPAL,
    now: () => bag.now(),
    events: runtimeEventGate,
  })
  // Complete runtime items are the shared terminal-to-transcript bridge. Capture
  // them at the accepted-event seam so live chat and restart hydration agree.
  // A parallel legacy transcriptDelta remains safe: SessionTerminal upserts it.
  //
  // ONE FOLD PER SLICE (POD-7429). The gateway hands the complete items one
  // ingress transaction committed together; merging them into both buffers at
  // once replaces one full merge and sort per item. A reset arrives in a slice of
  // its own.
  bag.runtimeGateway.onEvents(async (sessionId: SessionId, events: readonly RuntimeEvent[]) => {
    const deltas = events.flatMap((event) => {
      const delta = runtimeTranscriptDeltaFromEvent(event)
      return delta ? [delta] : []
    })
    if (deltas.length === 0) return
    await bag.residency.withSession(sessionId, 'runtime.transcript', async () => {
      const session = bag.sessions.get(sessionId)
      if (!session) return
      let becameAvailable = false
      // Contiguous plain items fold together; a reset starts a new buffer.
      for (let start = 0; start < deltas.length; ) {
        const first = deltas[start]!
        let end = start + 1
        if (!first.reset) while (end < deltas.length && !deltas[end]!.reset) end++
        const items = deltas.slice(start, end).flatMap((delta) => delta.items)
        if (session.terminal.applyRuntimeDelta(items, first)) becameAvailable = true
        start = end
      }
      if (becameAvailable) {
        await bag.repository.persist(bag.deps.writers.daemon, session)
        bag.broadcastSessions()
      }
      await bag.daemonProjection.promptTitle(sessionId)
    })
  })
  /**
   * THE PREVIEW PLANE (POD-2293), SUBSCRIBED TO A RECEIVER THAT ALREADY EXISTED.
   *
   * POD-2411 built the fine plane's daemon→server carriage and its receiver and
   * deferred activation here. This is that activation: one listener on the
   * gateway's already-fanned-out stream, folding the in-progress turn and
   * publishing coalesced snapshots to whoever has the chat open. The daemon side
   * of the activation is the `runtimeWatch` frame the terminal sends when its
   * subscriber count crosses zero.
   *
   * The listener takes the WHOLE stream, coarse arms included, because two of
   * the three things the fold reacts to are coarse: the complete item that
   * retires a preview row, and the turn terminal that clears the epoch.
   *
   * Flag-gated at the SUBSCRIPTION, not inside the fold: with the switch off
   * nothing is constructed, nothing listens, and no session sends a watch frame
   * — which is what "flag off means zero diff" has to mean for a plane that
   * would otherwise touch every open chat.
   */
  if (turnPreviewEnabled()) {
    const previews = new TurnPreviewAccumulator({
      publish: (sessionId, frame) => bag.sessions.get(sessionId)?.terminal.applyTurnPreview(frame),
      now: () => bag.now(),
    })
    bag.runtimeGateway.onEvent(async (sessionId: SessionId, event: RuntimeEvent) => {
      previews.record(sessionId, event)
    })
    bag.turnPreviews = previews
  }
  /**
   * THE SEND SEAM W4'S MIGRATED CALLERS ROUTE THROUGH.
   *
   * One place reads the flag, so "is this session on the contract" is answered
   * identically for messages, steward, the superagent and automations — and so
   * the answer can be watched changing in one place rather than in ~29.
   */
  bag.receiptSender = new ReceiptSender({
    legacy: inbox,
    queue: durableQueue,
    // Every agent send is one durable row (POD-4795). Agents are always on
    // the contract (POD-4427); only shells keep the raw transport.
    onContract: (sessionId: SessionId) => {
      const session = bag.sessions.get(sessionId)
      return session !== undefined && session.agentKind !== 'shell'
    },
    archiveReason: (sessionId: SessionId) => {
      const s = bag.sessions.get(sessionId)
      return s ? archivedSessionSendReason(s) : undefined
    },
    systemPrincipal: () => SYSTEM_INBOX_PRINCIPAL,
    now: () => bag.now(),
    chatUploadOwner: async (sessionId: SessionId, uploadId: string) => {
      const issueId = bag.sessions.get(sessionId)?.issueId
      return issueId ? await deps.chatUploads?.owner(issueId, uploadId) : undefined
    },
  })
  bag.daemonLifecycle = new SessionDaemonLifecycle({
    readSession: async (sessionId) => {
      const row = await store.sessions.loadSession(sessionId)
      return row && !row.deletedAt
        ? { machineId: row.machineId, status: row.status as Session['status'] }
        : undefined
    },
    withSession: (sessionId, fn) => bag.residency.withSession(sessionId, 'runtime.exit', fn),
    writer: bag.deps.writers.daemon,
    records: bag.records,
    initializeRuntimeMetadata,
    sessions: bag.sessions,
    bus: bag.bus,
    browserOpen: bag.browserOpen,
    autoContinue: bag.autoContinue,
    inbox,
    state: bag.state,
    projection: bag.daemonProjection,
    store,
    memory: bag.deps.memory,
    persist: (session, additionalWrite) =>
      bag.repository.persist(bag.deps.writers.daemon, session, additionalWrite),
    mutateSessionView: (sessionId, mutate) => bag.repository.mutateSessionView(sessionId, mutate),
    write: (session, mutate, additionalWrite) =>
      bag.repository.write(bag.deps.writers.daemon, session, mutate, additionalWrite),
    draft: (session) => bag.repository.draft(session),
    persistDraft: (session, draft, additionalWrite) =>
      bag.repository.persistDraft(bag.deps.writers.daemon, session, draft, additionalWrite),
    broadcastSessions: () => bag.broadcastSessions(),
    // These producers await activity after their durable write. Keep that
    // completion contract while routing the observer through the bus: releasing
    // the session first races its record read against residency retirement.
    onSessionActivity: (sessionId) =>
      bag.bus.emitSettled('issue.sessionDerived', { kind: 'activity', sessionId }),
    onSessionAttention: (sessionId) =>
      bag.bus.emit('issue.sessionDerived', { kind: 'attention', sessionId }),
    onSessionTurnEnd: (sessionId) =>
      bag.bus.emit('issue.sessionDerived', { kind: 'turnEnd', sessionId }),
    emitSessionExited: (sessionId, code, spawnedBy) =>
      bag.emitSessionExited(sessionId, code, spawnedBy),
    toMachine: (machineId, message) => bag.toMachine(machineId, message),
    now: () => bag.now(),
    terminalCandidateFacts: (session, lease, checkpoint, draft) =>
      bag.terminalProof.facts(session, lease, checkpoint, draft),
    broadcastToClients: (message) => bag.broadcastToClients(message),
    clearOffer: (sessionId) => life.clearOffer(bag.deps.writers.daemon, sessionId),
    // Liveness repair belongs to the reconciler (POD-1953) — the module whose
    // rule is that the durable host, not the row, decides what is running.
    reviveParkedButAlive: (session, machineId, reason) =>
      machineReconciler.reviveParkedButAlive(session, machineId, reason),
    onDurableSessionCensus: (principal, labels) =>
      machineReconciler.onDurableSessionCensus(principal, labels),
    onSessionBound: (session, machineId, statusBeforeBind) =>
      machineReconciler.onBound(session, machineId, statusBeforeBind),
    runtimeEvents: bag.runtimeGateway,
    queueDrainAbandoned: {
      record: async (msg) => {
        const completion: Promise<void> | undefined = deps.queueDrainAbandoned?.({
          sessionId: msg.sessionId,
          turnIds: msg.turnIds,
          reason: msg.reason,
        })
        await completion
      },
    },
    /**
     * THE PROTOCOL ASK INGRESS (POD-2023).
     *
     * A server-family driver's `permission`/`question` asks arrive as
     * `runtimeInteractionAsked` and go straight into W2's durable aggregate with
     * the DRIVER's own id, `source: 'protocol'` and `answerable: 'structured'`.
     * Nothing is synthesized and nothing is fingerprint-deduped into an existing
     * row by content: a protocol ask has a real request id, which is exactly the
     * identity `hasReliableIdentity` branches on.
     */
    runtimeInteractions: {
      // DEFERRED READ, deliberately: `interactionAsk` is assigned by the
      // composition root after the interactions aggregate is built, which is
      // after this function runs. Reading it inside the closure is what the
      // construction-order audit permits and what makes the cycle unnecessary.
      ask: (msg) => bag.interactionAsk?.(msg),
    },
  })
  // Teardown needs repository/view/state and autoContinue/daemonProjection.
  // Built here so every port target already exists. Early constructor ports
  // still call thin lifecycle facades that forward into this collaborator.
  // No dispose: this module owns no timer, loop, or async work.
  bag.sessionTeardown = new SessionTeardown({
    writer: bag.deps.writers.lifecycle,
    store,
    residency: bag.residency,
    view: bag.view,
    repository: bag.repository,
    state: bag.state,
    terminalProof: bag.terminalProof,
    autoContinue: bag.autoContinue,
    sessions: bag.sessions,
    clients: bag.clients,
    bus: bag.bus,
    machines,
    rpc: bag.rpc,
    now: () => bag.now(),
    runningSessionFacts: () => life.runningSessionFacts(),
    setArchived: (input) => bag.setArchived(bag.deps.writers.lifecycle, input),
    rearmUnread: (sessionId) => bag.rearmUnread(bag.deps.writers.lifecycle, sessionId),
    toMachine: (machineId, message) => bag.toMachine(machineId, message),
    broadcastSessions: () => bag.broadcastSessions(),
    issueAccess: bag.deps.issueAccess,
    installedIssueProjection: (issueId) => bag.deps.installedIssueProjection(issueId),
    killSession: (input) => bag.sessionKill.killSession(bag.deps.writers.lifecycle, input),
    failMessagesToRemovedSessions: failMessagesToRemovedSessions(bag.deps),
  })
  bag.sessionKill = new SessionKill({
    store,
    rpc: bag.rpc,
    repository: bag.repository,
    state: bag.state,
    autoContinue: bag.autoContinue,
    sessions: bag.sessions,
    clients: bag.clients,
    bus: bag.bus,
    machines,
    now: () => bag.now(),
    toMachine: (machineId, message) => bag.toMachine(machineId, message),
    broadcastSessions: () => bag.broadcastSessions(),
    failMessagesToRemovedSessions: failMessagesToRemovedSessions(bag.deps),
  })

  const sessionClientPlane = new SessionClientPlane({
    workspaceId: store.workspaceId,
    browserOpen: bag.browserOpen,
    clientControl: bag.clientControl,
    clients: bag.clients,
    headless: bag.headless,
    machineReconciler,
    machines,
    repository: bag.repository,
    rpc: bag.rpc,
    state: bag.state,
    terminalProof: bag.terminalProof,
  })
  bag.sessionClientPlane = sessionClientPlane
  bag.sessionAuthz = new SessionAuthz({
    clientControl: bag.clientControl,
    deps: bag.deps,
    sessionById: (sessionId: SessionId) => bag.view.byId(sessionId),
    machines,
    sessions: bag.sessions,
    records: bag.records,
    store,
  })
  bag.sessionMetaOps = new SessionMetaOps({
    broadcastSessions: () => bag.broadcastSessions(),
    records: bag.records,
    funnel: bag.funnel,
    now: () => bag.now(),
    prepareSessionRuntimeRemoval: (id: SessionId, ret?: { retiredAt: string }) =>
      bag.sessionKill.prepareSessionRuntimeRemoval(id, ret),
    failMessagesToRemovedSessions: failMessagesToRemovedSessions(bag.deps),
    repository: bag.repository,
    sessionTeardown: bag.sessionTeardown,
    sessions: bag.sessions,
    state: bag.state,
    store,
    toPtyInput: (mid: string, input: unknown) => bag.toPtyInput(mid, input),
    // An agent's continue is a message from system:auto-continue (POD-4846),
    // sent by the message ledger the composition root wires in.
    ...(bag.deps.sendContinue ? { sendContinue: bag.deps.sendContinue } : {}),
    ...(bag.deps.recordIssueParticipation
      ? { recordIssueParticipation: bag.deps.recordIssueParticipation }
      : {}),
    view: bag.view,
  })
  // Revival needs sessionStart.spawn, workspace, repository, launchConfig,
  // terminalProof, state, autoContinue — all exist by this point.
  // No dispose: the coordinator holds only a single-flight map.
  bag.sessionRevival = new SessionRevival({
    writer: bag.deps.writers.lifecycle,
    store,
    records: bag.records,
    withSession: (sessionId, reason, fn) => bag.residency.withSession(sessionId, reason, fn),
    repository: bag.repository,
    state: bag.state,
    terminalProof: bag.terminalProof,
    launchConfig: bag.launchConfig,
    workspace: bag.workspace,
    autoContinue: bag.autoContinue,
    sessions: bag.sessions,
    machines,
    rpc: bag.rpc,
    readSessionFactsByMachine: async (machineId) => await life.readSessionFactsByMachine(machineId),
    broadcastSessions: () => bag.broadcastSessions(),
    toMachine: (machineId, message) => bag.toMachine(machineId, message),
    spawn: (input) => bag.sessionStart.spawn(input),
    startTask: (writer, input) => bag.sessionStart.startTask(writer, input),
    discardDraft: (writer, issueId) => bag.sessionStart.discardDraft(writer, issueId),
    machineUseGate: (caller) => bag.machineUseGate(caller),
    issueAccess: bag.deps.issueAccess,
    instructionsForStart: (i) => bag.deps.instructionsForStart(i),
    onWorktreesChanged: (repoPath, machineId) => bag.deps.onWorktreesChanged(repoPath, machineId),
  })
  // Auto-continue re-arm on the settings flip — the reaction needs the sessions
  // map, so it lives here as a bus subscriber (this service is constructed AFTER
  // NotifyService, so the notification replay keeps firing first).
  bag.bus.on(
    'settings.changed',
    ({ previous, next, member }: { previous: any; next: any; member?: string }) => {
      const wasEnabled = previous.autoContinue.enabled
      const nowEnabled = next.autoContinue.enabled
      if (nowEnabled === wasEnabled) return
      const ids = nowEnabled
        ? [...bag.sessions.values()]
            .filter(
              (s) =>
                // Auto-continue is a personal switch (POD-6291): turning it on
                // re-arms the writer's own sessions, nobody else's.
                (member === undefined || s.ownerUserId === member) &&
                (s.status === 'live' || s.status === 'starting') &&
                s.agentState?.phase === 'errored' &&
                s.agentState.error?.retryable === true,
            )
            .map((s) => s.sessionId)
        : []
      // NOT awaited: a bus listener returns void and has no caller to answer
      // (rule 57). Arming is best-effort; each loop re-reads the switch itself.
      // Turning it off stops only the writer's own loops (POD-6291).
      const only =
        member === undefined
          ? undefined
          : [...bag.sessions.values()]
              .filter((s) => s.ownerUserId === member)
              .map((s) => s.sessionId)
      void bag.autoContinue.onSettingsChanged(nowEnabled, ids, only)
    },
  )
}
