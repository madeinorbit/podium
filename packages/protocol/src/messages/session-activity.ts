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
 * THE LAST-ACTIVE TIME (POD-7678, POD-8052; ADR 15 D6). The daemon also sets, per session, the
 * time of the last runtime event it sent (all but `metadata` and `transcript-reset`) or of the last
 * observation of its agent working (phase `working` or `compacting`, not replayed history), cut
 * to whole seconds, as the value kind `sessionLastActive`. The kind's smallest gap is
 * {@link SESSION_LAST_ACTIVE_MIN_GAP_MS}: the first activity after a quiet time reaches the server
 * at once, continuous activity one value per gap, and the last value always goes. The server moves
 * `sessions.last_active_at` forward from it and stamps no time of its own on a runtime event.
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

/**
 * The smallest gap between two `sessionLastActive` reports of one session (POD-8052). Every
 * observation of a working agent sets the value, so with a shorter gap an agent that works
 * silently would rewrite its session record more often than the agent state did before. At most
 * half of `CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS`, so an agent observed working stays confirmed
 * working (a test checks it).
 */
export const SESSION_LAST_ACTIVE_MIN_GAP_MS = 5 * 60 * 1_000
/** The largest body of `sessionLastActive`, in bytes of its JSON text: a session id and a time. */
export const SESSION_LAST_ACTIVE_REPORT_MAX_BYTES = 512

/**
 * The body of a `sessionLastActive` report: the time of the session's last runtime event or of the
 * last observation of its agent working.
 */
export const SessionLastActiveReport = z.object({
  sessionId: SessionIdField,
  /** ISO 8601, whole seconds. */
  at: z.string().datetime(),
})
export type SessionLastActiveReport = z.infer<typeof SessionLastActiveReport>

/** Input of this origin is input a person is responsible for. */
export const isHumanInputOrigin = (origin: string | undefined): boolean =>
  origin === 'human' || origin === 'controller'

/** A coarse context measurement; its observation time is stamped by the value store. */
export const SessionContextUseReport = SessionContextUseSaved.extend({
  sessionId: SessionIdField,
  observedAt: z.string().datetime(),
})
export type SessionContextUseReport = z.infer<typeof SessionContextUseReport>
