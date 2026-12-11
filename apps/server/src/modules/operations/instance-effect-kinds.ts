/**
 * THE EFFECT KINDS THAT ACT ON THE WHOLE INSTANCE (ADR 12 D5 E3, POD-6358).
 *
 * A software update and a server move change the instance for everyone, so
 * every administrator reads their records, whoever started them; a member
 * reads none (feed visibility, `feed-visibility.ts`). A leaf module, so the
 * visibility policy can name the kinds without importing the code that runs
 * them.
 */

export const UPDATE_EFFECT_KIND = 'server.update'
export const SERVER_MOVE_EFFECT_KIND = 'server.move'

/**
 * WHY A SERVER WITHOUT THE INSTALLATION'S SERVICES FAILS THESE KINDS (POD-8148, POD-8127). A
 * server update and a server move are operations of a single-process self-hosted server
 * (POD-8160, operator question 2 option c): only there are the `update` and `server-move`
 * operation kinds registered. Every registry still registers both executors, so the kinds it
 * serves are always the published list; anywhere else (a hosted installation, a server without
 * a machine of its own) the effect fails at once with this reason instead of staying pending.
 */
export const NOT_AVAILABLE_ON_THIS_SERVER = 'not_available_on_this_server'

/** What a start of either kind is told where the kinds are not registered (POD-8160). */
export const SELF_HOSTED_ONLY_MESSAGE =
  'Server updates and server moves run only on a self-hosted server. This installation is updated by its deployment.'

/** The failure a `server.update` or `server.move` record ends with there. */
export const NOT_AVAILABLE_REFUSAL: { readonly code: string; readonly message: string } = {
  code: NOT_AVAILABLE_ON_THIS_SERVER,
  message: SELF_HOSTED_ONLY_MESSAGE,
}

export const INSTANCE_EFFECT_KINDS: ReadonlySet<string> = new Set([
  UPDATE_EFFECT_KIND,
  SERVER_MOVE_EFFECT_KIND,
])
