/**
 * EVERY CALLER OF THE LIVE BRIDGE (POD-8102; design POD-8084, section 2.3).
 *
 * One row per file that calls `liveOf(`: the route or getter, why it needs live state and what
 * replaces it (a row to read, a machine command, a machine query). POD-8105 owns the list and
 * empties it; `live-bridge.allowlist.test.ts` fails when a file without a row calls `liveOf(`.
 */
export interface LiveBridgeRow {
  /** The file that calls `liveOf(`, relative to `apps/server/src`. */
  readonly file: string
  /** The route or getter. */
  readonly caller: string
  /** Why it needs the live composition today. */
  readonly why: string
  /** What replaces it. */
  readonly replacement: string
  readonly owner: 'POD-8105'
}

export const LIVE_BRIDGE_ALLOWLIST: readonly LiveBridgeRow[] = [
  {
    file: 'server.ts',
    caller: 'the tRPC context getters ctx.registry, ctx.repos and ctx.modules',
    why:
      'tRPC procedures read the registry, its modules and the repo registry; which procedure ' +
      'needs which is POD-8105’s list',
    replacement:
      'per procedure: rows read through the data composition, a machine command, or a ' +
      'machine query',
    owner: 'POD-8105',
  },
]
