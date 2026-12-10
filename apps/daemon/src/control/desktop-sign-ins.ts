import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { QueryFailure, registerQueryKind } from '../machine-queries/kinds'

/**
 * A person's browser sign-ins on this machine (POD-7732, POD-8075): a machine query. `person` is
 * the server's key of the asker's own desktop home; clearing them is the machine command
 * `desktop.clear-sign-ins` (`../machine-commands/removals.ts`).
 */
registerQueryKind(MACHINE_QUERY_KINDS.desktopSignInSummary, async (request, ctx) => {
  if (request.person === undefined) throw new QueryFailure('No person was named.', 'forbidden')
  if (!ctx.desktops) return { state: 'not-installed' as const }
  return await ctx.desktops.browser(request.person, 'summary')
})
