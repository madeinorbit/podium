/**
 * WHAT IS NEWS ABOUT AN AGENT (POD-9454): decided once per saved agent state, in the transaction of
 * its report, and read by everyone who tells somebody: the stored `session.phase` row the steward
 * wakes a parent from, the push, the notice in the app.
 *
 *  - `finished`: nothing of it runs any more. A turn that left a command, a timer or an agent behind
 *    is still `working` ({@link stillAtWork}).
 *  - `blocked`, `error`: a person has to act.
 *  - `idle`: it stands still without a result, after a turn a person stopped.
 *
 * ONCE PER PIECE OF WORK. A finish and an error are named by the turn that ended, a request by the
 * moment it was asked. The same one read again is no news, also after a gap in which nobody could
 * say what the agent did: then the last stored row says what was told before the gap.
 */
import { type AgentState, type SessionId, stillAtWork } from '@podium/model'
import { z } from 'zod'
import type { EventsRepository } from '../../store/events'

export const SESSION_PHASE_KIND = 'session.phase'

export type AgentFact = 'working' | 'blocked' | 'finished' | 'error' | 'idle'

export interface AgentNews {
  readonly fact: AgentFact
  /** When the state began. */
  readonly since?: string | undefined
  /** The last turn that ended by itself or failed. */
  readonly turn?: string | undefined
}

/** What a state says; undefined while nobody knows what the agent does. */
export function agentFact(state: AgentState): AgentNews | undefined {
  if (state.state === 'unknown') return undefined
  const at = { since: state.since, turn: state.turnFinishedAt }
  if (state.state === 'blocked' || state.state === 'error') return { fact: state.state, ...at }
  if (stillAtWork(state)) return { fact: 'working', ...at }
  // An agent that has just started is idle too, and finished nothing.
  const finished = state.outcome === 'done' && state.turnFinishedAt !== undefined
  return { fact: finished ? 'finished' : 'idle', ...at }
}

/** `left`: its turn had ended, and what it left behind still ran. */
function isNews(was: AgentNews, next: AgentNews, left = false): boolean {
  switch (next.fact) {
    // Not every idle after work is a finish: an agent killed in its turn and started again is idle
    // too, and names the turn before.
    case 'finished':
      return left || otherTurn(was, next)
    case 'error':
      return was.fact !== 'error' || otherTurn(was, next)
    case 'blocked':
      return was.fact !== 'blocked' || (was.since !== undefined && was.since !== next.since)
    case 'working':
      return was.fact !== 'working'
    case 'idle':
      return was.fact !== 'idle' && was.fact !== 'finished'
  }
}

/** `''` is no turn yet. A row of an older server says nothing of turns: then it is not another one. */
const otherTurn = (was: AgentNews, next: AgentNews): boolean =>
  was.turn !== undefined && next.turn !== undefined && was.turn !== next.turn

/** What was told of the session last, by its stored row; undefined when nothing was. */
async function lastTold(
  events: Pick<EventsRepository, 'listEventsSince'>,
  sessionId: SessionId,
): Promise<AgentNews | undefined> {
  const [row] = await events.listEventsSince(0, {
    kinds: [SESSION_PHASE_KIND],
    subject: sessionId,
    order: 'desc',
    limit: 1,
  })
  return row && storedNews(row.payload)
}

/**
 * Whether the error the session stands on was reported live, by the row that told it. One that came
 * only from replayed history was told to nobody, and starts nothing because a server restarted.
 */
export async function errorWasTold(
  events: Pick<EventsRepository, 'listEventsSince'>,
  sessionId: SessionId,
  state: AgentState,
): Promise<boolean> {
  const told = await lastTold(events, sessionId)
  return (
    told?.fact === 'error' && !otherTurn(told, { fact: 'error', turn: state.turnFinishedAt ?? '' })
  )
}

/** What `next` says that was not told before; undefined when it says nothing new. */
export async function agentNews(
  events: Pick<EventsRepository, 'listEventsSince'>,
  sessionId: SessionId,
  prev: AgentState | undefined,
  next: AgentState,
): Promise<AgentNews | undefined> {
  const news = agentFact(next)
  if (!news) return undefined
  const known = prev && agentFact(prev)
  if (known) {
    const left = prev.state === 'idle' && stillAtWork(prev)
    return isNews({ ...known, turn: known.turn ?? '' }, news, left) ? news : undefined
  }
  const told = await lastTold(events, sessionId)
  if (told) return isNews(told, news) ? news : undefined
  // Nothing was ever told. A result from before the gap is old; everything else is not.
  if (news.fact === 'idle') return undefined
  if (news.fact === 'finished' && news.turn === prev?.turnFinishedAt) return undefined
  return news
}

/**
 * THE STORED FORM. The words of the row are those older servers wrote and read, so two builds on one
 * database understand each other's rows during a deploy.
 */
const WORDS: Readonly<Record<AgentFact, { readonly phase: string; readonly verdict?: string }>> = {
  working: { phase: 'working' },
  blocked: { phase: 'needs_user' },
  finished: { phase: 'idle', verdict: 'done' },
  error: { phase: 'errored' },
  idle: { phase: 'idle' },
}

const FACTS: ReadonlyMap<string, AgentFact> = new Map(
  Object.entries(WORDS).map(([fact, { phase, verdict }]) => [
    verdict ? `${phase}/${verdict}` : phase,
    fact as AgentFact,
  ]),
)

const StoredNews = z.object({
  phase: z.string(),
  verdict: z.string().optional(),
  since: z.string().optional(),
  turn: z.string().optional(),
})

export function newsPayload({ fact, since, turn }: AgentNews): Record<string, string> {
  return { ...WORDS[fact], ...(since ? { since } : {}), turn: turn ?? '' }
}

/** What a stored `session.phase` row tells; undefined for a word no reaction knows. */
export function storedNews(payload: unknown): AgentNews | undefined {
  const row = StoredNews.safeParse(payload)
  if (!row.success) return undefined
  const { phase, verdict, since, turn } = row.data
  const fact = FACTS.get(`${phase}/${verdict}`) ?? FACTS.get(phase)
  return fact && { fact, since, turn }
}
