/**
 * A SESSION'S TERMINAL ACTIVITY, AS A MACHINE REPORT (POD-7679; ADR 15 D2, D4, D6).
 *
 * The daemon keeps, per session it holds, the time of the last input, of the last input a person
 * is responsible for (origin `human` or `controller`), of the last output, and two flags:
 *
 * - BUSY, the shell rule: a shell is busy from a command line a person submits (input of origin
 *   `human` that contains CR or LF) until {@link SHELL_BUSY_WINDOW_MS} pass without output, or its
 *   terminal ends. A session that is not a shell is never busy.
 * - ACTIVE: the daemon handed input to the session or saw output from it within the last
 *   {@link SESSION_ACTIVE_WINDOW_MS}. Quiet: not active.
 *
 * It sets the session's current value of the `sessionActivity` kind (`machine-reports.ts`) at once,
 * marked, when `active` or `busy` changes and at a SUBMIT (POD-8054); when only its times moved, at
 * most once a minute per session, with one trailing value. The server saves the last value as the
 * saved reading `session.activity` (POD-8050) and counts no input or output of its own.
 *
 * The two windows are shared constants, not settings.
 *
 * THE LAST-ACTIVE TIME is not reported (POD-8055): the session record's `lastActiveAt` is written by
 * the server on the events that matter (creation, a change of the state word, a submit, a shell's
 * busy edge, the session leaving the running set). The fine activity time between those events is
 * this report's `activityAt`, the saved reading `session.activity`.
 */
import { SessionContextUseSaved, SessionIdField } from '@podium/model'
import { z } from 'zod'

/** A shell stays busy this long after its last output while a command runs. */
export const SHELL_BUSY_WINDOW_MS = 4_000
/** A session stays active this long after its last input or output. */
export const SESSION_ACTIVE_WINDOW_MS = 30_000
/** The largest body of the kind, in bytes of its JSON text: a session id, two flags, seven times. */
export const SESSION_ACTIVITY_REPORT_MAX_BYTES = 1024

const ActivityTime = z.string().datetime().nullable()

/** The body of a `sessionActivity` report: the session's activity facts at a change. */
export const SessionActivityReport = z.object({
  sessionId: SessionIdField,
  active: z.boolean(),
  busy: z.boolean(),
  /** The last input the daemon handed to the session; null when it never had any. */
  lastInputAt: ActivityTime,
  /** The last input a person is responsible for (origin `human` or `controller`). */
  lastHumanInputAt: ActivityTime,
  /** The last terminal output of the session; null when it never printed. */
  lastOutputAt: ActivityTime,
  /**
   * The fine activity time (POD-8054): the newest of the last runtime event the daemon sent, the
   * last observation of its agent working (phase `working` or `compacting`, not replayed) and, for
   * a shell, its last output while busy. Raw output of an agent is not in it: a terminal that
   * redraws while the agent is idle does not move it. Null when none happened.
   */
  activityAt: ActivityTime,
  /**
   * The last SUBMITTED input of any origin: a live turn the daemon starts, or terminal input whose
   * bytes contain CR or LF. A keystroke without either is no submit. Server only.
   */
  submittedAt: ActivityTime,
  /** {@link submittedAt}, only for origins `human` and `controller`. Server only. */
  personSubmittedAt: ActivityTime,
  /**
   * When the daemon observed this value (ISO 8601, its own clock). The daemon's value store
   * stamps it, strictly increasing per session even across a restart or a clock step back
   * (POD-8050): the server saves a value only when it is newer than the one it holds from the
   * same machine. A body without it is refused as invalid.
   */
  observedAt: z.string().datetime(),
})
export type SessionActivityReport = z.infer<typeof SessionActivityReport>

/** Input of this origin is input a person is responsible for. */
export const isHumanInputOrigin = (origin: string | undefined): boolean =>
  origin === 'human' || origin === 'controller'

/** A coarse context measurement; its observation time is stamped by the value store. */
export const SessionContextUseReport = SessionContextUseSaved.extend({
  sessionId: SessionIdField,
  observedAt: z.string().datetime(),
})
export type SessionContextUseReport = z.infer<typeof SessionContextUseReport>
