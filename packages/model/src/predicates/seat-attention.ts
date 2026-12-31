/**
 * WHAT A SEAT WANTS FROM THE HUMAN, AND WHO MAY ASK ON A COORDINATED TASK
 * (POD-2171).
 *
 * ONE DERIVATION PER SEAT. {@link seatAttention} reads a session into three
 * raw facts: an error, a prompt only a human can answer, and any other ask;
 * {@link seatAsks} is the role policy over them. {@link coordinatedSeat} is
 * the whole verdict of one seat on a coordinated task: its role, its task's
 * lifecycle, its work, whether and since when it asks, and the class of its
 * error. On a coordinated task every surface reads that verdict (the sidebar
 * row, its counts and timers, the deck's words, counts and filters, the
 * CLI); none falls back to an older motion or needs-human predicate there.
 * An uncoordinated task keeps every surface exactly as it was.
 *
 * THE RULE. A task whose coordinator seat (`coordinatorSessionId`) is held by a
 * live session ({@link coordinatorLive}) is run by that session. The sessions
 * under it, its own helpers and every session in its sub-tree, are its
 * DELEGATES and report to it, not to the human:
 *
 *  - ASKS come only from the coordinator session and the task's OWN requests
 *    (its review or merge decision, a decision-type issue, an explicit
 *    needs-human flag). One known difference, kept on purpose: an open review
 *    alone asks on the sidebar row but not in the deck's task word, which asks
 *    for the offer posted with it (a deck rule for every task). A delegate's offer
 *    and a descendant task's own requests are for the coordinator. A
 *    descendant's own requests stay on that descendant's row.
 *  - WORK rolls up from the whole sub-tree, read apart from any ask: a working
 *    delegate makes the task read Working while the coordinator idles, even if
 *    the delegate also holds an offer.
 *  - EXCEPTIONS roll up from the whole sub-tree: an error (crash included) and a
 *    prompt only a human can answer.
 *  - Without a live coordinator (none claimed, or its session exited or
 *    archived) nothing is set aside and every session and sub-task asks as
 *    before. That is right for a simple task.
 *
 * NESTED COORDINATORS. A coordinated sub-task keeps its own asks (its
 * coordinator's, its own requests) on its own row. To a coordinated ancestor it
 * is a delegate like any other, so only its exceptions travel further up: the
 * ancestor's coordinator answers for the whole tree beneath it, the
 * sub-coordinator included. Under an ancestor with no live coordinator the
 * sub-task's asks bubble up as they always did.
 */

import type { AgentState } from '../entities/agent-state'
import type { MachineOnline } from './session-reconnecting'

/** The parts of an {@link AgentState} the rules read. */
export interface AgentStateFacts extends Pick<AgentState, 'state'> {
  readonly since?: string | null
  readonly outcome?: AgentState['outcome'] | null
  readonly waitingOn?: Partial<NonNullable<AgentState['waitingOn']>> | null
  readonly error?: { readonly class?: string | null } | null
}

/** The session facts the seat facts read; a stored row, a wire view and a model all fit. */
export interface SeatSessionFacts {
  /** `shell` has no agent, so no agent state: it is read from `busy`. */
  readonly agentKind?: string | null
  readonly status?: string | null
  /** The link to its machine as this reader knows it now, never a stored fact
   *  (ADR 12 D1): `undefined` is "not known", which is not "offline". */
  readonly machineOnline?: MachineOnline
  /** A message waits for it, so a start is a start for a turn: {@link messageWaiting}. */
  readonly queuedMessageCount?: number
  readonly messageWaiting?: boolean
  /** Its current run was started with a prompt, which travels in the run command
   *  and not in the queue. Says something only while it is `starting`. */
  readonly startsWithPrompt?: boolean
  readonly busy?: boolean | null
  readonly archived?: boolean | null
  readonly exitCode?: number | null
  readonly spawnFailure?: string | null
  readonly stopReason?: string | null
  readonly stoppedAt?: string | null
  readonly offer?: unknown
  /** What its start waits on (`SessionMeta.startWait`). */
  readonly startWait?: string | null
  /** When a Concertmaster's oldest open ask was opened (POD-7536); absent = none open. */
  readonly concertmasterAskedAt?: string | null
  /** What the agent does ({@link AgentState}): the activity feed's while the session runs, the
   *  record's once it stopped. The reader supplies it; no rule here knows where it is from. */
  readonly agentState?: AgentStateFacts | null
  /** False: that state is only the last thing heard (kept by this app, or its machine's link is
   *  down for the server). Absent: `machineOnline` alone decides. */
  readonly agentStateLive?: boolean | undefined
}

/** A seat's open pending interactions: how many, and when the earliest was asked (ms). */
export interface SeatInteractions {
  readonly count: number
  readonly since?: number | null
}

export const NO_INTERACTIONS: SeatInteractions = Object.freeze({ count: 0, since: null })

/** The raw attention facts of one seat. */
export interface SeatAttention {
  /** An error ({@link sessionErrorFact}): an agent error, a crash, out-of-memory, a failed start. */
  readonly error: boolean
  /**
   * Held at a prompt only a human can answer: `blocked` while the process
   * lives (a tool permission prompt, or a native question menu such as
   * AskUserQuestion or a trust dialog), or an open pending interaction row
   * (the same asks as the server stores them; they outlive the process). The
   * modal owns the session's terminal, so a coordinator's mail cannot answer
   * it. Also a Concertmaster's open ask (POD-7536): its person answers it in
   * the curated chat, and it outlives the process as an offer does.
   */
  readonly humanOnly: boolean
  /**
   * Any other request to a human: a standing offer, which outlives the
   * process. A coordinator can answer it by mail. How a turn ended is no
   * request (POD-9385): a question in plain text and a turn the human stopped
   * are both Idle.
   */
  readonly ask: boolean
}

/**
 * Error (D5): any agent error, a crash, out-of-memory, or a failed start.
 *
 * The `error` state stays until the next turn replaces it, which is the "a new
 * turn clears Error" rule; nothing here needs to remember it. A crash is an exit
 * nobody asked for (`stopReason: 'exited'`) with a non-zero code: a requested
 * stop (`self`, `parent`, `forced`) is Done whatever code the process returned.
 */
export function sessionErrorFact(session: SeatSessionFacts): boolean {
  if (session.agentState?.state === 'error') return true
  if (session.status !== 'exited') return false
  if (session.stopReason === 'oom') return true
  if (session.exitCode === -1 || session.spawnFailure) return true
  return session.stopReason === 'exited' && session.exitCode != null && session.exitCode !== 0
}

/**
 * WHAT A SESSION DOES, read apart from any ask: an offer never hides the work.
 *
 *  - `working`: a turn runs, a background agent does, or the process starts for
 *    a message that waits for it. A start goes on until its agent reports: a live
 *    one that has said nothing yet, with a message in its queue, still starts for it.
 *  - `waiting`: no turn runs, but a command or a timer it left behind does.
 *  - `unknown`: it runs and its agent has reported nothing, and no message waits.
 *  - `idle`: nothing runs. Also a parked process, whatever its last state said
 *    (a harness killed mid-turn freezes `working`), and a start for no message.
 *  - `ended`: the process is gone.
 */
export interface SessionDoing {
  readonly doing: 'working' | 'waiting' | 'unknown' | 'idle' | 'ended'
  /**
   * There is no live link to its machine, or the state is not current, so `working`
   * or `waiting` is only the last thing heard. A link that is not known counts as
   * none. Never true of the others: they stay true until something happens.
   */
  readonly stale: boolean
}

/** The fact `messageWaiting` from a session record: a queued message, or the prompt
 *  its start carries. The record keeps that mark after the start, when it says nothing. */
export function messageWaiting(
  session: Pick<SeatSessionFacts, 'startsWithPrompt' | 'queuedMessageCount' | 'status'>,
): boolean {
  return (
    (session.queuedMessageCount ?? 0) > 0 ||
    (session.startsWithPrompt === true && session.status === 'starting')
  )
}

/** The one reading of the raw agent state ({@link SessionDoing}). */
export function sessionDoing(session: SeatSessionFacts): SessionDoing {
  // The start is queued, not a last known report from a running agent.
  if (session.status === 'starting' && session.machineOnline === false)
    return { doing: 'waiting', stale: false }
  const doing = activityOf(session)
  const moves = doing === 'working' || doing === 'waiting'
  // A start and a shell say what they do without the agent's state.
  const heard =
    session.status === 'live' && session.agentKind !== 'shell' && !reportedNothing(session)
  return {
    doing,
    stale: moves && (session.machineOnline !== true || (heard && session.agentStateLive === false)),
  }
}

const reportedNothing = ({ agentState }: SeatSessionFacts): boolean =>
  !agentState || agentState.state === 'unknown'

function activityOf(session: SeatSessionFacts): SessionDoing['doing'] {
  const { status, agentState: state } = session
  const waits = session.messageWaiting ?? messageWaiting(session)
  if (status === 'exited') return 'ended'
  // The state of a starting session is its earlier run's.
  if (status === 'starting') return waits ? 'working' : 'idle'
  if (status !== 'live') return 'idle'
  if (session.agentKind === 'shell') return session.busy ? 'working' : 'idle'
  switch (state?.state) {
    case 'working':
      return 'working'
    case 'idle': {
      const left = state.waitingOn
      if ((left?.agents ?? 0) > 0) return 'working'
      return (left?.commands ?? 0) + (left?.timers ?? 0) > 0 ? 'waiting' : 'idle'
    }
    case 'blocked':
    case 'error':
      return 'idle'
    default:
      // Without its machine the message cannot reach it, and nobody ever saw it work.
      return waits && session.machineOnline === true ? 'working' : 'unknown'
  }
}

/** Its last turn ended by itself, and nothing of it runs. */
export function sessionTurnFinished(session: SeatSessionFacts): boolean {
  const { doing } = sessionDoing(session)
  if (session.status === 'starting' || doing === 'working' || doing === 'waiting') return false
  return session.agentState?.state === 'idle' && session.agentState.outcome === 'done'
}

/** One seat's {@link SeatAttention}; `pendingInteractions` counts its open interaction rows. */
export function seatAttention(session: SeatSessionFacts, pendingInteractions = 0): SeatAttention {
  const alive = session.status !== 'exited'
  return {
    error: sessionErrorFact(session),
    humanOnly:
      pendingInteractions > 0 ||
      (alive && session.agentState?.state === 'blocked') ||
      // Nobody is signed in to its harness in its sandbox (POD-9336): only its person can.
      session.startWait === 'sign-in' ||
      Boolean(session.concertmasterAskedAt),
    ask: Boolean(session.offer),
  }
}

/**
 * THE POLICY: whether a seat's asks reach the human. On its own task every ask
 * does; as a delegate under a live coordinator only a prompt only a human can
 * answer does. Errors are not asks: every surface reads `error` on its own and
 * it always rolls up.
 */
export function seatAsks(attention: SeatAttention, delegate = false): boolean {
  return attention.humanOnly || (!delegate && attention.ask)
}

/** A seat's role on a coordinated task. */
export type SeatRole = 'coordinator' | 'delegate'

/** One seat's verdict on a coordinated task ({@link coordinatedSeat}). */
export interface CoordinatedSeat {
  /** It counts at all: its task is open and it is not archived. A seat that does not asks nothing. */
  readonly counted: boolean
  /** It errored ({@link sessionErrorFact}), and counts. */
  readonly error: boolean
  /** It wants the human: an error, a prompt only a human can answer, or, as the coordinator, any other ask. */
  readonly asks: boolean
  /** When the earliest want it counts began (ms): an error at its state change (a crash at its
   *  stop), a prompt at its state change or the earliest open interaction, an offer when posted. */
  readonly asksSince: number | null
  /** Its error's class: the harness's for the `error` state, else `oom`, `spawn_failed` or `crashed`. */
  readonly errorClass: string | null
  /** What it does, read apart from any ask, and whether that is stale. */
  readonly activity: SessionDoing
  /** Its activity is work, even if stale. Use worksNow for counts. */
  readonly working: boolean
  /** {@link sessionTurnFinished}: never true together with `working`. */
  readonly done: boolean
  /** Its process is gone. The session word's Done. */
  readonly stopped: boolean
}

const ms = (iso: string | null | undefined): number | null => {
  const at = Date.parse(iso ?? '')
  return Number.isFinite(at) ? at : null
}
const earliest = (...at: (number | null | undefined)[]): number | null => {
  let first: number | null = null
  for (const value of at) if (value != null && (first === null || value < first)) first = value
  return first
}

/** The class of a seat's error, or null: the harness's own, or what kind of exit it was. */
export function seatErrorClass(session: SeatSessionFacts): string | null {
  if (!sessionErrorFact(session)) return null
  if (session.agentState?.state === 'error') return session.agentState.error?.class ?? 'unknown'
  if (session.stopReason === 'oom') return 'oom'
  if (session.exitCode === -1 || session.spawnFailure) return 'spawn_failed'
  return 'crashed'
}

/**
 * THE ONE DERIVATION of a seat on a coordinated task (POD-2171): the raw facts
 * ({@link seatAttention}), the role policy ({@link seatAsks}) and the task's
 * lifecycle in one verdict. A closed task or an archived seat asks nothing,
 * as the session word says (D5).
 */
export function coordinatedSeat(
  session: SeatSessionFacts,
  role: SeatRole,
  interactions: SeatInteractions = NO_INTERACTIONS,
  taskOpen = true,
): CoordinatedSeat {
  const attention = seatAttention(session, interactions.count)
  const counts = taskOpen && session.archived !== true
  const error = counts && attention.error
  const delegate = role === 'delegate'
  const asks = counts && (attention.error || seatAsks(attention, delegate))
  const state = session.agentState
  const stateSince = ms(state?.since)
  const alive = session.status !== 'exited'
  const activity = sessionDoing(session)
  return {
    counted: counts,
    error,
    asks,
    asksSince: asks
      ? earliest(
          error ? (alive ? stateSince : (ms(session.stoppedAt) ?? stateSince)) : null,
          attention.humanOnly && alive && state?.state === 'blocked' ? stateSince : null,
          interactions.count > 0 ? interactions.since : null,
          ms(session.concertmasterAskedAt),
          !delegate && attention.ask
            ? (ms((session.offer as { createdAt?: string }).createdAt) ?? stateSince)
            : null,
        )
      : null,
    errorClass: error ? seatErrorClass(session) : null,
    activity,
    working: activity.doing === 'working',
    done: sessionTurnFinished(session),
    stopped: activity.doing === 'ended',
  }
}

/** The coordinator-session facts {@link coordinatorLive} reads. */
export interface CoordinatorFacts {
  readonly status?: string | null
  readonly archived?: boolean | null
}

/**
 * The coordinator seat is held by a session that can still act: it exists, is
 * not archived and has not exited. A hibernated coordinator still counts; it
 * resumes on the next message.
 */
export function coordinatorLive(session: CoordinatorFacts | null | undefined): boolean {
  return session != null && session.archived !== true && session.status !== 'exited'
}
