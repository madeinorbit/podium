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
import { MACHINE_QUERY_KIND_MAX, type MachineQueryReason } from '@podium/protocol'
import { z } from 'zod'
import type { FamilyState } from '../derived-family'
import { defineQuery } from '../query-table'
import { MachineQueryRefused } from './refusal'

const q = defineQuery<FamilyState>()

/** What `machineQueries.ask` answers. */
export type MachineQueryResult =
  | { readonly ok: true; readonly answer: unknown }
  | { readonly ok: false; readonly reason: MachineQueryReason; readonly message: string }

const refused = (error: MachineQueryRefused): MachineQueryResult => ({
  ok: false,
  reason: error.reason,
  message: error.message,
})

export const MACHINE_QUERY_QUERIES = {
  ask: q(
    z.object({
      machineId: MachineIdField,
      kind: z.string().min(1).max(MACHINE_QUERY_KIND_MAX),
      request: z.unknown(),
    }),
    async (s, input, options): Promise<MachineQueryResult> => {
      const queries = s.machineQueries ?? s.modules.machineQueries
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
          signal: options?.signal,
          member: s.caller.userId,
        })
        return { ok: true, answer }
      } catch (error) {
        if (error instanceof MachineQueryRefused) return refused(error)
        throw error
      }
    },
  ),
} as const
