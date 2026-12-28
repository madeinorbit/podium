/**
 * WHICH AGENT OF A TASK A CALL MEANS (POD-9317). The seats are the deck's: the person's own
 * sessions on the task, the lead first, then by age.
 */

import type { JsonSchemaType } from '@modelcontextprotocol/server'
import type { IssueDeckNode, IssueDeckSession } from '@podium/model'
import type { TaskReport } from './task-tools'
import { literal, ToolRefusal } from './tool-refusal'

const SLEEPS: ReadonlySet<string> = new Set(['hibernated', 'exited'])

/** The lead, else the newest agent that runs, else the newest one. */
export function seatOf(node: Pick<IssueDeckNode, 'sessions'>): IssueDeckSession | undefined {
  const lead = node.sessions.find((seat) => seat.coordinator && seat.status !== 'exited')
  return lead ?? node.sessions.findLast((seat) => !SLEEPS.has(seat.status)) ?? node.sessions.at(-1)
}

/** An agent as Podium names it, e.g. POD-123-A. */
export const agentNameOf = (seat: IssueDeckSession): string => seat.displayRef ?? seat.sessionId

/** The agent the caller named, by its name in Podium or its id; else {@link seatOf}'s. */
export function namedSeat(
  report: Pick<TaskReport, 'displayRef'>,
  node: Pick<IssueDeckNode, 'sessions'>,
  asked: string | undefined,
): IssueDeckSession | undefined {
  if (asked === undefined) return seatOf(node)
  const word = asked.toLowerCase()
  const seat = node.sessions.find(
    (each) => each.sessionId === word || agentNameOf(each).toLowerCase() === word,
  )
  if (seat) return seat
  const names = node.sessions.map((each) => literal(agentNameOf(each)))
  throw new ToolRefusal(
    `${literal(asked)} is not an agent on ${report.displayRef}. ${names.length > 0 ? `On it: ${names.join(', ')}` : 'No agent is on it'}. Nothing was done.`,
  )
}

export const SESSION_ARG: JsonSchemaType = {
  type: 'string',
  minLength: 1,
  maxLength: 200,
  description:
    'Only when several agents are on the task and the person means a certain one: its name, e.g. POD-123-A, or its session id. Without it, the leading agent is taken.',
}
