/** The assistant-connection commands on the plain path (ADR 12 D8). Routes: `trpc.ts`. */

import { TRPCError } from '@trpc/server'
import { definePlainFamily } from '../plain-command/declare'
import { readableRepos } from '../repos/readable'
import { ASSISTANT_CONNECTION_COMMANDS_TRPC, type AssistantConnectionState } from './registry'

export const ASSISTANT_CONNECTION_PLAIN_FAMILY = definePlainFamily({
  family: 'assistantConnections',
  service: (state): AssistantConnectionState => ({
    connections: state.services.assistantConnections,
    alerts: state.services.assistantAlerts,
    profiles: state.services.agentProfiles,
    repos: async () => await readableRepos(state.store, state.principal),
    member: state.caller.userId,
    reader: { services: state.services, principal: state.principal },
    requirePerson: () => {
      if (state.principal.kind !== 'user') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Assistant connections are managed by people in Settings.',
        })
      }
    },
  }),
  commands: ASSISTANT_CONNECTION_COMMANDS_TRPC,
})
