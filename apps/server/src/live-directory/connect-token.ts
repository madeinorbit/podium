/**
 * THE CONNECT TOKEN (POD-9106; design "Direct machine connections", POD-9105, section 4).
 *
 * The directory (`GET /live/where`, `route.ts`) hands one out for one live dial; the machine
 * process checks it before anything else ({@link ConnectGate}): signature, expiry, that the
 * slot is its own, that the workspace is the one the dial selects and that the path is the one
 * its use names. It is checked IN ADDITION to the dial's own proof (sign-in, machine key, media
 * grant). It is not stored and not single-use: its bounds are its life and its binding.
 *
 * Form: `v1.<payload>.<mac>`, both base64url; the payload is JSON
 * `{ w: workspaceId, s: slot, k: principal kind, p: principal id, u: use, e: expiresAtMs }`,
 * the MAC HMAC-SHA256 over `v1.<payload>` under the key the api and machine processes of a
 * deployment share ({@link CONNECT_KEY_ENV}; generated per start on a self-hosted server, which
 * hands it to its machine child).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  CLIENT_UPDATE_REQUIRED,
  CONNECT_TOKEN_INVALID,
  CONNECT_TOKEN_LIFE_MS,
  CONNECT_TOKEN_QUERY,
  FIRST_DIRECTORY_DAEMON_WIRE_VERSION,
  LIVE_PATH_PREFIXES,
  LIVE_USES,
  type LiveUse,
  type PeerHelloRejected,
} from '@podium/protocol'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import type { ServerMode } from '../server-mode'
import { readWorkspaceSelectors } from '../workspace-edge'

/** The deployment's shared key (hosted): at least 32 characters. */
export const CONNECT_KEY_ENV = 'PODIUM_LIVE_CONNECT_KEY'
/** The key before a rotation: still accepted by checks, never used to sign. */
export const CONNECT_KEY_PREVIOUS_ENV = 'PODIUM_LIVE_CONNECT_KEY_PREVIOUS'
const MIN_KEY_LENGTH = 32

/** The keys a process signs and checks with. */
export interface ConnectKeys {
  readonly current: string
  readonly previous?: string
}

/** The keys from the environment, or undefined when none is set. Malformed: throws. */
export function connectKeysFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): ConnectKeys | undefined {
  const current = env[CONNECT_KEY_ENV] || undefined
  const previous = env[CONNECT_KEY_PREVIOUS_ENV] || undefined
  if (current === undefined) {
    if (previous !== undefined)
      throw new Error(`${CONNECT_KEY_PREVIOUS_ENV} is set without ${CONNECT_KEY_ENV}`)
    return undefined
  }
  if (current.length < MIN_KEY_LENGTH)
    throw new Error(`${CONNECT_KEY_ENV} must be at least ${MIN_KEY_LENGTH} characters`)
  if (previous !== undefined && (previous.length < MIN_KEY_LENGTH || previous === current))
    throw new Error(
      `${CONNECT_KEY_PREVIOUS_ENV} must be at least ${MIN_KEY_LENGTH} characters and differ from ${CONNECT_KEY_ENV}`,
    )
  return previous === undefined ? { current } : { current, previous }
}

/** A fresh key for one start of a self-hosted server (handed to its machine child). */
export function generateConnectKey(): string {
  return randomBytes(32).toString('base64url')
}

/** Who asked the directory. */
/**
 * Who a token was handed to. `pairing`: a machine that showed an open pair code (its id is the
 * machine id it named, not yet proven); its token is good for `/machine` only.
 */
export interface ConnectPrincipal {
  readonly kind: 'member' | 'machine' | 'pairing'
  readonly id: string
}

/** What a token binds. */
export interface ConnectClaims {
  readonly workspaceId: string
  readonly slot: string
  readonly principal: ConnectPrincipal
  readonly use: LiveUse
  readonly expiresAtMs: number
}

const VERSION = 'v1'

function mac(key: string, signed: string): Buffer {
  return createHmac('sha256', key).update(signed, 'utf8').digest()
}

/** Sign a token for `claims` minus its expiry, which is `now + life`. */
export function mintConnectToken(
  keys: ConnectKeys,
  claims: Omit<ConnectClaims, 'expiresAtMs'>,
  now: number = Date.now(),
  lifeMs: number = CONNECT_TOKEN_LIFE_MS,
): { token: string; expiresInMs: number } {
  const payload = Buffer.from(
    JSON.stringify({
      w: claims.workspaceId,
      s: claims.slot,
      k: claims.principal.kind,
      p: claims.principal.id,
      u: claims.use,
      e: now + lifeMs,
    }),
    'utf8',
  ).toString('base64url')
  const signed = `${VERSION}.${payload}`
  return {
    token: `${signed}.${mac(keys.current, signed).toString('base64url')}`,
    expiresInMs: lifeMs,
  }
}

/** Why a token was refused (logged, never answered: the answer is one code). */
export type ConnectRefusal =
  | 'missing'
  | 'malformed'
  | 'signature'
  | 'expired'
  | 'slot'
  | 'workspace'
  | 'use'

/** Check a token's form, MAC and expiry; its binding is the caller's ({@link ConnectGate}). */
export function readConnectToken(
  keys: ConnectKeys,
  token: string,
  now: number = Date.now(),
): ConnectClaims | ConnectRefusal {
  if (token.length > 2048) return 'malformed'
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== VERSION) return 'malformed'
  const signed = `${parts[0]}.${parts[1]}`
  let given: Buffer
  try {
    given = Buffer.from(parts[2] as string, 'base64url')
  } catch {
    return 'malformed'
  }
  const proves = (key: string | undefined): boolean => {
    if (key === undefined) return false
    const expected = mac(key, signed)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }
  // Both keys are tried, so the time taken does not say which one matched.
  const current = proves(keys.current)
  const previous = proves(keys.previous)
  if (!current && !previous) return 'signature'
  let body: Record<string, unknown>
  try {
    body = JSON.parse(Buffer.from(parts[1] as string, 'base64url').toString('utf8'))
  } catch {
    return 'malformed'
  }
  const { w, s, k, p, u, e } = body
  if (
    typeof w !== 'string' ||
    typeof s !== 'string' ||
    (k !== 'member' && k !== 'machine' && k !== 'pairing') ||
    typeof p !== 'string' ||
    typeof u !== 'string' ||
    !(LIVE_USES as readonly string[]).includes(u) ||
    typeof e !== 'number' ||
    !Number.isSafeInteger(e)
  )
    return 'malformed'
  if (e <= now) return 'expired'
  return {
    workspaceId: w,
    slot: s,
    principal: { kind: k, id: p },
    use: u as LiveUse,
    expiresAtMs: e,
  }
}

/** The use a live path needs, or undefined for a path no token is asked for. */
export function useOfLivePath(path: string): LiveUse | undefined {
  // A desktop view's own grant is minted by the holder under its own base: no token (section 5).
  if (path.startsWith('/desktop-stream/view/')) return undefined
  if (path === '/client') return 'client'
  if (path === '/daemon') return 'daemon'
  if (path === '/machine') return 'machine'
  if (LIVE_PATH_PREFIXES.some((prefix) => path.startsWith(prefix))) return 'desktop-stream'
  return undefined
}

/** What the gate needs to know of its process. */
export interface ConnectGateOptions {
  readonly keys: ConnectKeys
  /** This process's own slot. */
  readonly slot: string
  /** The process's edition: which workspace a dial selects. */
  readonly edition: ServerMode
  readonly now?: () => number
  /** Told of every refusal, with its reason (never the token). */
  readonly onRefused?: (reason: ConnectRefusal, path: string) => void
}

/** THE MACHINE PROCESS'S FIRST CHECK OF A LIVE DIAL: before the workspace is looked up. */
export interface ConnectGate {
  /**
   * The refusal for `request` at the decoded `path`, or undefined when it may go on. Reads
   * nothing but the request: the workspace it selects is read from its selectors, which on a
   * hosted process name it by id (a self-hosted server has one).
   */
  check(request: Request, path: string): Response | undefined
  /**
   * The dial went on without a token only as a daemon from before the directory (self-hosted,
   * `required`): its hello must then offer a wire version from before it
   * ({@link helloPredatesDirectory}), or the socket is refused.
   */
  legacyDial(request: Request, path: string): boolean
  /**
   * A `/client` dial without a token, from a client app that predates the directory: the
   * workspace it names, so ws-server can tell it to reload on an open socket (a browser never
   * reads a 426). Undefined for any other dial, or one that names no single workspace.
   */
  tokenlessClient(request: Request, path: string): string | undefined
}

/** The workspace a dial selects, by id, or undefined when it names none or several. */
export function dialWorkspace(request: Request, mode: ServerMode): string | undefined {
  if (mode === 'self-hosted') return SELF_HOSTED_WORKSPACE_ID
  const read = readWorkspaceSelectors(request)
  if (read.kind === 'invalid') return undefined
  const values = new Set(read.selectors.map((selector) => selector.value))
  if (values.size !== 1 || read.selectors.some((selector) => selector.source === 'header'))
    return undefined
  return [...values][0]
}

// LEGACY(remove-after: 2027-06): a self-hosted daemon from before the live directory dials
// without a token (and names its wire version only in its hello); it is admitted as before so its
// live link delivers its update (design POD-9105 section 9, decision 2). Removing it drops the
// update path of such a daemon.
function legacyDaemonPath(use: LiveUse, edition: ServerMode): boolean {
  return edition === 'self-hosted' && (use === 'daemon' || use === 'machine')
}

/**
 * Whether a tokenless daemon's first frame offers a wire version from before the directory. A
 * frame that is no envelope hello is left to the daemon admission, which refuses or answers it.
 */
export function helloPredatesDirectory(first: string | Buffer): boolean {
  let frame: unknown
  try {
    frame = JSON.parse(typeof first === 'string' ? first : first.toString('utf8'))
  } catch {
    return true
  }
  const v = (frame as { v?: unknown } | null)?.v
  return typeof v !== 'number' || v < FIRST_DIRECTORY_DAEMON_WIRE_VERSION
}

/** A client app's dial from before the directory, outside a browser socket: update and reload. */
export function clientUpdateRequired(): Response {
  return new Response(
    JSON.stringify({
      error: CLIENT_UPDATE_REQUIRED,
      message: 'This app is older than the server: reload it to update.',
    }),
    { status: 426, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } },
  )
}

/**
 * The one frame of a browser socket from a client app before the directory (POD-7841's path): a
 * version refusal, which makes the app re-check `/version` and reload onto the served build.
 */
export function tokenlessClientRejection(support: {
  readonly wire: number
  readonly min: number
}): PeerHelloRejected {
  return {
    type: 'peerHelloRejected',
    reason: 'unsupported-version',
    message: 'this app is older than the server: reload it to update',
    support: { wire: support.wire, min: support.min },
  }
}

/** The one answer of every refused dial. */
export function connectTokenRefusal(): Response {
  return new Response(
    JSON.stringify({
      error: CONNECT_TOKEN_INVALID,
      message: 'This live dial needs a fresh connect token: ask GET /live/where again.',
    }),
    { status: 401, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } },
  )
}

export function createConnectGate(options: ConnectGateOptions): ConnectGate {
  const now = options.now ?? Date.now
  return {
    check(request, path) {
      const use = useOfLivePath(path)
      if (use === undefined) return undefined
      const tokens = new URL(request.url).searchParams.getAll(CONNECT_TOKEN_QUERY)
      const refuse = (reason: ConnectRefusal): Response => {
        options.onRefused?.(reason, path)
        return connectTokenRefusal()
      }
      if (tokens.length === 0) {
        if (legacyDaemonPath(use, options.edition)) return undefined
        // A client app from before the directory: told to update, not refused (an invalid token
        // is still 401). A browser's socket learns it from ws-server's frame instead.
        if (use === 'client') {
          options.onRefused?.('missing', path)
          return clientUpdateRequired()
        }
        return refuse('missing')
      }
      if (tokens.length > 1) return refuse('malformed')
      const claims = readConnectToken(options.keys, tokens[0] as string, now())
      if (typeof claims === 'string') return refuse(claims)
      if (claims.slot !== options.slot) return refuse('slot')
      if (claims.workspaceId !== dialWorkspace(request, options.edition)) return refuse('workspace')
      if (claims.use !== use || (claims.principal.kind === 'pairing' && use !== 'machine'))
        return refuse('use')
      return undefined
    },
    tokenlessClient(request, path) {
      if (path !== '/client' || new URL(request.url).searchParams.has(CONNECT_TOKEN_QUERY))
        return undefined
      return dialWorkspace(request, options.edition)
    },
    legacyDial(request, path) {
      const use = useOfLivePath(path)
      return (
        use !== undefined &&
        legacyDaemonPath(use, options.edition) &&
        !new URL(request.url).searchParams.has(CONNECT_TOKEN_QUERY)
      )
    },
  }
}
