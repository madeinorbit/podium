/**
 * THE ASSISTANT-CONNECTION READ — `list` (POD-6317). A table rather than a read
 * contract: a `visibility` class describes what a command WRITES.
 *
 * It answers the Settings page in one call: the caller's active connections,
 * newest first, and the repos an allowlist may name. Only the caller's own
 * connections are ever read (`listForMember(caller)`), so there is no filter to
 * get wrong. Revoked connections are left out: a revoke cannot be undone, and
 * connecting again makes a new connection.
 */

import type { TransportTag } from '@podium/commands'
import { z } from 'zod'
import { type AssistantConnectionState, connectionView, requirePerson } from './registry'

const SERVED_ON: readonly TransportTag[] = ['trpc']

export interface AssistantConnectionQuery<In extends z.ZodTypeAny, Out> {
  readonly input: In
  readonly exposure: readonly TransportTag[]
  readonly run: (state: AssistantConnectionState, input: z.infer<In>) => Out
}

const query = <In extends z.ZodTypeAny, Out>(
  input: In,
  run: (state: AssistantConnectionState, input: z.infer<In>) => Out,
): AssistantConnectionQuery<In, Out> => ({ input, exposure: SERVED_ON, run })

export const ASSISTANT_CONNECTION_QUERIES = {
  list: query(z.object({}).passthrough().optional(), async (state) => {
    const member = requirePerson(state.caller)
    const [rows, repoPaths] = await Promise.all([
      state.connections.listForMember(member),
      state.repoPaths(),
    ])
    return {
      connections: rows.filter((row) => row.revokedAt === null).map(connectionView),
      repoPaths: [...repoPaths],
    }
  }),
} as const

export type AssistantConnectionQueryName = keyof typeof ASSISTANT_CONNECTION_QUERIES
