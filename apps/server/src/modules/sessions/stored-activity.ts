/**
 * THE DAEMON'S LAST ACTIVITY REPORT, AS THE SERVER STORES IT (POD-7679; ADR 15 D2, D4, D6).
 *
 * The daemon keeps each session's terminal activity (the last input, the last input a person is
 * responsible for, the last output, active, busy) and reports it as the `sessionActivity` value
 * when the session turns active or quiet, busy or not busy. The server counts no input or output
 * and runs no timer about a shell: it stores the last report on the session row and every reader
 * reads it from there, through the functions below.
 *
 * - A session that is not starting or running reads not busy and not active, whatever was stored.
 * - With the link down the newest value waits on the machine: the server shows the last report,
 *   and does not clear `busy` by itself (the machine's own condition says it is offline).
 */
import { shellQuietMs } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'

/** The stored copy of a session's last activity report. */
export interface StoredSessionActivity {
  /** The last input the daemon handed to the session (ISO); null = none reported. */
  readonly lastInputAt: string | null
  /** The last input a person is responsible for (origin `human` or `controller`). */
  readonly lastHumanInputAt: string | null
  /** The last terminal output (ISO); null = none reported. */
  readonly lastOutputAt: string | null
  /** Input or output within the daemon's active window, as last reported. */
  readonly active: boolean
  /** A shell running a command line a person submitted, as last reported. */
  readonly busy: boolean
}

export const NO_STORED_ACTIVITY: StoredSessionActivity = {
  lastInputAt: null,
  lastHumanInputAt: null,
  lastOutputAt: null,
  active: false,
  busy: false,
}

interface ActivitySubject {
  readonly status: string
  readonly activity: StoredSessionActivity
}

const running = (status: string): boolean => status === 'starting' || status === 'live'

/** A stored ISO time as epoch milliseconds; null or unparseable is 0. */
export const activityMs = (time: string | null): number => {
  const ms = time === null ? 0 : Date.parse(time)
  return Number.isFinite(ms) ? ms : 0
}

/** Whether the session is busy: the stored report's, for a session that runs. */
export const storedBusy = (s: ActivitySubject): boolean => running(s.status) && s.activity.busy

/** Whether the session is active: the stored report's, for a session that runs. */
export const storedActive = (s: ActivitySubject): boolean => running(s.status) && s.activity.active

/** The stored last input (ms), 0 when none was reported. */
export const storedLastInputAtMs = (s: { readonly activity: StoredSessionActivity }): number =>
  activityMs(s.activity.lastInputAt)

/** The later of two stored times; null only when both are. */
const later = (a: string | null, b: string | null): string | null => {
  if (a === null) return b
  if (b === null) return a
  return activityMs(b) > activityMs(a) ? b : a
}

/**
 * The stored copy after a report: the flags as reported, each time the later of the stored and
 * the reported one. The daemon forgets a session it parked, so the first report after a wake
 * names no time from before it; a time the server once stored is not taken back by that.
 */
export function storedActivityAfter(
  stored: StoredSessionActivity,
  report: MachineReportBody<'sessionActivity'>,
): StoredSessionActivity {
  return {
    lastInputAt: later(stored.lastInputAt, report.lastInputAt),
    lastHumanInputAt: later(stored.lastHumanInputAt, report.lastHumanInputAt),
    lastOutputAt: later(stored.lastOutputAt, report.lastOutputAt),
    active: report.active,
    busy: report.busy,
  }
}

export const sameStoredActivity = (a: StoredSessionActivity, b: StoredSessionActivity): boolean =>
  a.lastInputAt === b.lastInputAt &&
  a.lastHumanInputAt === b.lastHumanInputAt &&
  a.lastOutputAt === b.lastOutputAt &&
  a.active === b.active &&
  a.busy === b.busy

/**
 * THE SHELL RULE'S ACTIVITY INPUTS, from the stored facts (the one function the tab release, the
 * stop and the freed worktree use). `hasInput`: an input was ever reported. The quiet time is 0
 * while the stored report says active; otherwise the time since the latest of the stored last
 * input, the stored last output, the server's own last start or wake and the last-active time.
 */
export function shellActivityInputs(
  nowMs: number,
  s: ActivitySubject & {
    readonly lastActiveAt: string
    readonly terminal: { readonly lastResumedAtMs: number }
  },
): { hasInput: boolean; quietMs: number } {
  return {
    hasInput: s.activity.lastInputAt !== null,
    quietMs: storedActive(s)
      ? 0
      : shellQuietMs(nowMs, {
          lastActiveAt: s.lastActiveAt,
          lastResumedAtMs: s.terminal.lastResumedAtMs,
          lastInputAtMs: activityMs(s.activity.lastInputAt),
          lastOutputAtMs: activityMs(s.activity.lastOutputAt),
        }),
  }
}
