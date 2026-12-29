/**
 * HIBERNATION DECIDED ON THE DAEMON (POD-7681; ADR 15 D1, D2, D4).
 *
 * The daemon decides by itself which idle sessions on its machine to park or retire, link or no
 * link, and reports each action as `sessionEnded` with the end `parked` or `retired` and the rule
 * that fired. The server only applies the report.
 *
 * - THE POLICY is the machine setting `hibernation` (the workspace's `HibernationPolicy`). A
 *   daemon that holds none parks nothing. While it is enabled the daemon samples the host on its
 *   own 5 s timer and runs one decider pass per sample; the sample goes nowhere (the topic sample
 *   people watch is separate and takes `idleCapUnmet` from the last pass).
 * - THE SLOW FACTS are the session setting `hibernation-session`, one per running session.
 * - WHAT THE DAEMON KNOWS ITSELF: the activity clocks (`activity.ts`, whose last input and output
 *   are the activity keeper's, POD-7679), the agent state, the held
 *   row (resume reference, purpose, ever typed, bound driver), the viewers, readiness
 *   (`readiness.ts`).
 * - A PARK: the held row is marked `parking` with its end; the process is ended
 *   (`end-process.ts`); then the row goes and the end report is stored, in one
 *   transaction (`HeldSessions.finishParking`). A row found `parking` after a restart, or whose
 *   process did not confirm its end, is finished from the process end on the next pass.
 * - With the link down it keeps working from the last policy and facts it stored.
 */
import { canonicalDriverId, driverFamilyForId } from '@podium/harness'
import { HEADLESS_DRIVER_ID } from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import {
  type AgentState,
  asSessionId,
  type HibernationPolicy,
  type ResumeRef,
  type SessionId,
  stillAtWork,
} from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'
import {
  HIBERNATION_SESSION_SETTING_KEY,
  HIBERNATION_SETTING_KEY,
  HibernationSessionFacts,
  HibernationSettingValue,
  type ParkReason,
} from '@podium/protocol/daemon'
import type { AgentStateOwner } from '../agent-state/owner'
import type { HeldSessionRecord, ParkingEnd } from '../db'
import type { HeldSessions } from '../held-sessions'
import type { SessionActivityKeeper } from '../session-activity'
import type { DaemonSettings } from '../settings'
import { SessionActivity } from './activity'
import {
  type DeciderSample,
  type DeciderSession,
  HibernationDecider,
  UNKNOWN_PHASE_MIN_QUIET_MS,
} from './decider'
import { ParkReadiness } from './readiness'

const log = createLogger('daemon:hibernation')

/** How often the daemon samples while the policy is enabled. */
export const HIBERNATION_SAMPLE_INTERVAL_MS = 5_000
/** How long a session found at work beyond its turn is left alone before it is asked again: the
 *  answer is read from up to 4 MiB of the engine's output, and a pass runs every 5 s. */
export const WORK_BEYOND_TURN_RECHECK_MS = 5 * 60_000

/**
 * How long a session found without its conversation is not looked at again, unless it worked
 * meanwhile: a pass runs every five seconds, and a look for a missing file searches every folder
 * the harness has.
 */
export const RESUMABLE_RECHECK_MS = 10 * 60_000

export interface HibernationDeps {
  readonly settings: Pick<DaemonSettings, 'registerSettingHandler' | 'currentSetting'>
  /** This machine's id: the scope of the policy setting. */
  readonly machineId: () => string
  readonly held: Pick<HeldSessions, 'beginParking' | 'finishParking' | 'markTyped' | 'rows'>
  /** The real last input and output of each session (POD-7679). Absent (tests): none. */
  readonly activity?: Pick<SessionActivityKeeper, 'times'>
  readonly agentState?: Pick<AgentStateOwner, 'readAgent' | 'onChange'>
  readonly checkpointOf: (sessionId: SessionId) => SessionObservationCheckpointV1 | null | undefined
  readonly deliveriesInFlight: () => ReadonlySet<string>
  /** The rows the session's live delivery queue holds; undefined when it has no driver here. */
  readonly heldDeliveries?: (sessionId: SessionId) => readonly string[] | undefined
  /**
   * Whether a protocol-driven session is at work although its turn ended (POD-9322): a background
   * command or subagent. `undefined` when its driver cannot tell.
   */
  readonly workBeyondTurn?: (sessionId: SessionId) => Promise<boolean | undefined>
  /** The host numbers of one pass. */
  readonly sample: () => DeciderSample
  /** End the session's process; true once it is confirmed gone. */
  readonly endProcess: (sessionId: SessionId) => Promise<boolean>
  /**
   * The session's input box holds sends this daemon typed that never submitted
   * (POD-9033). Ending the process would discard them. On 2026-12-12,
   * a session was stopped with 28 messages still in
   * its box. Such a session is not parked. Anything else in the box, a
   * person's draft or a prompt suggestion, does not hold it. Absent: no input
   * evidence, as before.
   */
  readonly inputHeld?: (sessionId: SessionId) => Promise<boolean>
  /**
   * Whether the session's harness could take its conversation up again (POD-9290). A park ends the
   * process, and a session whose transcript is gone lives in that process alone: it would come
   * back knowing nothing. It keeps running and counts as protected. A person's own stop does not
   * ask. Absent (tests): every session can.
   */
  readonly resumable?: (session: {
    readonly sessionId: SessionId
    readonly agentKind: string
    readonly cwd: string
    readonly resume: ResumeRef
  }) => Promise<boolean>
  readonly clientTerminals?: {
    close(sessionId: SessionId): Promise<void>
    reclaimUnwatched(): Promise<unknown> | unknown
  }
  readonly intervalMs?: number
  readonly now?: () => number
}

export interface Hibernation {
  /** A person typed into the session: "ever typed" (the input clock is the activity keeper's). */
  input(sessionId: SessionId): void
  /** An outbound frame: a `bind` is a start, a wake or a recovery. */
  observe(message: { type: string; sessionId?: string }): void
  /** `sessionPriority.nativeView` for the session. */
  nativeView(sessionId: SessionId, watched: boolean): void
  /** The observer looked at the session's transcript (`emitLiveConfirmation`). */
  look(sessionId: SessionId, signature: string): void
  /** Finish a session found `parking` (a restart): end its process, then report the end. */
  finishParked(sessionId: SessionId): Promise<void>
  /** The idle sessions over the policy's target that nothing could park, from the last pass. */
  idleCapUnmet(): number | undefined
  /** One pass now (tests and the timer). */
  pass(): Promise<void>
  close(): void
}

/** The session runs behind a protocol driver that keeps its process between turns. */
function protocolDriven(row: HeldSessionRecord | undefined): boolean {
  const driverId = row?.boundDriverId ?? row?.requestedDriverId
  if (!driverId || canonicalDriverId(driverId) === HEADLESS_DRIVER_ID) return false
  return driverFamilyForId(driverId) === 'server'
}

export function createHibernation(deps: HibernationDeps): Hibernation {
  const now = deps.now ?? Date.now
  const intervalMs = deps.intervalMs ?? HIBERNATION_SAMPLE_INTERVAL_MS
  const activity = new SessionActivity(
    (sessionId) =>
      deps.activity?.times(sessionId) ?? { lastInputAtMs: undefined, lastOutputAtMs: undefined },
    now,
  )
  const rowsById = (): Map<SessionId, HeldSessionRecord> =>
    new Map(deps.held.rows().map((row) => [asSessionId(row.sessionId), row]))
  let rowsCache: Map<SessionId, HeldSessionRecord> | undefined
  const rowOf = (sessionId: SessionId): HeldSessionRecord | undefined =>
    (rowsCache ?? rowsById()).get(sessionId)
  // Each rule and readiness share one owner read per session in this pass. A change during
  // an async check invalidates the entry immediately, before we can commit a park.
  const passStates = new Map<SessionId, AgentState | undefined>()
  const readiness = new ParkReadiness({
    agentKindOf: (sessionId) => rowOf(sessionId)?.agentKind,
    checkpointOf: deps.checkpointOf,
    protocolDriven: (sessionId) => protocolDriven(rowOf(sessionId)),
    agentStateOf: (id) => passStates.get(id),
    ...(deps.heldDeliveries ? { heldDeliveries: deps.heldDeliveries } : {}),
    deliveriesInFlight: deps.deliveriesInFlight,
    lastActivityAt: (sessionId) =>
      activity.lastActivityAt(sessionId, rowOf(sessionId)?.lastActiveAt ?? 0),
    now,
  })
  /** Sessions found at work beyond their turn, and when. */
  const workingAt = new Map<SessionId, number>()
  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<void> | undefined
  let capUnmet: number | undefined
  let closed = false

  const policy = (): HibernationPolicy | undefined => {
    const held = deps.settings.currentSetting('machine', deps.machineId(), HIBERNATION_SETTING_KEY)
    if (!held) return undefined
    const parsed = HibernationSettingValue.safeParse(held.value)
    return parsed.success ? parsed.data : undefined
  }

  const factsOf = (sessionId: SessionId): HibernationSessionFacts | undefined => {
    const held = deps.settings.currentSetting('session', sessionId, HIBERNATION_SESSION_SETTING_KEY)
    if (!held) return undefined
    const parsed = HibernationSessionFacts.safeParse(held.value)
    return parsed.success ? parsed.data : undefined
  }

  /** The running sessions as the decider reads them. */
  const sessions = (): DeciderSession[] => {
    const out: DeciderSession[] = []
    for (const row of rowsCache?.values() ?? rowsById().values()) {
      if (row.state !== 'running') continue
      const sessionId = asSessionId(row.sessionId)
      const facts = factsOf(sessionId)
      // A session without its facts yet is protected the way the server's sweep protected one it
      // could not read: it keeps running until they arrive.
      if (!facts) continue
      activity.held(sessionId, facts.heldByDevice)
      const clocks = activity.facts(sessionId, row.lastActiveAt)
      const driverId = row.boundDriverId ?? row.requestedDriverId
      const driverFamily = driverId ? driverFamilyForId(driverId) : undefined
      const wakeAtMs = facts.wakeAt === null ? undefined : Date.parse(facts.wakeAt)
      if (!passStates.has(sessionId))
        passStates.set(sessionId, deps.agentState?.readAgent(sessionId))
      const agentState = passStates.get(sessionId)
      out.push({
        sessionId,
        agentKind: row.agentKind,
        hasInput: row.everTyped,
        heldByTab: facts.heldByDevice,
        watched: clocks.watched,
        purpose:
          row.purpose === 'login' ? 'login' : driverFamily === 'server' ? 'attach-tui' : 'shell',
        lastHeldAtMs: clocks.lastHeldAtMs,
        lastUnwatchedAtMs: clocks.lastUnwatchedAtMs,
        ...(row.resume ? { resume: row.resume } : {}),
        ...(agentState ? { agentState } : {}),
        lastActiveAt: new Date(clocks.lastActiveAtMs).toISOString(),
        lastResumedAtMs: clocks.lastResumedAtMs,
        lastInputAtMs: clocks.lastInputAtMs,
        lastOutputAtMs: clocks.lastOutputAtMs,
        ...(driverFamily ? { driverFamily } : {}),
        ...(facts.issue === 'none' ? {} : { issueClosed: facts.issue === 'closed' }),
        ...(wakeAtMs !== undefined && Number.isFinite(wakeAtMs) ? { wakeAtMs } : {}),
        childrenRunning: facts.childrenRunning,
      })
    }
    return out
  }

  /**
   * Whether ending a protocol-driven session now could cut work its idle state does not show.
   * Where the driver cannot tell, a session is spared until it has been quiet as long as one whose
   * state is unknown. A confirmed wait is subject to the same backstop as the owner's count.
   */
  const mayStillWork = async (sessionId: SessionId, backstop: boolean): Promise<boolean> => {
    if (!protocolDriven(rowOf(sessionId))) return false
    const foundAt = workingAt.get(sessionId)
    if (!backstop && foundAt !== undefined && now() - foundAt < WORK_BEYOND_TURN_RECHECK_MS)
      return true
    const works = await deps.workBeyondTurn?.(sessionId).catch(() => undefined)
    if (works === undefined) {
      const state = passStates.get(sessionId)
      if (backstop && state && stillAtWork(state)) return false
      const quietSince = activity.lastActivityAt(sessionId, rowOf(sessionId)?.lastActiveAt ?? 0)
      return now() - quietSince < UNKNOWN_PHASE_MIN_QUIET_MS
    }
    if (works && !backstop) {
      if (foundAt === undefined) {
        log.info('not parking a session: it works on after its turn ended', { sessionId })
      }
      workingAt.set(sessionId, now())
      return true
    }
    workingAt.delete(sessionId)
    return false
  }

  /** End the process of a `parking` session and report its end. */
  const finish = async (sessionId: SessionId): Promise<boolean> => {
    const ended = await deps.endProcess(sessionId).catch((err: unknown) => {
      log.warn('could not end a parked session', { sessionId, err })
      return false
    })
    if (!ended) {
      // The row stays `parking`; the next pass ends the process again.
      log.warn('a parked session did not confirm its end; trying again on the next pass', {
        sessionId,
      })
      return false
    }
    deps.held.finishParking(sessionId)
    activity.forget(sessionId)
    readiness.forget(sessionId)
    workingAt.delete(sessionId)
    return true
  }

  const act = async (sessionId: SessionId, end: ParkingEnd): Promise<boolean> => {
    if (!deps.held.beginParking(sessionId, end)) return false
    rowsCache = undefined
    log.info(end.kind === 'parked' ? 'parking a session' : 'retiring a session', {
      sessionId,
      because: end.because,
      ...(end.detail ? { detail: end.detail } : {}),
    })
    await finish(sessionId)
    // Begun is decided: a park whose process end is retried counts as done for this pass.
    return true
  }

  const endOf = (
    kind: ParkingEnd['kind'],
    because: ParkReason,
    detail: string | undefined,
  ): ParkingEnd =>
    ({ kind, because, ...(detail ? { detail: detail.slice(0, 200) } : {}) }) as ParkingEnd

  /** Sessions found without their conversation: when, and their last activity then. */
  const unresumable = new Map<SessionId, { at: number; lastActiveAt: number }>()
  const canComeBack = async (sessionId: SessionId): Promise<boolean> => {
    const row = rowOf(sessionId)
    if (!deps.resumable || !row?.resume) return true
    const known = unresumable.get(sessionId)
    if (known?.lastActiveAt === row.lastActiveAt && now() - known.at < RESUMABLE_RECHECK_MS)
      return false
    const { agentKind, cwd, resume } = row
    const resumable = await deps
      .resumable({ sessionId, agentKind, cwd, resume })
      // A look that failed proves nothing, and a park could not be taken back.
      .catch((err: unknown) => {
        log.warn('could not look for the conversation of a session to park', { sessionId, err })
        return false
      })
    if (resumable) {
      unresumable.delete(sessionId)
      return true
    }
    unresumable.set(sessionId, { at: now(), lastActiveAt: row.lastActiveAt })
    if (!known) {
      log.info('not parking a session: its conversation is not on disk, only in its process', {
        sessionId,
        agentKind,
        resumeValue: resume.value,
      })
    }
    return false
  }

  const decider = new HibernationDecider({
    sessions: () => {
      rowsCache = rowsById()
      return sessions()
    },
    readyToPark: (sessionIds, backstop) => readiness.ready(sessionIds, backstop),
    park: async (sessionId, because, detail) => {
      if (!(await canComeBack(sessionId))) return false
      if (await deps.inputHeld?.(sessionId).catch(() => false)) {
        log.info('not parking a session: its input box holds sends never submitted', {
          sessionId,
        })
        return false
      }
      const backstop = because === 'backstop'
      if (await mayStillWork(sessionId, backstop)) return false
      // These checks took a moment. A change voids the selection, including its quiet window.
      // A protocol driver's delivery queue may also have filled during the ring read.
      if (!passStates.has(sessionId)) return false
      if (
        protocolDriven(rowOf(sessionId)) &&
        !readiness.ready([sessionId], backstop).has(sessionId)
      )
        return false
      return await act(sessionId, endOf('parked', because, detail))
    },
    retire: async (sessionId, because, detail) =>
      await act(sessionId, endOf('retired', because, detail)),
    closeClientTerminal: (sessionId) => {
      void deps.clientTerminals?.close(sessionId).catch((err: unknown) => {
        log.warn('could not close a client terminal', { sessionId, err })
      })
    },
    reclaimUnwatched: () => {
      void Promise.resolve(deps.clientTerminals?.reclaimUnwatched()).catch((err: unknown) => {
        log.warn('could not reclaim client terminals', { err })
      })
    },
  })

  const passOnce = async (): Promise<void> => {
    const cfg = policy()
    if (!cfg?.enabled) {
      capUnmet = undefined
      return
    }
    const rows = rowsById()
    rowsCache = rows
    const ids = new Set<string>(rows.keys())
    activity.retain(ids)
    readiness.retain(ids)
    for (const id of unresumable.keys()) if (!ids.has(id)) unresumable.delete(id)
    for (const id of workingAt.keys()) if (!ids.has(id)) workingAt.delete(id)
    // A park whose process end was not confirmed, or one a restart left: finish it first.
    for (const row of rows.values()) {
      if (row.state === 'parking') await finish(asSessionId(row.sessionId))
    }
    capUnmet = await decider.pass(cfg, deps.sample(), now())
    rowsCache = undefined
  }

  const pass = async (): Promise<void> => {
    if (closed) return
    if (running) return await running
    running = passOnce()
      .catch((err: unknown) => {
        log.warn('a hibernation pass failed', { err })
      })
      .finally(() => {
        running = undefined
        rowsCache = undefined
        passStates.clear()
      })
    return await running
  }

  /** The timer runs while the policy is enabled. */
  const arm = (): void => {
    const enabled = policy()?.enabled === true
    if (closed || !enabled) {
      if (timer) clearInterval(timer)
      timer = undefined
      if (!enabled) capUnmet = undefined
      return
    }
    if (timer) return
    timer = setInterval(() => void pass(), intervalMs)
    timer.unref?.()
  }

  const unregisterPolicy = deps.settings.registerSettingHandler(HIBERNATION_SETTING_KEY, {
    schema: HibernationSettingValue,
    apply: () => {
      arm()
      return { outcome: 'done' }
    },
    dropped: () => arm(),
  })
  const unregisterFacts = deps.settings.registerSettingHandler(HIBERNATION_SESSION_SETTING_KEY, {
    schema: HibernationSessionFacts,
    apply: (value, context) => {
      activity.held(asSessionId(context.scopeId), value.heldByDevice)
      return { outcome: 'done' }
    },
  })
  const unsubscribeState = deps.agentState?.onChange((sessionId) => {
    passStates.delete(sessionId)
    activity.stateChanged(sessionId)
  })
  // A policy stored before this start: the timer runs from now.
  arm()

  return {
    input(sessionId) {
      deps.held.markTyped(sessionId)
    },
    observe(message) {
      if (message.type === 'bind' && message.sessionId) {
        activity.started(asSessionId(message.sessionId))
      }
    },
    nativeView(sessionId, watched) {
      activity.nativeView(sessionId, watched)
    },
    look(sessionId, signature) {
      readiness.look(sessionId, signature)
    },
    async finishParked(sessionId) {
      await finish(sessionId)
    },
    idleCapUnmet: () => capUnmet,
    pass,
    close() {
      closed = true
      if (timer) clearInterval(timer)
      timer = undefined
      unregisterPolicy()
      unregisterFacts()
      unsubscribeState?.()
    },
  }
}
