/**
 * A PERSON'S READ MARK AND SNOOZE ON THE SYNC WRITE ENTRY POINT, BY ROW (POD-8157).
 *
 * `sessions.markRead`, `sessions.markUnread`, `snoozes.set` and `snoozes.clear`: the
 * session-state envelope's own target and handler (`session-state/registry.ts`), run on the
 * api services' `SessionUserState`. The target reads the session's row (live, and the
 * caller's), the handler writes the caller's row in the entry's unit of work: no session
 * object, so every process serves them, an api process included. Registered by the api
 * services (`api-services.ts`); the tRPC routes of the same names are adapters onto these.
 */

import type { ApiServices } from '../../api-services'
import type { SyncWriteRegistry } from '../sync-write/registry'
import {
  SESSION_USER_STATE_COMMANDS,
  type SessionUserStateDeps,
  sessionStatePrincipalFor,
  sessionUserStateCommandForSync,
} from './session-state/registry'

export function registerSessionUserStateCommands(
  registry: SyncWriteRegistry,
  services: Pick<ApiServices, 'sessionUserState'>,
): void {
  const deps: SessionUserStateDeps = { userState: services.sessionUserState }
  for (const name of SESSION_USER_STATE_COMMANDS) {
    const command = sessionUserStateCommandForSync(name)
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
