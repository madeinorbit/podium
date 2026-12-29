/**
 * WHAT BECAME OF AN AGENT'S TURN, AND WHAT IT SAID (POD-9404), for a bot outside Podium. The
 * task's word is the person's: "Idle" fits an agent that finished and one that was stopped. This
 * says which, from the state the session's row holds, and finds the answer the turn ended with.
 *
 * Pure but for {@link lastAnswer}, which reads one page of the stored conversation as the member.
 * Any process answers alike, with the machine off too.
 */

import {
  type AgentRuntimeState,
  formatAgentError,
  isTurnOpen,
  type SessionId,
  type SessionWord,
  type UserId,
} from '@podium/model'
import type { SessionTranscripts } from '../sessions/transcript-read'
import { pageOf, type ShownText } from './shown-text'

export const TURN_STATES = [
  'working',
  'finished',
  'asked-you',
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
  readonly agentState?: AgentRuntimeState | null | undefined
}

export interface Turn {
  readonly sessionId: SessionId
  readonly state: TurnState
  readonly startedAt: string | null
  /** Null while it is open, and when nobody saw it end. */
  readonly finishedAt: string | null
  /** Why it failed, partly in the provider's words: untrusted text. */
  readonly failure: string | null
  /** It works, or waits inside the turn for an answer. */
  readonly open: boolean
  /** The end of the answer or all of it, as the agent's state quotes it. */
  readonly quote?: string
}

const RUNS: ReadonlySet<string> = new Set(['live', 'starting', 'reconnecting'])

/** An agent's latest turn; null before its first one, and when its state is not known. */
export function turnOf({ sessionId, word, status, agentState }: TurnSeat): Turn | null {
  const turn = {
    sessionId,
    startedAt: agentState?.turnStartedAt ?? null,
    finishedAt: agentState?.since ?? null,
    failure: null,
    open: false,
  }
  // An agent that compacts its context between turns still finished the one before.
  const from = agentState?.phase === 'compacting' ? agentState.compactingFrom : undefined
  const { phase, idle, error } = from ?? agentState ?? {}
  // The word knows more than the state: a start that failed, a process that crashed.
  if (phase === 'errored' || word === 'error')
    return { ...turn, state: 'failed', failure: error ? formatAgentError(error) : null }
  if (!agentState || phase === 'unknown' || turn.startedAt === null) return null
  if (isTurnOpen(agentState)) {
    if (!RUNS.has(status)) return { ...turn, state: 'interrupted', finishedAt: null }
    const state = phase === 'needs_user' ? 'asked-you' : 'working'
    return { ...turn, state, finishedAt: null, open: true }
  }
  const quote = idle?.summary?.trim() ? { quote: idle.summary.trim() } : {}
  switch (idle?.kind) {
    case 'done':
      return { ...turn, state: 'finished', ...quote }
    case 'open_todos':
      return { ...turn, state: 'waiting-for-open-todos', ...quote }
    case 'question':
      return { ...turn, state: 'asked-you', ...quote }
    // Here the state says what happened in words of its own, not the agent's.
    case 'approval':
      return { ...turn, state: 'asked-you' }
    case 'interrupted':
      return { ...turn, state: 'interrupted' }
    // A stop nobody could read is no evidence that the work was finished.
    case undefined:
      return null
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

/**
 * When something last happened on a task: its own change, or what its agents did. An agent whose
 * turn ended counts by that end: its process moves the row's time again when it is put to sleep
 * or drawn anew, and nobody worked then. One that works, failed or crashed counts by its row.
 */
export function lastActivityOf(
  updatedAt: string,
  seats: readonly (TurnSeat & { readonly lastActiveAt?: string | null | undefined })[],
): string {
  return seats.reduce((latest, seat) => {
    const turn = turnOf(seat)
    const at =
      turn?.state === 'failed' ? seat.lastActiveAt : (turn?.finishedAt ?? seat.lastActiveAt)
    return at && at > latest ? at : latest
  }, updatedAt)
}

/** Items looked at for the answer: behind it may stand the tool calls the turn ended with. */
const ITEMS_READ = 50

export interface TurnAnswer {
  /** The conversation it is from: `read_messages` takes it. */
  readonly session: SessionId
  /** Its old name. */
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
    session: sessionId,
    conversation: sessionId,
    at: answer.at,
    cut: !whole || page.nextOffset !== null,
    agentText: { text: page.text.trimEnd() },
  }
}
