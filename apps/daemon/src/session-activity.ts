/**
 * THE KEEPER OF EACH SESSION'S TERMINAL ACTIVITY (POD-7679; ADR 15 D2, D4, D6).
 *
 * Per session this daemon holds, in memory: the time of the last input it handed to the session,
 * of the last input a person is responsible for (origin `human` or `controller`), of the last
 * terminal output, and two flags (`@podium/protocol`, `session-activity.ts`):
 *
 * - BUSY, the shell rule, unchanged from the server's: input of origin `human` that contains CR
 *   or LF starts "command running" and busy in a shell; every output while a command runs keeps
 *   busy; {@link SHELL_BUSY_WINDOW_MS} without output end both, and so does the end of the
 *   terminal. A session that is not a shell is never busy.
 * - ACTIVE: input or output within the last {@link SESSION_ACTIVE_WINDOW_MS}.
 *
 * The keeper sets the session's `sessionActivity` value when `active` or `busy` changes, and when
 * a session it did not hold binds (quiet, so a woken session never shows its last run's busy). The
 * three times ride along as they stand. An input's value is set before the
 * input is handed to the session, so it is numbered before any agent state the input leads to.
 * With the link down it goes on; the newest value waits on the machine.
 *
 * The times here are REAL: they come only from input and output. The hibernation decider reads
 * them ({@link SessionActivityKeeper.times}) and applies its own floor after a restart; that floor
 * is never reported, so a restart cannot turn "never typed into" into a time.
 *
 * After a daemon restart each held session takes its times and flags from the value last set. A
 * session left active or busy is judged again by the keeper's own timers. When a held session
 * ends, is parked or retired, the keeper drops it and removes its value.
 *
 * Timers are lazy: one per session, armed for the earliest deadline. A later input or output only
 * moves a deadline; the timer that fires early checks again and re-arms, so a busy session costs
 * no timer work per output batch.
 */
import { createLogger } from '@podium/logger'
import type { AgentKind, SessionId } from '@podium/model'
import {
  type DaemonMessage,
  isHumanInputOrigin,
  SESSION_ACTIVE_WINDOW_MS,
  type SessionActivityReport,
  SHELL_BUSY_WINDOW_MS,
} from '@podium/protocol/daemon'
import type { ReportValue, ReportValueInput } from './db'

/** A session's activity facts as the keeper sets them; the value store stamps `observedAt`. */
export type SessionActivityFacts = ReportValueInput<SessionActivityReport>

const log = createLogger('daemon:session-activity')

interface Facts {
  agentKind?: AgentKind
  lastInputAtMs?: number
  lastHumanInputAtMs?: number
  lastOutputAtMs?: number
  active: boolean
  busy: boolean
  /** A command line was submitted and no 4 s without output have passed since. */
  commandRunning: boolean
  activeUntilMs: number
  busyUntilMs: number
  timer?: ReturnType<typeof setTimeout>
  timerAtMs?: number
}

/** The real times of one session, as the hibernation decider reads them. */
export interface ActivityTimes {
  readonly lastInputAtMs: number | undefined
  readonly lastOutputAtMs: number | undefined
}

export interface SessionActivityKeeperDeps {
  /** The `sessionActivity` report kind. Absent (tests without a database): nothing is reported. */
  readonly report?:
    | Pick<ReportValue<SessionActivityReport>, 'set' | 'values' | 'remove' | 'retain'>
    | undefined
  readonly now?: () => number
}

export interface SessionActivityKeeper {
  /**
   * A bind: the session's agent kind (the busy rule is a shell's). The first bind of a session
   * the keeper does not hold sets its quiet value.
   */
  bound(sessionId: SessionId, agentKind: AgentKind): void
  /**
   * The daemon is about to hand input to the session: call BEFORE it is written. `bytes` are the
   * typed bytes, when the input is keystrokes; a turn the daemon starts passes none.
   */
  input(sessionId: SessionId, origin: string | undefined, bytes?: Uint8Array): void
  /** The session's terminal wrote output (a picture is not output). */
  output(sessionId: SessionId): void
  /** The session's terminal ended: a running command ends, and busy with it. */
  terminalEnded(sessionId: SessionId): void
  /** The session ended, was parked or retired: forget it and remove its value. */
  drop(sessionId: SessionId): void
  /** Forget every session not in `sessionIds` (the held sessions at start), and its value. */
  retain(sessionIds: ReadonlySet<string>): void
  /** The real times of a session; undefined for a time that never happened. */
  times(sessionId: SessionId): ActivityTimes
  /** The session's current facts as the report states them; undefined for an unknown session. */
  current(sessionId: SessionId): SessionActivityFacts | undefined
  close(): void
}

const CR = 0x0d
const LF = 0x0a

const iso = (ms: number | undefined): string | null =>
  ms === undefined ? null : new Date(ms).toISOString()

const parseMs = (text: string | null): number | undefined => {
  if (text === null) return undefined
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : undefined
}

export function createSessionActivityKeeper(
  deps: SessionActivityKeeperDeps = {},
): SessionActivityKeeper {
  const now = deps.now ?? Date.now
  const sessions = new Map<SessionId, Facts>()
  let closed = false

  const bodyOf = (sessionId: SessionId, f: Facts): SessionActivityFacts => ({
    sessionId,
    active: f.active,
    busy: f.busy,
    lastInputAt: iso(f.lastInputAtMs),
    lastHumanInputAt: iso(f.lastHumanInputAtMs),
    lastOutputAt: iso(f.lastOutputAtMs),
  })

  const report = (sessionId: SessionId, f: Facts): void => {
    try {
      deps.report?.set(bodyOf(sessionId, f))
    } catch (err) {
      // A failed write loses this change only; the next change reports the facts again.
      log.warn('session activity not stored', { err, sessionId })
    }
  }

  const of = (sessionId: SessionId): Facts => {
    let f = sessions.get(sessionId)
    if (!f) {
      f = { active: false, busy: false, commandRunning: false, activeUntilMs: 0, busyUntilMs: 0 }
      sessions.set(sessionId, f)
    }
    return f
  }

  const clearTimer = (f: Facts): void => {
    if (f.timer) clearTimeout(f.timer)
    f.timer = undefined
    f.timerAtMs = undefined
  }

  /** Arm the session's one timer for its earliest deadline; an earlier timer stays and re-checks. */
  const arm = (sessionId: SessionId, f: Facts): void => {
    if (closed) return
    let next = Number.POSITIVE_INFINITY
    if (f.active) next = Math.min(next, f.activeUntilMs)
    if (f.commandRunning) next = Math.min(next, f.busyUntilMs)
    if (next === Number.POSITIVE_INFINITY) {
      clearTimer(f)
      return
    }
    if (f.timer && f.timerAtMs !== undefined && f.timerAtMs <= next) return
    clearTimer(f)
    f.timerAtMs = next
    f.timer = setTimeout(() => judge(sessionId), Math.max(0, next - now()))
    f.timer.unref?.()
  }

  /** A deadline passed: end what ended, report a change, arm for what is left. */
  const judge = (sessionId: SessionId): void => {
    const f = sessions.get(sessionId)
    if (!f || closed) return
    f.timer = undefined
    f.timerAtMs = undefined
    const at = now()
    let changed = false
    if (f.commandRunning && at >= f.busyUntilMs) {
      f.commandRunning = false
      if (f.busy) {
        f.busy = false
        changed = true
      }
    }
    if (f.active && at >= f.activeUntilMs) {
      f.active = false
      changed = true
    }
    if (changed) report(sessionId, f)
    arm(sessionId, f)
  }

  /** Input or output at `at`: active, and report a change of either flag. */
  const touch = (sessionId: SessionId, f: Facts, at: number, busyBefore: boolean): void => {
    const wasActive = f.active
    f.active = true
    f.activeUntilMs = at + SESSION_ACTIVE_WINDOW_MS
    if (!wasActive || f.busy !== busyBefore) report(sessionId, f)
    arm(sessionId, f)
  }

  // A restart: every session takes its times and flags from the value last set, and a session
  // left active or busy is judged again from its own times.
  try {
    for (const body of deps.report?.values() ?? []) {
      const sessionId = body.sessionId as SessionId
      const f = of(sessionId)
      f.lastInputAtMs = parseMs(body.lastInputAt)
      f.lastHumanInputAtMs = parseMs(body.lastHumanInputAt)
      f.lastOutputAtMs = parseMs(body.lastOutputAt)
      f.active = body.active
      f.busy = body.busy
      f.commandRunning = body.busy
      const last = Math.max(f.lastInputAtMs ?? 0, f.lastOutputAtMs ?? 0)
      f.activeUntilMs = last + SESSION_ACTIVE_WINDOW_MS
      f.busyUntilMs = last + SHELL_BUSY_WINDOW_MS
      arm(sessionId, f)
    }
  } catch (err) {
    log.warn('could not read the stored session activity', { err })
  }

  return {
    bound(sessionId, agentKind) {
      const known = sessions.has(sessionId)
      const f = of(sessionId)
      f.agentKind = agentKind
      // A session this keeper does not hold yet (a spawn, or a wake after a park): its value
      // starts quiet, so the server never reads the busy or active of an earlier run.
      if (!known && !closed) report(sessionId, f)
    },
    input(sessionId, origin, bytes) {
      if (closed) return
      const f = of(sessionId)
      const at = now()
      const busyBefore = f.busy
      f.lastInputAtMs = at
      if (isHumanInputOrigin(origin)) f.lastHumanInputAtMs = at
      // The shell rule: a command line a person submits.
      if (
        f.agentKind === 'shell' &&
        origin === 'human' &&
        bytes !== undefined &&
        (bytes.includes(CR) || bytes.includes(LF))
      ) {
        f.commandRunning = true
        f.busy = true
        f.busyUntilMs = at + SHELL_BUSY_WINDOW_MS
      }
      touch(sessionId, f, at, busyBefore)
    },
    output(sessionId) {
      if (closed) return
      const f = of(sessionId)
      const at = now()
      f.lastOutputAtMs = at
      if (f.commandRunning) f.busyUntilMs = at + SHELL_BUSY_WINDOW_MS
      touch(sessionId, f, at, f.busy)
    },
    terminalEnded(sessionId) {
      const f = sessions.get(sessionId)
      if (!f) return
      f.commandRunning = false
      if (f.busy) {
        f.busy = false
        report(sessionId, f)
      }
      arm(sessionId, f)
    },
    drop(sessionId) {
      const f = sessions.get(sessionId)
      if (f) clearTimer(f)
      sessions.delete(sessionId)
      try {
        deps.report?.remove(sessionId)
      } catch (err) {
        log.warn('could not remove a session activity value', { err, sessionId })
      }
    },
    retain(sessionIds) {
      for (const [sessionId, f] of sessions) {
        if (sessionIds.has(sessionId)) continue
        clearTimer(f)
        sessions.delete(sessionId)
      }
      try {
        deps.report?.retain(sessionIds)
      } catch (err) {
        log.warn('could not forget the activity of sessions no longer held', { err })
      }
    },
    times(sessionId) {
      const f = sessions.get(sessionId)
      return { lastInputAtMs: f?.lastInputAtMs, lastOutputAtMs: f?.lastOutputAtMs }
    },
    current(sessionId) {
      const f = sessions.get(sessionId)
      return f ? bodyOf(sessionId, f) : undefined
    },
    close() {
      closed = true
      for (const f of sessions.values()) clearTimer(f)
    },
  }
}

/**
 * What a frame the daemon sends upstream tells the keeper, BEFORE it goes to the frame sink: a
 * bind names the agent kind, and a live turn the daemon starts is input of the turn's origin, so
 * its value is numbered before the agent state the sink stores for that turn.
 */
export function activityBeforeSend(keeper: SessionActivityKeeper, message: DaemonMessage): void {
  if (message.type === 'bind') keeper.bound(message.sessionId, message.agentKind)
  else if (
    message.type === 'runtimeEvent' &&
    message.event.t === 'turn' &&
    message.event.ev.ev === 'started' &&
    message.event.provenance === 'live'
  )
    keeper.input(message.sessionId, message.event.ev.origin)
}

/** After the frame sink: a session whose process is gone takes its activity with it. */
export function activityAfterSend(
  keeper: Pick<SessionActivityKeeper, 'drop'>,
  message: DaemonMessage,
): void {
  if (
    message.type === 'agentExit' ||
    message.type === 'spawnError' ||
    message.type === 'reattachFailed'
  )
    keeper.drop(message.sessionId)
}
