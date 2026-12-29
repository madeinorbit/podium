import type { MachineId, SessionId } from '@podium/model'
import type { TerminalInputSendOutcome } from '@podium/protocol'
import { bootStage } from '../../boot-timing'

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

import { firstAdminMemberId } from '@podium/model'
import type { DaemonPtyInputBatch, MetadataChange } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { type BaselineFoldPort, StagedOverlay } from '@podium/sync'
import type { AutoContinueController } from '../../auto-continue'
import type { SessionRow, SessionStore } from '../../store'
import { withOwnOperation } from '../../store/executor/operation-scope'
import {
  type SessionColumnCondition,
  type SessionColumnPatch,
  type SessionColumnValues,
  sessionColumnValues,
} from '../../store/sessions'
import { scheduleAssistantAlert } from '../assistant-connections/notify-refs'
import type { WriteFunnel } from '../funnel'
import type { MemoryService } from '../memory/service'
import { scheduleAttentionPush } from '../notify/attention-push'
import { DEPLOYMENT, perf } from '../perf/registry'
import type { SessionLedger, SessionWriter } from './lifecycle'

/** A write that lands inside a session commit, with the commit's scope. */
export type SessionAdditionalWrite = (scope: WriteScope) => void | Promise<void>
export interface SessionProjectionEvent {
  generation: number
  changes: MetadataChange[]
  ledgerCursor: number
}

import { AsyncLocalStorage } from 'node:async_hooks'
import { createLogger } from '@podium/logger'
import type { SessionRecordReads } from './records'
import { storedRuntimeTranscript } from './runtime-transcript'
import { Session, type SessionDurableState, type SessionVolatileField } from './session'
import { lastActiveAtStop, type SessionActivity } from './session-activity'
import { type BothColumn, SESSION_COLUMN_OWNER, type SessionsColumn } from './session-columns'
import { markConversationBound, storedSessionInit } from './session-record'
import {
  columnValuesOf,
  FOLLOWED_COLUMNS,
  rowDurableState,
  sameColumns,
  withColumnsOf,
  withStatusValues,
} from './session-row-fields'
import type { SessionStatePrincipal, SessionStateService } from './session-state/service'
import { WorkspaceTranscriptBudget } from './transcript-buffer'
import type { SessionView } from './view'

/** The fields a row-only stop writes (`stopSessionRows`), all of machine-owned columns. */
const STOP_FIELDS = [
  'status',
  'exitCode',
  'stoppedAt',
  'stopReason',
  'lastActiveAt',
] as const satisfies readonly (keyof SessionDurableState & SessionsColumn)[]

const log = createLogger('server:sessions')

/** Whether two offers are the same one: its stamp and its content. */
function sameOffer(
  a: SessionDurableState['offer'],
  b: SessionDurableState['offer'] | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Overlay a whole-state draft onto live committed fields [POD-3720].
 *
 * Each writer still cuts a full snapshot. When two persistDrafts overlap, the
 * later snapshot still carries the earlier writer's previous values for fields
 * it did not touch. After the previous persist has installed, unchanged fields
 * are taken from live so a stale draft cannot clobber them.
 *
 * Nested object fields (offer, agentState, resume) are compared by reference
 * against the shallow origin `draft()` recorded. Writers replace those values
 * rather than mutating them in place.
 */
function overlayChangedDurableFields(
  origin: SessionDurableState,
  draft: SessionDurableState,
  live: SessionDurableState,
): SessionDurableState {
  const merged: SessionDurableState = { ...live }
  const assign = <K extends keyof SessionDurableState>(key: K): void => {
    if (!Object.is(draft[key], origin[key])) merged[key] = draft[key]
  }
  for (const key of Object.keys(draft) as (keyof SessionDurableState)[]) assign(key)
  return merged
}

interface PendingVolatileState {
  version: number
  preserve: Set<SessionVolatileField>
  issueRelevant: boolean
  enqueuedAt: number
}

export interface VolatileSliceBudget {
  maxItems?: number
  maxCpuMs?: number
  now?: () => number
}

export interface VolatileSliceResult {
  changes: MetadataChange[]
  remaining: number
}

export interface SessionRepositoryPorts {
  sessions: Map<SessionId, Session>
  store: SessionStore
  memory: Pick<MemoryService, 'conversationPodiumId'>
  /**
   * THE REPOSITORY'S OWN WRITERS (ADR 12 D9, POD-6601). Every other write is
   * made with the writer its caller passes: the command's, or the named origin
   * of the daemon report or server job that asked.
   *
   *  - `live`: the live fields (activity, terminal state) persisted to the feed,
   *    and the activity flush (`sessions.live`).
   *  - `boot`: boot restores (`boot.reconcile`).
   */
  writers: { live: SessionWriter; boot: SessionLedger }
  /**
   * Where the committed durable baseline waits for the OUTERMOST commit
   * [POD-3361, spec §3.3 mechanism 1] — the same port and the same seam
   * POD-3328 gave the change baseline.
   *
   * Unset means "there is no unit of work to wait for", which is what a unit
   * test with a pass-through ledger wants: the baseline installs as soon as the
   * commit returns, exactly as it did before this port existed.
   */
  applyCommit?: BaselineFoldPort
  funnel: WriteFunnel
  view: SessionView
  state: SessionStateService
  autoContinue(): AutoContinueController
  toMachine(machineId: MachineId, message: ControlMessage): void
  toPtyInput(machineId: MachineId, input: DaemonPtyInputBatch): TerminalInputSendOutcome | void
  broadcastSessions(): void
  /** A live reading of this resident session moved (its terminal's listener). */
  sessionLiveChanged?(sessionId: SessionId): void
  flushBroadcasts(): Promise<void>
  runScheduledBroadcast(): Promise<void>
  now(): number
  /**
   * A committed write changed the session's status or machine (POD-7681): its parking facts are
   * worked out again (`ParkingFacts.statusChanged`), after the outermost commit.
   */
  onStatusChanged?(sessionId: SessionId): void
  /**
   * The session's saved activity (the saved reading `session.activity`, POD-8050), read in the
   * caller's transaction: the stop rule's input (POD-8055, `lastActiveAtStop`). Absent (unit
   * tests without saved readings): a stop moves no last-active time.
   */
  savedActivity?(sessionId: SessionId): Promise<Pick<SessionActivity, 'activityAt'> | undefined>
  /** Sessions read by a durable key, parked ones from the database (POD-6160). */
  records?: Pick<SessionRecordReads, 'referencingIssues'>
  /** A resident session left this process (`evictResident`): what it held here goes. */
  residentEvicted?(sessionId: SessionId): void
  /** Run `fn` with a session resident, restored from its row when parked. */
  withSession?<T>(
    sessionId: SessionId,
    reason: string,
    fn: (session: Session | undefined) => Promise<T>,
  ): Promise<T>
}

/** At most this many own session changes wait for the follower (`SessionRepository.ownChanges`). */
const OWN_CHANGES_LIMIT = 4096

/** The boot load lets due timers run after this much work without a break. */
const LOAD_SLICE_MS = 25

/** What the follower's install found for one resident session (`SessionRepository.followRows`). */
export interface FollowedSession {
  readonly session: Session
  /** The row is gone, a tombstone, or on another machine: the copy is not this process's. */
  readonly gone: boolean
  /** The row is a tombstone: the session was deleted (POD-8066). */
  readonly deleted?: boolean
  /** The followed columns whose row value differed from the committed baseline. */
  readonly moved: readonly SessionsColumn[]
}

/**
 * THE MACHINE SIDE'S WRITE ORIGINS (POD-8153): a daemon's reports, the live fields and the
 * activity flush, the boot restores. Their session writes never name a `request` column
 * (`session-columns.ts`). `sessions.lifecycle` is not one of them yet: the server's own
 * account still makes request-like writes through it (the credential switch) until those
 * requests write their rows themselves (POD-8158). An issue attach and an archive, the boot's
 * and the auto-archive's included, are row writes (`session-column-writes.ts`, POD-8156).
 */
export const MACHINE_WRITE_ORIGINS: ReadonlySet<string> = new Set([
  'sessions.daemon',
  'sessions.live',
  'boot.reconcile',
])

function isMachineWrite(scope: WriteScope | undefined): boolean {
  // A stand-in writer of a test may hand no scope: it is no machine's.
  return scope?.origin === 'system' && MACHINE_WRITE_ORIGINS.has(scope.cause)
}

/** The row's terminal columns: read from the live terminal, not from a durable field. */
type TerminalColumns = Pick<SessionColumnValues, 'terminalCols' | 'terminalRows' | 'lastResumedAt'>
const TERMINAL_COLUMNS: ReadonlySet<string> = new Set([
  'terminalCols',
  'terminalRows',
  'lastResumedAt',
])

function terminalColumnsOf(values: SessionColumnValues): TerminalColumns {
  return {
    terminalCols: values.terminalCols,
    terminalRows: values.terminalRows,
    lastResumedAt: values.lastResumedAt,
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === undefined || b === undefined) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

/** The `both` columns written together, each group in its own conditioned statement. */
type BothGroup =
  | 'placement'
  | 'handoff'
  | 'credential'
  | 'ref'
  | 'stopping'
  | 'startWait'
  | 'conversationMove'
  | 'adoptMove'
const BOTH_GROUP: Record<BothColumn, BothGroup> = {
  machineId: 'placement',
  cwd: 'placement',
  handoffTargetMachineId: 'handoff',
  credentialId: 'credential',
  refIssueId: 'ref',
  refLetter: 'ref',
  refDraft: 'ref',
  stoppingJson: 'stopping',
  startWaitsOn: 'startWait',
  startRunJson: 'startWait',
  pendingConversationMoveJson: 'conversationMove',
  adoptMoveId: 'adoptMove',
}
const BOTH_GROUP_COLUMNS: Record<BothGroup, SessionsColumn[]> = {
  placement: ['machineId', 'cwd'],
  handoff: ['handoffTargetMachineId'],
  credential: ['credentialId'],
  ref: ['refIssueId', 'refLetter', 'refDraft'],
  stopping: ['stoppingJson'],
  startWait: ['startWaitsOn', 'startRunJson'],
  // Never in the object (POD-8118): the switch request and the run's end write it.
  conversationMove: ['pendingConversationMoveJson'],
  // Never in the object (POD-8072): the move's end and the run's end write it.
  adoptMove: ['adoptMoveId'],
}
/** Each group's condition, from the row the committed baseline describes (`session-columns.ts`). */
const BOTH_CONDITION: Record<BothGroup, (prev: SessionColumnValues) => SessionColumnCondition> = {
  placement: (prev) => ({ machineId: prev.machineId }),
  handoff: (prev) => ({ handoffTargetMachineId: prev.handoffTargetMachineId }),
  credential: (prev) => ({ credentialId: prev.credentialId }),
  ref: (prev) => ({ refIssueId: prev.refIssueId, refDraft: prev.refDraft }),
  stopping: () => ({}),
  // Never in the object (POD-8115): only the start's own statements write the pair.
  startWait: (prev) => ({ startWaitsOn: prev.startWaitsOn }),
  conversationMove: () => ({}),
  adoptMove: (prev) => ({ adoptMoveId: prev.adoptMoveId }),
}

export class SessionRepository {
  private sessionsGeneration_ = 0
  private readonly sessionProjectionListeners = new Set<(event: SessionProjectionEvent) => void>()
  private volatileSessionMutationVersion = 0
  private readonly pendingVolatileSessions = new Map<SessionId, PendingVolatileState>()
  /**
   * PER-SESSION WRITE TAIL [POD-3720]. Sibling persistDraft/write/persist calls
   * on one session queue here so the later writer sees the earlier install (or,
   * for a draft already cut, overlays onto it). Nested writes from inside a
   * commit hook re-enter via {@link sessionWriteScope} instead of waiting on
   * themselves.
   */
  private readonly sessionWriteTail = new Map<SessionId, Promise<void>>()
  private readonly sessionWriteScope = new AsyncLocalStorage<ReadonlySet<SessionId>>()
  /** Shallow origin recorded by {@link draft}, keyed by the draft bag. */
  private readonly draftOrigins = new WeakMap<SessionDurableState, SessionDurableState>()
  /**
   * THE COMMITTED DURABLE SNAPSHOT PER SESSION [POD-3259, spec §3.6].
   *
   * A `Session` is process-owned mutable state with TWO halves, and the model
   * for this registry is the line between them:
   *
   *  - the DURABLE METADATA half — everything {@link Session.captureDurableState}
   *    returns — is what a row is built from. It is snapshotted BEFORE the write
   *    that persists it, that snapshot is what gets installed as the committed
   *    baseline once the commit returns, and a failed commit rolls the live
   *    object back to the previous baseline. It may not be treated as settled
   *    while a persist is in flight.
   *  - the LIVE TERMINAL half — frames, the cursor, geometry, the activity
   *    counters, and the four {@link SessionVolatileField}s a rollback preserves
   *    (`geometry`, `status`, `machineId`, `handoffTargetMachineId`) — MAY change while
   *    persistence is awaiting, and deliberately does: a pty does not stop
   *    producing output because a metadata row is being written. Those fields
   *    are re-captured by the volatile sweep rather than rolled back, which is
   *    why {@link Session.restoreDurableState} takes a preserve set at all.
   *
   * A ROLLBACK RESTORES THE LATEST BASELINE, NOT THE ONE ITS WRITE PINNED, and
   * that is worth stating because the opposite is the tempting answer. A
   * version-pinned rollback — "stand down if another persist committed while I
   * was in flight" — was written here first and removed: this map holds the
   * LATEST committed state, so restoring it is right whether or not somebody
   * else committed in the gap, while standing down leaves the failed write's own
   * uncommitted fields on the live object. Two writers touching different fields
   * is what separates the two, and the refusing version loses that case.
   */
  private readonly capturedSessionStates = new Map<SessionId, SessionDurableState>()
  /**
   * BASELINES STAGED AGAINST AN OPEN SPAN, in install order [POD-3361].
   *
   * A SAVEPOINT RELEASE IS NOT A COMMIT. `persist` commits through the ledger,
   * whose `transact` degrades to a savepoint whenever a caller already has a
   * span open — a machine write inside a caller's unit of work, such as a report
   * batch's transaction. Installing the
   * draft when that savepoint releases makes memory claim a row the enclosing
   * span can still roll back: `committedDurableState` then reports a state no
   * commit kept, and the next failed persist restores the live object to it —
   * "a state no commit ever saw", which is exactly what {@link persist}'s draft
   * comment says must not happen.
   *
   * So a baseline installed inside a span lands here and reaches
   * {@link capturedSessionStates} only through the commit application
   * registered on the OUTERMOST commit (spec §3.3 mechanism 1). A span that
   * rolls back never promotes, and {@link freshenDurableBaselines} clears what
   * it left behind the next time this map is used with no span open.
   *
   * READS SEE THE STAGED LAYER, and that is the same answer POD-3328 reached
   * for the change baseline rather than a copy of its shape. The in-window
   * reader here is `persist`'s own catch arm: a second persist failing inside
   * the same enclosing span restores the live object from this map. Without the
   * overlay it would restore the state from BEFORE the span — undoing the
   * earlier nested write's fields on the live object while the enclosing span
   * may still go on to commit them, so the next persist would write the stale
   * fields back over the committed row. The overlay keeps that reader seeing
   * exactly what it sees today; only the committed map waits. It was the SECOND
   * of four distinct in-window readers the programme found, each with its own
   * argument, which is what makes the read-through the cost of deferring an
   * install rather than a trick that worked twice.
   *
   * THE LAYER IS NO LONGER HAND-ROLLED HERE [POD-3366]. `StagedOverlay` owns
   * the staging, the promotion and the drop-on-the-way-in; this class keeps only
   * what a promotion MEANS for its committed map. The copy this replaced
   * promoted by looking its own entry up again at drain time — and its own
   * freshen path empties that array whenever `spanOpen()` is false, which is
   * exactly what the drain looks like. A co-batched commit application that
   * merely READ a baseline first would have emptied it, the `findIndex` would
   * have returned -1, and the install would have been dropped with no error.
   * Latent rather than active — no live ordering reaches it today — but latent
   * and unreachable are different claims and only one survives a new caller, so
   * the shared promotion closes over its value instead.
   */
  private readonly stagedSessionStates: StagedOverlay<SessionId, SessionDurableState>
  /**
   * THE LIVE OBJECT'S INSTALLS INSIDE AN OPEN SPAN (POD-6160 D2f), per session,
   * each with the commit registration that says whether its span will commit
   * and the durable fields it changed.
   *
   * A persist installs its draft on the live `Session` as soon as its write
   * returns, also inside an enclosing span, because code later in the same span
   * reads the session's fields. The baseline waits for the outermost commit
   * (above); the live object cannot, and the executor has no abort hook. So a
   * span that rolled back used to leave its fields on the live object, and the
   * next unrelated persist cut its draft from there and wrote them back.
   *
   * {@link repairRolledBack} finds an install whose span rolled back (its
   * registration is dead) and puts the fields it changed back to the committed
   * baseline, keeping volatile fields that changed since. It runs, cheaply,
   * wherever a session's durable fields are read for someone outside the span:
   * a draft or persist, `settled()`, and every projection (`Session.toMeta`, its
   * facts, the daemon RPC view), which reach it through the session's
   * `freshenDurable` hook. A commit drops the entry.
   */
  /** Restored parked sessions whose transcript has not been replayed yet. */
  private readonly unreplayedTranscripts = new Set<SessionId>()
  private readonly transcriptBudget = new WorkspaceTranscriptBudget()
  private readonly replayingTranscripts = new Map<SessionId, Promise<void>>()
  private readonly liveInstalls = new Map<
    SessionId,
    {
      registration: ReturnType<BaselineFoldPort['onCommit']>
      fields: readonly (keyof SessionDurableState)[]
    }[]
  >()
  /**
   * THE TERMINAL COLUMNS AS THIS PROCESS LAST WROTE THEM (POD-8153), per resident session: the
   * terminal's size and its last resume are read from the live terminal, not from a durable
   * field, so a write compares them with this. Absent: unknown, written with the next write.
   */
  private readonly terminalWritten = new Map<SessionId, TerminalColumns>()
  /** Request columns a machine write changed, already logged (`session\0column`). */
  private readonly droppedLogged = new Set<string>()
  private volatileSessionCaptureTimer: ReturnType<typeof setTimeout> | null = null
  private static readonly VOLATILE_CAPTURE_RETRY_MS = 1_000
  static readonly VOLATILE_SLICE_MAX_ITEMS = 32
  static readonly VOLATILE_SLICE_MAX_CPU_MS = 8

  constructor(private readonly ports: SessionRepositoryPorts) {
    this.stagedSessionStates = new StagedOverlay<SessionId, SessionDurableState>(
      ports.applyCommit,
      (sessionId, state) => {
        if (state) this.capturedSessionStates.set(sessionId, state)
        else this.capturedSessionStates.delete(sessionId)
      },
      'session-durable-baseline-fold',
    )
    // Initial resident sessions need one enrollment pass, never a timer sweep.
    for (const session of ports.sessions.values()) this.observeSessionLive(session)
  }

  private observeSessionLive(session: Session): void {
    session.terminal.setLiveListener(() => this.ports.sessionLiveChanged?.(session.sessionId))
    session.terminal.setTranscriptBudget(this.transcriptBudget)
  }

  private unobserveSessionLive(session: Session): void {
    session.terminal.setLiveListener(undefined)
    session.terminal.setTranscriptBudget(undefined)
  }

  registerSession(session: Session): void {
    const previous = this.sessions.get(session.sessionId)
    if (previous) this.unobserveSessionLive(previous)
    this.sessions.set(session.sessionId, session)
    this.observeSessionLive(session)
    session.setDurableRepair(() => this.repairRolledBack(session))
  }

  /**
   * Put back what a rolled-back span installed on this live session (see
   * {@link liveInstalls}). A no-op unless one of its in-span installs belongs to
   * a span that will not commit.
   */
  repairRolledBack(session: Session): void {
    const installs = this.liveInstalls.get(session.sessionId)
    if (!installs || installs.every((install) => install.registration.live())) return
    const dead = installs.filter((install) => !install.registration.live())
    const alive = installs.filter((install) => install.registration.live())
    if (alive.length > 0) this.liveInstalls.set(session.sessionId, alive)
    else this.liveInstalls.delete(session.sessionId)
    // The baseline the rollback left: what the surviving spans staged, else the
    // committed one (the overlay dropped the dead span's own staging).
    const baseline = this.durableBaselineFor(session.sessionId)
    if (!baseline) return
    const fields = new Set(dead.flatMap((install) => install.fields))
    const repaired = { ...session.captureDurableState() } as Record<string, unknown>
    for (const field of fields)
      repaired[field] = (baseline as unknown as Record<string, unknown>)[field]
    session.restoreDurableState(
      repaired as unknown as SessionDurableState,
      this.pendingVolatileSessions.get(session.sessionId)?.preserve,
    )
    log.info('repaired the fields a rolled-back span installed on a live session', {
      sessionId: session.sessionId,
      fields: [...fields],
    })
  }

  /** Remember an install made inside an open span (see {@link liveInstalls}). */
  private trackLiveInstall(
    sessionId: SessionId,
    before: SessionDurableState | undefined,
    installed: SessionDurableState,
    preserved: ReadonlySet<string> | undefined,
  ): void {
    const fold = this.ports.applyCommit
    if (!fold?.spanOpen()) return
    const fields = (Object.keys(installed) as (keyof SessionDurableState)[]).filter(
      (field) =>
        !preserved?.has(field) &&
        JSON.stringify(installed[field]) !== JSON.stringify(before?.[field]),
    )
    if (fields.length === 0) return
    const entry = {
      registration: undefined as unknown as ReturnType<BaselineFoldPort['onCommit']>,
      fields,
    }
    entry.registration = fold.onCommit(() => {
      const installs = this.liveInstalls.get(sessionId)
      const rest = installs?.filter((install) => install !== entry) ?? []
      if (rest.length > 0) this.liveInstalls.set(sessionId, rest)
      else this.liveInstalls.delete(sessionId)
    }, 'session-live-install')
    this.liveInstalls.set(sessionId, [...(this.liveInstalls.get(sessionId) ?? []), entry])
  }

  private get sessions(): Map<SessionId, Session> {
    return this.ports.sessions
  }
  private get store(): SessionStore {
    return this.ports.store
  }
  private get funnel(): WriteFunnel {
    return this.ports.funnel
  }
  private get view(): SessionView {
    return this.ports.view
  }
  private get state(): SessionStateService {
    return this.ports.state
  }
  private get autoContinue(): AutoContinueController {
    return this.ports.autoContinue()
  }
  private readonly toMachine = (machineId: MachineId, message: ControlMessage): void =>
    this.ports.toMachine(machineId, message)
  private readonly broadcastSessions = (): void => this.ports.broadcastSessions()
  private readonly now = (): number => this.ports.now()

  hasPendingVolatile(): boolean {
    return this.pendingVolatileSessions.size > 0
  }

  sessionsGeneration(): number {
    return this.sessionsGeneration_
  }

  /** Ordered post-capture patches for projection workers. */
  onSessionProjection(listener: (event: SessionProjectionEvent) => void): () => void {
    this.sessionProjectionListeners.add(listener)
    return () => this.sessionProjectionListeners.delete(listener)
  }

  publishSessionProjection(
    changes: MetadataChange[],
    ledgerCursor: number | undefined = changes.at(-1)?.seq,
    _issueRelevant = true,
  ): void {
    const sessionChanges = changes.filter((change) => change.entity === 'session')
    if (sessionChanges.length === 0 || ledgerCursor === undefined) return
    const event: SessionProjectionEvent = {
      generation: ++this.sessionsGeneration_,
      changes: sessionChanges,
      ledgerCursor,
    }
    for (const listener of this.sessionProjectionListeners) {
      try {
        listener(event)
      } catch (err) {
        log.error('projection listener threw', { err })
      }
    }
  }

  markVolatileSessionDirty(
    sessionId: SessionId,
    preserve: SessionVolatileField[] = ['handoffTargetMachineId'],
    issueRelevant = true,
  ): void {
    const previous = this.pendingVolatileSessions.get(sessionId)
    this.pendingVolatileSessions.set(sessionId, {
      version: ++this.volatileSessionMutationVersion,
      preserve: new Set([...(previous?.preserve ?? []), ...preserve]),
      issueRelevant: (previous?.issueRelevant ?? false) || issueRelevant,
      enqueuedAt: previous?.enqueuedAt ?? this.now(),
    })
    this.scheduleVolatileSessionCapture()
  }

  scheduleVolatileSessionCapture(delayMs = 0): void {
    if (this.volatileSessionCaptureTimer) return
    this.volatileSessionCaptureTimer = setTimeout(async () => {
      this.volatileSessionCaptureTimer = null
      try {
        await this.ports.runScheduledBroadcast()
      } catch (err) {
        log.warn('volatile session capture failed', { err })
      }
    }, delayMs)
    this.volatileSessionCaptureTimer.unref?.()
  }

  private clearVolatileSessionCaptureTimer(): void {
    if (!this.volatileSessionCaptureTimer) return
    clearTimeout(this.volatileSessionCaptureTimer)
    this.volatileSessionCaptureTimer = null
  }

  /** Drain a bounded prefix; budget checks happen only between candidates. */
  async drainVolatileCaptureSlice(budget: VolatileSliceBudget = {}): Promise<VolatileSliceResult> {
    const startedAt = performance.now()
    const clock = budget.now ?? (() => performance.now())
    const budgetStartedAt = clock()
    const maxItems = budget.maxItems ?? SessionRepository.VOLATILE_SLICE_MAX_ITEMS
    const maxCpuMs = budget.maxCpuMs ?? SessionRepository.VOLATILE_SLICE_MAX_CPU_MS
    const pending: [SessionId, PendingVolatileState][] = []
    try {
      for (const entry of this.pendingVolatileSessions) {
        if (pending.length >= maxItems) break
        if (pending.length > 0 && clock() - budgetStartedAt >= maxCpuMs) break
        pending.push(entry)
      }
      const changes = await this.captureVolatileEntries(pending)
      const remaining = this.pendingVolatileSessions.size
      log.debug('drained volatile session capture slice', {
        candidates: pending.length,
        captured: changes.filter((change) => change.entity === 'session').length,
        remaining,
      })
      return { changes, remaining }
    } finally {
      perf.record('phase', 'volatileCapture.slice', performance.now() - startedAt, DEPLOYMENT)
    }
  }

  private async captureVolatileEntries(
    pending: readonly [SessionId, PendingVolatileState][],
  ): Promise<MetadataChange[]> {
    if (pending.length === 0) return []
    const candidates = pending.flatMap(([id]) => {
      const session = this.sessions.get(id)
      return session ? [session] : []
    })
    try {
      // The coalesced live fields become row writes. Compare the database on
      // either side of those writes, just like an ordinary session persist.
      const changes = await this.enqueueSessionsWrite(
        candidates.map((session) => session.sessionId),
        () =>
          this.persistDraftsUnlocked(
            this.ports.writers.live,
            candidates.map((session) => ({ session, draft: this.draft(session) })),
            async () => {},
            false,
          ),
      )
      // A volatile A→B→A batch legitimately dedups to no durable patch, but it
      // still invalidates the legacy snapshot pipeline once. Do not fabricate a
      // projection event: patch consumers need only the captured final truth.
      if (!changes.some((change) => change.entity === 'session')) {
        this.sessionsGeneration_++
      }
      for (const [sessionId, pendingState] of pending) {
        if (this.pendingVolatileSessions.get(sessionId)?.version === pendingState.version) {
          this.pendingVolatileSessions.delete(sessionId)
        }
      }
      return changes
    } catch (err) {
      const oldestEnqueuedAt = Math.min(...pending.map(([, state]) => state.enqueuedAt))
      perf.record('phase', 'volatileCapture.retry', 0, DEPLOYMENT)
      log.warn('volatile session capture slice failed', {
        sliceSize: pending.length,
        pendingCount: this.pendingVolatileSessions.size,
        oldestPendingAgeMs: Math.max(0, this.now() - oldestEnqueuedAt),
        err,
      })
      this.scheduleVolatileSessionCapture(SessionRepository.VOLATILE_CAPTURE_RETRY_MS)
      throw err
    }
  }

  /**
   * Install a durable snapshot as the session's new baseline — after the commit
   * that made it durable, which is NOT always the commit that just returned
   * [POD-3361]. With a span open the snapshot is staged and promoted by the
   * outermost commit; with none open this is the outermost commit, so it
   * installs at once, which is where it happens today.
   */
  private commitDurableBaseline(sessionId: SessionId, state: SessionDurableState): void {
    // One call. The overlay decides whether a span is open, stages or installs
    // accordingly, registers the promotion, and drops what a rollback left — the
    // four things this method used to do in order, and the ones the two other
    // copies of this layer each got slightly differently [POD-3366].
    this.stagedSessionStates.set(sessionId, state)
  }

  /** The durable baseline this session would be rolled back to: the staged
   *  state if this span installed one, else the committed one. */
  private durableBaselineFor(sessionId: SessionId): SessionDurableState | undefined {
    return (
      this.stagedSessionStates.peek(sessionId)?.value ?? this.capturedSessionStates.get(sessionId)
    )
  }

  /** The committed durable baseline for a session, for tests and diagnostics.
   *  Reads the staged layer for the reason the field's doc gives. */
  committedDurableState(sessionId: SessionId): SessionDurableState | undefined {
    return this.durableBaselineFor(sessionId)
  }

  /** Async dispose/test barrier: drain the complete pending set. */
  async flushVolatileSessionCaptures(): Promise<MetadataChange[]> {
    const startedAt = performance.now()
    this.clearVolatileSessionCaptureTimer()
    try {
      return await this.captureVolatileEntries([...this.pendingVolatileSessions])
    } finally {
      perf.record('phase', 'volatileCapture.barrier', performance.now() - startedAt, DEPLOYMENT)
    }
  }

  /** Central volatile Session-view mutation seam. The latest value is captured
   * once per session by the coalesced broadcast flush, keeping interaction paths
   * free of synchronous SQLite writes. */
  /**
   * THE HAND-OFF OVERLAY (POD-337): the move's target, shown while it prepares. A `both` column
   * this process writes through its resident object (POD-8153: the field is read-only to
   * session code); the volatile sweep writes it with its compare-and-set condition.
   */
  markHandoffTarget(sessionId: SessionId, target: MachineId | undefined): boolean {
    return this.mutateSessionView(sessionId, (session) => {
      ;(session as { handoffTargetMachineId: MachineId | undefined }).handoffTargetMachineId =
        target
    })
  }

  mutateSessionView(
    sessionId: SessionId,
    mutate: (session: Session) => void,
    issueRelevant = true,
  ): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    mutate(session)
    this.markVolatileSessionDirty(sessionId, undefined, issueRelevant)
    return true
  }

  /**
   * Queue one session's durable writes so a sibling cannot cut or persist
   * against a snapshot the previous sibling has not yet installed [POD-3720].
   * Re-entrant for the same session: a nested write from inside a commit hook
   * (the state-model fixture, and any additionalWrite that itself persists)
   * proceeds immediately rather than waiting on its own tail.
   */
  /**
   * Hold the write turns of these sessions while `fn` runs (POD-7725): every write to one of them
   * from inside `fn` re-enters, every write from elsewhere waits for `fn`. The machine report
   * batch holds its sessions' turns around its one transaction, so a sibling write queued on one
   * of them cannot wait for the batch while the batch waits for it.
   */
  holdSessionWrites<T>(sessionIds: readonly SessionId[], fn: () => Promise<T>): Promise<T> {
    return this.enqueueSessionsWrite(sessionIds, fn)
  }

  private enqueueSessionWrite<T>(sessionId: SessionId, fn: () => Promise<T>): Promise<T> {
    return this.enqueueSessionsWrite([sessionId], fn)
  }

  /**
   * {@link enqueueSessionWrite} for several sessions at once [POD-6175]: `fn`
   * runs once every one of them has had its earlier writes, and every later
   * write to any of them waits for `fn`. All the tails are taken in one
   * synchronous step, so two such calls cannot each hold half of the other's
   * sessions.
   *
   * A session the calling write already holds is neither waited for nor
   * re-queued: its tail is the caller's own, so waiting on it would wait on
   * itself, and replacing it would let a later writer start before the caller
   * finishes. The nested write's scope keeps the caller's sessions for the
   * same reason, so a write nested inside it re-enters rather than waiting.
   */
  private enqueueSessionsWrite<T>(
    sessionIds: readonly SessionId[],
    fn: () => Promise<T>,
  ): Promise<T> {
    const held = this.sessionWriteScope.getStore()
    const queued = held ? sessionIds.filter((id) => !held.has(id)) : sessionIds
    if (queued.length === 0) return fn()
    const scope: ReadonlySet<SessionId> = new Set([...(held ?? []), ...sessionIds])
    const tails = queued.map((id) => this.sessionWriteTail.get(id) ?? Promise.resolve())
    // One session waits on its tail itself, so the common path keeps its timing.
    const prev = tails.length === 1 ? tails[0]! : Promise.all(tails)
    const run = prev.then(
      () => this.sessionWriteScope.run(scope, fn),
      () => this.sessionWriteScope.run(scope, fn),
    )
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    for (const id of queued) this.sessionWriteTail.set(id, settled)
    // DRAIN THE TAIL WHEN IT IS THIS WRITE'S. Every other per-session map here
    // is dropped when the session is removed; this one is keyed by every session
    // ever written and would otherwise hold an entry for the process's life.
    //
    // The identity check is what makes draining safe, and it takes THREE writers
    // to observe: if a sibling has already queued behind us it has overwritten
    // the entry, so an unconditional delete clears ITS tail and a third writer
    // finds none and runs concurrently with it. Two-writer cases cannot see
    // that — `still serializes a third write arriving after the first drains
    // its tail` is the one that goes red.
    void settled.then(() => {
      for (const id of queued) {
        if (this.sessionWriteTail.get(id) === settled) this.sessionWriteTail.delete(id)
      }
    })
    return run
  }

  private resolvePersistedDraft(session: Session, draft: SessionDurableState): SessionDurableState {
    const origin = this.draftOrigins.get(draft)
    if (!origin) return draft
    return overlayChangedDurableFields(origin, draft, session.captureDurableState())
  }

  /**
   * THE session write seam (#256): every persist commits the
   * row write and its declared session change through the write-seam Ledger —
   * one transact span, so "the row changed" and "the change log says so"
   * commit or roll back together. All ~15 persisting handlers inherit this,
   * including the ones that persist WITHOUT a session broadcast (agentState,
   * title, derived-title): their persisted truth reaches the change log at
   * write time instead of leaking until the next full broadcast.
   *
   * Change volume: the per-frame path never lands here, and no runtime event
   * writes the row (POD-7678): the last-active time is written only on events
   * that matter (POD-8055), and the capture fires only when a column the record
   * reads changed (POD-6920).
   */
  async persist(
    writer: SessionWriter,
    session: Session,
    additionalWrite: SessionAdditionalWrite = async () => {},
  ): Promise<void> {
    // NOTHING DURABLE CHANGED, so the draft is the live state [POD-3330]. This
    // is the write the activity flush, the volatile sweep and the boot install
    // make: they advance the live half (or nothing at all) and want the row
    // restated. A write that CHANGES a durable field goes through {@link write}
    // instead, so that its change is never on the shared object before it is
    // committed. Same body, same commit tail — the difference is only where the
    // fields being written came from.
    //
    // Capture INSIDE the per-session queue [POD-3720]: a persist that sampled
    // live state before a sibling write installed would restate the previous
    // snapshot and clobber it.
    await this.enqueueSessionWrite(session.sessionId, () => {
      this.repairRolledBack(session)
      return this.persistDraftUnlocked(
        writer,
        session,
        session.captureDurableState(),
        additionalWrite,
      )
    })
  }

  /**
   * A DRAFT OF THE DURABLE HALF [POD-3330], cut from the live object.
   *
   * The session-side twin of `IssueRegistry.draft`. The bag is a copy, so the
   * caller's assignments are invisible to every other reader — including a
   * second writer that commits inside this one's span, which used to capture
   * this writer's uncommitted fields off the shared object and make them
   * durable. Cut it, mutate it, persist it, and do not let it outlive a
   * suspension it will be persisted after (spec rule 26).
   *
   * The shallow origin recorded here is what {@link persistDraft} uses to tell
   * a field this writer changed from one it merely copied [POD-3720].
   */
  draft(session: Session): SessionDurableState {
    this.repairRolledBack(session)
    const draft = session.captureDurableState()
    this.draftOrigins.set(draft, { ...draft })
    return draft
  }

  /**
   * THE session mutation seam [POD-3330]: mutate a DRAFT, commit it, install it.
   *
   * `mutate` runs against a copy of the durable half and may return an extra
   * write to land inside the same transaction (the shape `persist` already
   * had). Nothing it assigns reaches the live `Session` until the commit
   * returns, so a reader in the window sees only committed state and a failed
   * commit has nothing to undo.
   *
   * Cut, mutate and persist share one per-session turn [POD-3720] so a sibling
   * `write` sees this install rather than the snapshot it was cut from.
   */
  async write(
    writer: SessionWriter,
    session: Session,
    mutate: (draft: SessionDurableState) => void | (() => void | Promise<void>),
    additionalWrite: SessionAdditionalWrite = async () => {},
  ): Promise<void> {
    await this.enqueueSessionWrite(session.sessionId, async () => {
      const draft = this.draft(session)
      const extra = mutate(draft)
      await this.persistDraftUnlocked(writer, session, draft, extra ?? additionalWrite)
    })
  }

  /**
   * A COMMIT THAT WRITES NO SESSION ROW (POD-7678), on this session's write turn: for writes that
   * change no field of the session, such as a run of runtime events (its event rows and its
   * checkpoint). The turn orders it with the session's other writes, as {@link write} would.
   */
  async commitWithoutRow(
    writer: SessionWriter,
    sessionId: SessionId,
    additionalWrite: SessionAdditionalWrite,
  ): Promise<void> {
    await this.enqueueSessionWrite(sessionId, async () => {
      const committed = await writer.commit({
        write: async (scope) => await additionalWrite(scope),
      })
      this.publishSessionProjection(committed.changes)
    })
  }

  /** {@link write} for a draft the caller already holds. */
  async persistDraft(
    writer: SessionWriter,
    session: Session,
    draft: SessionDurableState,
    additionalWrite: SessionAdditionalWrite = async () => {},
  ): Promise<void> {
    await this.enqueueSessionWrite(session.sessionId, () =>
      this.persistDraftUnlocked(writer, session, draft, additionalWrite),
    )
  }

  /** {@link persistDraft} once this session's write turn is held. */
  private async persistDraftUnlocked(
    writer: SessionWriter,
    session: Session,
    draft: SessionDurableState,
    additionalWrite: SessionAdditionalWrite = async () => {},
  ): Promise<void> {
    await this.persistDraftsUnlocked(writer, [{ session, draft }], additionalWrite)
  }

  /**
   * THE ROW WRITE OF ONE SESSION, COLUMN BY COLUMN (POD-8153; `session-columns.ts`).
   *
   * - NO BASELINE: the session was never written; its row is inserted whole (an existing row
   *   is an error).
   * - THE CHANGED COLUMNS are the row this write persists compared with the row of the
   *   COMMITTED BASELINE, not with the draft's origin: `persist` restates the live object
   *   with no recorded origin (the activity flush, the volatile sweep, the boot install), and
   *   the volatile sweep cuts a draft whose origin equals it. The terminal's size and its last
   *   resume are not durable fields: they are written when they differ from what this process
   *   last wrote ({@link terminalWritten}).
   * - A MACHINE WRITE (`isMachineWrite`) never names a `request` column. One the machine code
   *   changed (it differs from the live object) is DROPPED and logged as an error once per
   *   session and column, never thrown (the volatile sweep only logs a throw, and then its
   *   `status` would not be saved); the object keeps the live value. One that differs from the
   *   baseline only is the baseline being older than the follower's install: not written.
   * - A `both` column is written in its own statement with its condition (compare-and-set
   *   against the baseline; `cwd` and `machine_id` on the machine the baseline is on). A
   *   failed condition installs the row's values of that group into the object AND the
   *   committed baseline: the own draft is never kept as the baseline while the row disagrees.
   * - Everything else is one statement. A row that is gone or a tombstone answers `absent`:
   *   nothing is written, and the follower drops the resident copy.
   */
  private async writeColumns(
    scope: WriteScope,
    session: Session,
    persisted: SessionDurableState,
    machine: boolean,
  ): Promise<{ state: SessionDurableState; terminal?: TerminalColumns }> {
    const id = session.sessionId
    const baseline = this.durableBaselineFor(id)
    if (!baseline) {
      const row = session.toRow(persisted)
      await this.store.sessions.insertSession(scope, row)
      return { state: persisted, terminal: terminalColumnsOf(sessionColumnValues(row)) }
    }
    const next = columnValuesOf(session, persisted)
    const prev = columnValuesOf(session, baseline)
    const written = this.terminalWritten.get(id)
    const live = session.captureDurableState()
    let state = persisted
    const plain: SessionColumnPatch = {}
    const groups = new Map<BothGroup, SessionsColumn[]>()
    const dropped: SessionsColumn[] = []
    for (const key of Object.keys(next) as (keyof SessionColumnValues & SessionsColumn)[]) {
      const owner = SESSION_COLUMN_OWNER[key]
      if (owner === 'creation' || owner === 'tombstone') continue
      const before = TERMINAL_COLUMNS.has(key) ? written?.[key as keyof TerminalColumns] : prev[key]
      if (sameValue(next[key], before)) continue
      if (owner === 'request' && machine) {
        if (!sameColumns(persisted, live, [key])) dropped.push(key)
        state = withColumnsOf(state, live, [key])
        continue
      }
      if (owner === 'both') {
        const group = BOTH_GROUP[key as BothColumn]
        groups.set(group, [...(groups.get(group) ?? []), key])
        continue
      }
      ;(plain as Record<string, unknown>)[key] = next[key]
    }
    for (const column of dropped) this.logDroppedOnce(id, column)
    let absent = false
    for (const [group, columns] of groups) {
      const patch = Object.fromEntries(
        columns.map((column) => [column, next[column as keyof SessionColumnValues]]),
      )
      const result = await this.store.sessions.updateColumns(
        scope,
        id,
        patch,
        BOTH_CONDITION[group](prev),
      )
      if (result.kind === 'absent') absent = true
      else if (result.kind === 'condition-failed') {
        const stored = await this.store.sessions.getSession(id)
        const from = stored ? rowDurableState(stored, session.ownerUserId) : undefined
        if (from) state = withColumnsOf(state, from, BOTH_GROUP_COLUMNS[group])
        log.info('a session write found its row moved on; the row is installed', {
          sessionId: id,
          columns: BOTH_GROUP_COLUMNS[group],
        })
      }
    }
    if (absent || Object.keys(plain).length === 0) {
      if (absent) log.debug('a session write found no live row', { sessionId: id })
      return { state }
    }
    const result = await this.store.sessions.updateColumns(scope, id, plain)
    if (result.kind === 'absent') {
      log.debug('a session write found no live row', { sessionId: id })
      return { state }
    }
    if (plain.status !== undefined && result.kind === 'updated')
      state = withStatusValues(state, result.row)
    return { state, terminal: terminalColumnsOf(next) }
  }

  /**
   * THE LOG ROWS OF THIS PROCESS'S OWN SESSION WRITES (POD-8153), by log number, until the
   * follower passes them: what such a write committed is what the object installed, so the
   * follower reads no row for it. Bounded: the oldest goes past {@link OWN_CHANGES_LIMIT}; a
   * number forgotten early only costs the follower one row read.
   */
  private readonly ownChanges = new Set<number>()

  private noteOwnChange(seq: number): void {
    this.ownChanges.add(seq)
    if (this.ownChanges.size > OWN_CHANGES_LIMIT)
      this.ownChanges.delete(this.ownChanges.values().next().value as number)
  }

  /** Whether log row `seq` is a session change this process's own session write committed. */
  takeOwnChange(seq: number): boolean {
    return this.ownChanges.delete(seq)
  }

  /**
   * THE SESSION FOLLOWER'S INSTALL (POD-8153, `live/session-follower.ts`): read the rows of
   * these resident sessions in ONE statement and install their `request` and `both` columns,
   * on the sessions' write turns, so no write of this process cuts, commits or installs
   * between the read and the install. A column counts as moved when the row differs from the
   * committed baseline (the live object may be ahead of it with a volatile change not yet
   * written; that is not overwritten). A moved column goes into the live object and the
   * committed baseline. A baseline staged by a span still open elsewhere cannot be reached
   * from here; when it promotes, the next machine write finds the live value and writes no
   * request column (`writeColumns`).
   *
   * A row that is a tombstone, gone, or on another machine is NOT installed: the answer says
   * so and the follower's reactions drop the copy. A session with no baseline (not yet
   * inserted) is left alone.
   *
   * THE OFFER (POD-8156) is a row of its own table that a request writes (the agent's
   * `podium offer`, a dismissal, an issue's close): it is read in a second statement and
   * installed the same way, so the machine's own clears (the next turn, the person's send) see
   * the offer a request set.
   */
  /**
   * THE COLUMNS A STOP WROTE BY ROW, INSTALLED BY A RUN'S HAND-OVER (POD-8667). A stop parks the
   * row by one statement (`stop-rows.ts`), in any process; the follower drops a running copy whose
   * row was parked, but only at its next pass. A hand-over that finds the row parked while the copy
   * still runs installs the stop's columns into the copy and its committed baseline first, as that
   * pass would have read them, so the hand-over's own write is cut against the row: its `starting`
   * and the stop fields a wake clears (`markResumed`) are written. The caller holds the session's
   * write turn.
   */
  installStoppedRow(session: Session, row: SessionRow): void {
    const id = session.sessionId
    const from = rowDurableState(row, session.ownerUserId)
    if (!from) return
    const install = (state: SessionDurableState): SessionDurableState => {
      const next = { ...state } as Record<string, unknown>
      for (const field of STOP_FIELDS) next[field] = from[field]
      return withStatusValues(next as unknown as SessionDurableState, row)
    }
    session.installDurableState(install(session.captureDurableState()))
    const committed = this.capturedSessionStates.get(id)
    if (committed) this.capturedSessionStates.set(id, install(committed))
  }

  async followRows(sessionIds: readonly SessionId[]): Promise<FollowedSession[]> {
    const resident = sessionIds.filter((id) => this.sessions.has(id))
    if (resident.length === 0) return []
    return await this.enqueueSessionsWrite(resident, async () => {
      const ids = resident.filter((id) => this.sessions.has(id))
      if (ids.length === 0) return []
      const rows = await this.store.sessions.getSessions(ids)
      const offers = await this.store.sessions.offersOf(ids)
      const out: FollowedSession[] = []
      for (const id of ids) {
        const session = this.sessions.get(id)
        const baseline = this.durableBaselineFor(id)
        if (!session || !baseline) continue
        const row = rows.get(id)
        const from = row && !row.deletedAt ? rowDurableState(row, session.ownerUserId) : undefined
        if (!from) {
          // Only a tombstone is a delete: a row that is missing altogether (a seed, a purge long
          // after the tombstone) only drops the copy, as before.
          out.push({
            session,
            gone: true,
            deleted: row !== undefined && !!row.deletedAt,
            moved: [],
          })
          continue
        }
        // A RUN'S END (POD-8068, `run-end.ts`): a resident copy at `starting` whose row a run's
        // end moved, in any process. Parked or exited: nothing runs, the copy is dropped and the
        // row is the truth. `live` (a restart that touched nothing): the status is installed.
        if (
          (baseline.status === 'starting' && from.status !== 'starting') ||
          (baseline.status === 'live' && (from.status === 'hibernated' || from.status === 'exited'))
        ) {
          if (from.status !== 'live') {
            out.push({ session, gone: true, moved: [] })
            continue
          }
          session.installDurableState({ ...session.captureDurableState(), status: from.status })
          const committed = this.capturedSessionStates.get(id)
          if (committed) this.capturedSessionStates.set(id, { ...committed, status: from.status })
        }
        const moved = FOLLOWED_COLUMNS.filter((column) => !sameColumns(baseline, from, [column]))
        const offer = offers[id]
        const offerMoved = !sameOffer(baseline.offer, offer)
        if (moved.length === 0 && !offerMoved) continue
        if (moved.includes('machineId')) {
          out.push({ session, gone: true, moved })
          continue
        }
        const followed = (state: SessionDurableState): SessionDurableState => {
          const next = withColumnsOf(state, from, moved)
          return offerMoved ? { ...next, offer: offer ? structuredClone(offer) : undefined } : next
        }
        session.installDurableState(followed(session.captureDurableState()))
        const committed = this.capturedSessionStates.get(id)
        if (committed) this.capturedSessionStates.set(id, followed(committed))
        out.push({ session, gone: false, moved })
      }
      return out
    })
  }

  /** Log a request column a machine write changed, once per session and column. */
  private logDroppedOnce(sessionId: SessionId, column: SessionsColumn): void {
    const key = `${sessionId}\u0000${column}`
    if (this.droppedLogged.has(key)) return
    this.droppedLogged.add(key)
    log.error('a machine write changed a request-owned session column; it was not written', {
      sessionId,
      column,
    })
  }

  /**
   * {@link persistDraftUnlocked} for several sessions in ONE commit [POD-6175]:
   * one row write for all of them, one projection pass and one change append,
   * with the changes in the order of `entries`. Every session's write turn must
   * be held. The commit is all or nothing. A failed one-session write restores
   * its session; a failed batch leaves every session as it was, for its caller
   * to retry one session at a time, where each failure restores its own session.
   */
  private async persistDraftsUnlocked(
    writer: SessionWriter,
    entries: readonly { session: Session; draft: SessionDurableState }[],
    additionalWrite: SessionAdditionalWrite = async () => {},
    restoreOnFailure = true,
  ): Promise<MetadataChange[]> {
    if (entries.length === 0) return []
    const pending = entries.map(({ session }) =>
      this.pendingVolatileSessions.get(session.sessionId),
    )
    // THE DRAFT IS WHAT THIS WRITE PERSISTS [POD-3259, POD-3330], overlayed
    // onto live for fields it did not change [POD-3720]. The row and the
    // declared change are projected from that resolved bag rather than from
    // the live object, so the write describes what its caller asked for and
    // nothing a concurrent writer left on the shared session — and also
    // nothing a concurrent writer committed that this draft merely copied.
    // It becomes the committed baseline once the commit returns: re-reading
    // the live object afterwards would bake whatever changed DURING the write
    // into the baseline, and the next rollback would restore a state no commit
    // ever saw.
    const installedVersion = this.volatileSessionMutationVersion
    let toPersist = entries.map(({ draft }) => draft)
    const terminals = new Map<SessionId, TerminalColumns>()
    let changes: MetadataChange[]
    try {
      const committed = await writer.commit({
        write: async (scope) => {
          await additionalWrite(scope)
          // AFTER additionalWrite: D-txn sites assign into `draft` inside the
          // span. AFTER the previous sibling has installed, because this body
          // runs on the per-session turn [POD-3720].
          toPersist = entries.map(({ session, draft }) =>
            this.resolvePersistedDraft(session, draft),
          )
          // THE STOP RULE (POD-8055): a write that takes a session out of the running set moves
          // its last-active time forward to its saved activity time, read here, in this
          // transaction. Every stop passes this seam; nothing is held in memory for it.
          for (const [index, { session }] of entries.entries()) {
            const draft = toPersist[index]!
            const before = this.durableBaselineFor(session.sessionId)?.status
            if (!this.ports.savedActivity || !runningStatus(before) || runningStatus(draft.status))
              continue
            const at = lastActiveAtStop(
              draft.lastActiveAt,
              await this.ports.savedActivity(session.sessionId),
            )
            if (at !== undefined) toPersist[index] = { ...draft, lastActiveAt: at }
          }
          // COLUMN BY COLUMN (POD-8153): each session's row gets the columns its draft changed
          // against the committed baseline, never the whole row, so a column another process
          // wrote is not put back. A session with no baseline is new: its row is inserted.
          const machine = isMachineWrite(scope)
          for (const [index, { session }] of entries.entries()) {
            const written = await this.writeColumns(scope, session, toPersist[index]!, machine)
            toPersist[index] = written.state
            if (written.terminal) terminals.set(session.sessionId, written.terminal)
          }
          // This reaction needs the previous value. Save its job in the state write's
          // transaction; the deferred in-app event must never be the push's source.
          for (const [index, { session }] of entries.entries()) {
            const draft = toPersist[index]!
            if (
              draft.agentState !== session.agentState &&
              draft.agentStateLive &&
              (draft.status === 'starting' || draft.status === 'live')
            ) {
              await scheduleAttentionPush(
                this.store,
                session.sessionId,
                session.ownerUserId,
                session.agentState,
                draft.agentState,
              )
            }
            // The bot that started the task is told too, also of a crash (POD-9406).
            if (draft.status === 'exited' || draft.agentStateLive)
              await scheduleAssistantAlert(this.store, session.sessionId, session, draft)
          }
        },
      })
      changes = committed.changes
      for (const [sessionId, terminal] of terminals) this.terminalWritten.set(sessionId, terminal)
      const written = new Set<string>(entries.map(({ session }) => session.sessionId))
      for (const change of changes)
        if (change.entity === 'session' && written.has(change.id)) this.noteOwnChange(change.seq)
    } catch (err) {
      // A batch restores nothing: one bad row fails the whole commit, and the
      // retry of each session on its own decides which session it was.
      if (entries.length > 1 || !restoreOnFailure) throw err
      entries.forEach(({ session }, index) => {
        const captured = this.durableBaselineFor(session.sessionId)
        // The LATEST committed baseline, deliberately — see the field's doc for
        // why a version-pinned refusal is the wrong answer here. The live
        // terminal half survives this either way. A drafted write has nothing of
        // its own to undo (that is the point of the draft); what this restores
        // is the state of a live object that some OTHER path left ahead of the
        // durable row.
        if (captured) session.restoreDurableState(captured, pending[index]?.preserve)
        else if (this.sessions.get(session.sessionId) === session) {
          this.unobserveSessionLive(session)
          this.sessions.delete(session.sessionId)
        }
      })
      throw err
    }
    entries.forEach(({ session }, index) => {
      const inherited = pending[index]
      if (
        inherited !== undefined &&
        this.pendingVolatileSessions.get(session.sessionId)?.version === inherited.version
      ) {
        this.pendingVolatileSessions.delete(session.sessionId)
        if (this.pendingVolatileSessions.size === 0) this.clearVolatileSessionCaptureTimer()
      }
      // INSTALL THE DRAFT ON THE LIVE OBJECT, now that it is durable — the
      // write's fields become visible in memory at the same moment they become
      // visible in the row, and not one statement earlier.
      //
      // THE PRESERVE SET IS THE VOLATILE WORK THAT LANDED DURING THIS WRITE, not
      // the pending entry this write inherited. A sweep that marked `status` or
      // `machineId` dirty while the commit was in flight knows something newer
      // than this draft about those four fields, so it keeps them; everything
      // this write changed is installed regardless, because the draft was cut
      // from the same live object one statement before the commit. Nothing
      // suspends today, so the version cannot move and this installs the whole
      // draft — which is exactly what assigning onto the live object did before.
      const raced = this.pendingVolatileSessions.get(session.sessionId)
      const persisted = toPersist[index]!
      // Read before the install, fired after it: a listener with no span open runs at once and
      // must read the new status from the live object.
      const statusChanged =
        persisted.status !== session.status || persisted.machineId !== session.machineId
      const preserved =
        raced !== undefined && raced.version > installedVersion ? raced.preserve : undefined
      this.trackLiveInstall(
        session.sessionId,
        this.durableBaselineFor(session.sessionId),
        persisted,
        preserved,
      )
      session.installDurableState(persisted, preserved)
      this.commitDurableBaseline(session.sessionId, persisted)
      if (statusChanged) this.ports.onStatusChanged?.(session.sessionId)
    })
    this.publishSessionProjection(changes)
    return changes
  }

  /** Materialize one persisted row without exposing it until the caller installs it. */
  async sessionFromStoredRow(r: SessionRow, hasRuntimeTranscript = true): Promise<Session | null> {
    const init = storedSessionInit(r, r.ownerUserId ?? (await firstAdminMemberId(this.store)))
    if (!init) {
      log.warn('skipping a persisted session with an invalid agentKind', {
        sessionId: r.id,
        agentKind: r.agentKind,
      })
      return null
    }
    if (r.originKind === 'resume' && !r.conversationId) {
      log.warn('a persisted resume session has no conversationId', { sessionId: r.id })
    }
    const machineId = r.machineId
    const session = new Session({
      ...init,
      toDaemon: (msg) => this.toMachine(this.sessions.get(r.id)?.machineId ?? machineId, msg),
      sendInput: (input) =>
        this.ports.toPtyInput(this.sessions.get(r.id)?.machineId ?? machineId, input),
    })
    // Re-seed runtime-backed transcript items before the session reaches clients.
    // Terminal drivers use this durable bridge when the legacy observation path
    // is fenced; provider-file deltas can still overlap and upsert by cursor/id.
    if (hasRuntimeTranscript) await this.replayRuntimeTranscript(session)
    return session
  }

  /**
   * Apply a session's stored items (`chat_items`, its newest window, in seq order) to its
   * terminal (POD-9054). A merge, never a reset: the buffer may already hold items a live
   * delta brought since the session was built, and the store holds those too. The buffer
   * orders what it holds itself, as it does for a live delta.
   */
  private async replayRuntimeTranscript(session: Session): Promise<void> {
    const store = this.ports.store
    if (!store) return
    const items = await storedRuntimeTranscript(store.chatItems, session.sessionId)
    if (items.length > 0) session.terminal.applyRuntimeDelta(items)
  }

  /**
   * THE TRANSCRIPT OF A RESTORED PARKED SESSION, REPLAYED ON FIRST USE (POD-6160).
   * A lease restores a parked session for whatever it does (a rename, a read
   * marker, a kill), and most of that never looks at its transcript, which can
   * be thousands of stored items. So the restore records only whether there is
   * a transcript (the row's `has_transcript`, the availability its record carries), and
   * the items are replayed here the first time a reader needs them: a viewer
   * attaching or subscribing, a daemon RPC read, the prompt-title fallback.
   * Items that arrived since are in `chat_items` too, so the replay is the
   * whole transcript. Concurrent readers share one replay.
   */
  async ensureTranscript(session: Session): Promise<void> {
    const id = session.sessionId
    const running = this.replayingTranscripts.get(id)
    if (running) return await running
    if (!this.unreplayedTranscripts.has(id)) return
    const replay = (async () => {
      await this.replayRuntimeTranscript(session)
      this.unreplayedTranscripts.delete(id)
    })().finally(() => this.replayingTranscripts.delete(id))
    this.replayingTranscripts.set(id, replay)
    await replay
  }

  /** A transcript replay is in flight for this session. */
  replayingTranscript(sessionId: SessionId): boolean {
    return this.replayingTranscripts.has(sessionId)
  }

  /** Prepare off-row reads without exposing a partially installed runtime. */
  async prepareStoredSessionInstall(
    session: Session,
    offers: Awaited<ReturnType<SessionStore['sessions']['listOffers']>>,
  ): Promise<{ apply(): void }> {
    // An offer input followed is not read (`offers.input_seen_at`, POD-8050): nothing to clear.
    session.offer = offers[session.sessionId]
    if (session.resume?.value) {
      session.conversationPodiumId = await this.ports.memory.conversationPodiumId(
        { kind: 'system', id: 'session-boot-reconcile' },
        session.machineId,
        session.resume.value,
      )
    }
    return {
      apply: () => {
        this.registerSession(session)
        this.commitDurableBaseline(session.sessionId, session.captureDurableState())
        // Built from its row: the terminal columns are the row's.
        this.terminalWritten.set(session.sessionId, terminalColumnsOf(columnValuesOf(session)))
      },
    }
  }

  async installStoredSession(
    session: Session,
    offers: Awaited<ReturnType<SessionStore['sessions']['listOffers']>>,
  ): Promise<void> {
    const install = await this.prepareStoredSessionInstall(session, offers)
    install.apply()
  }

  /**
   * RESTORE ONE PARKED SESSION FROM ITS ROW AND INSTALL IT (POD-6160 D2f): what
   * the boot load does for a row, with the satellites read for this session
   * alone, so the object a lease gets is the one a restart would have built
   * (and the one its durable record describes). It writes nothing: an offer
   * input followed is read as absent (`offers.input_seen_at`, POD-8050), and a
   * parked row's status is the one it restores.
   * A session that became resident while this read wins and is returned.
   */
  async materializeStoredSession(r: SessionRow): Promise<Session | undefined> {
    return (await this.materializeStoredSessions([r])).get(r.id)
  }

  /**
   * {@link materializeStoredSession} for a set of rows, each satellite table
   * read once for the whole set (POD-7036): a reattach probe restores every
   * parked session of a machine, and one at a time that was a single-id read of
   * `offers`, `session_drafts`, the observer leases, the turn states and the
   * transcripts per session (the POD-7027 audit's finding 6). Each session is
   * restored and installed exactly as the one-row call does it.
   */
  async materializeStoredSessions(
    rows: readonly SessionRow[],
  ): Promise<Map<SessionId, Session | undefined>> {
    const out = new Map<SessionId, Session | undefined>()
    if (rows.length === 0) return out
    const ids = rows.map((r) => r.id)
    const offers = await this.store.sessions.offersOf(ids)
    const bound = await this.store.observationCheckpoints.boundOf(ids)
    for (const r of rows) {
      // The row's own flag (POD-9054): set by the session's first stored item, never cleared.
      const hasTranscript = r.hasTranscript
      // The transcript items wait for their first reader (ensureTranscript); its
      // availability is what the boot replay would have set.
      const session = await this.sessionFromStoredRow(r, false)
      if (!session) {
        out.set(r.id, undefined)
        continue
      }
      if (hasTranscript) {
        session.transcriptAvailable = true
        session.terminal.setTranscriptAvailable(true)
        markConversationBound(session)
      }
      const install = await this.prepareStoredSessionInstall(session, offers)
      const raced = this.sessions.get(r.id)
      if (raced) {
        out.set(r.id, raced)
        continue
      }
      install.apply()
      if (hasTranscript) this.unreplayedTranscripts.add(r.id)
      // The observer lease names a provider session: a conversation (POD-7757).
      if (bound.has(r.id)) markConversationBound(session)
      out.set(r.id, session)
    }
    return out
  }

  /** Drop a resident session from the process (POD-6160 D2f): memory only. */
  evictResident(session: Session): void {
    if (this.sessions.get(session.sessionId) !== session) return
    session.terminal.detachAll()
    this.unobserveSessionLive(session)
    this.sessions.delete(session.sessionId)
    this.forget(session.sessionId)
    this.ports.residentEvicted?.(session.sessionId)
  }

  /**
   * One-shot backfill (#474), called by `repairOldInstall` (installation.ts) at the start of an
   * install whose receipt is missing: name pre-upgrade historical sessions at a
   * deliberate point instead of burst-allocating inside the first listSessions.
   * The candidates are read in created_at, id order so allocation is
   * deterministic (POD-6160: from the table, not the map); a parked one is
   * restored only when it does get a ref.
   *
   * ONLY THE ROWS THAT CAN STILL GET A REF ARE READ (POD-6222). A ref-less row
   * gets one from an existing issue or from a cwd whose repo has a prefix; the
   * rest (sessions in removed worktrees, on another machine than the repo) never
   * do, and reading them on every boot grew with history. The candidates are a
   * superset (`ReposRepository.prefixedPlaces`), so each is still asked here.
   */
  async backfillBirthRefs(): Promise<void> {
    // One operation for the whole pass: each candidate asks the repos registry, which is
    // memoised per operation and read once here, not once per session (POD-8378).
    await withOwnOperation(async () => await this.backfillBirthRefsOnce())
  }

  private async backfillBirthRefsOnce(): Promise<void> {
    const places = await this.store.repos.prefixedPlaces()
    // Logged so a deployment shows whether the fallback ever runs.
    if (places === 'everywhere')
      log.info(
        'boot ref backfill reads every ref-less session: a repo prefix no registered root explains',
      )
    const candidates =
      places === 'everywhere'
        ? await this.store.sessions.sessionsWithoutRef()
        : await this.store.sessions.refBackfillCandidates(places)
    for (const row of candidates) {
      const probe = {
        refIssueId: null,
        refDraft: null,
        issueId: row.issueId ?? undefined,
        cwd: row.cwd,
        machineId: row.machineId,
      }
      if (!(await this.view.prepareRefAllocation(probe as unknown as SessionDurableState))) continue
      const allocate = async (session: Session | undefined) => {
        if (!session) return
        // Against the DRAFT [POD-3330]: the allocation assigns the ref inside the
        // transaction, so it has to assign into the state `toRow` reads.
        const draft = this.draft(session)
        const additionalWrite = await this.view.prepareRefAllocation(draft, {
          sessionId: session.sessionId,
        })
        if (additionalWrite)
          await this.persistDraft(this.ports.writers.boot, session, draft, additionalWrite)
      }
      const resident = this.sessions.get(row.id)
      if (resident || !this.ports.withSession) await allocate(resident)
      else await this.ports.withSession(row.id, 'bootRefBackfill', allocate)
    }
  }

  /**
   * BOOT RESTORES THE SESSIONS THAT RUN, AND NOTHING ELSE (POD-6160 D2g): the
   * rows whose status says a process runs or is expected back, with their
   * satellites read for those rows alone. A stopped session stays its row
   * until something uses it (`residency.ts`); no draft and no per-user state is
   * loaded here.
   */
  async loadFromStore(): Promise<void> {
    const recoveryStarted = performance.now()
    // Only the running rows are resident at boot.
    const running = await this.store.sessions.sessionsWithStatuses(['starting', 'live'])
    const storedRows = running.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : 1),
    )
    const ids = storedRows.map((r) => r.id)
    const bound = await this.store.observationCheckpoints.boundOf(ids)

    // Shared draft documents hydrate here; viewer rows remain lazy per principal.
    bootStage('sessions draft hydration', recoveryStarted)
    const rowsStarted = performance.now()
    const offers = await this.store.sessions.offersOf(ids)
    let rowReadMs = 0
    let installMs = 0
    let slice = performance.now()
    for (const r of storedRows) {
      // SQLite reads hold the event loop. On a cold disk this loop took 34 s in one piece, and
      // the supervisor kills a process that sends no heartbeat for 30 s.
      if (performance.now() - slice >= LOAD_SLICE_MS) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        slice = performance.now()
      }
      let rowStarted = performance.now()
      const session = await this.sessionFromStoredRow(r)
      rowReadMs += performance.now() - rowStarted
      rowStarted = performance.now()
      if (!session) continue
      await this.installStoredSession(session, offers)
      installMs += performance.now() - rowStarted
      // The observer lease names a provider session: a conversation (POD-7757).
      if (bound.has(r.id)) markConversationBound(session)
      // A retryable error the daemon reported LIVE restores its retry loop; the loop
      // sends nothing until the session binds again (`onSessionLive`). A state that
      // came only from replayed history stays visible but causes nothing because the
      // server restarted. The state and its mark are the session row's (POD-7682,
      // POD-7757): the server keeps no copy of the observer checkpoint to judge them.
      if (session.agentState && session.agentStateLive)
        this.autoContinue.onSessionRestored(session.sessionId, session.agentState)
      if (r.status !== session.status) await this.persist(this.ports.writers.boot, session)
    }
    log.info('boot session recovery breakdown', {
      sessions: storedRows.length,
      rowReadMs,
      installMs,
    })
    bootStage('sessions row recovery', rowsStarted)
    // The birth-ref backfill of sessions from before #474 runs once per start of an install,
    // never in a load (`repairOldInstall`, installation.ts; POD-8103).
    const queuesStarted = performance.now()
    // Queued rows survive a restart (that's their point) and are counted from
    // the table; delivery re-arms when the daemon reattaches and the sessions
    // bind. Only a queue whose session is gone is dropped (POD-6160: gone from
    // the table; a parked session is not in memory and keeps its queue).
    const queuedFor = [...(await this.store.sync.queuedMessageCounts()).keys()]
    const queueOwners = await this.store.sessions.getSessions(queuedFor)
    for (const sessionId of queuedFor) {
      const owner = queueOwners.get(sessionId)
      if (!owner || owner.deletedAt) {
        await this.store.sync.deleteQueuedMessagesForSession(sessionId)
        // The session's turn hop goes with its queue (POD-7911, design POD-7834 D6).
        await this.store.messages.clearTurnHop(sessionId)
      }
    }
    // The mutation receipts are pruned by a background job, in batches, while the
    // server runs (POD-7035), not here: one unbatched delete at boot never ran
    // on a server that stayed up, and after a long uptime it deleted hundreds of
    // megabytes on the boot path. A parked session's queue rows past their
    // horizon expire there too.
    bootStage('sessions queue sweep', queuesStarted)
  }

  /**
   * NOTHING ABOUT THIS SESSION STILL WAITS TO REACH ITS ROW (POD-6160): no write
   * queued or in flight, no baseline staged against an open span, no volatile
   * capture pending. A durable record read now is what
   * the object holds.
   */
  settled(sessionId: SessionId): boolean {
    const session = this.sessions.get(sessionId)
    if (session) this.repairRolledBack(session)
    return (
      !this.sessionWriteTail.has(sessionId) &&
      !this.pendingVolatileSessions.has(sessionId) &&
      this.stagedSessionStates.peek(sessionId) === undefined
    )
  }

  forget(sessionId: SessionId): void {
    this.liveInstalls.delete(sessionId)
    this.terminalWritten.delete(sessionId)
    this.unreplayedTranscripts.delete(sessionId)
    this.pendingVolatileSessions.delete(sessionId)
    this.capturedSessionStates.delete(sessionId)
    // Memory-only, and the staged layer goes with it: this drops a session from
    // the process, so a baseline still waiting for a commit has nothing left to
    // be the baseline OF [POD-3361]. Staged as a REMOVAL, which is how the
    // overlay spells "gone" — the in-window readers see it absent, exactly as
    // the splice this replaced made them, and the promotion's delete is a no-op
    // against the line above.
    if (this.stagedSessionStates.peek(sessionId)) this.stagedSessionStates.set(sessionId, undefined)
    if (this.pendingVolatileSessions.size === 0) this.clearVolatileSessionCaptureTimer()
  }
}

/** A status of the running set: `starting` or `live`. */
const runningStatus = (status: Session['status'] | undefined): boolean =>
  status === 'starting' || status === 'live'
