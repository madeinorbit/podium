/**
 * THE DERIVED ASSISTANT-CONNECTION SURFACE (POD-6317) — writes from the
 * contract table, the read from the query table, both through the one
 * derived-family builder.
 */

import { derivedFamilyProcedures, type FamilyProcedures } from '../derived-family'
import { ASSISTANT_CONNECTION_QUERIES } from './queries'
import { ASSISTANT_CONNECTION_COMMANDS_TRPC, selectAssistantConnectionState } from './registry'

export type AssistantConnectionProcedures = FamilyProcedures<
  typeof ASSISTANT_CONNECTION_COMMANDS_TRPC,
  typeof ASSISTANT_CONNECTION_QUERIES
>

/** Spread into `router.ts`'s `assistantConnections` router. */
export const assistantConnectionFamilyProcedures = (): AssistantConnectionProcedures =>
  derivedFamilyProcedures({
    family: 'assistantConnections',
    service: selectAssistantConnectionState,
    commands: ASSISTANT_CONNECTION_COMMANDS_TRPC,
    queries: ASSISTANT_CONNECTION_QUERIES,
  })
