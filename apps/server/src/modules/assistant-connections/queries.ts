/**
 * THE ASSISTANT-CONNECTION READ: `assistantConnections.list` (POD-9275). The caller's own live
 * connections, newest first, and the repositories an allowlist may name. Ended ones are left
 * out: a revoke cannot be undone, and connecting again makes a new one. People only.
 */

import type { TransportTag } from '@podium/commands'
import { z } from 'zod'
import { type AssistantConnectionState, connectionView, repoChoices } from './registry'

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
    state.requirePerson()
    return {
      connections: (await state.connections.list(state.member)).map(connectionView),
      repos: await repoChoices(state.repos),
    }
  }),
} as const

export type AssistantConnectionQueryName = keyof typeof ASSISTANT_CONNECTION_QUERIES
