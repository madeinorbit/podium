/**
 * WHAT BECAME OF AN AGENT'S TURN, AND WHAT IT SAID (POD-9404), for a bot outside Podium. The
 * task's word is the person's: "Idle" fits an agent that finished and one that was stopped. This
 * says which, from the agent's state, and finds the answer the turn ended with.
 *
 * Pure but for {@link lastAnswer}, which reads one page of the stored conversation as the member.
 * Any process answers alike, with the machine off too.
 */

import {
  type AgentRuntimeState,
  type AgentState,
  agentStateFromRuntime,
  formatAgentError,
  type SessionId,
  type SessionWord,
  stillAtWork,
  type UserId,
} from '@podium/model'
import type { SessionTranscripts } from '../sessions/transcript-read'
import { pageOf, type ShownText } from './shown-text'

export const TURN_STATES = [
  'working',
  'finished',
  'asked-you',
  // No turn is reported as this any more; the word stays in the published list.
  'waiting-for-open-todos',
  'interrupted',
  'failed',
] as const
export type TurnState = (typeof TURN_STATES)[number]

/** One agent on a task: its session as its row and the task's deck hold it. */
export interface TurnSeat {
  readonly sessionId: SessionId
  readonly word: SessionWord
  /** The row's own status. */
  readonly status: string
  readonly agentState?: AgentState | undefined
  /** The end of the last answer, as the machine reported it with the state. */
  readonly quote?: string | undefined
}

/** A seat's state from the session's row, which still holds it in its old form. */
export function seatState(
  stored: AgentRuntimeState | null | undefined,
): Pick<TurnSeat, 'agentState' | 'quote'> {
  if (!stored) return {}
  return { agentState: agentStateFromRuntime(stored), quote: stored.idle?.summary }
}

export interface Turn {
  readonly sessionId: SessionId
  readonly state: TurnState
  readonly startedAt: string | null
  /** Null while it is open, and when nobody saw it end. */
  readonly finishedAt: string | null
  /** Why it failed, partly in the provider's words: untrusted text. */
  readonly failure: string | null
  /** It works, waits inside the turn for an answer, or something it started still runs. */
  readonly open: boolean
  /** The end of the answer or all of it, as the agent's state quotes it. */
  readonly quote?: string
}

const RUNS: ReadonlySet<string> = new Set(['live', 'starting', 'reconnecting'])

/** An agent's latest turn; null before its first one, and when its state is not known. */
export function turnOf({ sessionId, word, status, agentState, quote }: TurnSeat): Turn | null {
  const startedAt = agentState?.turnStartedAt ?? null
  const turn = {
    sessionId,
    startedAt,
    finishedAt: agentState?.since ?? null,
    failure: null,
    open: false,
  }
  // The word knows more than the state: a start that failed, a process that crashed.
  if (agentState?.state === 'error' || word === 'error') {
    const error = agentState?.error
    return { ...turn, state: 'failed', failure: error ? formatAgentError(error) : null }
  }
  if (!agentState || agentState.state === 'unknown' || startedAt === null) return null
  const asks = agentState.state === 'blocked'
  if (asks || stillAtWork(agentState)) {
    if (!RUNS.has(status)) return { ...turn, state: 'interrupted', finishedAt: null }
    return { ...turn, state: asks ? 'asked-you' : 'working', finishedAt: null, open: true }
  }
  if (agentState.outcome === 'interrupted') return { ...turn, state: 'interrupted' }
  // What it did between turns, compacting for one, does not undo the turn's end.
  const ended = agentState.turnFinishedAt
  if (agentState.outcome === undefined && !(ended !== undefined && ended >= startedAt)) return null
  const said = quote?.trim()
  return {
    ...turn,
    state: 'finished',
    finishedAt: ended !== undefined && ended >= startedAt ? ended : turn.finishedAt,
    ...(said ? { quote: said } : {}),
  }
}

const RANK: Readonly<Record<TurnState, number>> = {
  failed: 0,
  'asked-you': 1,
  working: 2,
  finished: 3,
  'waiting-for-open-todos': 3,
  interrupted: 3,
}

const lastMoment = (turn: Turn): string => turn.finishedAt ?? turn.startedAt ?? ''

/** The turn a task stands for: ranked as its word is, and the latest among equals. */
export function taskTurnOf(seats: readonly TurnSeat[]): Turn | null {
  const turns = seats.flatMap((seat) => turnOf(seat) ?? [])
  const [first] = turns.sort(
    (a, b) => RANK[a.state] - RANK[b.state] || lastMoment(b).localeCompare(lastMoment(a)),
  )
  return first ?? null
}

/** Items looked at for the answer: behind it may stand the tool calls the turn ended with. */
const ITEMS_READ = 50

export interface TurnAnswer {
  /** The conversation it is from: `read_messages` takes it. */
  readonly conversation: SessionId
  readonly at: string | null
  /** There is, or may be, more of it. */
  readonly cut: boolean
  readonly agentText: { readonly text: string }
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * THE LAST THING THE AGENT SAID IN A TURN THAT IS OVER, masked, at most `max` characters; null
 * while the turn is open or when it said nothing.
 *
 * The stored conversation can be a moment behind the state. So a message counts as the answer
 * only when it holds the words the state quotes; until then the quote itself is the answer.
 */
export async function lastAnswer(
  read: {
    readonly transcripts: Pick<SessionTranscripts, 'read'>
    readonly member: UserId
    readonly shown: ShownText
  },
  turn: Turn | null,
  max: number,
): Promise<TurnAnswer | null> {
  if (!turn || turn.open) return null
  const { sessionId, quote } = turn
  const { items } = await read.transcripts.read(
    { sessionId, direction: 'before', limit: ITEMS_READ },
    { kind: 'user', id: read.member },
  )
  let said: { text: string; at: string | null } | undefined
  for (const item of [...items].reverse()) {
    if (item.queued || item.dropped) continue
    // What the turn was asked: what stands before it answered something else.
    if (item.role === 'user' && item.promptEntry !== false && item.event !== 'interrupt') break
    if (item.role !== 'assistant' || item.text.trim() === '') continue
    said = { text: item.text.trim(), at: item.ts ?? turn.finishedAt }
    break
  }
  const holdsQuote =
    quote === undefined || flat(said?.text ?? '').includes(flat(quote.replace(/(?:…|\.{3})$/, '')))
  const whole = said !== undefined && holdsQuote
  const answer = whole ? said : quote && { text: quote, at: turn.finishedAt }
  if (!answer) return null
  const page = pageOf(read.shown(answer.text), 0, max)
  return {
    conversation: sessionId,
    at: answer.at,
    cut: !whole || page.nextOffset !== null,
    agentText: { text: page.text.trimEnd() },
  }
}
