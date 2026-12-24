import {
  CONNECT_TOKEN_INVALID,
  CONNECT_TOKEN_QUERY,
  LIVE_AVOID_QUERY,
  LIVE_USE_QUERY,
  LIVE_WHERE_PATH,
  LIVE_WIRE_MIN_QUERY,
  LIVE_WIRE_QUERY,
  type LiveUse,
  LiveWhereAnswer,
  LiveWhereUpdateRequired,
  MACHINE_REMOVED,
  type UpdateGrantMessage,
  WORKSPACE_HOLDER_UNREACHABLE,
} from '@podium/protocol'

/**
 * Add the immutable hosted workspace target to an endpoint before any socket
 * or HTTP request is opened. Self-hosted installs omit it and keep their
 * existing URL shape.
 */
export function workspaceEndpoint(serverUrl: string, path: string, workspaceId?: string): string {
  const endpoint = new URL(path, serverUrl.replace(/\/$/, '') + '/')
  if (workspaceId) endpoint.searchParams.set('workspace', workspaceId)
  return endpoint.toString()
}

/** Add the same selector to an already assembled HTTP endpoint. */
export function workspaceRequestUrl(url: string, workspaceId?: string): string {
  if (!workspaceId) return url
  const endpoint = new URL(url)
  endpoint.searchParams.set('workspace', workspaceId)
  return endpoint.toString()
}

/*
 * THE LIVE DIRECTORY, CALLER SIDE (POD-9105 design "Direct machine connections", sections 3 to 6).
 *
 * A live socket (`/client`, `/daemon`, `/machine`, `/desktop-stream/…`) goes straight to the
 * machine process that holds the workspace. Before EVERY dial the caller asks any api process
 * where that is (`GET /live/where`), and dials the answer's base with its connect token. Nothing
 * here keeps a base or a token past one dial attempt, and nothing writes one to disk: the only
 * thing a caller carries from one dial to the next is the slot to avoid after a failed dial.
 * `/feed` and every HTTP request keep using the public origin.
 *
 * Client apps (packages/client-core) and the daemon share this module: the request, the answer's
 * parse, the dial address and the wait/avoid table of section 6 are the same code on both.
 */

export { CONNECT_TOKEN_INVALID, LIVE_WHERE_PATH, type LiveUse, WORKSPACE_HOLDER_UNREACHABLE }

/** The directory's answer: where the workspace is live, for one dial. */
export type LiveTarget = Pick<
  LiveWhereAnswer,
  'workspaceId' | 'slot' | 'base' | 'token' | 'expiresInMs'
>

/**
 * The directory's answer, or why there is none.
 * - `not-found`: no such workspace, or this caller may not dial it (the same answer by design).
 *   A removed machine is told so in the body ({@link saysMachineRemoved}).
 * - `deleted`, `suspended`: the workspace's state, as on today's live refusals.
 * - `unauthorized`: the directory refused the caller's own credential (401).
 * - `server-too-old`: the server has no live directory (a 404 that is not the directory's own
 *   JSON, or the web shell's HTML): it is older than this app. Retried every
 *   {@link LIVE_SERVER_TOO_OLD_RETRY_MS}, with no plain dial, except by a self-hosted machine
 *   ({@link dialsWithoutDirectory}).
 * - `update-required`: the caller's wire version is below the server's floor (426); a daemon's
 *   answer may carry the update grant the live link would have sent (design section 9).
 * - `unavailable`: the directory did not answer usefully (network, 5xx, a body it cannot read);
 *   the caller backs off and asks again.
 */
export type LiveResolution =
  | { readonly ok: true; readonly target: LiveTarget }
  | {
      readonly ok: false
      readonly refusal:
        | 'not-found'
        | 'deleted'
        | 'suspended'
        | 'unauthorized'
        | 'update-required'
        | 'server-too-old'
        | 'unavailable'
      readonly status?: number
      readonly body?: unknown
      readonly retryAfterMs?: number
      readonly error?: string
    }

/** One question to the directory. */
export type LiveAsk = {
  /** The public origin (http, https, ws or wss); only its origin is used. */
  readonly serverUrl: string
  readonly use: LiveUse
  /** The workspace id or slug; absent on a self-hosted server that names its one workspace. */
  readonly workspace?: string
  /** The slot whose dial just failed before its socket opened. */
  readonly avoid?: string
  /** A daemon's wire window, so the directory can answer a daemon below the floor with its grant. */
  readonly wire?: { readonly v: number; readonly vmin: number }
}

/** The directory request's URL. */
export function liveWhereUrl(ask: LiveAsk): string {
  const origin = new URL(ask.serverUrl)
  origin.protocol = origin.protocol === 'wss:' || origin.protocol === 'https:' ? 'https:' : 'http:'
  const url = new URL(LIVE_WHERE_PATH, origin.origin)
  if (ask.workspace) url.searchParams.set('workspace', ask.workspace)
  url.searchParams.set(LIVE_USE_QUERY, ask.use)
  if (ask.avoid) url.searchParams.set(LIVE_AVOID_QUERY, ask.avoid)
  if (ask.wire) {
    url.searchParams.set(LIVE_WIRE_QUERY, String(ask.wire.v))
    url.searchParams.set(LIVE_WIRE_MIN_QUERY, String(ask.wire.vmin))
  }
  return url.toString()
}

/** Read the directory's answer. Anything that is not a whole answer is `undefined`. */
export function parseLiveTarget(body: unknown): LiveTarget | undefined {
  const parsed = LiveWhereAnswer.safeParse(body)
  if (!parsed.success) return undefined
  const { workspaceId, slot, base, token, expiresInMs } = parsed.data
  const protocol = new URL(base).protocol
  if (protocol !== 'https:' && protocol !== 'http:') return undefined
  return { workspaceId, slot, base, token, expiresInMs }
}

/**
 * Ask the directory once. `fetch` carries the caller's own credential: a client app's sign-in
 * (cookie or bearer), or a daemon's machine proof added by `headers`.
 */
export async function resolveLive(
  ask: LiveAsk,
  deps: {
    fetch?: (url: string, init: RequestInit) => Promise<Response>
    headers?: () => Promise<Record<string, string>> | Record<string, string>
    init?: RequestInit
    timeoutMs?: number
  } = {},
): Promise<LiveResolution> {
  let response: Response
  try {
    const headers = { accept: 'application/json', ...((await deps.headers?.()) ?? {}) }
    response = await (deps.fetch ?? ((url, init) => fetch(url, init)))(liveWhereUrl(ask), {
      ...deps.init,
      method: 'GET',
      headers: { ...(deps.init?.headers as Record<string, string> | undefined), ...headers },
      signal: AbortSignal.timeout(deps.timeoutMs ?? LIVE_WHERE_TIMEOUT_MS),
    })
  } catch (err) {
    return { ok: false, refusal: 'unavailable', error: errorText(err) }
  }
  const body: unknown = await response.json().catch(() => undefined)
  // A server without the directory answers its route 404, or serves the web shell's HTML.
  if (response.ok && body === undefined)
    return { ok: false, refusal: 'server-too-old', status: response.status }
  const error =
    body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error
      : undefined
  if (response.ok) {
    const target = parseLiveTarget(body)
    return target
      ? { ok: true, target }
      : { ok: false, refusal: 'unavailable', status: response.status, error: 'unreadable answer' }
  }
  const retryAfter = Number(response.headers.get('retry-after'))
  const refused = {
    status: response.status,
    ...(body === undefined ? {} : { body }),
    ...(error ? { error } : {}),
    ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
  }
  if (response.status === 404)
    return error === 'workspace_not_found'
      ? { ok: false, refusal: 'not-found', ...refused }
      : { ok: false, refusal: 'server-too-old', ...refused }
  if (response.status === 410 && error === 'workspace_deleted')
    return { ok: false, refusal: 'deleted', ...refused }
  if (response.status === 403 && error === 'workspace_suspended')
    return { ok: false, refusal: 'suspended', ...refused }
  if (response.status === 401) return { ok: false, refusal: 'unauthorized', ...refused }
  if (response.status === 426) return { ok: false, refusal: 'update-required', ...refused }
  return { ok: false, refusal: 'unavailable', ...refused }
}

// LEGACY(remove-after: 2027-06): a self-hosted server from before the live directory (POD-9187). A
// fleet update moves the server last (POD-3170), so an updated machine's daemon and supervisor must
// link to the previous release's server: they dial its plain address, as that release did. They
// still ask the directory before every dial, so the first redial after the server's own update
// uses it. The server's half is `legacyDaemonPath` (`live-directory/connect-token.ts`). Removing
// this breaks a fleet update from a release without the directory.
/**
 * Whether a machine's link dials the plain address after this directory answer. Never for a link
 * that names its workspace: that is a hosted one, and hosted requires the directory.
 *
 * Releases up to v0.4.0 ask whoever comes to an unknown `/live/` path to sign in, or to come back
 * over HTTPS first. The directory asks neither of a machine: one that proves nothing gets its 404.
 */
export function dialsWithoutDirectory(
  answer: Extract<LiveResolution, { ok: false }>,
  workspaceId: string | undefined,
): boolean {
  if (workspaceId) return false
  return (
    answer.refusal === 'server-too-old' ||
    (answer.status === 401 && answer.error === 'unauthorized') ||
    (answer.status === 400 && answer.error === 'https_required')
  )
}

/**
 * The update grant a 426 directory answer carries for a machine below the server's wire floor
 * (design section 9), or undefined when it carries none (self-hosted has no grant yet).
 */
export function liveUpdateGrant(
  answer: Extract<LiveResolution, { ok: false }>,
): UpdateGrantMessage | undefined {
  if (answer.refusal !== 'update-required') return undefined
  const parsed = LiveWhereUpdateRequired.safeParse(answer.body)
  return parsed.success ? parsed.data.updateGrant : undefined
}

/** Whether a not-found answer says this machine itself was removed (`MACHINE_REMOVED`). */
export function saysMachineRemoved(answer: Extract<LiveResolution, { ok: false }>): boolean {
  return (
    answer.refusal === 'not-found' &&
    (answer.body as { machine?: unknown } | undefined)?.machine === MACHINE_REMOVED
  )
}

/** How often a caller asks again a server that has no live directory (it is older than the app). */
export const LIVE_SERVER_TOO_OLD_RETRY_MS = 60_000

/** How long one directory request may take before the caller backs off. */
export const LIVE_WHERE_TIMEOUT_MS = 10_000

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * The address of one dial: the answer's base, the live path and query the caller dials today,
 * the workspace id from the answer (never a slug), and the token.
 *
 * `endpoint` is the caller's public endpoint for the live path (for example
 * `wss://host/client?v=…&workspace=acme`); only its path and query are kept.
 */
export function liveDialUrl(endpoint: string, target: LiveTarget): string {
  const publicEndpoint = new URL(endpoint)
  const dial = new URL(target.base)
  dial.protocol = dial.protocol === 'https:' ? 'wss:' : 'ws:'
  dial.pathname = `${dial.pathname.replace(/\/+$/, '')}${publicEndpoint.pathname}`
  dial.search = publicEndpoint.search
  dial.hash = ''
  dial.searchParams.set('workspace', target.workspaceId)
  dial.searchParams.set(CONNECT_TOKEN_QUERY, target.token)
  return dial.toString()
}

/**
 * How one live dial ended, as much as the transport can tell.
 * - `opened`: the upgrade succeeded before the end.
 * - `code`, `reason`: the close frame, when one arrived (a browser reports 1006 for a refused
 *   upgrade and for a network failure alike).
 * - `status`, `error`: the refused upgrade's HTTP status and JSON `error`, where the transport
 *   exposes them (Node `ws`); a browser never does.
 */
export type LiveDialEnd = {
  readonly opened: boolean
  readonly code?: number
  readonly reason?: string
  readonly status?: number
  readonly error?: string
}

/**
 * What to do before the next resolve (section 6).
 * - `now`: resolve and dial again with no wait.
 * - `spread`: wait a random 0 to {@link LIVE_SPREAD_MAX_MS}, so the sockets of one process do not
 *   all come back in the same second.
 * - `backoff`: the caller's ordinary handling for this end: its backoff, or its own wait for a
 *   close it already treats specially (4401, 4403, 4429, 4430, 4431, suspended, deleted).
 * `avoid` names the slot to send as `avoid` on the next resolve.
 */
export type LiveRedial = {
  readonly wait: 'now' | 'spread' | 'backoff'
  readonly avoid?: string
}

/** The longest random wait after 4503 `workspace_moved` or 1012 (section 6). */
export const LIVE_SPREAD_MAX_MS = 2_000
/** How many 4504 closes in a row redial at once before the ordinary backoff applies. */
export const LIVE_HELD_ELSEWHERE_IMMEDIATE = 2

const HELD_ELSEWHERE = 4504
const MOVED_OR_LOADING = 4503
const SERVICE_RESTART = 1012
/** Close codes a socket reports when there was no close frame: the dial or the path failed. */
const NO_CLOSE_FRAME = new Set([1005, 1006, 1015])

/** The 4503 close's reason names which of the two it is; a JSON reason carries it as `reason`. */
function closeReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined
  if (reason.startsWith('{')) {
    try {
      const parsed = JSON.parse(reason) as { reason?: unknown }
      return typeof parsed.reason === 'string' ? parsed.reason : undefined
    } catch {
      return reason
    }
  }
  return reason
}

/**
 * THE TABLE OF SECTION 6, with the two counts it keeps. One per live link: a client app's
 * `/client` socket, the daemon's link, the machine supervisor's link. `established` resets it
 * once a dial reached a working link.
 */
export class LiveDialPolicy {
  private heldElsewhereInARow = 0
  private tokenRetried = false

  /** The dial that went to `slot` ended so. */
  ended(end: LiveDialEnd, slot: string | undefined): LiveRedial {
    const code = end.code
    if (code === HELD_ELSEWHERE) {
      this.heldElsewhereInARow += 1
      return { wait: this.heldElsewhereInARow <= LIVE_HELD_ELSEWHERE_IMMEDIATE ? 'now' : 'backoff' }
    }
    this.heldElsewhereInARow = 0
    if (code === MOVED_OR_LOADING)
      return { wait: closeReason(end.reason) === 'workspace_loading' ? 'backoff' : 'spread' }
    if (code === SERVICE_RESTART) return { wait: 'spread' }
    if (end.status === 401 && end.error === CONNECT_TOKEN_INVALID) {
      if (this.tokenRetried) return { wait: 'backoff' }
      this.tokenRetried = true
      return { wait: 'now' }
    }
    if (end.status === 503 && end.error === 'workspace_loading') return { wait: 'backoff' }
    if (!end.opened && failedBeforeOpen(end))
      return { wait: 'backoff', ...(slot ? { avoid: slot } : {}) }
    return { wait: 'backoff' }
  }

  /** The link works: the next end starts the counts afresh. */
  established(): void {
    this.heldElsewhereInARow = 0
    this.tokenRetried = false
  }
}

/** A network error, 502, a bare 503, or a 503 that says the process cannot take the workspace. */
function failedBeforeOpen(end: LiveDialEnd): boolean {
  if (end.status !== undefined) {
    if (end.status === 502) return true
    if (end.status !== 503) return false
    return (
      end.error === undefined ||
      end.error === 'server_at_capacity' ||
      end.error === WORKSPACE_HOLDER_UNREACHABLE
    )
  }
  return end.code === undefined || NO_CLOSE_FRAME.has(end.code)
}
