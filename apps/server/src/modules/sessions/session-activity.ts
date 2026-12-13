/**
 * THE DAEMON'S ACTIVITY REPORT, AS THE SAVED READING `session.activity` (POD-7679, POD-8050;
 * ADR 15 D2, D4, D6).
 *
 * The daemon keeps each session's terminal activity (the last input, the last input a person is
 * responsible for, the last output, the fine activity time, the last submitted input of any origin
 * and of a person, active, busy) and reports it as the `sessionActivity` value: at once when the
 * session turns active or quiet, busy or not busy, or an input is submitted; once a minute while
 * only its times move (POD-8054). The server counts no input or output
 * and runs no timer about a shell: it saves the last report as the saved reading
 * `session.activity` (`modules/live-readings/`), and every reader reads it from there.
 *
 * - A session that is not starting or running reads not busy and not active, whatever was saved
 *   (the saved-reading read applies it).
 * - With the link down the newest value waits on the machine: the reading is last known, and the
 *   server does not clear `busy` by itself (the machine's own condition says it is offline).
 */
import { shellQuietMs } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import type { SavedReading, SavedValues } from '../live-readings'

/** A session's saved activity: the declaration's saved schema. */
export type SessionActivity = SavedValues['session.activity']

/** The saved reading of a session's activity. */
export type SessionActivityReading = SavedReading<SessionActivity>

/** A time of the saved activity as epoch milliseconds; null, absent or unparseable is 0. */
export const activityMs = (time: string | null | undefined): number => {
  const ms = time === null || time === undefined ? 0 : Date.parse(time)
  return Number.isFinite(ms) ? ms : 0
}

/**
 * The last input of a person, typed or submitted (POD-8054): the later of `lastHumanInputAt` and
 * `personSubmittedAt`, as epoch milliseconds; 0 for none. The offer rules R1 and R2 read it.
 */
export const personInputMs = (
  activity:
    | {
        readonly lastHumanInputAt: string | null
        readonly personSubmittedAt: string | null
      }
    | undefined,
): number =>
  Math.max(activityMs(activity?.lastHumanInputAt), activityMs(activity?.personSubmittedAt))

/** The later of two times; null only when both are. */
export const later = (a: string | null, b: string | null): string | null => {
  if (a === null) return b
  if (b === null) return a
  return activityMs(b) > activityMs(a) ? b : a
}

/**
 * The saved value after a report: the flags as reported, each time the later of the saved and the
 * reported one. The daemon forgets a session it parked, so the first report after a wake names no
 * time from before it; a time the server once saved is not taken back by that.
 */
export function activityAfter(
  saved: SessionActivity | undefined,
  report: MachineReportBody<'sessionActivity'>,
): SessionActivity {
  return {
    lastInputAt: later(saved?.lastInputAt ?? null, report.lastInputAt),
    lastHumanInputAt: later(saved?.lastHumanInputAt ?? null, report.lastHumanInputAt),
    lastOutputAt: later(saved?.lastOutputAt ?? null, report.lastOutputAt),
    activityAt: later(saved?.activityAt ?? null, report.activityAt),
    submittedAt: later(saved?.submittedAt ?? null, report.submittedAt),
    personSubmittedAt: later(saved?.personSubmittedAt ?? null, report.personSubmittedAt),
    active: report.active,
    busy: report.busy,
  }
}

/**
 * THE STOP RULE (POD-8055): a write that takes a session out of the running set (`starting` or
 * `live` to `hibernated` or `exited`) moves its last-active time forward to its saved activity
 * time when that is newer, so the record of a stopped session carries its true final activity.
 * The record is not rewritten while the session works (no heartbeat); this is where the activity
 * between its events reaches the record. Returns the new time, or undefined to write nothing: an
 * idle session whose activity is at or before its last-active time keeps it, and stays read.
 *
 * The session repository calls it for every such write, in the write's transaction, with the
 * saved reading read there (`SessionRepositoryPorts.savedActivity`). A final value that arrives
 * after the stop is the activity report's (`reportActivity`), which moves the time the same way.
 */
export function lastActiveAtStop(
  lastActiveAt: string,
  activity: Pick<SessionActivity, 'activityAt'> | undefined,
): string | undefined {
  const at = activityMs(activity?.activityAt)
  return at > activityMs(lastActiveAt) ? new Date(at).toISOString() : undefined
}

/**
 * THE SHELL RULE'S ACTIVITY INPUTS, from the saved activity whatever its state (the one function
 * the tab release, the stop and the freed worktree use). `hasInput`: an input was ever reported.
 * The quiet time is 0 while the saved value says active; otherwise the time since the latest of
 * the last input, the last output, the server's own last start or wake and the last-active time.
 * The read answers a session that does not run as not active.
 */
export function shellActivityInputs(
  nowMs: number,
  s: { readonly lastActiveAt: string; readonly terminal: { readonly lastResumedAtMs: number } },
  activity: SessionActivity | undefined,
): { hasInput: boolean; quietMs: number } {
  return {
    hasInput: (activity?.lastInputAt ?? null) !== null,
    quietMs:
      activity?.active === true
        ? 0
        : shellQuietMs(nowMs, {
            lastActiveAt: s.lastActiveAt,
            lastResumedAtMs: s.terminal.lastResumedAtMs,
            lastInputAtMs: activityMs(activity?.lastInputAt),
            lastOutputAtMs: activityMs(activity?.lastOutputAt),
          }),
  }
}
