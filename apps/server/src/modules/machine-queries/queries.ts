/**
 * THE ONE tRPC QUERY OF EVERY MACHINE QUERY KIND (POD-8022; design POD-8009 section 4).
 *
 * `machineQueries.ask({ machineId, kind, request })` is a person's query, as one web request: it
 * refuses a kind no member may ask (`forbidden`), asks with the signed-in member and the request's
 * abort signal (a client app that aborts its request cancels the query), and answers
 * `{ ok: true, answer }` or `{ ok: false, reason, message }`. A refusal is an answer, not an
 * error, so its reason reaches the client app whole. A new kind needs no line here.
 */
import { MachineIdField } from '@podium/model'
import {
  type HostMemoryBreakdown,
  MACHINE_QUERY_KIND_MAX,
  MACHINE_QUERY_KINDS,
  type MachineQueryReason,
} from '@podium/protocol'
import { z } from 'zod'
import type { FamilyState, SessionReach } from '../derived-family'
import { defineReachQuery } from '../query-table'
import { MachineQueryRefused } from './refusal'

const q = defineReachQuery<FamilyState>()

/** What `machineQueries.ask` answers. */
export type MachineQueryResult =
  | { readonly ok: true; readonly answer: unknown }
  | { readonly ok: false; readonly reason: MachineQueryReason; readonly message: string }

const refused = (error: MachineQueryRefused): MachineQueryResult => ({
  ok: false,
  reason: error.reason,
  message: error.message,
})

/**
 * WHAT A MEMBER'S ANSWER MAY NAME (POD-8700). A machine answers about everything it runs, and
 * `use` of a machine is not reach to the sessions on it: sessions are private (design §2.3,
 * POD-6283). So a kind whose answer lists sessions is cut to the sessions the asker may reach
 * before it leaves the server. The memory breakdown is the one: its `agents` rows name every
 * session on the machine; the rows of sessions the asker may not reach go, and their bytes
 * join `otherBytes`, so the totals still add up and name nobody.
 */
const MEMBER_ANSWER_CUTS: Readonly<
  Record<string, (answer: unknown, reach: SessionReach) => Promise<unknown>>
> = {
  [MACHINE_QUERY_KINDS.hostMemoryBreakdown.kind]: async (answer, reach) => {
    const breakdown = answer as HostMemoryBreakdown
    const reachable = await reach.reachable(breakdown.agents.map((agent) => agent.sessionId))
    const kept = breakdown.agents.filter((agent) => reachable.has(agent.sessionId))
    const cutBytes = breakdown.agents
      .filter((agent) => !reachable.has(agent.sessionId))
      .reduce((sum, agent) => sum + agent.bytes, 0)
    return { ...breakdown, agents: kept, otherBytes: breakdown.otherBytes + cutBytes }
  },
}

/** The answer as this member may read it. */
export async function memberAnswer(
  kind: string,
  answer: unknown,
  reach: SessionReach,
): Promise<unknown> {
  const cut = Object.hasOwn(MEMBER_ANSWER_CUTS, kind) ? MEMBER_ANSWER_CUTS[kind] : undefined
  return cut === undefined ? answer : await cut(answer, reach)
}

export const MACHINE_QUERY_QUERIES = {
  ask: q(
    z.object({
      machineId: MachineIdField,
      kind: z.string().min(1).max(MACHINE_QUERY_KIND_MAX),
      request: z.unknown(),
    }),
    async (s, input, options): Promise<MachineQueryResult> => {
      const queries = s.machineQueries
      const spec = queries.definedKind(input.kind)
      if (spec === undefined) {
        return refused(
          new MachineQueryRefused('unknown-kind', `The server does not ask '${input.kind}'.`),
        )
      }
      if (!spec.askedBy.includes('member')) {
        return refused(new MachineQueryRefused('forbidden', `'${input.kind}' is for the server.`))
      }
      try {
        const answer = await queries.ask(spec, input.machineId, input.request, {
          signal: options.signal,
          member: s.caller.userId,
        })
        return { ok: true, answer: await memberAnswer(input.kind, answer, options.reach) }
      } catch (error) {
        if (error instanceof MachineQueryRefused) return refused(error)
        throw error
      }
    },
  ),
} as const
