/** Record-owned live values: pushed while watched, never saved (POD-7090). */
import { z } from 'zod'
import { ContextSummary, contextUsagePercentOf } from '../context'
import { DaemonReadiness, MachinePresenceSource } from '../entities/machine'
import { Geometry } from '../fields/session'
import { PresenceIdentity } from '../identity/presence'

/** `machine.condition` — the server's view of the daemon connection. */
export const MachineConditionLive = z.object({
  online: z.boolean(),
  /**
   * When `online` last changed, as this server saw it. `null` when the server
   * has not seen the machine connect since it started: honest "offline, since
   * at least the server's start", never an invented time.
   */
  since: z.string().nullable(),
  // The rest of the connection's condition (POD-6644): facts about the live
  // link, so they are never record fields. Optional: absent until known.
  /** When the server last heard from the machine (ISO 8601). */
  lastSeenAt: z.string().optional(),
  /** Which compatibility-window path represents the machine now. */
  presenceSource: MachinePresenceSource.optional(),
  /** What the current boot is observed to run. */
  availability: z
    .object({
      epoch: z.string(),
      server: z.boolean(),
      daemon: z.boolean(),
      supervisor: z.boolean(),
    })
    .optional(),
  /** The daemon's recovery after attaching. */
  daemonReadiness: DaemonReadiness.optional(),
  /**
   * What kind of connection the server judged the daemon to be on (credential
   * management §8): `plain` receives no credentials. Absent while no daemon is
   * connected, and from a server older than this field.
   */
  linkKind: z.enum(['encrypted', 'local', 'trusted', 'plain']).optional(),
})
export type MachineConditionLive = z.infer<typeof MachineConditionLive>

/**
 * `session.terminalState` — who controls a session's terminal and at what size
 * (ADR 7 Amendment 2 D26, D27; built by POD-6764). A value: the facts the
 * `attached`, `controllerChanged`, `geometry` and `agentExit` frames carry for
 * an attached client, for anyone who holds the key.
 *
 * `geometry` is also a stored column of the session, so the snapshot of a
 * session no process holds the terminal of (its daemon is offline, the server
 * restarted, it stopped) is the stored size with no controller: a client can
 * show the cached terminal view at the right size.
 */
export const SessionTerminalStateLive = z.object({
  /** The WEBSOCKET CLIENT that holds control; null when nobody does. */
  controller: z.string().nullable(),
  /** Who that client is, when the server knows. */
  controllerIdentity: PresenceIdentity.nullable().optional(),
  geometry: Geometry,
  /** The process ended; absent while it runs or was never started. */
  exit: z.object({ code: z.number().int() }).optional(),
})
export type SessionTerminalStateLive = z.infer<typeof SessionTerminalStateLive>

/**
 * `session.condition` — what a running session is doing right now (POD-6764).
 * None of it would be right when read from a saved copy tomorrow, so none of it
 * is a record field (ADR 12 D1). A session nothing runs reads no gated requests.
 * Busy and the input and output times are the saved reading `session.activity`
 * (POD-8050).
 */
export const SessionConditionLive = z
  .object({
    /** Viewport requests not forwarded because their sender did not hold control (POD-3239 B6). */
    requestsGated: z.number().int().nonnegative(),
    /** Atomic, demand-bound context reading; never a persisted session fact. */
    context: ContextSummary.optional(),
    /** Compatibility projection into the original 0..100 wire range. Omit an
     * out-of-range value; normalized context keeps the complete measurement. */
    contextUsagePercent: z.number().finite().min(0).max(100).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.context &&
      value.contextUsagePercent !== undefined &&
      value.contextUsagePercent !== contextUsagePercentOf(value.context)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['contextUsagePercent'],
        message: 'Legacy percentage must project the atomic context observation',
      })
    }
  })
export type SessionConditionLive = z.infer<typeof SessionConditionLive>

/**
 * `session.activity` — a session's terminal activity as its daemon last reported it (POD-7679),
 * a SAVED reading (POD-8050): the server keeps the last value in `session_activity` and sends it
 * as live while the session's machine is connected and the session runs, else as last known with
 * its observation time. A session that does not run reads not busy and not active.
 */
export const SessionActivityLive = z.object({
  /** A shell is running a command line a person submitted. */
  busy: z.boolean(),
  /** Input or output within the daemon's active window (30 s). */
  active: z.boolean(),
  /** The last input the daemon handed to the session (ISO 8601); null when none. */
  lastInputAt: z.string().nullable(),
  /** The last terminal output (ISO 8601); null when none. */
  lastOutputAt: z.string().nullable(),
  /**
   * The fine activity time (ISO 8601; POD-8054): the session's last runtime event, the last
   * observation of its agent working, or a shell's last output while busy. Sent at most once a
   * minute while only it moves. Null when none.
   */
  activityAt: z.string().nullable(),
})
export type SessionActivityLive = z.infer<typeof SessionActivityLive>

/** What the server saves of `session.activity`: the wire value, the last input a person is
 *  responsible for (origin `human` or `controller`), and the last submitted input of any origin
 *  and of a person (POD-8054), which only the server reads (the offer rules, the record's
 *  last-active time). */
export const SessionActivitySaved = SessionActivityLive.extend({
  lastHumanInputAt: z.string().nullable(),
  submittedAt: z.string().nullable(),
  personSubmittedAt: z.string().nullable(),
})
export type SessionActivitySaved = z.infer<typeof SessionActivitySaved>

/** The last real context measurement made by the machine (POD-8046). Pending and other
 * process states remain on session.condition; they never replace this saved value. */
export const SessionContextUseSaved = z.object({
  usedTokens: z.number().int().nonnegative().nullable(),
  capacityTokens: z.number().int().positive().nullable(),
  percent: z.number().int().min(0).max(100),
  measuredAt: z.string().datetime(),
})
export type SessionContextUseSaved = z.infer<typeof SessionContextUseSaved>
export const SessionContextUseLive = SessionContextUseSaved
export type SessionContextUseLive = z.infer<typeof SessionContextUseLive>

/** The longest activity label the server sends (the murmur caps what it shows at 48). */
export const MURMUR_LABEL_MAX = 64

/**
 * `session.murmurLabel` — a Concertmaster's activity label (POD-7528): a short
 * phrase a lightweight model wrote for the tool call in flight ("Checking why
 * the login test fails"), in place of the murmur's fixed phrase. `callId`
 * names the call it was written for (the transcript item's `toolUseId`, else
 * its `id`), so a client shows it only while that call is the one in flight.
 * Produced only while someone holds the key; `null` when there is no label.
 */
export const SessionMurmurLabelLive = z
  .object({
    callId: z.string().min(1).max(256),
    label: z.string().min(1).max(MURMUR_LABEL_MAX),
  })
  .nullable()
export type SessionMurmurLabelLive = z.infer<typeof SessionMurmurLabelLive>
