/**
 * THE LIVE DIRECTORY AND THE CONNECT TOKEN (POD-9105, design "Direct machine connections",
 * sections 3 to 6; server side POD-9106, client apps and daemon POD-9107).
 *
 * A live socket (`/client`, `/daemon`, `/machine`, `/desktop-stream/…`) goes straight to the
 * machine process that holds its workspace. Before EVERY live dial a client app or a daemon asks
 * any api process where that is:
 *
 *     GET /live/where?workspace=<id or slug>&use=<use>[&avoid=<slot>]
 *
 * with its own credential: a client app its sign-in (cookie or bearer, as on any member route),
 * a daemon a {@link MACHINE_PROOF_HEADER}. The answer ({@link LiveWhereAnswer}) names the
 * workspace by id, the live base and a connect token that lives
 * {@link CONNECT_TOKEN_LIFE_MS}. The dial is then
 *
 *     <base><live path>?workspace=<workspaceId>&t=<token>
 *
 * (`https:` becomes `wss:`). The base is opaque: append the live path, never build or parse it.
 * Never keep a base or a token past one dial attempt, never write one to disk. A self-hosted
 * server answers the same route with its own origin as the base, so there is one dial path on
 * both editions.
 *
 * Every refusal is JSON `{ error, message? }`. A caller that may not dial the workspace gets
 * exactly what an unknown workspace answers: `404 workspace_not_found`. One caller is told more: a
 * machine that proves the credential it had before it was removed ({@link MACHINE_REMOVED}).
 */
import { z } from 'zod'
import { machineHelloTranscript } from './handshake/envelope'
import { UpdateGrantMessage } from './messages/update'
import {
  SERVICE_RESTART_CLOSE,
  SIGN_IN_ENDED_CLOSE,
  WORKSPACE_CONNECTION_LIMIT_CLOSE,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MACHINE_LIMIT_CLOSE,
  WORKSPACE_MOVED_CLOSE,
  WORKSPACE_RATE_LIMITED_CLOSE,
  WORKSPACE_SUSPENDED_CLOSE,
} from './sign-in-ended'

/** The directory's route, on every api process of both editions. */
export const LIVE_WHERE_PATH = '/live/where'

/** The public prefix of a slot's live base on hosted: `<origin>/live/<slot>`. */
export const LIVE_BASE_PREFIX = '/live/'

/** The query value of a dial that carries its connect token (a browser sets no socket header). */
export const CONNECT_TOKEN_QUERY = 't'

/** The query value naming the slot whose dial just failed before the socket opened. */
export const LIVE_AVOID_QUERY = 'avoid'

/** The query value naming what the dial is for. Absent: `client`. */
export const LIVE_USE_QUERY = 'use'

/** What a live dial is for; the token is bound to it. */
export const LIVE_USES = ['client', 'daemon', 'machine', 'desktop-stream'] as const
export type LiveUse = (typeof LIVE_USES)[number]

/** How long a connect token lives. */
export const CONNECT_TOKEN_LIFE_MS = 60_000

/** A slot name: the fixed public name of one machine process of the deployment, e.g. `m1`. */
export const LIVE_SLOT_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/

/** The slot a self-hosted server names in its answer: it has one machine process. */
export const SELF_HOSTED_SLOT = 'local'

/** The directory's answer. */
export const LiveWhereAnswer = z
  .object({
    /** The workspace's id: send it on the dial (`?workspace=`) and on `/feed`. */
    workspaceId: z.string().min(1).max(64),
    /** The slot answered; send it as `avoid` when the dial fails before the socket opens. */
    slot: z.string().regex(LIVE_SLOT_PATTERN),
    /** Absolute `http(s)` URL with no trailing slash; append the live path. */
    base: z.string().url().max(2048),
    /** Opaque; sent as `?t=` on the dial. */
    token: z.string().min(1).max(2048),
    expiresInMs: z.number().int().positive(),
  })
  .passthrough()
export type LiveWhereAnswer = z.infer<typeof LiveWhereAnswer>

/**
 * THE DAEMON'S CREDENTIAL ON THE DIRECTORY (a GET has no socket handshake to prove a key in).
 * One header, one of three forms:
 *
 *     Podium-Machine-Proof: key <machineId> <issuedAtMs> <signature>
 *     Podium-Machine-Proof: token <machineId> <token>
 *     Podium-Machine-Proof: pair <machineId> <pairCode>
 *
 * `key`: the machine's enrolled key signs {@link liveWhereTranscript} of the request's own
 * workspace selector (the exact `?workspace=` value or workspace header it sends;
 * empty on a self-hosted server where it sends none) at `issuedAtMs`, within
 * {@link MACHINE_PROOF_SKEW_MS} of the server's clock. `token`: a machine still on a bearer
 * credential sends it. `pair`: a machine that is pairing sends its one-use pair code; the
 * directory checks the code is open without spending it, and its token is good for `use=machine`
 * only. The proof only buys a connect token; the socket's own hello still proves the key in full,
 * or spends the pair code.
 */
export const MACHINE_PROOF_HEADER = 'Podium-Machine-Proof'

/**
 * THE REMOVED MACHINE (POD-9227). A machine whose row is revoked, and that proves the credential
 * of that row, gets the same `404 workspace_not_found` with `machine: 'removed'` beside it. It was
 * a member of the workspace, so the field tells it nothing new; it stops and asks its person to
 * let it in again. Everybody else gets the bare 404: an id without its key, a proof outside the
 * skew, an unknown workspace. Optional: a machine from before the field reads the 404 as ever,
 * which is what makes it try its pair code.
 */
export const MACHINE_REMOVED = 'removed'

/** How far a `key` proof's time may lie from the server's clock, either way. */
export const MACHINE_PROOF_SKEW_MS = 120_000

/**
 * What a machine key signs for the directory: the socket hello's transcript with a domain marker
 * in its installation slot (POD-9107: the supervisor signs hello transcripts only, so an old
 * supervisor beside a new daemon can sign it). A socket hello carries the real installation id
 * and a server-minted nonce and connection id, so neither proof replays as the other. An empty
 * selector is signed as `-` (a challenge's connection id is never empty).
 */
export function liveWhereTranscript(input: {
  readonly machineId: string
  readonly selector: string
  readonly issuedAtMs: number
}): string {
  return machineHelloTranscript({
    machineId: input.machineId,
    installationId: LIVE_WHERE_PROOF_DOMAIN,
    connectionId: input.selector === '' ? '-' : input.selector,
    nonce: String(input.issuedAtMs),
  })
}

/** The installation slot of {@link liveWhereTranscript}: never a real installation id. */
export const LIVE_WHERE_PROOF_DOMAIN = 'live-where-v1'

/** The header value of a `key` proof. */
export function machineKeyProofHeader(input: {
  readonly machineId: string
  readonly issuedAtMs: number
  readonly signature: string
}): string {
  return `key ${input.machineId} ${input.issuedAtMs} ${input.signature}`
}

/** The header value of a `token` proof. */
export function machineTokenProofHeader(machineId: string, token: string): string {
  return `token ${machineId} ${token}`
}

/** The header value of a `pair` proof. */
export function machinePairProofHeader(machineId: string, pairCode: string): string {
  return `pair ${machineId} ${pairCode}`
}

/** A parsed {@link MACHINE_PROOF_HEADER}, or undefined when it is malformed. */
export type MachineProof =
  | {
      readonly kind: 'key'
      readonly machineId: string
      readonly issuedAtMs: number
      readonly signature: string
    }
  | { readonly kind: 'token'; readonly machineId: string; readonly token: string }
  | { readonly kind: 'pair'; readonly machineId: string; readonly pairCode: string }

export function parseMachineProof(value: string | null): MachineProof | undefined {
  if (value === null || value.length > 4096) return undefined
  const parts = value.trim().split(/\s+/)
  const [kind, machineId] = parts
  if (!machineId || machineId.length > 128) return undefined
  if (kind === 'key' && parts.length === 4) {
    const issuedAtMs = Number(parts[2])
    const signature = parts[3] as string
    if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs <= 0 || signature.length === 0)
      return undefined
    return { kind, machineId, issuedAtMs, signature }
  }
  if (kind === 'token' && parts.length === 3) return { kind, machineId, token: parts[2] as string }
  if (kind === 'pair' && parts.length === 3)
    return { kind, machineId, pairCode: parts[2] as string }
  return undefined
}

/**
 * The refusal of a dial without a valid connect token: HTTP `401` before the upgrade, before any
 * workspace load. A browser sees only a failure before open.
 */
export const CONNECT_TOKEN_INVALID = 'connect_token_invalid'

/**
 * THE UPDATE GRANT OVER THE DIRECTORY (design POD-9105 section 9, revised). A daemon (and a
 * machine supervisor) names its wire window on `/live/where` as on a socket dial: `v` its
 * version, `vmin` its oldest. Below this server's window the directory answers `426`
 * {@link LiveWhereUpdateRequired}, with the update grant a live link would have sent when it has
 * one, so a daemon updates without a live link. Without a grant the daemon backs off and says so.
 */
export const LIVE_WIRE_QUERY = 'v'
export const LIVE_WIRE_MIN_QUERY = 'vmin'
export const DAEMON_UPDATE_REQUIRED = 'daemon_update_required'
export const LiveWhereUpdateRequired = z
  .object({
    error: z.literal(DAEMON_UPDATE_REQUIRED),
    message: z.string().max(2048).optional(),
    updateGrant: UpdateGrantMessage.optional(),
  })
  .passthrough()
export type LiveWhereUpdateRequired = z.infer<typeof LiveWhereUpdateRequired>

/**
 * THE FIRST DAEMON WIRE VERSION THAT DIALS THROUGH THE DIRECTORY (daemon wire 6). A self-hosted
 * machine process admits a `/daemon` or `/machine` dial without a connect token only when its
 * hello offers a version below this: a daemon from before the directory, on its update path
 * (design section 9, decision 2). Fixed at 6 when later bumps move DAEMON_WIRE_VERSION.
 */
export const FIRST_DIRECTORY_DAEMON_WIRE_VERSION = 6

/**
 * The `426` body `{error}` of a `/client` dial without a connect token: a client app from before
 * the directory, told to reload. A browser's socket gets a version refusal frame instead.
 */
export const CLIENT_UPDATE_REQUIRED = 'client_update_required'

/** The `503` body `{error}` of a dial whose workspace's holder does not answer (section 6). */
export const WORKSPACE_HOLDER_UNREACHABLE = 'workspace_holder_unreachable'

/**
 * THE LIVE PATHS a machine process answers, as the front passes them on after it stripped
 * `/live/<slot>`. `/desktop-stream/` is a prefix.
 */
export const LIVE_SOCKET_PATHS = ['/client', '/daemon', '/machine'] as const
export const LIVE_PATH_PREFIXES = ['/desktop-stream/'] as const

/** Whether `path` is a live path (dialled at a live base, never at the bare origin). */
export function isLivePath(path: string): boolean {
  return (
    (LIVE_SOCKET_PATHS as readonly string[]).includes(path) ||
    LIVE_PATH_PREFIXES.some((prefix) => path.startsWith(prefix))
  )
}

/** Every close code a live socket may end with, for the front and for client apps' tables. */
export const LIVE_CLOSE_CODES = {
  signedOut: SIGN_IN_ENDED_CLOSE.signedOut,
  accessEnded: SIGN_IN_ENDED_CLOSE.accessEnded,
  workspaceMoved: WORKSPACE_MOVED_CLOSE,
  workspaceHeldElsewhere: WORKSPACE_HELD_ELSEWHERE_CLOSE,
  workspaceConnectionLimit: WORKSPACE_CONNECTION_LIMIT_CLOSE,
  workspaceMachineLimit: WORKSPACE_MACHINE_LIMIT_CLOSE,
  workspaceRateLimited: WORKSPACE_RATE_LIMITED_CLOSE,
  workspaceSuspended: WORKSPACE_SUSPENDED_CLOSE,
  workspaceDeleted: WORKSPACE_DELETED_CLOSE,
  serviceRestart: SERVICE_RESTART_CLOSE,
} as const
