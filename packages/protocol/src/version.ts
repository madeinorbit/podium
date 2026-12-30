/**
 * Podium WIRE protocol versions — the protocol/FRAMING version of the
 * client↔server and server↔daemon message shapes in this package. One of three
 * INDEPENDENT version namespaces, which are never conflated (ADR 2 D4):
 *
 *  1. wire versions — peer-to-peer compatibility, sent on the WS URL (`/client?v=`);
 *  2. the replica schema version — the CLIENT's local store shape, owned by the
 *     client (ADR 6);
 *  3. the server's drizzle journal — server-internal, NEVER on
 *     the wire, never compared with a peer, never sent to a client.
 *
 * Conflating 1 and 3 is wrong in both directions: a migration that adds an index
 * moves the journal and changes NOTHING observable on the wire, while a reshaped
 * projection composed in code may touch no table at all. Different owners,
 * different lifecycles, different failure modes.
 *
 * **Bump ONLY on a breaking framing change.** Additive features — new fields, new
 * entity kinds on the change feed — negotiate by CAPABILITY instead (`hello.caps`,
 * e.g. CAP_METADATA_DELTA / CAP_SYNC_FEED_IDENTITY). That is why the oplog and
 * feed identity both shipped without a bump. Distinct from the MCP spec-date
 * constant in apps/server/src/mcp-route.ts.
 *
 * DAEMON_WIRE_VERSION, MIN_DAEMON_WIRE_VERSION and MIN_ADMITTED_DAEMON_WIRE_VERSION own daemon framing;
 * CLIENT_WIRE_VERSION and MIN_CLIENT_WIRE_VERSION own client framing. A
 * client-only feature never moves the daemon constant. Each peer offers its
 * inclusive [min,max] window; the acceptor answers the highest common version.
 * On the wire the maximum stays a bare integer (v / wireVersion / URL ?v=),
 * with an additive floor (vmin / wireVersionMin / URL &vmin=). An absent floor
 * offers only the maximum, preserving deployed parsers during rolling upgrades.
 *
 * Peers compare via {@link versionSupport} — the RANGE — not {@link isProtocolCompatible}.
 *
 * ---------------------------------------------------------------------------
 * THE SUPPORT WINDOW IS PERMANENT ARCHITECTURE; WHAT SITS IN IT IS NOT
 * ---------------------------------------------------------------------------
 *
 * `[MIN_CLIENT_WIRE_VERSION, CLIENT_WIRE_VERSION]` is a WINDOW, not two constants that
 * happen to differ. A Podium client is a PWA: a browser may hold a cached build
 * from before the deploy, and a phone may not open the app for a week. A server
 * that only ever accepted its own version would break every one of those on every
 * breaking release — so the window, the per-version edge adapters (`./edge/`),
 * the minimum-connected-version telemetry and the 426 backstop are KEPT
 * architecture. Deleting them recreates the next rollout's problem.
 *
 * Concrete translators carry mechanical expiry. When the support floor passes
 * their version, remove them and keep the registry, telemetry and 426 backstop
 * for the next rollout. The current window is [9, 9]. Version 9 moves
 * agent state and last activity out of the running session record into the
 * activity feed (POD-9385). A wire-8 app expects those fields on the record
 * and cannot show current state. The server asks it to update over HTTP (426)
 * or the /client rejection frame.
 *
 * Version 8 introduced the
 * transcript set (POD-7320): a transcript item may have the role `thinking`
 * and a `thinking` field, a session descriptor states `capabilities.thinking`,
 * and later lanes of the set add more items. A wire-7 app parses transcript
 * items strictly and would misread them, and no adapter serves it a translated
 * transcript, so the floor rose with it: a wire-7 app is refused with 426 (or
 * the `/client` rejection frame) and asked to update. Raising the floor
 * expired the version-6 feed adapter and the version-6 sync refusal reason.
 *
 * Version 7 (POD-7979) was version 6 plus one HTTP sync fact: the client
 * states its version on every sync request (`Podium-Wire-Version`) and the
 * server answers in that version, so a request that states none now comes from
 * outside the window and is refused with 426. Version 6 is saved data
 * on a connection of its own to the Sync process (POD-7766 to POD-7769): a
 * client app opens `/client` for requests, terminals, rooms and topics, and
 * `/feed` for the change feed; `/client` carries no saved data, its `hello`
 * carries no feed position and its `welcome` no shape tokens. The floor rose
 * with it: a wire-5 app expects saved data on `/client`, so it is refused with
 * 426 and asked to update instead of being welcomed to a list that never moves.
 *
 * Version 5 was the one breaking release for the whole POD-6253 sync log and
 * bootstrap epic; every lane in it stayed on 5 and clients updated with the
 * server, with no capability gate or fallback. Against version 4 it takes the live plane off the session
 * record (POD-6764), the issue bodies (brief, panel, description, activity notes)
 * off the issue record (POD-6767; as records of their own, POD-6921), stores issue panel items as records of their
 * own (POD-6778), builds the start-up load from the model tables so every row
 * carries the head number (POD-6770), requires per-kind shape tokens at connect
 * and in HTTP transfer headers (POD-6772), and slims the conversation record
 * (POD-6768).
 */

import { z } from 'zod'

/** Client framing evolves independently of daemon framing. Bump only for breaking
 * changes; additive features negotiate capabilities. Each floor retains the edge
 * adapters needed for cached clients and rolling daemon upgrades. */
export const CLIENT_WIRE_VERSION = 9

/**
 * @deprecated Use {@link versionSupport}. This equality check is NOT what the
 * server does and has no production callers — re-verified at the POD-1246
 * catch-up: `versionSupport` is the live gate (live/gateway/ws-server.ts and
 * handshake/negotiation.ts), `isProtocolCompatible` is called from nothing but
 * its own tests. ADR 2 D4 ratifies the range: it is both what ships and what is
 * correct, since it allows a rolling upgrade where server and client deploy
 * separately — already true of the PWA, whose bundle can lag the server across a
 * redeploy.
 *
 * The distinction the two encode, kept because it is the reason both names exist:
 * this asks "are we IDENTICAL", for peers that must speak the same dialect with
 * no translation available; `versionSupport` asks "can this be SERVED", for the
 * gateway, where an edge adapter may stand between.
 */
export function isProtocolCompatible(a: number, b: number): boolean {
  return Number.isInteger(a) && Number.isInteger(b) && a === b
}

/**
 * Oldest wire version the server still accepts. Raise per breaking release to
 * FORCE older peers to update — and note that raising it is the ACT that expires
 * the adapter for the version being dropped: `scripts/audit-wire-adapters.ts`
 * fails while an adapter for a version below this floor still exists, so the
 * floor and the adapter set cannot drift apart.
 */
export const MIN_CLIENT_WIRE_VERSION = 9

/**
 * Every version inside the window, ascending.
 *
 * The one place a "which versions do we serve" answer comes from. A caller
 * deriving its own from the two constants is how a gateway ends up advertising a
 * version it has no adapter for — so the adapter registry checks its coverage
 * against THIS, and refuses at construction if a version in the window has
 * nothing to serve it.
 */
export const SUPPORTED_CLIENT_WIRE_VERSIONS: readonly number[] = Array.from(
  { length: CLIENT_WIRE_VERSION - MIN_CLIENT_WIRE_VERSION + 1 },
  (_unused, index) => MIN_CLIENT_WIRE_VERSION + index,
)

/** Inclusive support window. A bare legacy version offers only that dialect. */
export const WireVersionRange = z
  .object({
    min: z.number().int().positive(),
    max: z.number().int().positive(),
  })
  .refine((range) => range.min <= range.max, 'inverted wire version range')

export const WireVersionOffer = z.union([z.number().int(), WireVersionRange])

export type WireVersionRange = z.infer<typeof WireVersionRange>
export type WireVersionOffer = z.infer<typeof WireVersionOffer>

// Wire 7 reports a session's agent state as `AgentState` (POD-9448). A server before it refuses the
// report as invalid; the daemon reports the current states again after its next handshake.
// Wire 6 is the live directory (POD-9106): a daemon asks `GET /live/where` where its workspace
// is live and dials that process with a connect token (FIRST_DIRECTORY_DAEMON_WIRE_VERSION). A
// self-hosted server still admits an older daemon's tokenless dial so it can be updated.
// Wire 5 is the transcript set (POD-7320): a runtime event's text fragment
// (`delta`) carries a required `offset` (POD-9051), and transcript items may be
// `thinking`. Wire 4 identified builds serving the hosted machine value-report
// contract.
export const DAEMON_WIRE_VERSION = 7

/**
 * THE OLDEST SERVER THIS RELEASE'S DAEMON AND SUPERVISOR LINK TO (POD-9187). A fleet update moves
 * the server last (POD-3170), so every other machine runs this release against the previous
 * release's server first. The daemon offers this floor in its hello, and every update manifest
 * carries it as `daemonWire.min`, so a server that is too old refuses the release before any
 * machine takes it. Lowering it is a claim about real older servers: `bun run
 * test:release-rollout` proves it.
 *
 * The name and the plain number stay as they are: an older running server reads both this and
 * DAEMON_WIRE_VERSION from a dev candidate's source by pattern (`readDaemonWireAt`).
 */
export const MIN_DAEMON_WIRE_VERSION = 3

/**
 * THE OLDEST DAEMON THIS SERVER ADMITS. Nothing to do with the floor above, although the numbers
 * may be equal. It stays at 3 so an older self-hosted daemon still links and can be sent its
 * update; its frames that no longer parse are dropped, never translated. Hosted admission requires
 * the current wire and tells an older daemon to update with a 426 that links the installer.
 */
export const MIN_ADMITTED_DAEMON_WIRE_VERSION = 3

/** The first daemon wire whose server stores a transcript item whole (POD-7320); see wire 5 above. */
export const FULL_ITEMS_DAEMON_WIRE_VERSION = 5

export function versionSupport(
  offered: WireVersionOffer,
  wire: number = CLIENT_WIRE_VERSION,
  min: number = MIN_CLIENT_WIRE_VERSION,
): 'ok' | 'too-old' | 'too-new' {
  const range = typeof offered === 'number' ? { min: offered, max: offered } : offered
  if (
    !Number.isInteger(range.min) ||
    !Number.isInteger(range.max) ||
    range.min < 1 ||
    range.min > range.max ||
    range.max < min
  )
    return 'too-old'
  if (range.min > wire) return 'too-new'
  return 'ok'
}

/**
 * Why a release with daemon range `daemon` cannot roll out from a server that speaks up to
 * `server.wire` and admits daemons from `server.min`, or undefined when it can.
 */
export function daemonRolloutRefusal(
  daemon: WireVersionRange,
  server: { readonly wire: number; readonly min: number },
  serverName = 'this server',
): string | undefined {
  const verdict = versionSupport(daemon, server.wire, server.min)
  if (verdict === 'ok') return undefined
  const cause =
    verdict === 'too-new'
      ? `its daemon links only to servers with wire ${daemon.min} or newer, and ${serverName} has wire ${server.wire}`
      : `its daemon speaks wire ${daemon.max} at most, and ${serverName} admits only wire ${server.min} or newer`
  return `This release cannot roll out: ${cause}. The server updates last, so no other machine could reach it.`
}
