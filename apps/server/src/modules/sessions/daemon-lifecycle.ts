import { isDeepStrictEqual } from 'node:util'
import { createLogger } from '@podium/logger'
import {
  type AgentRuntimeState,
  type AgentState,
  agentStateOfSaved,
  idleVerdictNeedsHuman,
  type MachineId,
  type SessionAgentStateSaved,
  type SessionId,
  savedOfAgentState,
} from '@podium/model'
import type { DaemonPtyOutputBatch, LiveServerMessage, MachinePrincipal } from '@podium/protocol'
import type { ControlMessage, MachineReportBody, SessionEnd } from '@podium/protocol/daemon'
import type { AutoContinueController } from '../../auto-continue'
import type { BrowserOpenGateway } from '../../gateway/browser-open'
import type { SessionsDaemonFrame } from '../../gateway/daemon-frame-routing'
import { harnessObservationProvider } from '../../harness-manifest'
import type { DaemonObservationStore } from '../../hot-path-ports'
import type { EventBus } from '../bus'
import type { SavedReadings } from '../live-readings'
import type { MemoryService } from '../memory/service'
import type { AgentNews } from '../notify/agent-news'
import type { SessionDaemonProjection } from './daemon-projection'
import type { SessionInbox } from './inbox'
import type { SessionRecordReads } from './records'
import type { SessionAdditionalWrite } from './repository'
import type { Session, SessionDurableState } from './session'
import { activityAfter, activityMs, later, personInputMs } from './session-activity'
import type { SessionWriter } from './session-lifecycle-types'
import { markConversationBound } from './session-record'
import type { SessionStateService } from './session-state/service'
import type { SessionUserState } from './session-user-state'
import type { TranscriptFollows } from './transcript-follows'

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
  /** A person's snoozes, by row (POD-8157): an ended attention clears every person's. */
  userState: Pick<SessionUserState, 'clearAllSnoozes'>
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
    additionalWrite?: SessionAdditionalWrite,
  ): Promise<void>
  broadcastSessions(): void
  /** The volatile Session-view seam: mutate live, capture once in the
   *  coalesced flush (no synchronous row write). */
  mutateSessionView(sessionId: SessionId, mutate: (session: Session) => void): boolean
  onSessionActivity(sessionId: SessionId): void | Promise<void>
  onSessionAttention(sessionId: SessionId): void
  /** The turn ended: the owning issue's git state may have changed [POD-98]. */
  onSessionTurnEnd(sessionId: SessionId): void
  /** Clear a message-triggered turn's hop in the state report's transaction. */
  messageTurnEnded(sessionId: SessionId): Promise<void>
  /**
   * A real process death (`session.exited`). `turnHadEnded` is the daemon's end report's flag
   * (POD-7757): the agent's turn had ended and nothing was typed after it.
   */
  emitSessionExited(
    sessionId: SessionId,
    code: number,
    spawnedBy?: string,
    turnHadEnded?: boolean,
  ): Promise<void>
  toMachine(machineId: MachineId, message: ControlMessage): void
  /** The follow list (POD-9057): a bound session's followers ask for fine detail again. */
  transcriptFollows?: Pick<TranscriptFollows, 'rebound'>
  now(): number
  broadcastToClients(message: LiveServerMessage): void
  clearOffer(sessionId: SessionId): Promise<void>
  /** The saved reading `session.activity` (POD-8050): its write, read and push to watchers. */
  savedReadings: Pick<SavedReadings, 'saveReading' | 'readSavedReading' | 'changed'>
  /** A live agent state was saved: what is news about it, and the jobs that tell people, in the
   *  report's transaction (`notify/tell-agent-state.ts`). */
  tellAgentState(
    session: Session,
    prev: AgentState | undefined,
    next: AgentState,
  ): Promise<AgentNews | undefined>
  /**
   * Input at `at` followed the session's offer: hide it on its row (`offers.input_seen_at`). A
   * write of the session record: run it as a session write's additional write, in its
   * change-log commit. True when this hid it.
   */
  markOfferInputSeen(sessionId: SessionId, at: string): Promise<boolean>
  /** A stopped session's report moves its final values (POD-9451): run it inside a commit. */
  moveFinalValues(
    sessionId: SessionId,
    reported: { readonly activityAt: string | null; readonly state?: SessionAgentStateSaved },
  ): Promise<void>
  /**
   * The machine retired a session itself (POD-7681): remove its row the way a kill does, sending
   * nothing to the machine (`SessionKill.retiredByMachine`).
   */
  retiredByMachine?(sessionId: SessionId): Promise<void>
  /** A `session.run` of the session is open and its machine has not reported it started. */
  runNotStarted?(sessionId: SessionId): Promise<boolean>
  /** As {@link runNotStarted}, of a run after the session's first: a process ran before it. */
  laterRunNotStarted?(sessionId: SessionId): Promise<boolean>
  /** A sandbox can lose its PTY before reporting that it parked. */
  recoverUnstartedSandbox?(session: Session): Promise<boolean>
  /** An end the machine reported is applied: a list of held sessions it sent before is older. */
  endReported?(machineId: MachineId, sessionId: SessionId): void
  /**
   * A session's end was applied (POD-7674): after the commit, a closed issue whose worktree holds
   * `cwd` gets its free command when nothing uses the worktree any more.
   */
  sessionGone?(session: { readonly machineId: MachineId; readonly cwd: string }): Promise<void>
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
  // POD-7368: current daemon exit senders can still omit observerGeneration.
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
    additionalWrite?: SessionAdditionalWrite,
  ): Promise<void> => await this.ports.persistDraft(session, draft, additionalWrite)
  private readonly broadcastSessions = (): void => this.ports.broadcastSessions()
  private readonly emitSessionExited = (
    sessionId: SessionId,
    code: number,
    spawnedBy?: string,
    turnHadEnded?: boolean,
  ): Promise<void> => this.ports.emitSessionExited(sessionId, code, spawnedBy, turnHadEnded)
  private readonly toMachine = (machineId: MachineId, message: ControlMessage): void =>
    this.ports.toMachine(machineId, message)
  private readonly now = (): number => this.ports.now()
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

  /**
   * {@link handleAgentExit}'s writes; the returned step is what follows their commit.
   * `turnHadEnded`: the end report's flag (POD-7757); a bare `agentExit` frame has none.
   */
  private async writeAgentExit(
    msg: Extract<SessionsDaemonFrame, { type: 'agentExit' }>,
    turnHadEnded?: boolean,
  ): Promise<ReportAfterCommit | undefined> {
    const before = this.sessions.get(msg.sessionId)
    // A LEASE FENCES ONLY WHERE THE SERVER MINTS ONE (POD-9287): for a harness whose turns it
    // orders (`SessionObserverIdentity.fence`). A shell, or an agent without an observation
    // provider, never has a lease, yet a restarted daemon runs it under a generation too and
    // names it here. Only this side knows that the number answers to nothing, so it is dropped.
    const fenced = !before || harnessObservationProvider(before.agentKind) !== undefined
    const lease = fenced ? await this.store.observationCheckpoints.get(msg.sessionId) : null
    // A replacement reuses the Podium session id but owns a newer runtime
    // generation. Reject any exit not authored by the currently fenced
    // process, including one repeated after the replacement has bound live.
    // A stated generation with no lease fails closed: the runtime cannot
    // legitimately spawn until terminal proof has minted that lease.
    const generation = fenced ? msg.observerGeneration : undefined
    if (generation !== undefined && generation !== lease?.observationGeneration) return undefined
    // Without a fence: preserve the pre-bind duplicate guard; an already-exited row is inert
    // either way.
    if (
      (generation === undefined && this.unfencedExitsAwaitingBind.has(msg.sessionId)) ||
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
    if (s) {
      this.ports.endReported?.(s.machineId, s.sessionId)
      await this.write(s, (draft) => s.onExit(msg.code, draft))
    }
    return async () => await this.afterAgentExit(msg, s, generation !== undefined, turnHadEnded)
  }

  private async afterAgentExit(
    msg: Extract<SessionsDaemonFrame, { type: 'agentExit' }>,
    s: Session | undefined,
    fenced: boolean,
    turnHadEnded: boolean | undefined,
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
      if (!fenced) this.unfencedExitsAwaitingBind.add(msg.sessionId)
      await this.emitSessionExited(msg.sessionId, msg.code, s.spawnedBy, turnHadEnded)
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
   * `ended`: the session's end was reported after the list was sent. It is read in the row's write,
   * which the end's own write cannot cross, so an entry never makes an ended row live (POD-9287).
   */
  async applyBind(
    machineId: MachineId,
    msg: Extract<SessionsDaemonFrame, { type: 'bind' }>,
    opts: { fromList?: boolean; ended?: () => boolean } = {},
  ): Promise<void> {
    // FIRST, BEFORE ANY AWAIT (H1, POD-4912): whether this session's output
    // carries pictures. The host's reset picture follows the bind on the
    // same ordered link and is routed synchronously; the bind's durable
    // write below may queue behind a hundred others after a restart. Never
    // in `Terminal.bind()`, which a birth report also calls.
    // Before it, the daemon that runs the session now is told whether a device
    // watches it (POD-7760): setting pictures owes the attached viewers, and
    // the ask for their picture must find the session watched.
    if (this.sessions.has(msg.sessionId)) this.state.restatePriority(msg.sessionId)
    this.sessions.get(msg.sessionId)?.terminal.setPictures(msg.pictures === true)
    this.unfencedExitsAwaitingBind.delete(msg.sessionId)
    // THE DAEMON'S OBSERVER GENERATION (POD-7684): a daemon that picked the session up by itself
    // took a generation the server's lease copy has not seen; the copy follows.
    if (msg.observerGeneration !== undefined) {
      await this.store.observationCheckpoints.raiseGenerations([
        { sessionId: msg.sessionId, observationGeneration: msg.observerGeneration },
      ])
    }
    // A BIND IS ALSO A REATTACH (POD-2745). Whatever level the previous daemon was told died
    // with it (its watch registry is per-process), so a followed session asks for fine detail
    // again, from the follow list (POD-9057), resident or not. Says nothing when nobody follows.
    this.ports.transcriptFollows?.rebound(msg.sessionId, machineId)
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
        // the terminal takes the size, as `markLive` would. A size that moved reaches the row
        // through the volatile capture, as a size report's does (POD-7678).
        const g = msg.geometry
        const sizeMoved =
          g !== undefined &&
          (s.terminal.geometry.cols !== g.cols || s.terminal.geometry.rows !== g.rows)
        if (sizeMoved) this.ports.mutateSessionView(s.sessionId, (live) => live.terminal.bind(g))
        else s.terminal.bind(msg.geometry)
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
          if (opts.ended?.()) return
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
      if (opts.ended?.()) return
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

  /**
   * A start failed: nothing runs. From `spawnError`, a held session's end (POD-7684), or a first
   * start's run command that ended before the daemon held the session (POD-7758).
   */
  async applySpawnFailed(sessionId: SessionId, message: string): Promise<void> {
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
    // THE END OF THE PROCESS BEFORE A NEW START (POD-9287). The row is `starting` from the
    // hand-over of its run, and a machine reports in order: an end that arrives before the run's
    // own "started" was stored before it, so it is about the process that run replaces. A failed
    // start is the end of a start, never of a process before it.
    if (
      s.status === 'starting' &&
      report.end.kind !== 'start-failed' &&
      (await this.ports.runNotStarted?.(sessionId))
    ) {
      log.info('the end of an earlier process of a session that starts again is not applied', {
        sessionId,
        machineId,
        end: report.end.kind,
      })
      return undefined
    }
    // An exit says so once its fence let it through (`writeAgentExit`).
    if (report.end.kind !== 'exited') this.ports.endReported?.(machineId, sessionId)
    const after = await this.writeSessionEnd(sessionId, report)
    // A session in a closed issue's worktree ended (POD-7674): after the commit, the worktree's
    // free command is stored when nothing uses it any more. Every end kind counts.
    await this.ports.sessionGone?.({ machineId, cwd: s.cwd })
    return after
  }

  /** The row's half of {@link reportSessionEnded}, by end kind. */
  private async writeSessionEnd(
    sessionId: SessionId,
    report: MachineReportBody<'sessionEnded'>,
  ): Promise<ReportAfterCommit | undefined> {
    switch (report.end.kind) {
      case 'exited':
        // The daemon's generation is the authority (D2): the lease copy follows it first, so
        // the exit of the process it names is not taken for a stale one.
        if (report.observerGeneration !== undefined) {
          await this.store.observationCheckpoints.raiseGenerations([
            { sessionId, observationGeneration: report.observerGeneration },
          ])
        }
        return await this.writeAgentExit(
          {
            type: 'agentExit',
            sessionId,
            code: report.end.code,
            ...(report.observerGeneration !== undefined
              ? { observerGeneration: report.observerGeneration }
              : {}),
          },
          report.end.turnHadEnded,
        )
      case 'start-failed':
        return await this.writeSpawnFailed(sessionId, report.end.message)
      case 'recovery-failed': {
        const session = this.sessions.get(sessionId)
        if (
          report.end.reason === 'session not found' &&
          session?.neverBound &&
          (await this.ports.recoverUnstartedSandbox?.(session))
        )
          return undefined
        return await this.writeRecoveryFailed(sessionId, report.end.reason)
      }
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
   * runs the reactions that concern people. Nothing here reduces, adds up or reorders.
   *
   * - A report for a session that does not exist or is another machine's was refused by the
   *   mechanism. One of the process before a start is dropped: it was numbered before the run's
   *   own "started" (as `reportSessionEnded`).
   * - A SESSION THAT STOPPED (POD-9451): the state it ended in can arrive after the stop. It is saved
   *   and moves the record's final values; it is not news, so nothing reacts to it.
   * - The value is saved as the saved reading `session.agentState` (POD-9448): one row, no
   *   change-log entry. One that is not later than the saved one of this machine ends here.
   * - `runtime`, the state in its old form, is still written to the session row for the readers of
   *   the record's `agentState`, with its working time total and the recency, together with the
   *   phase observations. Equal to the stored one it changes nothing, and only the reactions that
   *   still read it wait for a change of it ({@link agentStateReactions}).
   * - Every other reaction runs on the new state, once per saved report (POD-9454): a command that
   *   ends without a turn moves nothing in the old form. A replayed report, or one of the same
   *   state again, starts none.
   */
  async reportAgentState(
    machineId: MachineId,
    report: MachineReportBody<'sessionAgentState'>,
    rowStatus?: Session['status'],
  ): Promise<ReportAfterCommit | undefined> {
    const sessionId = report.sessionId as SessionId
    const session = this.sessions.get(sessionId)
    if (session && session.machineId !== machineId) {
      log.info('agent state report dropped', { sessionId, machineId, reason: 'other-machine' })
      return undefined
    }
    const announce = () => this.ports.savedReadings.changed('session.agentState', sessionId)
    const value = savedOfAgentState(report.state, report.observedAt)
    const save = () =>
      this.ports.savedReadings.saveReading(
        'session.agentState',
        sessionId,
        value,
        report.observedAt,
        machineId,
      )
    // Stopped as `reportActivity` judges it: by the row or by this copy, whichever knows first.
    const stopped = [session?.status, rowStatus].some(
      (status) => status === 'hibernated' || status === 'exited',
    )
    if (stopped) {
      if (!(await save())) return undefined
      await this.ports.writer.commit({
        write: () => this.ports.moveFinalValues(sessionId, { activityAt: null, state: value }),
      })
      return announce
    }
    if (!session) {
      log.info('agent state report dropped', { sessionId, machineId, reason: 'unknown-session' })
      return undefined
    }
    if (session.status === 'starting' && (await this.ports.laterRunNotStarted?.(sessionId))) {
      log.info('agent state report dropped', { sessionId, machineId, reason: 'before-the-start' })
      return undefined
    }
    const live = report.replayed !== true
    const before = live
      ? (await this.ports.savedReadings.readSavedReading('session.agentState', sessionId))?.value
      : undefined
    if (!(await save())) return undefined
    // A failed enclosing report batch can leave a provisional install on the live object.
    // Freshen it before equality and transition tests, or the retry looks already saved.
    const prev = this.ports.draft(session).agentState
    const next = report.runtime
    if (next === undefined || sameAgentState(prev, next)) {
      if (!live) return announce
      const react = await this.agentStateSaved(session, before, value)
      return async () => {
        await announce()
        await react()
      }
    }
    // Bound to the offer and input evidence present at ingress: a later offer must not be
    // consumed by this earlier state when the writes below resume.
    const offer = session.offer
    const turnsWorking =
      offer !== undefined &&
      prev?.phase !== 'working' &&
      next.phase === 'working' &&
      Date.parse(next.since) > Date.parse(offer.createdAt)
    // R1: the saved activity's last input of a person, typed or submitted, read in the report's
    // transaction (POD-8050, POD-8054).
    const retireOffer =
      turnsWorking &&
      offer !== undefined &&
      personInputMs(
        (await this.ports.savedReadings.readSavedReading('session.activity', sessionId))?.value,
      ) > Date.parse(offer.createdAt)
    // The status is judged again on the draft, inside this session's write turn: a stop that took
    // the turn first has parked the session, and a state reported for its old process must not
    // land on the parked row or run its reactions (POD-4992).
    let stored = false
    await this.write(
      session,
      (draft) => {
        if (draft.status !== 'starting' && draft.status !== 'live') return
        session.storeAgentState(next, draft, report.replayed === true)
        stored = true
      },
      async () => {
        if (stored && live && next.phase === 'idle' && prev?.phase !== 'idle')
          await this.ports.messageTurnEnded(sessionId)
      },
    )
    if (!stored) {
      log.info('agent state report dropped', {
        sessionId,
        machineId,
        reason: 'stopped-before-write',
      })
      return announce
    }
    // Only database observers run here, serially awaited. The regular bus event stays in
    // agentStateReactions after commit: notifications and machine work never hold this write.
    let react: ReportAfterCommit | undefined
    if (live) {
      react = await this.agentStateSaved(session, before, value)
      await this.bus.emitDurable('session.stateRecorded', {
        sessionId,
        ownerUserId: session.ownerUserId,
        status: session.status,
        agentKind: session.agentKind,
        cwd: session.cwd,
        prev,
        next,
      })
    }
    return async () => {
      await announce()
      this.broadcastSessions()
      // Replayed history is stored and causes nothing (the observation path's snapshot rule).
      if (react === undefined) return
      await react()
      await this.agentStateReactions(
        session,
        prev,
        next,
        retireOffer ? offer?.createdAt : undefined,
      )
    }
  }

  /**
   * THE REACTIONS TO A LIVE AGENT STATE THAT WAS SAVED (POD-9454), read from the saved form, so
   * `since` compares equal to what a later read of the row says. Rows here, in the report's
   * transaction; the returned step is what follows the commit. A state equal to the one before
   * starts nothing: a machine that heard no confirmation sends its last one again.
   */
  private async agentStateSaved(
    session: Session,
    before: SessionAgentStateSaved | undefined,
    value: SessionAgentStateSaved,
  ): Promise<ReportAfterCommit> {
    if (isDeepStrictEqual(before, value)) return async () => {}
    const { sessionId, ownerUserId, status, agentKind, cwd } = session
    const prev = before && agentStateOfSaved(before)
    const next = agentStateOfSaved(value)
    const news = await this.ports.tellAgentState(session, prev, next)
    const change = { sessionId, ownerUserId, prev, next, news }
    await this.bus.emitDurable('session.agentStateSaved', { ...change, status, agentKind, cwd })
    return async () => {
      await this.autoContinue.onStateChange(sessionId, next)
      this.bus.emit('session.agentStateChanged', change)
    }
  }

  /**
   * THE ONE RUN OF THE REACTIONS TO THE OLD FORM OF A STATE (POD-7682), after its commit. The rules are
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
      await this.ports.userState.clearAllSnoozes(this.ports.writer, sessionId)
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

  /**
   * THE DAEMON'S ACTIVITY REPORT (POD-7679, POD-8050, POD-8054; ADR 15 D2, D4, D6), a machine
   * report value set at once when the session turns active or quiet, busy or not busy, or an input
   * is submitted, and at most once a minute while only its times move; the source of the saved
   * reading `session.activity`. The server counts no input or output and runs no timer about a
   * shell: it saves the last report and nothing else. The long form of `defineSavedReadingKind`,
   * for the merge, the busy edge, the submit and the offer:
   *
   * - A report for a session that is not this machine's is dropped (the mechanism refused it
   *   already, and a tombstoned one with it).
   * - The value saved: the flags as reported, each time the later of the saved and the reported
   *   one (`activityAfter`), with the report's `observedAt`. A value of the same machine that is
   *   not newer saves nothing (`saveReading`); nothing else below happens then.
   * - A SESSION THAT STOPPED (`hibernated` or `exited`, POD-8055): its final value, which can
   *   arrive after the stop, is saved with `busy` and `active` false, and the last-active time
   *   moves forward to the report's `activityAt` (or a newer submit). The offer is left alone.
   *   The stop rule (`lastActiveAtStop`) does the same when the value arrives first: either way
   *   the record of a stopped session ends with its true final activity time. The final values
   *   (POD-9451) move with it, in the same write.
   * - When `busy` changed, the last-active time moves forward to the latest of the report's times,
   *   never backwards (a shell's busy edges were its only recency before; `onActivity`).
   * - THE RECORD WRITER FOR INPUT (POD-8054): when the report's `submittedAt` is newer than the
   *   saved one (a person's message, a delivered message, a queued message that starts, a command
   *   line), the last-active time moves forward to it: one record change per submitted input. A
   *   shell's command line is also its busy edge; both ride in the one write.
   * - R2: the offer is retired when it is older than the report's last input of a person (typed or
   *   submitted) and the stored agent state is `working` since after the offer was made: the rule
   *   of the agent state report, run again here because an activity value that waited on the
   *   machine can be numbered after the agent state it belongs to.
   * - The offer is hidden (`offers.input_seen_at`) when the later of the last input and the last
   *   submit moved past it: the one part of the activity a record depends on (sync membership of
   *   the asking collection).
   *
   * After the commit: the value goes to the watchers of `session.activity`, and the sessions
   * broadcast when `busy` changed.
   */
  async reportActivity(
    machineId: MachineId,
    report: MachineReportBody<'sessionActivity'>,
    rowStatus?: Session['status'],
  ): Promise<ReportAfterCommit | undefined> {
    const sessionId = report.sessionId as SessionId
    const session = this.sessions.get(sessionId)
    if (!session || session.machineId !== machineId) return undefined
    // Stopped when the row says so (a person's stop writes rows only, and this process's copy
    // follows it a moment later) or this copy does (a stop earlier in the same batch).
    const isRunning = (status: Session['status'] | undefined) =>
      status === 'starting' || status === 'live'
    const running = isRunning(session.status) && (rowStatus === undefined || isRunning(rowStatus))
    const saved = (await this.ports.savedReadings.readSavedReading('session.activity', sessionId))
      ?.value
    const merged = activityAfter(saved, report)
    // A session that does not run is neither busy nor active.
    const next = running ? merged : { ...merged, busy: false, active: false }
    const changed = await this.ports.savedReadings.saveReading(
      'session.activity',
      sessionId,
      next,
      report.observedAt,
      machineId,
    )
    if (!changed) return undefined
    const busyChanged = next.busy !== (saved?.busy ?? false)
    const offer = running ? session.offer : undefined
    const offerAt = offer ? Date.parse(offer.createdAt) : Number.NaN
    const state = session.agentState
    const retireOffer =
      offer !== undefined &&
      personInputMs(report) > offerAt &&
      state?.phase === 'working' &&
      Date.parse(state.since) > offerAt
    // The input moved past the offer: hide it, one captured change of the session record.
    const seenAt = later(next.lastInputAt, next.submittedAt)
    const hide =
      seenAt !== null &&
      seenAt !== later(saved?.lastInputAt ?? null, saved?.submittedAt ?? null) &&
      offer !== undefined &&
      activityMs(seenAt) > offerAt
    // The busy edge moves the last-active time to the latest of the report's times; a newer
    // submit moves it to the submit. One target, one write.
    const edgeAt = busyChanged
      ? Math.max(
          activityMs(report.lastInputAt),
          activityMs(report.lastHumanInputAt),
          activityMs(report.lastOutputAt),
        )
      : 0
    const submitAt =
      activityMs(next.submittedAt) > activityMs(saved?.submittedAt)
        ? activityMs(next.submittedAt)
        : 0
    // A stopped session's final value: its activity time is the session's last (POD-8055).
    const finalAt = running ? 0 : activityMs(report.activityAt)
    const latest = Math.max(edgeAt, submitAt, finalAt)
    const moveLastActive = latest > Date.parse(session.lastActiveAt)
    // One session write for all: the offer row is a synced row, written in the write's
    // change-log commit; the offer leaves this process's copy in the same breath.
    const movesFinal = !running && next.activityAt !== null
    if (hide || moveLastActive || movesFinal) {
      await this.write(
        session,
        (draft) => {
          if (moveLastActive && latest > Date.parse(draft.lastActiveAt))
            draft.lastActiveAt = new Date(latest).toISOString()
          if (
            hide &&
            (draft.status === 'starting' || draft.status === 'live') &&
            draft.offer?.createdAt === offer?.createdAt
          )
            draft.offer = undefined
        },
        async () => {
          if (hide) await this.ports.markOfferInputSeen(sessionId, seenAt)
          if (movesFinal)
            await this.ports.moveFinalValues(sessionId, { activityAt: next.activityAt })
        },
      )
    }
    return async () => {
      if (busyChanged) this.broadcastSessions()
      await this.ports.savedReadings.changed('session.activity', sessionId)
      // R2. An offer this report hid is retired all the same: its row goes.
      if (
        retireOffer &&
        (session.offer === undefined || session.offer.createdAt === offer?.createdAt)
      ) {
        await this.clearOffer(sessionId)
      }
    }
  }

  /** The `sessionTitle` report (POD-7671): the projection applies it. */
  reportTitle(machineId: MachineId, report: MachineReportBody<'sessionTitle'>): Promise<undefined> {
    return this.daemonProjection.reportTitle(machineId, report)
  }

  /** The `sessionModel` report (POD-8002): the projection applies it. */
  reportModel(
    machineId: MachineId,
    report: MachineReportBody<'sessionModel'>,
  ): Promise<ReportAfterCommit | undefined> {
    return this.daemonProjection.reportModel(machineId, report)
  }

  /** The `sessionMode` report (POD-8002): the projection applies it. */
  reportMode(
    machineId: MachineId,
    report: MachineReportBody<'sessionMode'>,
  ): Promise<ReportAfterCommit | undefined> {
    return this.daemonProjection.reportMode(machineId, report)
  }

  /** The `sessionColor` report (POD-8002): the projection applies it. */
  reportColor(
    machineId: MachineId,
    report: MachineReportBody<'sessionColor'>,
  ): Promise<ReportAfterCommit | undefined> {
    return this.daemonProjection.reportColor(machineId, report)
  }

  /** The `sessionAuth` report (POD-8003): the projection judges and applies it. */
  reportAuth(
    machineId: MachineId,
    report: MachineReportBody<'sessionAuth'>,
  ): Promise<ReportAfterCommit | undefined> {
    return this.daemonProjection.reportAuth(machineId, report)
  }

  /** The `sessionCwd` report (POD-8004): the projection saves the folder and adopts it. */
  reportCwd(
    machineId: MachineId,
    report: MachineReportBody<'sessionCwd'>,
  ): Promise<ReportAfterCommit | undefined> {
    return this.daemonProjection.reportCwd(machineId, report)
  }

  /**
   * THE OBSERVER IDENTITY THE DAEMON HOLDS (POD-7757): its `sessionObserverIdentity` report, set
   * when its lease's provider, provider session id, binding version or generation changes. The
   * server keeps no copy of the daemon's checkpoint; of the report it takes the provider session
   * id, written onto the lease row only when that row still has the report's provider, binding
   * version and generation and no provider session id of its own. A report of an older lease, or
   * of one the server has not fenced yet, changes nothing. No status is required: the write is
   * the lease row's alone, so a session parked meanwhile still learns its conversation.
   */
  async reportObserverIdentity(
    _machineId: MachineId,
    msg: MachineReportBody<'sessionObserverIdentity'>,
  ): Promise<undefined> {
    // The mechanism has checked that the session is this machine's.
    const sessionId = msg.sessionId as SessionId
    const bound = await this.store.observationCheckpoints.applyIdentity({
      sessionId,
      provider: msg.provider,
      providerSessionId: msg.providerSessionId,
      bindingVersion: msg.bindingVersion,
      observationGeneration: msg.observerGeneration,
    })
    // A resident session that was minted "never bound" learns it is a conversation, as a
    // restart would read it from the lease (`boundOf`): the revival's "no resume ref"
    // safeguard reads the resident object. Once per session; the lease row alone otherwise.
    const session = bound ? this.sessions.get(sessionId) : undefined
    if (session && session.conversationBinding === 'never')
      await this.write(session, (draft) => markConversationBound(draft))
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
      await this.persistDraft(session, draft, async (scope) => {
        // The rebound states the identity it leaves (POD-7757). The identity report that named
        // that provider session is a value, so a newer one may have replaced it while it waited
        // on the machine; a lease that never learned its provider session id learns it here.
        if (lease.providerSessionId === null && msg.priorProviderSessionId !== null) {
          await this.store.observationCheckpoints.applyIdentity({
            sessionId: session.sessionId,
            provider: msg.provider,
            providerSessionId: msg.priorProviderSessionId,
            bindingVersion: msg.bindingVersion - 1,
            observationGeneration: msg.observerGeneration - 1,
          })
        }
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
        const reopened = await this.store.chatHistory.reopen(scope, session.sessionId, machineId, {
          nativeId: msg.nextProviderSessionId,
          replaced: true,
        })
        if (reopened) draft.historyState = undefined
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
      case 'terminalInputResult': {
        this.sessions.get(msg.sessionId)?.terminal.inputResult(msg.clientId, msg)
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
        // A birth states pictures like a bind does (H3), and as synchronously.
        // Like a bind, it first tells the daemon again whether a device watches
        // the session (POD-7760), before the owed viewers' ask.
        if (msg.birth === true) {
          this.state.restatePriority(msg.sessionId)
          session.terminal.setPictures(msg.pictures === true)
        }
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
          // Only an OLDER generation is stale: a restarted daemon's events may arrive before the
          // list that raises the lease to its generation is applied (POD-9264).
          msg.event.t === 'binding' &&
          identityLease &&
          (identityLease.observationGeneration > msg.event.observerGeneration ||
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
                identityLease.observationGeneration <= msg.event.observerGeneration &&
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
