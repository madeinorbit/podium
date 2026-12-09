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
 * WHY A SERVER WITHOUT THE INSTALLATION'S SERVICES FAILS THESE KINDS (POD-8148). Every
 * registry registers both executors, so the kinds it serves are always the published list; on
 * a server without its own machine (hosted, or a server without a host) nothing can run them,
 * and the effect fails at once with this reason instead of staying pending.
 */
export const NOT_AVAILABLE_ON_THIS_SERVER = 'not_available_on_this_server'

/** The failure a `server.update` or `server.move` record ends with there. */
export function notAvailableOnThisServer(what: string): {
  readonly code: string
  readonly message: string
} {
  return {
    code: NOT_AVAILABLE_ON_THIS_SERVER,
    message: `${what} is not available on this server: it has no machine of its own.`,
  }
}

export const INSTANCE_EFFECT_KINDS: ReadonlySet<string> = new Set([
  UPDATE_EFFECT_KIND,
  SERVER_MOVE_EFFECT_KIND,
])
