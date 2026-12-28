/** THE ASSISTANT-CONNECTION SURFACE: writes from their contracts, `list` from the query table. */

import type { FamilyProcedures } from '../derived-family'
import { plainFamilyProcedures } from '../plain-command/family'
import { ASSISTANT_CONNECTION_PLAIN_FAMILY } from './plain-family'
import { ASSISTANT_CONNECTION_QUERIES } from './queries'
import type { ASSISTANT_CONNECTION_COMMANDS_TRPC } from './registry'

export type AssistantConnectionProcedures = FamilyProcedures<
  typeof ASSISTANT_CONNECTION_COMMANDS_TRPC,
  typeof ASSISTANT_CONNECTION_QUERIES
>

/** Spread into `router.ts`'s `assistantConnections` router. */
export const assistantConnectionFamilyProcedures = (): AssistantConnectionProcedures =>
  plainFamilyProcedures(ASSISTANT_CONNECTION_PLAIN_FAMILY, ASSISTANT_CONNECTION_QUERIES)
