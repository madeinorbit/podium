/**
 * THE SESSIONS THIS DAEMON HOLDS (POD-7684; ADR 15 D2, D4, D5).
 *
 * The daemon keeps one row per session it is responsible for in its own database
 * (`db/held-sessions.ts`) and acts on it without the server:
 *
 * - A start or a server-ordered reattach is held when the frame is received, before anything is
 *   launched (`holdSpawn`, `holdReattach`); a kill, a retire or the server's park command
 *   (`session.park`, POD-7756) releases it (`release`).
 * - Every outbound frame passes {@link HeldSessions.observe} and {@link HeldSessions.intercept}
 *   in the frame sink. A `bind` marks the row running with its facts and carries the observer
 *   generation the daemon uses. The end of a held session (`agentExit`, `spawnError`,
 *   `reattachFailed`) removes the row and stores a durable `sessionEnded` report in one
 *   transaction; the frame itself goes no further. A frame of a session the daemon does not
 *   hold passes as before.
 * - At daemon start, {@link HeldSessions.recoverAll} picks every held session up again, the most
 *   recently active first, with or without a link. A link-only reconnect recovers nothing.
 * - After every connect the server asks for the list once; {@link HeldSessions.answer} builds it
 *   off the connect path.
 * - The daemon's hibernation (POD-7681) parks or retires a running session: {@link
 *   HeldSessions.beginParking} marks it `parking` with the end, {@link HeldSessions.finishParking}
 *   stores that end once the process is gone. The process's own exit is then not reported as
 *   `exited`. A row found `parking` at daemon start is finished, not recovered.
 * - An `exited` end says whether the agent's turn had ended (POD-7757): the stored observer
 *   checkpoint had an end-of-turn mark that was not closing, and nothing was typed into the
 *   session after it ({@link HeldSessions.typed} keeps the time of each session's last input).
 * - An agent that ends with an error of its own within seconds of its start is a failed start
 *   (POD-9360, `start-failure.ts`): {@link HeldSessions.failsItsStart} says so, and the text its
 *   terminal gave ({@link HeldSessions.startFailed}) is the end's message.
 */

import { createLogger } from '@podium/logger'
import { asSessionId, type SessionId } from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'
import type {
  DaemonMessage,
  HeldSessionBind,
  HeldSessionEntry,
  MachineSessionsHeldMessage,
  SessionEnd,
} from '@podium/protocol/daemon'
import type {
  HeldSessionRecord,
  HeldSessionStore,
  ObservationCheckpointStore,
  ParkingEnd,
} from '../db'
import type { ReattachControl, SpawnControl } from '../session-observers'
import { isOwnFailure, START_FAILURE_WINDOW_MS, startFailureText } from './start-failure'

const log = createLogger('daemon:held-sessions')

/** The size a recovery hands the screen parser when the row holds none; never applied. */
const NOMINAL_RECOVERY_GEOMETRY = { cols: 80, rows: 24 } as const

/** What a recovery waits for while the session's credential has not arrived. */
export const WAITING_FOR_ACCESS = 'waiting for the session’s credential from the server'
/** What a recovery is doing before it bound. */
export const RECOVERING_AFTER_RESTART = 'picking the session up again after Podium restarted'

export interface HeldSessionsDeps {
  readonly store: HeldSessionStore
  readonly checkpoints?: ObservationCheckpointStore
  /** The observer generation the session's binding holds. */
  readonly bindingGeneration: (sessionId: SessionId) => Promise<number | undefined>
  /** The durable labels alive in the durable host. */
  readonly durableLabels: () => Promise<readonly string[]>
  /** The sessions with a binding on this machine. */
  readonly boundSessionIds: () => Promise<readonly string[]>
  /** Whether a process of the session still runs. */
  readonly alive: (sessionId: SessionId) => Promise<boolean>
  readonly labelFor: (sessionId: SessionId) => string
  readonly access: {
    needsAccess(sessionId: SessionId): boolean
    beginRecovery(sessionId: SessionId): void
    endRecovery(sessionId: SessionId): void
  }
  /** Run the recovery of one session (`recoverHeldSession`). */
  readonly recover: (msg: ReattachControl) => Promise<void>
  /**
   * Whether the session's terminal output carries pictures now (`picturesActive`). Never read
   * from the held bind: a session recovered before the link was up bound while no server could
   * accept pictures yet (POD-9264).
   */
  readonly picturesActive: (sessionId: SessionId) => boolean
  /** The transport, for the list. */
  readonly send: (message: DaemonMessage) => void
  /** Finish a session found `parking` at daemon start: end its process, report its end. */
  readonly finishParked?: (sessionId: SessionId) => Promise<void>
  /** The session's end is about to be stored: what must be reported before it goes now. */
  readonly ending?: (sessionId: SessionId) => void
  /** The daemon no longer holds the session: released by a stop, or parked (POD-7679). */
  readonly gone?: (sessionId: SessionId) => void
  readonly now?: () => number
}

/** How a held session's start or recovery came out, as the frame sink saw it (POD-7680). */
export type HeldOutcome =
  | { readonly kind: 'bound'; readonly cwd: string }
  | { readonly kind: 'ended'; readonly end: SessionEnd }
  /** A stop released this session, or a run took over its interrupted start for retry. */
  | { readonly kind: 'released'; readonly retry?: true }

export class HeldSessions {
  /** Sessions this daemon parked whose process exit may still come: it is not an `exited`. */
  private readonly selfParked = new Set<string>()
  /**
   * When each session was last typed into, in memory: a daemon restart forgets it, and input
   * after the restart is recorded again.
   */
  private readonly lastTypedAtMs = new Map<string, number>()
  /** What a failed start's terminal said, until its exit frame comes (POD-9360). */
  private readonly startFailures = new Map<string, string>()
  private readonly missingChecks = new Map<SessionId, (label: string) => Promise<boolean>>()
  private readonly outcomeListeners = new Set<
    (sessionId: SessionId, outcome: HeldOutcome) => void
  >()

  constructor(private readonly deps: HeldSessionsDeps) {}

  /** Input reached the session's process (POD-7757): one map write, nothing read. */
  typed(sessionId: SessionId): void {
    this.lastTypedAtMs.set(sessionId, (this.deps.now ?? Date.now)())
  }

  /**
   * Whether an exit with `code` now is the failure of the session's start (POD-9360): an agent's
   * own error within seconds of it. Never for a shell or a sign-in pane, whose person sees the
   * terminal, nor for a session this daemon is parking. `openedAtMs` is when the ended terminal
   * was opened: one from before the start was the process a restart replaced.
   */
  failsItsStart(sessionId: SessionId, code: number, openedAtMs: number): boolean {
    if (!isOwnFailure(code) || this.selfParked.has(sessionId)) return false
    const row = this.holding(sessionId)
    if (!row || row.agentKind === 'shell' || row.purpose === 'login') return false
    if (row.state !== 'starting' && row.state !== 'running') return false
    const startedAt = row.createdAtMs ?? 0
    const age = (this.deps.now ?? Date.now)() - startedAt
    return openedAtMs >= startedAt && age < START_FAILURE_WINDOW_MS
  }

  /** The exit frame that follows is a failed start, with what the program said. */
  startFailed(sessionId: SessionId, code: number, words: string | undefined): void {
    this.startFailures.set(sessionId, startFailureText(code, words))
  }

  /**
   * Whether the session's turn had ended when its process exited: its stored checkpoint has an
   * end-of-turn mark that is not closing, and nothing was typed after the turn ended (the
   * state's `since`, the time of its last phase change). False for a session this daemon
   * observes no turns for: the end report then carries no flag and the parent is told.
   */
  private turnHadEnded(sessionId: SessionId): boolean {
    const typedAt = this.lastTypedAtMs.get(sessionId)
    this.lastTypedAtMs.delete(sessionId)
    if (!this.deps.checkpoints) return false
    let lease: ReturnType<ObservationCheckpointStore['read']>
    try {
      lease = this.deps.checkpoints.read(sessionId)
    } catch {
      return false
    }
    const checkpoint = lease?.checkpoint
    if (!checkpoint || !turnIsOver(checkpoint)) return false
    if (typedAt === undefined) return true
    const endedAt = Date.parse(checkpoint.turnState.since)
    return Number.isFinite(endedAt) && typedAt <= endedAt
  }

  /** The session's held row, if this daemon holds it. */
  holding(sessionId: SessionId): HeldSessionRecord | undefined {
    try {
      return this.deps.store.read(sessionId)
    } catch (err) {
      log.warn('could not read a held session', { err, sessionId })
      return undefined
    }
  }

  /**
   * Hear how each held session's start or recovery comes out: its bind, or its end. Returns the
   * unsubscribe. A `session.run` command waits on it (POD-7680).
   */
  onOutcome(listener: (sessionId: SessionId, outcome: HeldOutcome) => void): () => void {
    this.outcomeListeners.add(listener)
    return () => this.outcomeListeners.delete(listener)
  }

  /** A run waiting on this recovery may take over if there is no terminal to attach. */
  onMissing(sessionId: SessionId, canRetry: (label: string) => Promise<boolean>): () => void {
    this.missingChecks.set(sessionId, canRetry)
    return () => {
      if (this.missingChecks.get(sessionId) === canRetry) this.missingChecks.delete(sessionId)
    }
  }

  /** Release an interrupted start to its waiting command without reporting a session end.
   * A stop, bind or other end during the process probe supersedes this recovery. */
  async retryMissing(sessionId: SessionId, label: string): Promise<boolean> {
    const check = this.missingChecks.get(sessionId)
    if (!check) return false
    const retry = await check(label).catch(() => false)
    if (this.missingChecks.get(sessionId) !== check) return true
    if (!retry) return false
    this.deps.store.release(sessionId)
    this.deps.access.endRecovery(sessionId)
    this.announce(sessionId, { kind: 'released', retry: true })
    return true
  }

  private announce(sessionId: SessionId, outcome: HeldOutcome): void {
    this.missingChecks.delete(sessionId)
    for (const listener of this.outcomeListeners) {
      try {
        listener(sessionId, outcome)
      } catch (err) {
        log.warn('a held session outcome listener threw', { err, sessionId })
      }
    }
  }

  /** A start was accepted: hold the session as `starting`, before anything is launched. */
  holdSpawn(msg: SpawnControl): void {
    this.selfParked.delete(msg.sessionId)
    this.startFailures.delete(msg.sessionId)
    this.guard('hold a start', msg.sessionId, () =>
      this.deps.store.hold({
        sessionId: msg.sessionId,
        durableLabel: msg.durableLabel ?? this.deps.labelFor(msg.sessionId),
        agentKind: msg.agentKind,
        cwd: msg.cwd,
        state: 'starting',
        ...(msg.requestedDriverId ? { requestedDriverId: msg.requestedDriverId } : {}),
        ...(msg.resume ? { resume: msg.resume } : {}),
        geometry: msg.geometry,
        createdAtMs: (this.deps.now ?? Date.now)(),
        ...(msg.observationGeneration ? { observerGeneration: msg.observationGeneration } : {}),
        ...(msg.loginHarness ? { purpose: 'login' as const } : {}),
      }),
    )
  }

  /** The server ordered the session picked up again: hold it as `recovering`. */
  holdReattach(msg: ReattachControl): void {
    this.selfParked.delete(msg.sessionId)
    this.guard('hold a reattach', msg.sessionId, () =>
      this.deps.store.hold({
        sessionId: msg.sessionId,
        durableLabel: msg.durableLabel,
        agentKind: msg.agentKind,
        cwd: msg.cwd,
        state: 'recovering',
        ...(msg.requestedDriverId ? { requestedDriverId: msg.requestedDriverId } : {}),
        ...(msg.resume ? { resume: msg.resume } : {}),
        ...(msg.pathHint ? { pathHint: msg.pathHint } : {}),
        ...(msg.createdAtMs !== undefined ? { createdAtMs: msg.createdAtMs } : {}),
        ...(msg.observationGeneration ? { observerGeneration: msg.observationGeneration } : {}),
      }),
    )
  }

  /** The server stopped the session: the daemon no longer holds it; nothing is reported. */
  release(sessionId: SessionId): void {
    this.deps.access.endRecovery(sessionId)
    const held = this.holding(sessionId) !== undefined
    this.guard('release', sessionId, () => this.deps.store.release(sessionId))
    this.deps.gone?.(sessionId)
    if (held) this.announce(sessionId, { kind: 'released' })
  }

  /** Whether the daemon holds a row for the session; a row that cannot be read is none. */
  holds(sessionId: SessionId): boolean {
    try {
      return this.deps.store.read(sessionId) !== undefined
    } catch (err) {
      log.warn('could not read a held session', { err, sessionId })
      return false
    }
  }

  /** Every held session, the most recently active first (the hibernation decider's pool). */
  rows(): HeldSessionRecord[] {
    try {
      return this.deps.store.list()
    } catch (err) {
      log.warn('could not read the held sessions', { err })
      return []
    }
  }

  /** A person typed into the session (POD-7681). */
  markTyped(sessionId: SessionId): void {
    this.guard('mark a session typed into', sessionId, () => this.deps.store.markTyped(sessionId))
  }

  /** The VM loses even durable terminal masters. Use the normal two-phase
   * park so the process exit cannot turn a resumable session into an error. */
  async stopForSleep(
    endProcess: (id: SessionId, label: string) => Promise<boolean>,
  ): Promise<boolean> {
    const rows = this.deps.store.list()
    if (rows.some((row) => row.state !== 'running')) return false
    const ends = await Promise.allSettled(
      rows.map(async (row) => {
        const sessionId = asSessionId(row.sessionId)
        if (!this.beginParking(sessionId, { kind: 'parked', because: 'cloud-sleep' })) return false
        if (!(await endProcess(sessionId, row.durableLabel))) return false
        // An exit frame may already have finished this park.
        return this.finishParking(sessionId) || !this.holds(sessionId)
      }),
    )
    return ends.every((end) => end.status === 'fulfilled' && end.value)
  }

  /** The daemon's hibernation chose a running session: mark it `parking` with its end. */
  beginParking(sessionId: SessionId, end: ParkingEnd): boolean {
    try {
      return this.deps.store.markParking(sessionId, end)
    } catch (err) {
      log.warn('could not mark a held session parking', { err, sessionId })
      return false
    }
  }

  /** The parked process is gone: remove the row and store its end report. */
  finishParking(sessionId: SessionId): boolean {
    let report: ReturnType<HeldSessionStore['finishParking']>
    this.deps.ending?.(sessionId)
    try {
      report = this.deps.store.finishParking(sessionId)
    } catch (err) {
      // The row stays `parking`, and the next pass or start finishes it.
      log.warn('could not store the end of a parked session', { err, sessionId })
      return false
    }
    if (!report) return false
    this.selfParked.add(sessionId)
    log.info('held session parked', { sessionId, end: report.end.kind })
    this.deps.gone?.(sessionId)
    return true
  }

  /** Passive facts from outbound frames: the applied size and the conversation's reference. */
  observe(message: DaemonMessage): void {
    if (message.type === 'geometryApplied') {
      this.guard('store a size', message.sessionId, () =>
        this.deps.store.setGeometry(message.sessionId, message.geometry),
      )
    } else if (message.type === 'sessionResumeRef') {
      this.guard('store a resume reference', message.sessionId, () =>
        this.deps.store.setResume(message.sessionId, message.resume),
      )
    }
  }

  /**
   * The frame to send in place of `message`, or `undefined` when it goes no further: a held
   * session's end is replaced by its durable report, which this sends itself.
   */
  intercept(message: DaemonMessage): DaemonMessage | undefined {
    switch (message.type) {
      case 'bind':
        return this.bound(message)
      case 'agentExit': {
        const turnHadEnded = this.turnHadEnded(message.sessionId)
        const failure = this.startFailures.get(message.sessionId)
        this.startFailures.delete(message.sessionId)
        if (failure !== undefined) {
          return this.ended(message, { kind: 'start-failed', message: failure })
        }
        return this.ended(message, {
          kind: 'exited',
          code: message.code,
          // Only a turn that had ended is flagged; any other exit tells the parent.
          ...(turnHadEnded ? { turnHadEnded: true } : {}),
        })
      }
      case 'spawnError':
        return this.ended(message, { kind: 'start-failed', message: message.message })
      case 'reattachFailed':
        return this.ended(message, { kind: 'recovery-failed', reason: message.reason })
      default:
        return message
    }
  }

  private bound(message: Extract<DaemonMessage, { type: 'bind' }>): DaemonMessage {
    const sessionId = message.sessionId
    let row: HeldSessionRecord | undefined
    try {
      row = this.deps.store.read(sessionId)
      if (!row) return message
      this.deps.access.endRecovery(sessionId)
      const facts: HeldSessionBind = {
        cmd: message.cmd,
        cwd: message.cwd,
        agentKind: message.agentKind,
        ...(message.geometry ? { geometry: message.geometry } : {}),
        ...(message.pictures ? { pictures: message.pictures } : {}),
        ...(message.driverId ? { driverId: message.driverId } : {}),
        ...(message.requestedDriverId ? { requestedDriverId: message.requestedDriverId } : {}),
        ...(message.configureFields ? { configureFields: message.configureFields } : {}),
        ...(message.attachKinds ? { attachKinds: message.attachKinds } : {}),
      }
      this.deps.store.bound(sessionId, facts, message.observerGeneration)
    } catch (err) {
      log.warn('could not store a bind', { err, sessionId })
      if (row) this.announce(sessionId, { kind: 'bound', cwd: message.cwd })
      return message
    }
    this.announce(sessionId, { kind: 'bound', cwd: message.cwd })
    const generation = Math.max(row.observerGeneration ?? 0, message.observerGeneration ?? 0)
    return generation > 0 ? { ...message, observerGeneration: generation } : message
  }

  private ended(
    message: Extract<DaemonMessage, { type: 'agentExit' | 'spawnError' | 'reattachFailed' }>,
    end: SessionEnd,
  ): DaemonMessage | undefined {
    const sessionId = message.sessionId
    this.deps.access.endRecovery(sessionId)
    // A session this daemon parked (POD-7681): its exit is the park, which reports itself.
    if (message.type === 'agentExit') {
      if (this.selfParked.delete(sessionId)) return undefined
      let parking = false
      try {
        parking = this.deps.store.read(sessionId)?.state === 'parking'
      } catch {
        parking = false
      }
      if (parking) return this.finishParking(sessionId) ? undefined : message
    }
    let report: ReturnType<HeldSessionStore['end']>
    this.deps.ending?.(sessionId)
    try {
      report = this.deps.store.end(sessionId, end)
    } catch (err) {
      // The row stays, and the next start judges the session again. The frame goes as before.
      log.warn('could not store the end of a held session', { err, sessionId })
      this.announce(sessionId, { kind: 'ended', end })
      return message
    }
    if (!report) return message
    log.info('held session ended', { sessionId, end: end.kind })
    this.announce(sessionId, { kind: 'ended', end })
    return undefined
  }

  /**
   * PICK EVERY HELD SESSION UP AGAIN, at daemon start (D2): the most recently active first. Each
   * runs the recovery a reattach runs; the durable host's gate limits how many attach at once,
   * as it does today. Returns when every recovery has settled.
   */
  async recoverAll(): Promise<void> {
    let rows: HeldSessionRecord[]
    try {
      rows = this.deps.store.list()
    } catch (err) {
      log.error('could not read the held sessions', { err })
      return
    }
    if (rows.length === 0) return
    log.info('recovering held sessions', { count: rows.length })
    const runs: Promise<void>[] = []
    for (const row of rows) {
      const sessionId = asSessionId(row.sessionId)
      // A park the previous daemon began (POD-7681) is finished, not picked up again.
      if (row.state === 'parking') {
        if (this.deps.finishParked) runs.push(this.deps.finishParked(sessionId))
        continue
      }
      this.guard('mark a recovery', sessionId, () =>
        this.deps.store.setState(sessionId, 'recovering', RECOVERING_AFTER_RESTART),
      )
      runs.push(this.recoverOne(row))
    }
    await Promise.allSettled(runs)
  }

  private async recoverOne(row: HeldSessionRecord): Promise<void> {
    const sessionId = asSessionId(row.sessionId)
    try {
      const lease = this.deps.checkpoints?.read(sessionId)
      const known = Math.max(
        row.observerGeneration ?? 0,
        (await this.deps.bindingGeneration(sessionId)) ?? 0,
        lease?.observerGeneration ?? 0,
      )
      const generation = known + 1
      this.deps.store.raiseGeneration(sessionId, generation)
      const driver = row.boundDriverId ?? row.requestedDriverId
      const msg: ReattachControl = {
        type: 'reattach',
        sessionId,
        durableLabel: row.durableLabel,
        agentKind: row.agentKind as ReattachControl['agentKind'],
        cwd: row.cwd,
        lastKnownGeometry: row.geometry ?? NOMINAL_RECOVERY_GEOMETRY,
        ...(row.resume ? { resume: row.resume } : {}),
        ...(row.pathHint ? { pathHint: row.pathHint } : {}),
        ...(row.createdAtMs !== undefined ? { createdAtMs: row.createdAtMs } : {}),
        ...(driver ? { requestedDriverId: driver } : {}),
        observationGeneration: generation,
        ...(lease
          ? {
              observationBindingVersion: Math.max(1, lease.bindingVersion),
              observationProviderSessionId: lease.providerSessionId,
            }
          : {}),
      }
      // A process start of this recovery waits for the credential without a time limit.
      this.deps.access.beginRecovery(sessionId)
      await this.deps.recover(msg)
    } catch (err) {
      log.warn('recovery of a held session failed', { err, sessionId })
      this.intercept({
        type: 'reattachFailed',
        sessionId,
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /** A recovery's process start began waiting for the credential. */
  awaitingAccess(sessionId: SessionId): void {
    this.guard('mark a wait for the credential', sessionId, () =>
      this.deps.store.setState(sessionId, 'recovering', WAITING_FOR_ACCESS),
    )
  }

  /** Answer the server's request, off the connect path. */
  answer(requestId: string): void {
    const timer = setTimeout(() => {
      void this.list(requestId)
        .then((message) => this.deps.send(message))
        .catch((err) => log.warn('could not list the held sessions', { err }))
    }, 0)
    timer.unref?.()
  }

  /** The list: every held session, and the labels alive here that belong to none. */
  async list(requestId: string): Promise<MachineSessionsHeldMessage> {
    // One moment of one database, with no await between: a session is held, or its end waits, or
    // the server confirmed its end.
    const rows = this.deps.store.list()
    const endsWaiting = this.deps.store.endsWaiting().map((id) => asSessionId(id))
    const held = new Set(rows.map((row) => row.durableLabel))
    const heldIds = new Set(rows.map((row) => row.sessionId))
    const sessions: HeldSessionEntry[] = rows.map((row) => {
      const sessionId = asSessionId(row.sessionId)
      return {
        sessionId,
        durableLabel: row.durableLabel,
        state: row.state,
        ...(row.reason ? { reason: row.reason } : {}),
        ...(row.state === 'running' && row.bind ? { bind: this.bindNow(sessionId, row.bind) } : {}),
        ...(row.observerGeneration ? { observerGeneration: row.observerGeneration } : {}),
        ...(this.deps.access.needsAccess(sessionId) ? { needsAccess: true as const } : {}),
      }
    })
    const other = new Set<string>()
    for (const label of await this.deps.durableLabels()) if (!held.has(label)) other.add(label)
    // A session alive here that the daemon does not hold (a process this daemon's database never
    // recorded, such as one started before it existed): its label, so the server can order it
    // picked up again rather than read it as lost.
    for (const id of await this.deps.boundSessionIds()) {
      if (heldIds.has(id)) continue
      const sessionId = asSessionId(id)
      const label = this.deps.labelFor(sessionId)
      if (held.has(label) || other.has(label)) continue
      if (await this.deps.alive(sessionId).catch(() => false)) other.add(label)
    }
    return {
      type: 'machineSessionsHeld',
      requestId,
      sessions,
      otherDurableLabels: [...other],
      ...(endsWaiting.length > 0 ? { endsWaiting } : {}),
    }
  }

  /** The held facts as the bind stated them; whether there are pictures is read now. */
  private bindNow(
    sessionId: SessionId,
    { pictures: _pictures, ...facts }: HeldSessionBind,
  ): HeldSessionBind {
    return this.deps.picturesActive(sessionId) ? { ...facts, pictures: true } : facts
  }

  private guard(what: string, sessionId: string, fn: () => unknown): void {
    try {
      fn()
    } catch (err) {
      // A record that cannot be written leaves the session alone; it is never a reason to stop.
      log.warn(`could not ${what} for a held session`, { err, sessionId })
    }
  }
}

/**
 * A checkpoint whose turn is over: it has an end-of-turn mark (a terminal fence) that is not
 * closing, on a turn that is idle, errored or ended.
 */
function turnIsOver(checkpoint: SessionObservationCheckpointV1): boolean {
  const fence = checkpoint.terminalFence
  if (!fence || fence.closing) return false
  return ['idle', 'errored', 'ended'].includes(checkpoint.turnState.phase)
}
