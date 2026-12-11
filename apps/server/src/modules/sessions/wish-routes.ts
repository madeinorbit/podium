/**
 * `sessions.stop`, `sessions.hibernate` AND `sessions.resurrect` OVER tRPC, BY ROW (POD-8158).
 *
 * The routes of the command line app and older apps (the web and phone apps write
 * `records.session.edit` themselves). Each is the command plane's handler for its command,
 * with the plane's gate read from rows (`rowSessionTarget`) and the wish written through
 * `records.session.edit` (`LifecycleWishes`): no session object and no registry, so an api
 * process serves them. The process holding the session's machine link acts on the wish.
 * The relay arm (an agent's own `podium session stop`) keeps the plane's handler in the machine
 * process, which takes the controller's self-stop mark (`lifecycle-wish.ts`).
 */
import type { SessionDesired, SessionId } from '@podium/model'
import type { ApiServices } from '../../api-services'
import type { CommandPrincipal } from '../../command-principal'
import type { LifecycleOutcome } from './lifecycle-wish'
import { rowSessionTarget, type SessionGateStore } from './session-gate-rows'

/** The plane commands served by row. */
export const WISH_PLANE_COMMANDS = ['stop', 'hibernate', 'resurrect'] as const
export type WishPlaneCommand = (typeof WISH_PLANE_COMMANDS)[number]

const DESIRED: Readonly<Record<WishPlaneCommand, SessionDesired>> = {
  stop: 'stopped',
  hibernate: 'hibernated',
  resurrect: 'running',
}

/** One of the three, as `principal`; the plane's answers, gate refusals included. */
export async function wishPlaneRoute(
  deps: {
    readonly store: SessionGateStore
    readonly services: Pick<ApiServices, 'lifecycleWishes'>
  },
  principal: CommandPrincipal,
  overrideScope: boolean | undefined,
  command: WishPlaneCommand,
  input: { readonly sessionId: SessionId; readonly force?: boolean },
): Promise<LifecycleOutcome> {
  const target = await rowSessionTarget(
    deps.store,
    principal,
    input.sessionId,
    `sessions.${command}`,
    overrideScope,
  )
  // The plane's pinned not-found answer (POD-379), the same for an invisible session.
  if (target === undefined) return { ok: false, reason: 'unknown session' }
  return await deps.services.lifecycleWishes.desire(
    principal,
    overrideScope,
    target.sessionId,
    DESIRED[command],
    command === 'stop' && input.force === true,
  )
}
