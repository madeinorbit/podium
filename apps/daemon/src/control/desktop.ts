import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { registerQueryKind } from '../machine-queries/kinds'

/**
 * A Concertmaster's desktop (POD-7526, POD-8123): one action, the live control kind
 * `desktop.act`. The server sends it at most once and numbers it on the link; the actions of one
 * session's desktop run one after another in the order they arrive
 * ({@link DesktopManager.inOrder}), and none is dropped. Always answered, so the server never
 * waits for its time limit: a daemon that runs no desktops says so.
 */
registerQueryKind(MACHINE_QUERY_KINDS.desktopAct, async (request, ctx) => {
  const desktops = ctx.desktops
  if (!desktops) {
    return {
      ok: false,
      error: 'This daemon runs no desktops.',
      desktop: { state: 'unavailable' as const, reason: 'This daemon runs no desktops.' },
    }
  }
  return await desktops.inOrder(
    request.sessionId,
    request.action,
    async () =>
      await desktops.handle(request.sessionId, request.action, request.cwd, request.person),
  )
})
