/** Record-owned live values: pushed while watched, never saved (POD-7090). */
import { z } from 'zod'
import { ContextSummary, contextUsagePercentOf } from '../context'
import { AgentState } from '../entities/agent-state'
import { DaemonReadiness, MachinePresenceSource } from '../entities/machine'
import type { SessionFinalState } from '../entities/session'
import { Geometry } from '../fields/session'
import { PresenceIdentity } from '../identity/presence'
import { boundedArray } from '../wire-bounds'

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

/** Tool arguments and task names are private session content. Live only, while watched. */
export const AGENT_DETAIL_LENGTH = 200
export const AGENT_DETAIL_TASKS = 20
export const SessionAgentDetail = z.object({
  line: z.string().max(AGENT_DETAIL_LENGTH).nullable(),
  // Refused by its length before any element is read (POD-8679, POD-9526): a daemon sends it.
  tasks: boundedArray(
    z.object({
      id: z.string().min(1).max(AGENT_DETAIL_LENGTH),
      title: z.string().max(AGENT_DETAIL_LENGTH),
      kind: z.enum(['agent', 'command', 'timer']),
    }),
    AGENT_DETAIL_TASKS,
  ),
})
export type SessionAgentDetail = z.infer<typeof SessionAgentDetail>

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

const agentStateCount = z.number().int().nonnegative()

/**
 * `session.agentState` — what a session's agent does, as its daemon last reported it (POD-9448),
 * a SAVED reading: one row per session outside the change log. It is {@link AgentState} with flat
 * fields, without the content of a request, which stays on the server
 * ({@link SessionAgentStateSaved}). While the session starts, and after a move to another machine,
 * it reads `unknown` until the machine that runs it reports.
 */
export const SessionAgentStateLive = z.object({
  state: AgentState.shape.state,
  /** When the state began (ISO 8601). */
  since: z.string(),
  /** What a `blocked` agent asks for. */
  needKind: z.enum(['permission', 'question', 'plan', 'auth']).nullable(),
  /** How the last turn of an `idle` agent ended. */
  outcome: z.enum(['done', 'interrupted']).nullable(),
  errorClass: z.string().nullable(),
  /** A blind "continue" is worth offering (`AgentError.retryable`). */
  errorRetryable: z.boolean().nullable(),
  errorDetail: z.string().nullable(),
  /** Background work left after the turn ended; all 0 when there is none. */
  waitingAgents: agentStateCount,
  waitingCommands: agentStateCount,
  waitingTimers: agentStateCount,
  turnStartedAt: z.string().nullable(),
  /** The last turn that ended by itself or failed; never one a person stopped. */
  turnFinishedAt: z.string().nullable(),
  workingMsTotal: agentStateCount.nullable(),
})
export type SessionAgentStateLive = z.infer<typeof SessionAgentStateLive>

/** What the server saves of `session.agentState`: the wire value and the content of the request
 *  and the error, as JSON of `Pick<AgentState, 'need' | 'error'>`. Only the server reads it. */
export const SessionAgentStateSaved = SessionAgentStateLive.extend({
  contentJson: z.string().nullable(),
})
export type SessionAgentStateSaved = z.infer<typeof SessionAgentStateSaved>

/** One canonical text per moment, which the saved table needs. */
const isoTime = (at: string | undefined): string | null => {
  const ms = at === undefined ? Number.NaN : Date.parse(at)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** A state as the server saves it. A `since` that is no time becomes `observedAt`. */
export function savedOfAgentState(state: AgentState, observedAt: string): SessionAgentStateSaved {
  const { need, error, waitingOn } = state
  return {
    state: state.state,
    since: isoTime(state.since) ?? observedAt,
    needKind: need?.kind ?? null,
    outcome: state.outcome ?? null,
    errorClass: error?.class ?? null,
    errorRetryable: error?.retryable ?? null,
    errorDetail: error?.detail ?? null,
    waitingAgents: waitingOn?.agents ?? 0,
    waitingCommands: waitingOn?.commands ?? 0,
    waitingTimers: waitingOn?.timers ?? 0,
    turnStartedAt: isoTime(state.turnStartedAt),
    turnFinishedAt: isoTime(state.turnFinishedAt),
    workingMsTotal: state.workingMsTotal ?? null,
    contentJson: need || error ? JSON.stringify({ need, error }) : null,
  }
}

/** The state a saved row says, with its content. */
export function agentStateOfSaved(saved: SessionAgentStateSaved): AgentState {
  return stateOf(saved, JSON.parse(saved.contentJson ?? '{}') as AgentStateContent)
}

/**
 * The state the wire value says. Of a request it names the kind alone. An error that does not say
 * whether it can be retried reads as one a person may retry: the server still decides.
 */
export function agentStateOfLive(live: SessionAgentStateLive): AgentState {
  const { needKind, errorClass, errorRetryable, errorDetail } = live
  return stateOf(live, {
    ...(needKind && { need: { kind: needKind } }),
    ...(errorClass !== null && {
      error: {
        class: errorClass,
        retryable: errorRetryable ?? true,
        ...(errorDetail && { detail: errorDetail }),
      },
    }),
  })
}

type AgentStateContent = Pick<AgentState, 'need' | 'error'>

function stateOf(saved: SessionAgentStateLive, content: AgentStateContent): AgentState {
  const waitingOn = {
    agents: saved.waitingAgents,
    commands: saved.waitingCommands,
    timers: saved.waitingTimers,
  }
  return {
    state: saved.state,
    since: saved.since,
    ...(content.need && { need: content.need }),
    ...(saved.outcome && { outcome: saved.outcome }),
    ...(content.error && { error: content.error }),
    ...(Object.values(waitingOn).some((count) => count > 0) && { waitingOn }),
    ...(saved.turnStartedAt !== null && { turnStartedAt: saved.turnStartedAt }),
    ...(saved.turnFinishedAt !== null && { turnFinishedAt: saved.turnFinishedAt }),
    ...(saved.workingMsTotal !== null && { workingMsTotal: saved.workingMsTotal }),
  }
}

/** Nothing is known of what the agent does; its turn times and its working time stay true. */
export function unknownAgentState(saved: SessionAgentStateSaved): SessionAgentStateSaved {
  return {
    ...saved,
    state: 'unknown',
    needKind: null,
    outcome: null,
    errorClass: null,
    errorRetryable: null,
    errorDetail: null,
    waitingAgents: 0,
    waitingCommands: 0,
    waitingTimers: 0,
    contentJson: null,
  }
}

/** The state of a session that does not run: what it still asks for or failed with, else idle. */
export function restingAgentState(saved: SessionAgentStateSaved): SessionAgentStateSaved {
  if (saved.state === 'blocked' || saved.state === 'error') return saved
  return { ...unknownAgentState(saved), state: 'idle', outcome: saved.outcome }
}

/** A stopped session's activity, as its record keeps it (POD-9451). */
export interface SessionFinalValues {
  readonly finalActivityAt: string
  readonly finalTurnFinishedAt: string | null
  readonly finalState: SessionFinalState | null
}

const laterTime = (a: string | null, b: string | null): string | null =>
  a === null || (b !== null && Date.parse(b) > Date.parse(a)) ? b : a

/**
 * THE FINAL VALUES OF A STOPPED SESSION (POD-9451): what its record says, moved forward by what its
 * machine last reported. One rule for the stop and for a report that arrives after it.
 *
 * - The two times take the later one, so none ever goes back.
 * - The state is the one reported, kept only for `blocked` and `error`.
 * - Two reports say nothing of how the agent stood, and leave the state as it is: `unknown` (nothing
 *   was reported since the start, for example a wake that never ran), and after the stop an idle
 *   that names no newer finished turn, which is how the end of the process itself reads.
 */
export function finalValuesAfter(
  before: SessionFinalValues,
  reported: { readonly activityAt: string | null; readonly state?: SessionAgentStateSaved },
  when: 'at-stop' | 'after-stop',
): SessionFinalValues {
  const { activityAt, state } = reported
  const finalTurnFinishedAt = laterTime(before.finalTurnFinishedAt, state?.turnFinishedAt ?? null)
  const silent =
    state === undefined ||
    state.state === 'unknown' ||
    (when === 'after-stop' &&
      state.state === 'idle' &&
      finalTurnFinishedAt === before.finalTurnFinishedAt)
  return {
    finalActivityAt: laterTime(before.finalActivityAt, activityAt) ?? before.finalActivityAt,
    finalTurnFinishedAt,
    finalState: silent ? before.finalState : finalStateOf(state),
  }
}

/** A saved state as a stopped session's record keeps it: `blocked` and `error`, else null. */
function finalStateOf(saved: SessionAgentStateSaved): SessionFinalState | null {
  const { state, since, need, error } = agentStateOfSaved(saved)
  if (state !== 'blocked' && state !== 'error') return null
  return { state, since, ...(need && { need }), ...(error && { error }) }
}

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
