/**
 * The direct (non-relay) issue client, carrying the operator's credential [POD-1376].
 *
 * Every `podium <verb>` module picks one of two transports: a constrained agent's calls
 * ride its daemon relay (which applies scope), and everything else talks to THE SERVER
 * THIS MACHINE BELONGS TO over tRPC (POD-9037): the server on this machine when this
 * installation runs one, else the server its daemon is paired to. {@link operatorIssueClient}
 * is the only way a verb builds that client; `operator-client.test.ts` holds every verb to it. That second path used to send no credential at all, so on a
 * password-protected instance it failed on every call — reads and writes alike — with
 * "Unable to transform response from server", because the auth guard's 401 body is not a
 * tRPC envelope.
 *
 * One helper rather than eight call sites resolving the token themselves: the credential
 * lookup order (PODIUM_SESSION_TOKEN, then the state-dir cache) has to be identical for
 * `podium issue` and `podium mail` and the rest, or the operator would find some verbs
 * authenticated and others not.
 *
 * No credential is the correct, silent state on an instance with no password: the server's
 * clientAuthGuard passes those requests through untouched.
 */
import { workspaceCapacityLink } from '@podium/client-core/workspace-capacity'
import {
  WORKSPACE_CONNECTION_LIMIT_COPY,
  WORKSPACE_MOVED_COPY,
  workspaceNotice,
  workspaceRefusalOf,
} from '@podium/client-core/workspace-close'
import { type IssueTrpc, makeIssueClient } from '@podium/issue-client'
import {
  deviceSignInCookieName,
  SESSION_COOKIE,
  WORKSPACE_CONNECTION_LIMIT_CLOSE,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MOVED_CLOSE,
  WORKSPACE_SUSPENDED_CLOSE,
} from '@podium/protocol'
import {
  type EnvSource,
  loadConfig,
  localServerUrl,
  type PodiumConfig,
  resolveMode,
  resolvePort,
  stateDir,
} from '@podium/runtime/config'
import { httpOriginOf } from '@podium/runtime/server-follow'
import {
  isOldFormSessionToken,
  readCachedSessionToken,
  readOldFormSessionToken,
  readRemoteSignIn,
  saveCachedSessionToken,
} from '@podium/runtime/session-token'

// ── Which server ─────────────────────────────────────────────────────────────

/**
 * The server a direct `podium <verb>` call goes to.
 *
 * - `local`: this installation runs a server (`all-in-one`, `server`), or no mode was chosen
 *   (a source run or a test instance selected with PODIUM_STATE_DIR / PODIUM_PORT). The URL
 *   is exactly the one every verb dialled before: `localServerUrl(resolvePort())`.
 * - `paired`: this installation is a daemon (or client app) paired to a server elsewhere.
 *   The origin is the HTTP form of `config.serverUrl`, the value the daemon dials.
 */
export interface ServerEndpoint {
  kind: 'local' | 'paired'
  /** Bare origin, no trailing slash: what the tRPC client appends `/trpc` to. */
  origin: string
  /** Local only: false when no deployment mode was ever chosen on this machine. */
  configured?: boolean
}

export const NOT_CONNECTED_MESSAGE =
  'This machine is not connected to a Podium server. Pair it with a server with ' +
  '`podium set-server <join-code>`, or run `podium setup` to run one here.'

export class NotConnectedError extends Error {
  constructor() {
    super(NOT_CONNECTED_MESSAGE)
  }
}

/** The modes whose server lives on another machine: they refuse to save without serverUrl. */
const PAIRED_MODES = new Set(['daemon', 'client', 'supervisor'])

/** Resolve where this machine's server is. Throws {@link NotConnectedError} for a paired
 *  mode with no usable server URL. Reads the same config and env every other verb reads,
 *  so PODIUM_STATE_DIR (whose config.json decides the mode) and PODIUM_PORT keep
 *  selecting an isolated local instance. */
export function resolveServerEndpoint(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): ServerEndpoint {
  const mode = resolveMode(config, env)
  if (mode && PAIRED_MODES.has(mode)) {
    const origin = config.serverUrl ? httpOriginOf(config.serverUrl) : undefined
    if (!origin) throw new NotConnectedError()
    return { kind: 'paired', origin }
  }
  return {
    kind: 'local',
    origin: localServerUrl(resolvePort(config, env), env),
    configured: mode !== undefined,
  }
}

/** The one-line refusal of a verb that only works beside a local server, on a machine
 *  whose server is elsewhere; undefined where the verb may run. */
export function localOnlyRefusal(
  verb: string,
  endpoint: () => ServerEndpoint = () => resolveServerEndpoint(),
): string | undefined {
  let resolved: ServerEndpoint
  try {
    resolved = endpoint()
  } catch {
    return `\`podium ${verb}\` works only on the machine that runs the Podium server. ${NOT_CONNECTED_MESSAGE}`
  }
  if (resolved.kind === 'local') return undefined
  return (
    `\`podium ${verb}\` works only on the machine that runs the Podium server; ` +
    `this machine's server is ${resolved.origin}.`
  )
}

/**
 * THE client every direct `podium <verb>` uses. Never throws: when this machine has no
 * server, every call fails with {@link NOT_CONNECTED_MESSAGE}, inside the verb's own
 * error handling, so `--json` still prints `{ok:false,error}`.
 */
export function operatorIssueClient(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): IssueTrpc {
  let endpoint: ServerEndpoint
  try {
    endpoint = resolveServerEndpoint(config, env)
  } catch (error) {
    return refusingIssueClient(error instanceof Error ? error : new Error(String(error)))
  }
  return makeOperatorIssueClient(endpoint, { config, env })
}

function refusingIssueClient(error: Error): IssueTrpc {
  const refuse = () => Promise.reject(error)
  const procedure = new Proxy({}, { get: () => ({ query: refuse, mutate: refuse }) })
  return new Proxy(
    {},
    { get: (_t, router) => (typeof router === 'string' ? procedure : undefined) },
  ) as IssueTrpc
}

export interface OperatorClientOptions {
  config?: PodiumConfig
  env?: EnvSource
  /** The state directory that holds the CLI's sign-ins. */
  at?: string
  now?: () => number
  fetchImpl?: typeof fetch
}

/**
 * The operator client for one endpoint. A string is a local server URL (tests, and the
 * local-only callers that already know they talk to this machine's server).
 */
export function makeOperatorIssueClient(
  target: ServerEndpoint | string,
  options: OperatorClientOptions = {},
): IssueTrpc {
  const endpoint: ServerEndpoint =
    typeof target === 'string' ? { kind: 'local', origin: target, configured: true } : target
  const env = options.env ?? process.env
  const at = options.at ?? stateDir()
  const now = options.now ?? Date.now
  const workspaceId = (options.config ?? loadConfig()).workspaceId
  // What the first call found, for the refusal copy: was a credential sent, and was a
  // stored one dropped because it had expired.
  let lookup: CredentialLookup | undefined
  const credential = async (): Promise<string | undefined> => {
    lookup ??= await operatorCredential(endpoint, { env, at, now })
    return lookup.token
  }
  return makeIssueClient(endpoint.origin, {
    links: [workspaceCapacityLink()],
    // Found when the first call is made: an old-form cache is exchanged then, once.
    sessionToken: credential,
    // The paired machine's sign-in came from pairing as a bearer (auth-login.ts).
    bearer: endpoint.kind === 'paired',
    ...(workspaceId ? { workspaceId } : {}),
    fetchImpl: workspaceFetch(endpoint, {
      workspaceId,
      lookup: () => lookup,
      doFetch: options.fetchImpl ?? fetch,
    }) as typeof fetch,
  })
}

/** The person's credential for `endpoint`, by the same lookup the client uses. */
export async function operatorCredential(
  endpoint: ServerEndpoint,
  options: OperatorClientOptions = {},
): Promise<CredentialLookup> {
  const env = options.env ?? process.env
  const at = options.at ?? stateDir()
  const now = options.now ?? Date.now
  return endpoint.kind === 'paired'
    ? pairedCredential(endpoint.origin, { env, at, now })
    : { token: await operatorSessionToken(endpoint.origin, { env, at, now }) }
}

/** Headers for a plain (non-tRPC) request to `endpoint` that the guards accept: the
 *  sign-in cookie (only where a browser would send it) and the workspace id. */
export async function operatorRequestHeaders(
  endpoint: ServerEndpoint,
  options: OperatorClientOptions = {},
): Promise<Headers> {
  const headers = new Headers()
  const { token } = await operatorCredential(endpoint, options)
  const origin = new URL(endpoint.origin)
  const mayCarry =
    origin.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
  if (token && mayCarry) {
    headers.set('cookie', `${deviceSignInCookieName(origin.protocol)}=${encodeURIComponent(token)}`)
    if (endpoint.kind === 'paired' && origin.protocol === 'https:')
      headers.set('authorization', `Bearer ${token}`)
  }
  const workspaceId = (options.config ?? loadConfig()).workspaceId
  if (workspaceId) headers.set('Podium-Workspace-Id', workspaceId)
  return headers
}

class WorkspaceCliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message)
  }
}

/** The HTTP link wraps transport errors as the cause of a tRPC client error. */
export function workspaceExitCode(error: unknown): number | undefined {
  const cause = error instanceof Error ? error.cause : undefined
  if (cause instanceof WorkspaceCliError) return cause.exitCode
  return error instanceof WorkspaceCliError ? error.exitCode : undefined
}

// ── The person's credential for a server on another machine ─────────────────

interface CredentialLookup {
  token?: string | undefined
  /** A stored sign-in to this origin existed and had expired. */
  expired?: boolean
}

/** PODIUM_SESSION_TOKEN, then the sign-in stored for exactly this origin. */
export function pairedCredential(
  origin: string,
  deps: { env?: EnvSource; at?: string; now?: () => number } = {},
): CredentialLookup {
  const env = deps.env ?? process.env
  const fromEnv = env.PODIUM_SESSION_TOKEN?.trim()
  if (fromEnv) {
    if (isOldFormSessionToken(fromEnv)) throw new Error(OLD_ENV_TOKEN_MESSAGE)
    return { token: fromEnv }
  }
  const at = deps.at ?? stateDir()
  const stored = readRemoteSignIn(origin, at, deps.now)
  if (stored) return { token: stored.token }
  // Present but stale: say "expired" rather than "not signed in".
  return readRemoteSignIn(origin, at, () => 0) ? { expired: true } : {}
}

export function notSignedInMessage(origin: string, why?: 'expired' | 'rejected'): string {
  const reason =
    why === 'expired'
      ? ': the sign-in stored for it has expired'
      : why === 'rejected'
        ? ': the server no longer accepts this sign-in (expired or revoked)'
        : ''
  return `Not signed in to ${origin}${reason}. Run \`podium auth login\`.`
}

export function notAMemberMessage(origin: string, workspaceId: string | undefined): string {
  const workspace = workspaceId ? `workspace ${workspaceId}` : 'the workspace'
  return (
    `Signed in to ${origin}, but not as a member of ${workspace}, the workspace this machine ` +
    'belongs to. Run `podium auth login` with an account that is a member, or ask an admin ' +
    'to add yours.'
  )
}

/** Why a request could not reach the server, in words; the cause's code when it has one. */
export function unreachableMessage(endpoint: ServerEndpoint, error: unknown): string {
  const codes: string[] = []
  let message = ''
  for (let e: unknown = error, depth = 0; e && depth < 4; depth++) {
    if (typeof e === 'object' && e !== null) {
      const code = (e as { code?: unknown }).code
      if (typeof code === 'string') codes.push(code)
      if (!message && e instanceof Error && e.message && e.message !== 'fetch failed')
        message = e.message
      e = (e as { cause?: unknown }).cause
    } else break
  }
  const known: Record<string, string> = {
    ECONNREFUSED: 'connection refused',
    ConnectionRefused: 'connection refused',
    ENOTFOUND: 'host not found',
    EAI_AGAIN: 'host name lookup failed',
    ETIMEDOUT: 'connection timed out',
    ConnectionClosed: 'connection closed',
    ECONNRESET: 'connection reset',
    EHOSTUNREACH: 'host unreachable',
    ENETUNREACH: 'network unreachable',
    CERT_HAS_EXPIRED: 'its TLS certificate has expired',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'its TLS certificate is self-signed',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its TLS certificate cannot be verified',
    ERR_TLS_CERT_ALTNAME_INVALID: 'its TLS certificate is for another host name',
  }
  const code = codes.find((c) => known[c])
  const cause = code
    ? known[code]
    : codes[0]
      ? `${codes[0]}${message ? ` (${message})` : ''}`
      : message || 'unknown network error'
  const where = `Cannot reach the Podium server at ${endpoint.origin}: ${cause}.`
  if (endpoint.kind === 'paired') return where
  if (endpoint.configured === false) return `${where} ${NOT_CONNECTED_MESSAGE}`
  return `${where} Is it running? Check with \`podium status\`.`
}

/** CLI commands use HTTP. Only an explicit workspace refusal gets workspace copy. */
function workspaceFetch(
  endpoint: ServerEndpoint,
  deps: {
    workspaceId: string | undefined
    lookup: () => CredentialLookup | undefined
    doFetch: typeof fetch
  },
) {
  return async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    let response: Response
    try {
      response = await deps.doFetch(input, init)
    } catch (error) {
      throw new Error(unreachableMessage(endpoint, error), { cause: error })
    }
    if (response.ok) return response
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => undefined)
    const reason =
      typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined
    if (reason === WORKSPACE_SUSPENDED_CLOSE.reason || reason === WORKSPACE_DELETED_CLOSE.reason) {
      const refusal = workspaceRefusalOf(response.status, body)
      if (refusal) {
        const { title, detail, message } = workspaceNotice(refusal)
        throw new WorkspaceCliError(
          [title, detail, message].filter(Boolean).join(' '),
          refusal.kind === 'suspended' ? 51 : 41,
        )
      }
    }
    if (reason === WORKSPACE_CONNECTION_LIMIT_CLOSE.reason)
      throw new Error(WORKSPACE_CONNECTION_LIMIT_COPY)
    if (reason === WORKSPACE_MOVED_CLOSE.reason || reason === WORKSPACE_HELD_ELSEWHERE_CLOSE.reason)
      throw new Error(WORKSPACE_MOVED_COPY)
    // The identity guard's own answers (never a tRPC envelope). On this machine's own
    // server the existing copy, which names `podium auth mint-session`, stays.
    if (endpoint.kind === 'paired') {
      const lookup = deps.lookup()
      const carried = Boolean(lookup?.token)
      if (response.status === 401 && reason === 'unauthorized')
        throw new Error(
          notSignedInMessage(
            endpoint.origin,
            carried ? 'rejected' : lookup?.expired ? 'expired' : undefined,
          ),
        )
      if (response.status === 404 && reason === 'workspace_not_found')
        throw new Error(
          carried
            ? notAMemberMessage(endpoint.origin, deps.workspaceId)
            : notSignedInMessage(endpoint.origin, lookup?.expired ? 'expired' : undefined),
        )
    }
    return response
  }
}

export const OLD_ENV_TOKEN_MESSAGE =
  'PODIUM_SESSION_TOKEN holds a session token from before the upgrade to shared sign-in. ' +
  'Such a token is no longer a credential and cannot be exchanged from an environment ' +
  'variable. Mint a new one with `podium auth mint-session`.'

export interface OperatorSessionDeps {
  env?: Record<string, string | undefined>
  /** The state directory that holds `cli-session.json`. */
  at?: string
  now?: () => number
  fetchImpl?: typeof fetch
}

// LEGACY(remove-after: 2027-06): the old-form cache exchange below (`readOldFormSessionToken`, `carryOldSession`, the PODIUM_SESSION_TOKEN refusal); removing it makes the host mint a new session once after an upgrade from before shared sign-in.
/**
 * The operator's credential for `baseUrl`: PODIUM_SESSION_TOKEN, then the cache.
 *
 * An old-form cache (a host session minted before shared sign-in) is exchanged
 * once at the server's status route for a signed device sign-in, and the cache
 * is rewritten in the new form (docs/design/sign-in-carry-over.md, section 6.1).
 */
export async function operatorSessionToken(
  baseUrl: string,
  deps: OperatorSessionDeps = {},
): Promise<string | undefined> {
  const env = deps.env ?? process.env
  const at = deps.at ?? stateDir()
  const now = deps.now ?? Date.now
  const fromEnv = env.PODIUM_SESSION_TOKEN?.trim()
  if (fromEnv) {
    // An old token here cannot be carried: the command has nowhere to keep the result.
    if (isOldFormSessionToken(fromEnv)) throw new Error(OLD_ENV_TOKEN_MESSAGE)
    return fromEnv
  }
  const cached = readCachedSessionToken(at, now)
  if (cached) return cached
  const old = readOldFormSessionToken(at, now)
  if (!old) return undefined
  return await carryOldSession(baseUrl, old, at, now, deps.fetchImpl ?? fetch)
}

/**
 * Asks `GET /auth/status` once with the old token as the old cookie. A server
 * that carries it answers with the cookie of a device sign-in; that value is
 * cached in the new form and returned. Anything else leaves the old file as
 * it is and answers "no credential": the 401 that follows names the fix.
 */
async function carryOldSession(
  baseUrl: string,
  old: { token: string; expiresAt: string },
  at: string,
  now: () => number,
  doFetch: typeof fetch,
): Promise<string | undefined> {
  const origin = new URL(baseUrl)
  // The same rule as for sending a sign-in: never over plain HTTP to another machine.
  const mayCarry =
    origin.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
  if (!mayCarry) return undefined
  let response: Response
  try {
    response = await doFetch(new URL('/auth/status', origin), {
      headers: { cookie: `${SESSION_COOKIE}=${old.token}` },
    })
  } catch {
    return undefined
  }
  if (!response.ok) return undefined
  const prefix = `${deviceSignInCookieName(origin.protocol)}=`
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith(prefix))
  if (!cookie) return undefined
  const [pair = '', ...attributes] = cookie.split(';')
  let token: string
  try {
    token = decodeURIComponent(pair.slice(prefix.length))
  } catch {
    return undefined
  }
  if (!token) return undefined
  const maxAge = attributes
    .map((attribute) => /^\s*max-age=(\d+)\s*$/i.exec(attribute)?.[1])
    .find((seconds) => seconds !== undefined)
  // A carried host session keeps the expiry it had; the cookie's Max-Age says the same.
  const expiresAt =
    maxAge !== undefined ? new Date(now() + Number(maxAge) * 1000).toISOString() : old.expiresAt
  saveCachedSessionToken({ token, expiresAt }, at)
  return token
}
