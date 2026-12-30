/**
 * WHAT A BOT IS TOLD (POD-9406): one alert per turn or question of an agent on a task that its
 * connection started. Pure: which state of a session is an alert, and what the POST says.
 *
 *  - `finished`: the turn ended by itself and nothing it started runs any more.
 *  - `needs-answer`: a question, a permission request, a plan to approve.
 *  - `failed`: an agent error, a crash, a failed start.
 *
 * An interrupted turn is no alert: whoever stopped it knows. Neither is an idle agent that never
 * had a turn.
 *
 * TEXT AGENTS WROTE travels in `agentText` alone. `message`, `text` and `context` hold one
 * sentence of ours with the task's title as a quoted literal: Claude's routines pass `text` to
 * their prompt, Cursor's automations `context`, Grok the whole body.
 */

import { createHash } from 'node:crypto'
import { type AgentState, sessionErrorFact, stillAtWork } from '@podium/model'

export type AlertKind = 'finished' | 'needs-answer' | 'failed'

/** The session facts an alert is read from: a stored row and the session's draft both fit. */
export interface AlertFacts {
  readonly status: string
  readonly agentState?: AgentState | undefined
  readonly exitCode?: number | null
  readonly spawnFailure?: string | null
  readonly stopReason?: string | null
  readonly stoppedAt?: string | null
}

export interface Alert {
  readonly kind: AlertKind
  /** Which turn or question it is: the same one read again gives the same mark. */
  readonly mark: string
}

export function alertOf(facts: AlertFacts): Alert | undefined {
  const { status, agentState: state } = facts
  if (status === 'exited') {
    const { agentState: _, ...exit } = facts
    return sessionErrorFact(exit)
      ? { kind: 'failed', mark: `stopped:${facts.stoppedAt ?? ''}` }
      : undefined
  }
  if (!state) return undefined
  const turn = state.turnStartedAt
  if (state.state === 'error') return { kind: 'failed', mark: `turn:${turn ?? state.since}` }
  if (state.state === 'blocked') return { kind: 'needs-answer', mark: `ask:${state.since}` }
  if (state.state !== 'idle' || stillAtWork(state)) return undefined
  return turn !== undefined && state.outcome === 'done'
    ? { kind: 'finished', mark: `turn:${turn}` }
    : undefined
}

export const sameAlert = (a: Alert | undefined, b: Alert | undefined): boolean =>
  a?.kind === b?.kind && a?.mark === b?.mark

/** The event's id, the same however often the state is read: `webhook-id` and the receipt. */
export const alertEventId = (connection: string, session: string, alert: Alert): string =>
  `evt_${createHash('sha256')
    .update(JSON.stringify([connection, session, alert.kind, alert.mark]))
    .digest('hex')
    .slice(0, 32)}`

const EVENT: Readonly<Record<AlertKind, string>> = {
  finished: 'task.finished',
  'needs-answer': 'task.needs_answer',
  failed: 'task.failed',
}

export interface AlertBodyInput {
  readonly id: string
  readonly at: string
  readonly kind: AlertKind
  readonly task: string
  /** The title as a quoted literal, already on one line. */
  readonly quotedTitle: string
  readonly title: string
  readonly url: string
  readonly status: string
  /** What the agent said or asked, scrubbed and capped; only what the connection may read. */
  readonly agentText?: { readonly answer?: string; readonly question?: string }
}

function sentence(input: AlertBodyInput): string {
  const task = `${input.task} ${input.quotedTitle}`
  const link = `(${input.url})`
  switch (input.kind) {
    case 'finished':
      return `Podium: the agent on ${task} finished its turn. Look with get_task ${input.task} and tell the person. ${link}`
    case 'needs-answer':
      return `Podium: ${task} needs an answer. Read the question with get_task ${input.task} and ask the person. ${link}`
    case 'failed':
      return `Podium: the agent on ${task} failed. See why with get_task ${input.task} and tell the person. ${link}`
  }
}

/** The POST's body for one alert. */
export function alertBody(input: AlertBodyInput): Record<string, unknown> {
  const message = sentence(input)
  return {
    event: EVENT[input.kind],
    id: input.id,
    at: input.at,
    task: input.task,
    title: input.title,
    url: input.url,
    status: input.status,
    message,
    text: message,
    context: message,
    ...(input.agentText ? { agentText: input.agentText } : {}),
  }
}

/** The body of "Send a test". */
export function testBody(id: string, at: string, url: string): Record<string, unknown> {
  const message = `Podium: this is a test. Alerts about the tasks you start will arrive here. Nothing to do. (${url})`
  return { event: 'test', id, at, url, message, text: message, context: message }
}
