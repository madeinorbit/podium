/**
 * THE ASSISTANT-CONNECTION READS.
 *
 * `list` (POD-9275): the caller's own live connections, newest first, each with the state of its
 * sign-in, and the repositories an allowlist may name. Ended ones are left out: a revoke cannot
 * be undone, and connecting again makes a new one. People only.
 *
 * `choices` (POD-9405): the machines, agents and models an assistant can be told to remember, the
 * ones the assistant itself is offered. Asked when a connection is opened. People only.
 * `alerts` (POD-9406): where one of them is told about its tasks, and what came of the last
 * alert. Never the key. People only.
 *
 * `names` (POD-9279): what the assistants that created tasks are called, for any member. Every
 * member reads every task, and a task names its creator by connection id only. An ended
 * connection keeps its name; an unknown id is left out.
 */

import type { TransportTag } from '@podium/commands'
import { AssistantConnectionIdField } from '@podium/model'
import { z } from 'zod'
import {
  type AssistantConnectionState,
  type AssistantName,
  asTrpcError,
  listConnections,
  machineChoices,
  repoChoices,
} from './registry'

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
      connections: await listConnections(state),
      repos: await repoChoices(state.repos),
    }
  }),
  choices: query(z.object({}).passthrough().optional(), async (state) => {
    state.requirePerson()
    return await machineChoices(state.reader)
  }),
  alerts: query(
    z.object({ id: z.string().max(64).pipe(AssistantConnectionIdField) }),
    async (state, { id }) => {
      state.requirePerson()
      return await state.alerts.view(state.member, id).catch(asTrpcError)
    },
  ),
  names: query(
    z.object({ ids: z.array(z.string().max(64).pipe(AssistantConnectionIdField)).max(100) }),
    async (state, { ids }): Promise<AssistantName[]> =>
      [...(await state.connections.namesOf(ids))].map(([id, name]) => ({ id, name })),
  ),
} as const

export type AssistantConnectionQueryName = keyof typeof ASSISTANT_CONNECTION_QUERIES
