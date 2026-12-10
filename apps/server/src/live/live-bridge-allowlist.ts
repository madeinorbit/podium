/**
 * EVERY CALLER OF THE LIVE BRIDGE (POD-8102; design POD-8084, section 2.3).
 *
 * One row per caller of `liveOf(`, by file: the route or getter and why it needs live state.
 * Two kinds:
 *
 * - `debt`: a web handler that reads live state today and should not; the row says what replaces
 *   it (a row to read, a machine command, a machine query). POD-8105 owns these and empties them.
 * - `machine-route`: live traffic by nature, registered only in a process with the `machine` role
 *   (POD-8091). It stays: it is not a debt.
 *
 * `live-bridge.allowlist.test.ts` fails when a file without a row calls `liveOf(`.
 */
interface LiveBridgeRowBase {
  /** The file that calls `liveOf(`, relative to `apps/server/src`. */
  readonly file: string
  /** The route or getter. */
  readonly caller: string
  /** Why it needs the live composition. */
  readonly why: string
}

export interface LiveBridgeDebtRow extends LiveBridgeRowBase {
  readonly kind: 'debt'
  /** What replaces it. */
  readonly replacement: string
  readonly owner: 'POD-8105'
}

export interface LiveBridgeMachineRouteRow extends LiveBridgeRowBase {
  readonly kind: 'machine-route'
}

export type LiveBridgeRow = LiveBridgeDebtRow | LiveBridgeMachineRouteRow

export const LIVE_BRIDGE_ALLOWLIST: readonly LiveBridgeRow[] = [
  {
    kind: 'debt',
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
  {
    kind: 'machine-route',
    file: 'server.ts',
    caller: 'the /desktop-stream/* HTTP handlers',
    why:
      "a desktop view is the live session's: its grant and its stream live in the transport of " +
      'the workspace’s live composition, and the bytes come over its daemon link; the front ' +
      'router sends the path to the machine pool, and an api process does not register it',
  },
]
