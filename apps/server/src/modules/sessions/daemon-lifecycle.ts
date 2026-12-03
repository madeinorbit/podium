import { isDeepStrictEqual } from 'node:util'
import { createLogger } from '@podium/logger'
import {
  type AgentRuntimeState,
  idleVerdictNeedsHuman,
  type MachineId,
  type SessionId,
} from '@podium/model'
import type { DaemonPtyOutputBatch, LiveServerMessage, MachinePrincipal } from '@podium/protocol'
import type { ControlMessage, MachineReportBody, SessionEnd } from '@podium/protocol/daemon'
import type { AutoContinueController } from '../../auto-continue'
import type { BrowserOpenGateway } from '../../gateway/browser-open'
import type { SessionsDaemonFrame } from '../../gateway/daemon-frame-routing'
import { harnessObservationProvider } from '../../harness-manifest'
import type {
  DaemonObservationStore,
  ObservationLeaseRecord,
  TerminalCandidateFacts,
} from '../../hot-path-ports'
import type { EventBus } from '../bus'
import type { MemoryService } from '../memory/service'
import type { SessionDaemonProjection } from './daemon-projection'
import type { SessionInbox } from './inbox'
import type { SessionRecordReads } from './records'
import type { Session, SessionDurableState } from './session'
import type { SessionWriter } from './session-lifecycle-types'
import type { SessionStateService } from './session-state/service'

const log = createLogger('server:sessions')

/** A state that asks the user: needs_user, errored, or an idle turn that ended on a request. */
function isAttentionPhase(state: AgentRuntimeState | undefined): boolean {
  const phase = state?.phase
  if (phase === 'needs_user' || phase === 'errored') return true
  // The model owns which verdicts are a REQUEST: an ordinary turn that merely ended with open
  // todos must NOT count (POD-415).
  if (phase === 'idle') return idleVerdictNeedsHuman(state?.idle?.kind)
  return false
}

/** A driver's capabilities as one comparable value (POD-7684): equal facts, equal keys. */
function capabilitiesKey(
  capabilities:
    | { configureFields?: readonly string[]; attachKinds?: readonly string[] }
    | undefined,
): string {
  return JSON.stringify(
    capabilities ? [capabilities.configureFields ?? null, capabilities.attachKinds ?? null] : null,
  )
}

export interface SessionDaemonLifecyclePorts {
  /** Its writes are the daemon's reports (`sessions.daemon`, POD-6601). */
  writer: SessionWriter
  sessions: Map<SessionId, Session>
  /** Ownership and admission of parked runtime events do not restore a runtime. */
  readSession?(sessionId: SessionId): Promise<Pick<Session, 'machineId' | 'status'> | undefined>
  /** Sessions read by a durable key, parked ones from the database (POD-6160). */
  records?: Pick<SessionRecordReads, 'withResume'>
  bus: EventBus
  browserOpen: BrowserOpenGateway
  autoContinue: AutoContinueController
  inbox: SessionInbox
  state: SessionStateService
  projection: SessionDaemonProjection
  store: DaemonObservationStore
  memory: Pick<MemoryService, 'ensureConversationIdentity' | 'linkConversationSegment'>
  persist(session: Session, additionalWrite?: () => void | Promise<void>): Promise<void>
  /** Mutate the durable half as a DRAFT and persist it [POD-3330]. */
  write(
    session: Session,
    mutate: (draft: SessionDurableState) => void,
    additionalWrite?: () => Promise<void>,
  ): Promise<void>
  /** A draft, for a write whose own mutation has to happen inside the
   *  transaction (an outcome the store decides) or whose derived values must
   *  describe the row being written. */
  draft(session: Session): SessionDurableState
  persistDraft(
    session: Session,
    draft: SessionDurableState,
    additionalWrite?: () => Promise<void>,
  ): Promise<void>
  broadcastSessions(): void
  /** The volatile Session-view seam: mutate live, capture once in the
   *  coalesced flush (no synchronous row write). */
  mutateSessionView(sessionId: SessionId, mutate: (session: Session) => void): boolean
  onSessionActivity(sessionId: SessionId): void | Promise<void>
  onSessionAttention(sessionId: SessionId): void
  /** The turn ended: the owning issue's git state may have changed [POD-98]. */
  onSessionTurnEnd(sessionId: SessionId): void
  emitSessionExited(sessionId: SessionId, code: number, spawnedBy?: string): Promise<void>
  toMachine(machineId: MachineId, message: ControlMessage): void
  now(): number
  terminalCandidateFacts(
    session: Session,
    lease: ObservationLeaseRecord,
    checkpoint: NonNullable<ObservationLeaseRecord['checkpoint']>,
    draft?: SessionDurableState,
  ): Promise<TerminalCandidateFacts | null>
  broadcastToClients(message: LiveServerMessage): void
  clearOffer(sessionId: SessionId): Promise<void>
  /**
   * The machine retired a session itself (POD-7681): remove its row the way a kill does, sending
   * nothing to the machine (`SessionKill.retiredByMachine`).
   */
  retiredByMachine?(sessionId: SessionId): Promise<void>
  /** Re-arm the unread mark of every member for a session (a parked shell, as the shell park). */
  rearmUnread?(sessionId: SessionId): Promise<void>
  /** A parked row whose durable host turned out to be alive [POD-1953]. */
  reviveParkedButAlive(session: Session, machineId: MachineId, reason: string): Promise<void>
  /** The sessions the machine's daemon holds, the answer to the request after a connect
   *  (POD-7684): applied in one pass by the machine reconciler. */
  onSessionsHeld(
    principal: MachinePrincipal,
    msg: Extract<SessionsDaemonFrame, { type: 'machineSessionsHeld' }>,
  ): Promise<void>
  /**
   * The Agent Runtime contract's inbound event sink (POD-1761 W3).
   *
   * OPTIONAL because a build without the contract wired has nowhere for these to
   * go, and because every existing fixture predates it — an unflagged session
   * produces none of these frames, so an absent sink is not a dropped fact.
   */
  initializeRuntimeMetadata?(sessionId: SessionId, machineId: MachineId): Promise<void>
  runtimeEvents?: {
    record(
      machineId: MachineId,
      msg: Extract<SessionsDaemonFrame, { type: 'runtimeEvent' | 'runtimeFineEvent' }>,
    ): Promise<import('./runtime-event-gate').RuntimeEventGateResult>
    ready(sessionId: SessionId): boolean
  }
  /**
   * The daemon reporting turns its queue never typed (POD-2132, POD-2202).
   *
   * Bound at the composition root to the message service, which moves each named
   * durable row to its terminal not-delivered state. THE FRAME REPEATS from a
   * durable daemon outbox until this lifecycle sends its acknowledgement after
   * `record` returns, so whatever is bound here MUST DEDUPE BY TURN ID rather
   * than assume one report per turn.
   */
  queueDrainAbandoned?: {
    record(msg: Extract<SessionsDaemonFrame, { type: 'runtimeQueueDrainAbandoned' }>): Promise<void>
  }
  /**
   * THE PROTOCOL ASK INGRESS (POD-2023).
   *
   * Bound at the composition root to the interactions aggregate's `ask()`.
   * Optional for the same reason as the sink above — a build with no contract
   * wired receives none of these frames, so an absent handler drops nothing —
   * and NOT optional in spirit: once a server-family session is running, this is
   * the only way its asks become visible on any surface.
   */
  runtimeInteractions?: {
    ask(msg: Extract<SessionsDaemonFrame, { type: 'runtimeInteractionAsked' }>): void
  }
}

/**
 * What follows a machine report's writes once the report batch committed (POD-7725): the
 * broadcasts, events and reactions. Never run for a report whose writes rolled back.
 */
export type ReportAfterCommit = () => Promise<void>

/** Equal agent states, as JSON carries them: a second delivery of one report. */
function sameAgentState(a: AgentRuntimeState | undefined, b: AgentRuntimeState): boolean {
  return (
    a !== undefined &&
    isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)))
  )
}

export class SessionDaemonLifecycle {
  /** Unfenced legacy exits can only be deduplicated until their replacement
   * binds. Runtime exits carry an observer generation and use the durable lease
   * comparison instead, which remains valid after bind as well. */
  private readonly unfencedExitsAwaitingBind = new Set<SessionId>()

  constructor(private readonly ports: SessionDaemonLifecyclePorts) {}

  private get sessions(): Map<SessionId, Session> {
    return this.ports.sessions
  }
  private get bus(): EventBus {
    return this.ports.bus
  }
  private get browserOpen(): BrowserOpenGateway {
    return this.ports.browserOpen
  }
  private get autoContinue(): AutoContinueController {
    return this.ports.autoContinue
  }
  private get inbox(): SessionInbox {
    return this.ports.inbox
  }
  private get state(): SessionStateService {
    return this.ports.state
  }
  private get daemonProjection(): SessionDaemonProjection {
    return this.ports.projection
  }
  private get store(): DaemonObservationStore {
    return this.ports.store
  }
  private readonly persist = async (
    session: Session,
    additionalWrite?: () => Promise<void>,
  ): Promise<void> => await this.ports.persist(session, additionalWrite)
  private readonly write = async (
    session: Session,
    mutate: (draft: SessionDurableState) => void,
    additionalWrite?: () => Promise<void>,
  ): Promise<void> => await this.ports.write(session, mutate, additionalWrite)
  private readonly draft = (session: Session): SessionDurableState => this.ports.draft(session)
  private readonly persistDraft = async (
    session: Session,
    draft: SessionDurableState,
    additionalWrite?: () => Promise<void>,
  ): Promise<void> => await this.ports.persistDraft(session, draft, additionalWrite)
  private readonly broadcastSessions = (): void => this.ports.broadcastSessions()
  private readonly emitSessionExited = (
    sessionId: SessionId,
    code: number,
    spawnedBy?: string,
  ): Promise<void> => this.ports.emitSessionExited(sessionId, code, spawnedBy)
  private readonly toMachine = (machineId: MachineId, message: ControlMessage): void =>
    this.ports.toMachine(machineId, message)
  private readonly now = (): number => this.ports.now()
  private readonly terminalCandidateFacts = (
    session: Session,
    lease: ObservationLeaseRecord,
    checkpoint: NonNullable<ObservationLeaseRecord['checkpoint']>,
    draft?: SessionDurableState,
  ): Promise<TerminalCandidateFacts | null> =>
    this.ports.terminalCandidateFacts(session, lease, checkpoint, draft)
  private readonly broadcastToClients = (message: LiveServerMessage): void =>
    this.ports.broadcastToClients(message)
  private readonly clearOffer = (sessionId: SessionId): Promise<void> =>
    this.ports.clearOffer(sessionId)

  /**
   * Apply a process death from either legacy `agentExit` or the durable runtime
   * stream. The latter is the lossless copy: `agentExit` is an ordinary daemon
   * frame and may be dropped while the daemon/server link is reconnecting.
   */
  private async handleAgentExit(
    msg: Extract<SessionsDaemonFrame, { type: 'agentExit' }>,
  ): Promise<void> {
    const after = await this.writeAgentExit(msg)
    await after?.()
  }

  /** {@link handleAgentExit}'s writes; the returned step is what follows their commit. */
  private async writeAgentExit(
    msg: Extract<SessionsDaemonFrame, { type: 'agentExit' }>,
  ): Promise<ReportAfterCommit | undefined> {
    const before = this.sessions.get(msg.sessionId)
    const lease = await this.store.observationCheckpoints.get(msg.sessionId)
    // A replacement reuses the Podium session id but owns a newer runtime
    // generation. Reject any exit not authored by the currently fenced
    // process, including one repeated after the replacement has bound live.
    // A stated generation with no lease fails closed: the runtime cannot
    // legitimately spawn until terminal proof has minted that lease.
    if (
      msg.observerGeneration !== undefined &&
      (!lease || msg.observerGeneration !== lease.observationGeneration)
    ) {
      return undefined
    }
    // Older terminal/daemon frames have no generation. Preserve their
    // pre-bind duplicate guard; an already-exited row is inert either way.
    if (
      (msg.observerGeneration === undefined && this.unfencedExitsAwaitingBind.has(msg.sessionId)) ||
      before?.status === 'exited'
    ) {
      return undefined
    }
    this.autoContinue.onSessionGone(msg.sessionId)
    // The row and drafts stay available for resurrection and chat.
    const s = this.sessions.get(msg.sessionId)
    // THE EXIT IS APPLIED TO THE DRAFT THIS COMMIT PERSISTS [POD-3330]. It used
    // to be assigned onto the live session at the top of this method, which put
    // `exited` and its stop metadata on the shared object several statements
    // (and one whole transaction) before anything made them true. `onExit`'s
    // LIVE effects — stopping output, the `agentExit` frame, the unread re-arm —
    // still happen where the durable write happens, which is the point at which
    // the death is a fact.
    if (s) await this.write(s, (draft) => s.onExit(msg.code, draft))
    return async () => await this.afterAgentExit(msg, s)
  }

  private async afterAgentExit(
    msg: Extract<SessionsDaemonFrame, { type: 'agentExit' }>,
    s: Session | undefined,
  ): Promise<void> {
    this.broadcastSessions()
    // The assistant digest remains a legacy consumer in this vertical slice.
    await this.ports.onSessionActivity(msg.sessionId)
    // Keep the issue attachment: an updater and an abandoned process both
    // arrive as agentExit, and the exited session remains resumable.
    // Session-death notification (lock auto-release et al.).
    // Only a REAL exit fires: a hibernate kill keeps status 'hibernated'
    // and the session's leases with it. Also durable for steward parent-wake
    // (POD-904).
    if (s?.status === 'exited') {
      // Capture and publish the REAL death before requesting recovery. The
      // wake reaction is synchronous through workspace ensure and mutates
      // this same Session to `starting`; doing it first suppresses this
      // event and loses lock release and parent wake.
      if (msg.observerGeneration === undefined) {
        this.unfencedExitsAwaitingBind.add(msg.sessionId)
      }
      await this.emitSessionExited(msg.sessionId, msg.code, s.spawnedBy)
      // A send can be durably admitted in the narrow interval between the
      // child dying and this exit reaching the server. It was accepted while
      // the row still said `live`, so queueText did not request resurrection.
      // Once the real exit is published, hand that accepted row back to the
      // ordinary delegated wake path; a fresh bind re-arms its FIFO drain.
      await this.inbox.recoverQueuedAfterExit(msg.sessionId)
    }
  }

  /**
   * A BIND: the daemon attached to the session's process and says what runs. From a `bind` frame,
   * or from an entry of the list a daemon sends after a connect that says the session runs
   * (POD-7684), through this one function. `fromList`: the entry restates a bind, so a session
   * already live with the same facts writes nothing, and a parked row the daemon runs becomes live.
   */
  async applyBind(
    machineId: MachineId,
    msg: Extract<SessionsDaemonFrame, { type: 'bind' }>,
    opts: { fromList?: boolean } = {},
  ): Promise<void> {
    // FIRST, BEFORE ANY AWAIT (H1, POD-4912): whether this session's output
    // carries pictures. The host's reset picture follows the bind on the
    // same ordered link and is routed synchronously; the bind's durable
    // write below may queue behind a hundred others after a restart. Never
    // in `Terminal.bind()`, which a birth report also calls.
    this.sessions.get(msg.sessionId)?.terminal.setPictures(msg.pictures === true)
    this.unfencedExitsAwaitingBind.delete(msg.sessionId)
    this.inbox.markSessionBound(msg.sessionId)
    // THE DAEMON'S OBSERVER GENERATION (POD-7684): a daemon that picked the session up by itself
    // took a generation the server's lease copy has not seen; the copy follows.
    if (msg.observerGeneration !== undefined) {
      await this.store.observationCheckpoints.raiseGenerations([
        { sessionId: msg.sessionId, observationGeneration: msg.observerGeneration },
      ])
    }
    const s = this.sessions.get(msg.sessionId)
    let statusBeforeBind: Session['status'] | undefined
    if (s) {
      // Whether the daemon bound a driver for this session (POD-1761 W4,
      // renamed POD-4440) — the bound fact W4's migrated senders branch on.
      // Read off `driverId`, the live handle's binding: the daemon binds a
      // driver for every profiled agent unconditionally (POD-4426) and
      // shells carry no driver, so presence IS the driven signal. The old
      // `runtimeContract` bind field is gone from the wire.
      s.hasBoundDriver = msg.driverId !== undefined
      // A BIND IS ALSO A REATTACH (POD-2745). Whatever level the previous
      // daemon was told died with it — its watch registry is per-process —
      // so anything this session's viewers still need has to be asked for
      // again. Says nothing when nobody is watching.
      s.terminal.resetWatchLevel()
      // The resolved driver comes from the daemon's live handle binding, not
      // from the requested override. Older daemons and legacy sessions omit it.
      s.driverId = msg.driverId
      // …and what that driver can change on a running session (POD-3087).
      // Assigned unguarded, like `driverId` itself: a bind describes the
      // handle that exists NOW, so an older daemon's silence must clear a
      // previous daemon's answer rather than leave a stale capability
      // standing for a driver this one may not even have bound.
      s.configureFields = msg.configureFields
      s.attachKinds = msg.attachKinds
      statusBeforeBind = s.status
      const capabilities =
        msg.driverId === undefined
          ? undefined
          : {
              ...(msg.configureFields !== undefined
                ? { configureFields: [...msg.configureFields] }
                : {}),
              ...(msg.attachKinds !== undefined ? { attachKinds: [...msg.attachKinds] } : {}),
            }
      const unchanged =
        opts.fromList === true &&
        s.status === 'live' &&
        s.cmd === msg.cmd &&
        s.boundDriverId === msg.driverId &&
        (msg.driverId === undefined || s.selectedDriverId === msg.driverId) &&
        capabilitiesKey(s.boundDriverCapabilities) === capabilitiesKey(capabilities) &&
        (!msg.requestedDriverId || s.requestedDriverId !== undefined)
      if (unchanged) {
        // NOTHING CHANGED (POD-7684): the list restates a bind the row already holds. No write;
        // the terminal takes the size, as `markLive` would.
        s.terminal.bind(msg.geometry)
      } else {
        /**
         * …and the DURABLE record follows the binding, not the plan (POD-2290
         * round 2). Normally they agree. Where they can differ — a launch that
         * fell back — the persisted fact has to describe what actually ran, or
         * the next restart rehydrates the session as the family it failed to
         * become. Guarded so an older daemon's bind, which carries no driver,
         * cannot erase a selection this session already reported.
         */
        // Commit the driver decision and live status together. Handle facts
        // above remain transient; their measured report survives residency
        // changes for publication, and durable fields install from the draft.
        await this.write(s, (draft) => {
          if (msg.driverId) draft.selectedDriverId = msg.driverId
          // The measured binding, durably (POD-6160 D2g): what the revive of
          // a parked-but-alive row decides on once `driverId` is gone. Like
          // `driverId`, a bind that names none clears it.
          draft.boundDriverId = msg.driverId
          // Stored with the binding (POD-6764), so the record says what the
          // daemon last reported without asking this process.
          draft.boundDriverCapabilities = capabilities
          // Preserve the first requested driver across reconnects.
          if (msg.requestedDriverId && !draft.requestedDriverId)
            draft.requestedDriverId = msg.requestedDriverId
          // The daemon runs it: a parked row it still runs is live, for every driver family.
          if (opts.fromList === true && draft.status === 'hibernated') {
            draft.status = 'live'
            draft.exitCode = undefined
          }
          s.markLive(msg.cmd, msg.geometry, draft)
        })
      }
      // A list entry for a session that was live already is no news to auto-continue.
      if (!opts.fromList || statusBeforeBind !== 'live') {
        await this.autoContinue.onSessionLive(s.sessionId)
      }
    }
    this.broadcastSessions()
    // The PTY is bound: if messages queued up while this session was parked
    // (or across a server restart), start a delivery attempt — the drain loop
    // itself waits out the boot-settle before typing. `justBound` is the part
    // the drain cannot see for itself: markLive above has already flipped the
    // session to 'live', so by the time it looks, an unproven CLI and a
    // long-settled one are the same word (POD-1100). A list entry for a session that
    // was live already proves nothing new, so it is no fresh bind.
    await this.inbox.drain(msg.sessionId, {
      justBound: !opts.fromList || statusBeforeBind !== 'live',
    })
    if (msg.driverId !== undefined) {
      void this.ports
        .initializeRuntimeMetadata?.(msg.sessionId, machineId)
        .catch((error: unknown) =>
          log.warn('runtime metadata bootstrap failed', {
            sessionId: msg.sessionId,
            err: error,
          }),
        )
    }
  }

  /** A start failed: nothing runs. From `spawnError`, or a held session's end (POD-7684). */
  private async applySpawnFailed(sessionId: SessionId, message: string): Promise<void> {
    const after = await this.writeSpawnFailed(sessionId, message)
    await after()
  }

  /** {@link applySpawnFailed}'s writes; the returned step is what follows their commit. */
  private async writeSpawnFailed(
    sessionId: SessionId,
    message: string,
  ): Promise<ReportAfterCommit> {
    // No bind will arrive for this attempt. Retire the legacy pre-bind
    // duplicate guard so a later explicitly authorized retry starts with
    // clean lifecycle accounting; fenced Grok exits remain distinguishable
    // by their observer generation across both attempts.
    this.unfencedExitsAwaitingBind.delete(sessionId)
    const s = this.sessions.get(sessionId)
    if (s) await this.write(s, (draft) => s.markSpawnError(message, draft))
    return async () => {
      this.broadcastSessions()
      // markSpawnError sets status 'exited' — notify lock auto-release etc.
      // like any other real death.
      if (s) await this.emitSessionExited(s.sessionId, -1, s.spawnedBy)
    }
  }

  /**
   * Nothing the daemon could attach to runs for this session: a `reattachFailed`, a held
   * session's failed recovery, or a running row the daemon's list does not hold (POD-7684). The
   * row ends with `reason` as its diagnosis; one already exited is left as it is.
   */
  async applyRecoveryFailed(sessionId: SessionId, reason: string): Promise<void> {
    const after = await this.writeRecoveryFailed(sessionId, reason)
    await after()
  }

  /** {@link applyRecoveryFailed}'s writes; the returned step is what follows their commit. */
  private async writeRecoveryFailed(
    sessionId: SessionId,
    reason: string,
  ): Promise<ReportAfterCommit> {
    const s = this.sessions.get(sessionId)
    let ended = false
    if (s && s.status !== 'exited') {
      this.autoContinue.onSessionGone(s.sessionId) // cancel any armed retry promptly, not at the next backoff tick
      // Admission can fail even when a durable process survived. Preserve
      // its diagnosis so the user can distinguish recovery from process loss.
      await this.write(s, (draft) => {
        s.onExit(-1, draft)
        draft.spawnFailure = reason.trim().slice(0, 2000) || 'unknown reattach failure'
      })
      ended = true
    }
    return async () => {
      // Real death — notify lock auto-release etc.. onExit keeps a
      // hibernated row 'hibernated'; only a genuine exit fires.
      if (s && ended && this.sessions.get(sessionId)?.status === 'exited') {
        await this.emitSessionExited(s.sessionId, -1, s.spawnedBy)
      }
      // A queued send may have committed just before the server died, losing
      // only its in-memory wake event. Once the durable host confirms this
      // process is gone, reconstruct that wake from the durable queue.
      await this.inbox.reconcileQueuedWake(sessionId)
      this.broadcastSessions()
    }
  }

  /**
   * A HELD SESSION ENDED (POD-7684; ADR 15 D5): the daemon's machine report of an exit, a failed
   * start or a failed recovery (POD-7725). Its writes run in the report batch's transaction and
   * the returned step after its commit; every arm is idempotent. The report carries the exit for
   * the runtime stream as well: a `process exited` event no longer ends the row. The mechanism has
   * checked that the session is this machine's.
   */
  async reportSessionEnded(
    machineId: MachineId,
    report: MachineReportBody<'sessionEnded'>,
  ): Promise<ReportAfterCommit | undefined> {
    const sessionId = report.sessionId as SessionId
    const s = this.sessions.get(sessionId)
    // Another machine's report says nothing about this row.
    if (!s || s.machineId !== machineId) return undefined
    switch (report.end.kind) {
      case 'exited':
        // The daemon's generation is the authority (D2): the lease copy follows it first, so
        // the exit of the process it names is not taken for a stale one.
        if (report.observerGeneration !== undefined) {
          await this.store.observationCheckpoints.raiseGenerations([
            { sessionId, observationGeneration: report.observerGeneration },
          ])
        }
        return await this.writeAgentExit({
          type: 'agentExit',
          sessionId,
          code: report.end.code,
          ...(report.observerGeneration !== undefined
            ? { observerGeneration: report.observerGeneration }
            : {}),
        })
      case 'start-failed':
        return await this.writeSpawnFailed(sessionId, report.end.message)
      case 'recovery-failed':
        return await this.writeRecoveryFailed(sessionId, report.end.reason)
      case 'parked':
        return await this.writeParked(sessionId, report.end)
      case 'retired':
        return await this.writeRetired(sessionId, report.end)
    }
  }

  /**
   * THE MACHINE PARKED A SESSION ITSELF (POD-7681; design 10). If the row is starting or live on
   * that machine it becomes `hibernated`, as the server's own park wrote it (a shell also gets the
   * shell park's stop stamp and unread re-arm); its parking facts go with its running status.
   * After the commit: the auto-continue hand-off, the broadcast, and the queued wake rebuilt from
   * the durable queue, since the process is gone.
   */
  private async writeParked(
    sessionId: SessionId,
    end: Extract<SessionEnd, { kind: 'parked' }>,
  ): Promise<ReportAfterCommit | undefined> {
    const s = this.sessions.get(sessionId)
    if (!s || (s.status !== 'live' && s.status !== 'starting')) return undefined
    if (s.agentKind === 'shell') await this.ports.rearmUnread?.(sessionId)
    await this.write(s, (draft) => {
      draft.status = 'hibernated'
      if (s.agentKind === 'shell') {
        draft.stoppedAt = new Date(this.now()).toISOString()
        draft.stopReason = 'parent'
      }
    })
    log.info('the machine parked a session', {
      sessionId,
      because: end.because,
      ...(end.detail ? { detail: end.detail } : {}),
    })
    return async () => {
      this.autoContinue.onSessionGone(sessionId)
      this.broadcastSessions()
      await this.inbox.reconcileQueuedWake(sessionId)
    }
  }

  /** THE MACHINE RETIRED A SHELL ITSELF (POD-7681; design 10): its row is removed. */
  private async writeRetired(
    sessionId: SessionId,
    end: Extract<SessionEnd, { kind: 'retired' }>,
  ): Promise<ReportAfterCommit | undefined> {
    const s = this.sessions.get(sessionId)
    if (!s || !this.ports.retiredByMachine) return undefined
    await this.ports.retiredByMachine(sessionId)
    log.info('the machine retired a session', {
      sessionId,
      because: end.because,
      ...(end.detail ? { detail: end.detail } : {}),
    })
    return undefined
  }

  /**
   * THE AGENT STATE A DAEMON REPORTS (POD-7682; ADR 15 D2, D6), a machine report (POD-7725). The
   * daemon owns each session's agent state and reports the whole value; the server stores it and
   * runs the reactions that concern people. Nothing here reduces, adds up or reorders: the daemon
   * sends its values in order, and a second delivery of one is an equal state.
   *
   * - A report for a session that is not `starting` or `live` is dropped (the mechanism refused
   *   one for a session that does not exist or is another machine's).
   * - A state equal to the stored one changes nothing.
   * - Otherwise the state, its working time total and the recency are written in the report
   *   batch's transaction; after its commit the reactions run once ({@link agentStateReactions}).
   */
  async reportAgentState(
    machineId: MachineId,
    report: MachineReportBody<'sessionAgentState'>,
  ): Promise<ReportAfterCommit | undefined> {
    const sessionId = report.sessionId as SessionId
    const session = this.sessions.get(sessionId)
    if (
      !session ||
      session.machineId !== machineId ||
      !['starting', 'live'].includes(session.status)
    ) {
      log.info('agent state report dropped', {
        sessionId,
        machineId,
        reason: !session
          ? 'unknown-session'
          : session.machineId !== machineId
            ? 'other-machine'
            : 'not-running',
        ...(session ? { status: session.status } : {}),
      })
      return undefined
    }
    const prev = session.agentState
    const next = report.state as AgentRuntimeState
    if (sameAgentState(prev, next)) return undefined
    // Bound to the offer and input evidence present at ingress: a later offer must not be
    // consumed by this earlier state when the writes below resume.
    const offer = session.offer
    const retireOffer =
      offer !== undefined &&
      prev?.phase !== 'working' &&
      next.phase === 'working' &&
      Date.parse(next.since) > Date.parse(offer.createdAt) &&
      session.terminal.lastUserInputAtMs > Date.parse(offer.createdAt)
    // The status is judged again on the draft, inside this session's write turn: a stop that took
    // the turn first has parked the session, and a state reported for its old process must not
    // land on the parked row or run its reactions (POD-4992).
    let stored = false
    await this.write(session, (draft) => {
      if (draft.status !== 'starting' && draft.status !== 'live') return
      session.storeAgentState(next, draft)
      stored = true
    })
    if (!stored) {
      log.info('agent state report dropped', {
        sessionId,
        machineId,
        reason: 'stopped-before-write',
      })
      return undefined
    }
    return async () => {
      this.broadcastSessions()
      // Replayed history is stored and causes nothing (the observation path's snapshot rule).
      if (report.replayed === true) return
      await this.agentStateReactions(
        session,
        prev,
        next,
        retireOffer ? offer?.createdAt : undefined,
      )
    }
  }

  /**
   * THE ONE RUN OF THE REACTIONS TO A NEW AGENT STATE (POD-7682), after its commit. The rules are
   * those of the runtime-event path before this change (`stateChanged` in session-wiring and the
   * gate's board "attention"); where the observation path differed, report.md names it.
   */
  private async agentStateReactions(
    session: Session,
    prev: AgentRuntimeState | undefined,
    next: AgentRuntimeState,
    offerToRetire: string | undefined,
  ): Promise<void> {
    const sessionId = session.sessionId
    await this.autoContinue.onStateChange(sessionId, next)
    // Issue activity (the assistant digest and the board's recency).
    this.bus.emit('issue.sessionDerived', { kind: 'activity', sessionId })
    // A turn end is when new commits can appear: refresh the owning issue's git state [POD-98].
    // A session whose runtime events the gate holds gets this from its closing turn event (the
    // gate's board projection); one without them, from its state edge, as before POD-7682.
    const runtimeTurns =
      session.hasBoundDriver || this.ports.runtimeEvents?.ready(sessionId) === true
    if (!runtimeTurns && prev?.phase === 'working' && next.phase !== 'working')
      this.ports.onSessionTurnEnd(sessionId)
    // The bus event and attention entered: the inbox drains on leaving needs_user, and the
    // attention service notifies on entering it.
    await this.inbox.stateChanged({ sessionId, prev, next })
    if (offerToRetire !== undefined && session.offer?.createdAt === offerToRetire) {
      await this.clearOffer(sessionId)
    }
    // Leaving attention clears the snoozes. An idle turn that ended on a question or an
    // approval still asks the user (POD-415), so needs_user -> idle/question keeps them.
    if (isAttentionPhase(prev) && !isAttentionPhase(next)) {
      await this.state.clearAllSnoozes(this.ports.writer, sessionId)
    }
    // The board's "attention" ends an "until next message" defer on the issue that owns the
    // session. The union of the two old rules (POD-7682): entering attention (the observation
    // path's), or a needs_user that newly asks for something else (the runtime event gate's).
    if (
      (!isAttentionPhase(prev) && isAttentionPhase(next)) ||
      (prev?.phase === 'needs_user' &&
        next.phase === 'needs_user' &&
        !isDeepStrictEqual(prev.need, next.need))
    )
      this.ports.onSessionAttention(sessionId)
  }

  /** The `sessionTitle` report (POD-7671): the projection applies it. */
  reportTitle(machineId: MachineId, report: MachineReportBody<'sessionTitle'>): Promise<undefined> {
    return this.daemonProjection.reportTitle(machineId, report)
  }

  /**
   * THE SERVER'S COPY OF THE OBSERVER CHECKPOINT (POD-7682). KEPT ONLY UNTIL POD-7681
   * (Daemon-decided hibernation) removes the server's terminal proof: hibernation and the reaper
   * read the terminal candidate recorded here, and nothing else reads this copy.
   *
   * The daemon runs the acceptance check and owns the checkpoint; this stores it on the lease row
   * as told, with no check of its own, when the report belongs to the lease's current observer
   * (provider, binding, generation). A report of another observer (an older generation) is
   * confirmed and dropped. In the same transaction the terminal candidate is recorded, cancelled
   * or renewed by the rules the observation handler applied before.
   *
   * When this copy cannot follow the daemon (the server's database was restored, a reattach
   * fenced a generation the daemon has not reported under yet) the lease's checkpoint is simply
   * older or absent, and `terminalCandidateFacts` finds no proof in it: the result is "nothing
   * to hibernate", never a proof the daemon's own checkpoint does not support.
   */
  async reportObservationCheckpoint(
    machineId: MachineId,
    msg: MachineReportBody<'sessionObservationCheckpoint'>,
  ): Promise<undefined> {
    const session = this.sessions.get(msg.sessionId as SessionId)
    if (
      !session ||
      session.machineId !== machineId ||
      !['starting', 'live'].includes(session.status)
    ) {
      log.info('observation checkpoint report dropped', {
        sessionId: msg.sessionId,
        machineId,
        reason: !session
          ? 'unknown-session'
          : session.machineId !== machineId
            ? 'other-machine'
            : 'not-running',
      })
      return undefined
    }
    const lease = await this.store.observationCheckpoints.get(msg.sessionId)
    const checkpoint = msg.checkpoint
    if (
      !lease ||
      lease.provider !== msg.provider ||
      lease.observationGeneration !== msg.observerGeneration ||
      lease.bindingVersion !== msg.bindingVersion ||
      checkpoint.podiumSessionId !== msg.sessionId ||
      (lease.providerSessionId !== null &&
        checkpoint.providerSessionId !== null &&
        lease.providerSessionId !== checkpoint.providerSessionId)
    ) {
      log.info('observation checkpoint report of another observer dropped', {
        sessionId: msg.sessionId,
        reportGeneration: msg.observerGeneration,
        reportBindingVersion: msg.bindingVersion,
        ...(lease
          ? {
              leaseGeneration: lease.observationGeneration,
              leaseBindingVersion: lease.bindingVersion,
            }
          : {}),
      })
      return undefined
    }
    if (msg.outcome === 'checkpoint_replayed') {
      // A replacement observer replayed the stored checkpoint exactly: the terminal fence
      // survived the reattach. Renew only the generation and repaint counters of an unconsumed
      // candidate; the repository refuses any changed work, input, binding or cursor fact.
      const stored = lease.checkpoint
      if (stored && JSON.stringify(stored) === JSON.stringify(checkpoint)) {
        const facts = await this.terminalCandidateFacts(session, lease, stored)
        if (facts) {
          await this.store.observationCheckpoints.renewTerminalCandidate(
            facts,
            new Date(this.now()).toISOString(),
          )
        }
      }
      return undefined
    }
    // THE CHECKPOINT LANDS ON THE DRAFT [POD-3330], and the candidate facts below are derived
    // from that same draft, as the hibernate path re-derives and compares them byte for byte.
    // The checkpoint's provider time advances the recency of a session no runtime driver
    // reports on, as the observation did before; the facts below read that recency.
    const draft = this.draft(session)
    session.applyObservationCheckpoint(checkpoint, !session.hasBoundDriver, draft)
    const acceptedLive =
      msg.outcome === 'live_transition_accepted' || msg.outcome === 'live_refresh_accepted'
    if (acceptedLive) session.terminal.recordObservationActivity()
    const acceptedLease: ObservationLeaseRecord = {
      ...lease,
      providerSessionId: lease.providerSessionId ?? checkpoint.providerSessionId,
      checkpoint,
      updatedAt: checkpoint.acceptedAt,
    }
    const candidateFacts = acceptedLive
      ? await this.terminalCandidateFacts(session, acceptedLease, checkpoint, draft)
      : null
    await this.persistDraft(session, draft, async () => {
      await this.store.observationCheckpoints.save(checkpoint)
      if (acceptedLive) {
        if (candidateFacts) {
          await this.store.observationCheckpoints.recordTerminalCandidate(
            candidateFacts,
            checkpoint.acceptedAt,
          )
        } else {
          await this.store.observationCheckpoints.cancelTerminalCandidate(session.sessionId)
        }
      }
    })
    return undefined
  }

  /**
   * THE AGENT REPLACED ITS PROVIDER SESSION (for example Codex `/new`), POD-7682. The daemon has
   * already moved its observer to the new provider session and reports it as an event. The
   * server keeps its own check that no other Podium session owns the new provider session; when
   * it passes, one transaction sets the resume reference, links the conversation and moves the
   * lease copy. When it refuses, nothing changes: the refusal is logged with both session ids
   * and the report is confirmed, since sending it again cannot change the answer.
   */
  async reportProviderRebound(
    machineId: MachineId,
    msg: MachineReportBody<'sessionProviderRebound'>,
  ): Promise<ReportAfterCommit | undefined> {
    const refuse = (reason: string, extra: Record<string, unknown> = {}): undefined => {
      log.warn('provider rebound refused', {
        sessionId: msg.sessionId,
        machineId,
        reason,
        nextProviderSessionId: msg.nextProviderSessionId,
        ...extra,
      })
      return undefined
    }
    const session = this.sessions.get(msg.sessionId as SessionId)
    if (!session || session.machineId !== machineId) return refuse('unknown-session')
    if (!['starting', 'live'].includes(session.status)) return refuse('not-running')
    const lease = await this.store.observationCheckpoints.get(msg.sessionId)
    const expectedProvider = harnessObservationProvider(session.agentKind)
    const sessionBindingCompatible =
      session.resume === undefined ||
      (session.resume.kind === msg.resumeKind &&
        (session.resume.value === msg.priorProviderSessionId ||
          session.resume.value === msg.nextProviderSessionId))
    // A pre-existing target binding is authority only when THIS session was explicitly launched
    // to resume/handoff that exact thread. Otherwise a fresh observer's exact-looking rebind can
    // cross-wire two Podium rows onto one provider transcript.
    const explicitlyExpectedTarget =
      session.resume?.kind === msg.resumeKind && session.resume.value === msg.nextProviderSessionId
    // Any other session bound to the target thread, parked ones included.
    const target = { kind: msg.resumeKind, value: msg.nextProviderSessionId }
    const others = this.ports.records
      ? await this.ports.records.withResume(target, 'observationRebind')
      : [...this.sessions.values()].filter(
          (s) => s.resume?.kind === target.kind && s.resume.value === target.value,
        )
    const owner = explicitlyExpectedTarget
      ? undefined
      : others.find((other) => other.sessionId !== session.sessionId)
    if (owner) return refuse('target-owned-by-another-session', { ownerSessionId: owner.sessionId })
    if (!lease || expectedProvider !== msg.provider || lease.provider !== msg.provider)
      return refuse('provider-mismatch')
    if (!sessionBindingCompatible) return refuse('resume-mismatch')

    let outcome:
      | Awaited<ReturnType<typeof this.store.observationCheckpoints.rebindExact>>
      | undefined
    try {
      // THE DRAFT IS CUT HERE AND MUTATED INSIDE THE TRANSACTION [POD-3330], because what this
      // write assigns is decided BY the transaction: the store's rebind either advances the
      // lease copy or rejects it, and only the advanced case owns a new conversation identity.
      const draft = this.draft(session)
      await this.persistDraft(session, draft, async () => {
        outcome = await this.store.observationCheckpoints.rebindExact({
          sessionId: session.sessionId,
          provider: msg.provider,
          providerSessionId: msg.priorProviderSessionId,
          bindingVersion: msg.bindingVersion - 1,
          observationGeneration: msg.observerGeneration - 1,
          nextProviderSessionId: msg.nextProviderSessionId,
        })
        if (outcome.kind === 'rejected') {
          throw new Error(`provider rebound rejected for ${session.sessionId}`)
        }
        session.setResume({ kind: msg.resumeKind, value: msg.nextProviderSessionId }, draft)
        if (outcome.disposition !== 'advanced') return
        draft.conversationPodiumId = msg.priorProviderSessionId
          ? await this.ports.memory.linkConversationSegment({
              machineId: session.machineId,
              newNativeId: msg.nextProviderSessionId,
              priorNativeId: msg.priorProviderSessionId,
              providerId: session.agentKind,
            })
          : await this.ports.memory.ensureConversationIdentity({
              machineId: session.machineId,
              nativeId: msg.nextProviderSessionId,
              providerId: session.agentKind,
            })
      })
    } catch (err) {
      if (outcome?.kind !== 'rejected') throw err
    }
    if (!outcome) throw new Error(`missing provider rebound result for ${session.sessionId}`)
    if (outcome.kind === 'rejected') {
      return refuse(outcome.rejectionReason, {
        leaseGeneration: outcome.lease.observationGeneration,
        leaseBindingVersion: outcome.lease.bindingVersion,
      })
    }
    if (outcome.disposition !== 'advanced') return undefined
    return async () => this.broadcastSessions()
  }

  handleOutput(principal: MachinePrincipal, batch: DaemonPtyOutputBatch): void {
    const session = this.sessions.get(batch.sessionId)
    if (!session || session.machineId !== principal.machine) return
    // A picture is never a data frame: it is not output activity (POD-4912).
    if (batch.type === 'ptyPicture') session.terminal.acceptPicture(batch)
    else session.terminal.acceptOutput(batch.bytes, batch.sourceFrames)
  }
  async handle(principal: MachinePrincipal, msg: SessionsDaemonFrame): Promise<void> {
    const machineId = principal.machine
    switch (msg.type) {
      case 'sessionOpenUrl': {
        const session = this.sessions.get(msg.sessionId)
        // Driver-bound sessions route browser opens through the runtime
        // open-url port, not this legacy frame. The daemon's shim still mints
        // the request (capture) and still owns the callback execution — only
        // the serverward offer moves. Ignoring the legacy here keeps the
        // gateway single-writer while plain shell/login sessions keep theirs.
        // Callback/dismiss/result frames below are the callback protocol
        // itself and are never suppressed.
        if (session?.hasBoundDriver) break
        // A daemon may only originate intents for sessions it owns. The bus is
        // the typed notification seam from capture to client routing.
        if (session?.machineId === machineId) this.bus.emit('session.openUrl', msg)
        break
      }
      case 'sessionOpenUrlResult': {
        this.browserOpen.onOpenUrlResult(machineId, msg)
        break
      }
      /**
       * The daemon has DECIDED which driver this session gets and has not yet
       * started it (POD-2290). Recorded and broadcast immediately, because the
       * whole value of the frame is arriving before `bind` does — a client
       * choosing a view during the launch window is the reason it exists.
       *
       * Deliberately does NOT mark the session live or touch `driverId`: a
       * decision is not a binding, and the row must not claim a handle exists.
       */
      case 'driverSelected': {
        const s = this.sessions.get(msg.sessionId)
        if (s) {
          // THE LAUNCH'S APPLIED TERMS (POD-6858 Task 11). The daemon repeats
          // its decision with `posture` once the launch's terms are applied;
          // the decision itself carries none, which drops the previous
          // launch's report. A repeat of the decision already recorded writes
          // only the report, and only when it changed.
          if (msg.posture !== undefined && s.selectedDriverId === msg.driverId) {
            const draft = this.draft(s)
            if (s.setLaunchPosture(msg.posture, draft)) {
              await this.persistDraft(s, draft)
              this.broadcastSessions()
            }
            break
          }
          // PERSISTED, not merely held (POD-2290 round 2). Holding it in memory
          // was the whole defect the reviewer drove: a server restart rehydrates
          // live rows unbound, and an in-memory-only selection is gone
          // by then, so a headless session came back looking like it had a
          // terminal. This write is what survives the restart.
          await this.write(s, (draft) => {
            draft.selectedDriverId = msg.driverId
            s.setLaunchPosture(msg.posture, draft)
          })
          this.broadcastSessions()
        }
        break
      }
      case 'geometryApplied': {
        // THE DAEMON REPORTED THE KERNEL'S SIZE (rule 3, POD-4771). A change
        // is written and broadcast by the terminal, and the ROW follows through
        // the volatile seam, because `SessionMeta.geometry` is what the next
        // mount constructs at. That seam is coalesced and captured in the
        // flush, never written inline: the DB copy stays lazy.
        //
        // A BIRTH (a Terminal's first size: a client TUI opening, a pty spawned
        // or re-adopted) acts as a bind — it resets what the server last asked
        // for and reconciles, re-driving an ask the daemon dropped while there
        // was no terminal. An ordinary report never reconciles.
        const session = this.sessions.get(msg.sessionId)
        if (!session) break
        // A birth states pictures like a bind does (H3), and as synchronously:
        // the picture the daemon asks for right after it may be next (H1).
        if (msg.birth === true) session.terminal.setPictures(msg.pictures === true)
        const current = session.terminal.geometry
        const changed = current.cols !== msg.geometry.cols || current.rows !== msg.geometry.rows
        const apply = (s: Session): void => {
          if (msg.birth === true) s.terminal.bind(msg.geometry)
          else s.terminal.applyDaemonGeometry(msg.geometry)
        }
        if (changed) this.ports.mutateSessionView(msg.sessionId, apply)
        else if (msg.birth === true) apply(session)
        break
      }
      case 'bind': {
        await this.applyBind(machineId, msg)
        break
      }
      case 'agentFrame':
        this.handleOutput(principal, {
          sessionId: msg.sessionId,
          sourceFrames: 1,
          bytes: Buffer.from(msg.data, 'base64'),
        })
        break
      case 'agentFrameBatch': {
        if (msg.frames.length === 0) break
        const bytes =
          msg.frames.length === 1
            ? Buffer.from(msg.frames[0]!, 'base64')
            : Buffer.concat(msg.frames.map((data) => Buffer.from(data, 'base64')))
        this.handleOutput(principal, {
          sessionId: msg.sessionId,
          sourceFrames: msg.frames.length,
          bytes,
        })
        break
      }
      case 'agentExit': {
        await this.handleAgentExit(msg)
        break
      }
      case 'spawnError': {
        await this.applySpawnFailed(msg.sessionId, msg.message)
        break
      }
      case 'sessionKillResult': {
        // The receipt for a kill this server asked for [POD-1953]. A confirmed
        // reap needs nothing — the park already flipped the row. An UNCONFIRMED
        // one means the row is now lying about a process that is still serving,
        // so the durable host wins and the row goes back to live, awaiting a rebind.
        const s = this.sessions.get(msg.sessionId)
        if (!s || s.machineId !== machineId) break
        if (msg.killed) break
        await this.ports.reviveParkedButAlive(s, machineId, msg.reason ?? 'kill unconfirmed')
        break
      }
      case 'machineSessionsHeld': {
        await this.ports.onSessionsHeld(principal, msg)
        break
      }
      case 'reattachFailed': {
        await this.applyRecoveryFailed(msg.sessionId, msg.reason)
        break
      }
      case 'agentObserverLiveConfirmation': {
        const session = this.sessions.get(msg.sessionId)
        if (!session || session.machineId !== machineId) break
        if (!['starting', 'live'].includes(session.status)) break
        const lease = await this.store.observationCheckpoints.get(msg.sessionId)
        const checkpoint = lease?.checkpoint
        if (
          !lease ||
          !checkpoint?.terminalFence ||
          checkpoint.terminalFence.closing ||
          msg.provider !== lease.provider ||
          msg.providerSessionId !== lease.providerSessionId ||
          msg.bindingVersion !== lease.bindingVersion ||
          msg.observerGeneration !== lease.observationGeneration ||
          JSON.stringify(msg.providerCursor) !== JSON.stringify(checkpoint.providerCursor)
        )
          break
        const facts = await this.terminalCandidateFacts(session, lease, checkpoint)
        if (!facts) break
        await this.store.observationCheckpoints.confirmTerminalCandidate(
          facts,
          msg.livePollSequence,
          msg.confirmedAt,
        )
        break
      }
      case 'runtimeInteractionAsked': {
        /**
         * A PROTOCOL DRIVER'S ASK, ON ITS WAY TO THE DURABLE AGGREGATE
         * (POD-2023).
         *
         * The same ownership check every session-owned frame gets, and then the
         * W2 ingress — `ask()` with the driver's own id, `source: 'protocol'`
         * and `answerable: 'structured'`. Nothing is synthesized here: the
         * driver observed a real `permission.asked`/`question.asked` with a real
         * request id, which is precisely why this path does not go anywhere near
         * the screen classifier's at-least-once machinery.
         */
        const owner = this.sessions.get(msg.sessionId)
        if (owner?.machineId === machineId) this.ports.runtimeInteractions?.ask(msg)
        break
      }
      case 'runtimeQueueDrainAbandoned': {
        const owner = this.sessions.get(msg.sessionId)
        if (owner?.machineId === machineId && this.ports.queueDrainAbandoned) {
          // `record` is the durable boundary: it returns only after
          // the guarded queued→dead_letter update and its transition/notice work.
          // If it throws, no ack is sent and the daemon retains/replays the report.
          //
          // DURABLE ROWS ARE ACKED AND IGNORED HERE, BY DESIGN (99ef2c33b,
          // POD-3742). The daemon's `turnId` for a durable row is the queue row
          // id, which is its message's id (POD-4763); `record` skips any id
          // still in the session's durable queue, so a teardown report naming a
          // durable row moves nothing and still gets its ack. Teardown discards delivery state,
          // not durable work — the row stays visibly queued and the next owner
          // receives it again as a recovery, which the daemon fails visibly
          // rather than retyping. Only DIRECT turns (message-id-keyed driver
          // FIFO entries) end in `dead_letter` through this frame.
          const completion: Promise<void> = this.ports.queueDrainAbandoned.record(msg)
          await completion
          if (msg.reportId) {
            this.ports.toMachine(machineId, {
              type: 'runtimeQueueDrainAbandonedAck',
              reportId: msg.reportId,
            })
          }
        }
        break
      }
      case 'runtimeFineEvent':
      case 'runtimeEvent': {
        // THE DURABLE COARSE RUNTIME STREAM (POD-2411).
        //
        // Ownership is checked before the one application gate advances its
        // restart cursor, appends the event and projects board/recency. State,
        // notification and chat compatibility frames remain separate consumers
        // until their own vertical slices move; they no longer own board effects
        // for a session that declared the runtime contract.
        // Fine fragments are only useful for a resident runtime. Coarse
        // events can carry durable evidence for a parked session.
        const owner =
          this.sessions.get(msg.sessionId) ??
          (msg.type === 'runtimeEvent' ? await this.ports.readSession?.(msg.sessionId) : undefined)
        const runtimeEvents = this.ports.runtimeEvents
        if (msg.type === 'runtimeFineEvent') {
          if (owner?.machineId === machineId && runtimeEvents) {
            const completion: Promise<import('./runtime-event-gate').RuntimeEventGateResult> =
              runtimeEvents.record(machineId, msg)
            await completion
          }
          break
        }
        let result: import('./runtime-event-gate').RuntimeEventGateResult | undefined
        const identityLease =
          msg.event.t === 'binding' ||
          (msg.event.t === 'metadata' && msg.event.change.kind === 'context-observation')
            ? await this.store.observationCheckpoints.get(msg.sessionId)
            : null
        if (
          msg.event.t === 'metadata' &&
          msg.event.change.kind === 'context-observation' &&
          msg.event.change.source &&
          msg.event.change.source.observerGeneration !== msg.event.observerGeneration
        ) {
          result = { kind: 'rejected', reason: 'stale-observer-generation' }
        } else if (
          msg.event.t === 'binding' &&
          identityLease &&
          (identityLease.observationGeneration !== msg.event.observerGeneration ||
            identityLease.bindingVersion !== msg.event.bindingVersion)
        ) {
          result = { kind: 'rejected', reason: 'stale-observer-generation' }
        } else if (owner?.machineId === machineId) {
          if (msg.event.t === 'metadata' && msg.event.change.kind === 'context-observation') {
            const value = msg.event.change.context
            const identity =
              value.status === 'available' || value.status === 'stale'
                ? value.sample
                : value.status === 'pending' || value.status === 'unavailable'
                  ? value.revision
                  : undefined
            let admitted: boolean
            const liveSession = this.sessions.get(msg.sessionId)
            if (identityLease) {
              admitted =
                identityLease.observationGeneration === msg.event.observerGeneration &&
                (!identity || identity.bindingVersion === identityLease.bindingVersion)
            } else if (
              !liveSession ||
              !liveSession.hasBoundDriver ||
              harnessObservationProvider(liveSession.agentKind)
            ) {
              admitted = false
            } else {
              // Keep the original frame in the daemon's existing retry outbox
              // until the bounded snapshot request establishes its scope.
              if (identity && liveSession.contextBootstrapPending()) break
              // This scope is established by verified cached driver snapshots,
              // and retired by admitted lifecycle changes, never by telemetry.
              admitted = Boolean(
                identity &&
                  liveSession.contextAdmissionMatches(
                    identity.bindingVersion,
                    msg.event.observerGeneration,
                  ),
              )
            }
            if (!admitted) {
              result = { kind: 'rejected', reason: 'stale-observer-generation' }
            } else if (owner.status === 'live' || owner.status === 'starting') {
              // Context is live telemetry. Admit through the existing lease, then
              // fold directly; never append it to event rows or checkpoints.
              await this.daemonProjection.runtimeEvent(msg.sessionId, msg.event)
              result = { kind: 'duplicate' }
            } else result = { kind: 'rejected', reason: 'session-not-running' }
          } else if (runtimeEvents) {
            const completion: Promise<import('./runtime-event-gate').RuntimeEventGateResult> =
              runtimeEvents.record(machineId, msg)
            result = await completion
          }
        } else {
          result = { kind: 'rejected', reason: 'unknown-session' }
        }
        if (!result) break
        if (!msg.deliveryId) break
        if (result.kind === 'rejected') {
          this.ports.toMachine(machineId, {
            type: 'runtimeEventAck',
            deliveryId: msg.deliveryId,
            outcome: 'rejected',
            rejectionReason: result.reason,
          })
        } else {
          // A process exit on the runtime stream ends nothing here (POD-7684): the daemon holds
          // the session and reports its end durably as `sessionEnded`, which runs the same exit.
          this.ports.toMachine(machineId, {
            type: 'runtimeEventAck',
            deliveryId: msg.deliveryId,
            outcome: 'committed',
          })
        }
        break
      }
      default:
        await this.daemonProjection.handle(machineId, msg)
        break
    }
  }
}
