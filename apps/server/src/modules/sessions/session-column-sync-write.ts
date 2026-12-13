/**
 * A SESSION'S COLUMNS ON THE SYNC WRITE ENTRY POINT, BY ROW (POD-8156).
 *
 * `sessions.setArchived`, `sessions.setWorkState`, `sessions.setIssueId` and
 * `sessions.dismissOffer`: the session-state envelope's own target and handler
 * (`session-state/registry.ts`), run on the api services. The target reads the session's owner
 * from its row; the handler writes one row statement in the entry's unit of work
 * (`SessionColumnWrites`): no session object, so every process serves them, an api process
 * included. The machine process learns each change through its `SessionFollower`. Registered by
 * the api services (`api-services.ts`); the tRPC routes of the same names are adapters onto these.
 */

import type { ApiServices } from '../../api-services'
import type { SyncWriteRegistry } from '../sync-write/registry'
import {
  SESSION_COLUMN_COMMANDS,
  type SessionColumnDeps,
  sessionColumnCommandForSync,
  sessionStatePrincipalFor,
} from './session-state/registry'

/** The column deps of the api services: the owner and the writes, from rows. */
export function sessionColumnDeps(
  services: Pick<ApiServices, 'sessionPrincipals' | 'sessionColumns'>,
): SessionColumnDeps {
  return {
    sessionOwner: async (sessionId) => await services.sessionPrincipals.sessionOwner(sessionId),
    columns: services.sessionColumns,
  }
}

export function registerSessionColumnCommands(
  registry: SyncWriteRegistry,
  services: Pick<ApiServices, 'sessionPrincipals' | 'sessionColumns'>,
): void {
  const deps = sessionColumnDeps(services)
  for (const name of SESSION_COLUMN_COMMANDS) {
    const command = sessionColumnCommandForSync(name)
    registry.register({
      name,
      def: command.def,
      target: async (input, { principal }) =>
        await command.target(
          input as Record<string, unknown>,
          sessionStatePrincipalFor(principal),
          deps,
        ),
      handle: async (ctx, input) =>
        await command.handle(
          input as Record<string, unknown>,
          sessionStatePrincipalFor(ctx.principal),
          deps,
          ctx.ledger,
        ),
    })
  }
}
