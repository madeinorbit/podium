/**
 * THE WORKSPACE EDGE (POD-7309; POD-6954 design 4.2, ADR 13).
 *
 * Every HTTP request and every socket upgrade is tied to one workspace here,
 * before any handler runs, and a handler never reads a workspace from the
 * request again: it asks {@link workspaceOf}.
 *
 * 1. The entry point is looked up in {@link WORKSPACE_ENTRY_POINTS}. A route
 *    that belongs to no workspace (`/health`, `/version`, `/.well-known/*`,
 *    the web shell, ...) is passed through unbound, and says why.
 * 2. A hosted process takes the workspace by id: `Podium-Workspace-Id`, `?workspace=<id>`,
 *    the `/files/artifact/workspace/<id>/`, `/files/view/workspace/<id>/` and
 *    `/desktop-stream/workspace/<id>/` paths. The
 *    client apps send a slug in `Podium-Workspace` when they have no id: a hosted `api` process
 *    resolves it, and a `?workspace=` value or an artifact path segment that is not an id,
 *    through the hosted edition (`resolveSlug`, POD-9106). A process without that lookup
 *    (machine, Sync) refuses a request that still carries `Podium-Workspace` with `400 workspace_selector_invalid`: live dials
 *    and `/feed` carry the id the live directory answered. Every selector present must name
 *    the same workspace, else `workspace_selector_conflict`.
 * 3. On hosted the edge checks every member and signed-in row, including plugin rows.
 *    For a cold workspace a shared identity core can refuse an outsider before the load.
 *    Unknown and inaccessible workspaces both answer 404 workspace_not_found.
 *    A `token` row is the exception to 2 and 3: its route verifies the token, and the token
 *    alone names the workspace.
 * 4. A bound request holds the process's data composition. Its memberOfRequest verifies the
 *    sign-in and the workspace's own active member row. The route and the socket upgrade
 *    reuse that resolution for the member fence, renewal and the caller's principal.
 *
 * A self-hosted server holds exactly one workspace and needs no selector: it reads none, and
 * binds every request to that workspace.
 *
 * The binding is kept per `Request` object, so it ends with the request.
 */
import type { IdentityCore } from '@podium/identity'
import { createLogger } from '@podium/logger'
import { asWorkspaceId, type ServerReadiness, type WorkspaceId } from '@podium/model'
import { WORKSPACE_DELETED_CLOSE, WORKSPACE_SUSPENDED_CLOSE } from '@podium/protocol'
import { TRPC_ERROR_CODES_BY_KEY, type TRPCErrorResponse } from '@trpc/server/rpc'
import type { Context, MiddlewareHandler } from 'hono'
import { getPath } from 'hono/utils/url'
import { authStatusPrompt } from './auth-route'
import { actsInOrReport } from './command-principal'
import {
  type MemberOfRequest,
  type MemberRefusal,
  type MemberResolution,
  refusalAnswer,
  WORKSPACE_NOT_FOUND,
} from './identity/member-of-request'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { ServerMode } from './server-mode'
import { runWithQueryRoute } from './store/executor/query-tags'
import { type SupportAccess, supportEdgeAdmits } from './support-access'
import { measureWorkspaceLoop, recordWorkspaceEntry } from './workspace-activity'
import { HostRefusal, type WorkspaceHold } from './workspace-host'
import {
  type LogPrincipal,
  requestIdOf,
  runInWorkspaceLog,
  runWithWorkLog,
  type WorkLogFields,
} from './workspace-log-context'

const log = createLogger('server:workspace-edge')

// ---------------------------------------------------------------------------
// The entry points
// ---------------------------------------------------------------------------

/**
 * How an entry point is tied to a workspace.
 *
 * - `member`: bound, and only an active member of the bound workspace is
 *   admitted: the client guard (auth-route.ts `clientAuthGuard`) or the socket
 *   upgrade refuses anybody else, resolving them in the bound workspace.
 * - `signed-in`: bound; a signed-in account that is not a member of the bound
 *   workspace is refused by {@link WorkspaceEdge.signedInGate}. Nobody signed
 *   in is left to the route, which asks for a sign-in in its own words.
 * - `credential`: bound; the route proves its own credential against the bound
 *   workspace (a password, an invitation, a pairing code, a machine key, an
 *   MCP thread token). A non-member must reach it, so the edge checks no
 *   membership.
 * - `token`: bound to the workspace the route's own verified token names
 *   ({@link WorkspaceEdgeOptions.tokenWorkspace}). The edge reads no selector
 *   and no sign-in for it; a server without the route answers 404.
 * - `unbound`: belongs to no workspace.
 */
export type EntryBinding = 'member' | 'signed-in' | 'credential' | 'token' | 'unbound'

export interface EntryPoint {
  /**
   * `http` and `socket` rows are matched against requests. A `hook` (code that
   * sees a request before the edge) and a `unix` socket (a local channel with no
   * URL) are rows of the table so that it names every way in; nothing matches
   * them.
   */
  readonly transport: 'http' | 'socket' | 'hook' | 'unix'
  /** The path, or the path prefix when it ends in `/` or `*`. */
  readonly path: string
  readonly binding: EntryBinding
  /** How it is bound, or why it is not. */
  readonly why: string
}

/**
 * EVERY ENTRY POINT OF THE SERVER, and how each is tied to a workspace. The
 * first match wins, so a narrower path comes before its prefix. A path no row
 * names falls to {@link FALLBACK_ENTRY}.
 */
export const WORKSPACE_ENTRY_POINTS: readonly EntryPoint[] = [
  {
    transport: 'http',
    path: '/updates/daemon/',
    binding: 'unbound',
    why: 'signed public daemon bundles matching this deployment; no workspace data or credentials',
  },
  // Sockets.
  {
    transport: 'socket',
    path: '/desktop-stream/view/',
    binding: 'credential',
    why: 'opaque decoder proves an expiring media grant; its original session owner is revalidated by the media service',
  },
  {
    transport: 'http',
    path: '/desktop-stream/view/',
    binding: 'credential',
    why: 'opaque decoder assets prove an expiring media grant instead of carrying the person’s browser cookie',
  },
  {
    transport: 'socket',
    path: '/desktop-stream/attach',
    binding: 'credential',
    why: 'one-use media tunnel credential, bound to a person-authorized session and its machine in this workspace',
  },
  {
    transport: 'socket',
    path: '/desktop-stream/',
    binding: 'member',
    why: 'desktop media socket; only the session person, revalidated while connected',
  },
  {
    transport: 'http',
    path: '/desktop-stream/',
    binding: 'member',
    why: 'desktop worker assets; authorized against the live session on every request',
  },
  {
    transport: 'socket',
    path: '/client',
    binding: 'member',
    why: 'client sync socket; the member is resolved in the bound workspace at upgrade and revalidated on every heartbeat',
  },
  {
    transport: 'socket',
    path: '/feed',
    binding: 'member',
    why: "the Sync process's saved-data socket (POD-7766); the member is resolved in the bound workspace at upgrade and revalidated on every heartbeat; any Sync process serves any workspace of its database",
  },
  {
    transport: 'socket',
    path: '/daemon',
    binding: 'credential',
    why: "daemon link; the machine-key handshake is checked against the machine rows of the bound workspace's registry",
  },
  {
    transport: 'socket',
    path: '/machine',
    binding: 'credential',
    why: "machine link; same handshake as /daemon, against the bound workspace's machine rows",
  },
  // The human client's data plane.
  {
    transport: 'http',
    path: '/trpc/',
    binding: 'member',
    why: 'commands and queries; the context carries the bound workspace and the member resolved in it',
  },
  {
    transport: 'http',
    path: '/sync/',
    binding: 'member',
    why: "bootstrap, delta and collections read only the bound workspace's log",
  },
  {
    transport: 'http',
    path: '/files/view/',
    binding: 'credential',
    why: "an artifact page's files (POD-9493); the token in the path is signed with the bound workspace's key and opens one artifact, for a sandboxed page or a browser that never signed in",
  },
  {
    transport: 'http',
    path: '/files/',
    binding: 'member',
    why: "assets and artifacts are read from the bound workspace's stores; an artifact path segment must name the bound workspace",
  },
  // Sign-in and the people routes.
  {
    transport: 'http',
    path: '/notifications/unsubscribe',
    binding: 'credential',
    why: 'the signed email link authorizes one member and one notice kind in the bound workspace',
  },
  {
    transport: 'http',
    path: '/auth/status',
    binding: 'signed-in',
    why: 'reports sign-in options to an anonymous caller and status to a member',
  },
  {
    transport: 'http',
    path: '/auth/login',
    binding: 'credential',
    why: 'password sign-in; refused unless the account holds an active membership of the bound workspace',
  },
  {
    transport: 'http',
    path: '/auth/logout',
    binding: 'credential',
    why: 'ends the device sign-in the request carries; a non-member may sign out',
  },
  {
    transport: 'http',
    path: '/auth/members/inspect',
    binding: 'credential',
    why: "invitation link; the token is looked up in the bound workspace's invitations",
  },
  {
    transport: 'http',
    path: '/auth/members/complete',
    binding: 'credential',
    why: 'invitation acceptance by an account that is not a member yet',
  },
  {
    transport: 'http',
    path: '/auth/members/',
    binding: 'signed-in',
    why: 'people management; the caller is resolved in the bound workspace',
  },
  {
    transport: 'http',
    path: '/auth/admin/',
    binding: 'signed-in',
    why: 'admin area and sign-in list; the caller is resolved in the bound workspace',
  },
  {
    transport: 'http',
    path: '/auth/client-sessions',
    binding: 'signed-in',
    why: "the caller's own device sign-ins, as a member of the bound workspace",
  },
  {
    transport: 'http',
    path: '/auth/mobile-pair/start',
    binding: 'signed-in',
    why: 'a signed-in member starts pairing a phone to the bound workspace',
  },
  {
    transport: 'http',
    path: '/auth/mobile-pair/approve',
    binding: 'signed-in',
    why: 'a signed-in member approves a phone for the bound workspace',
  },
  {
    transport: 'http',
    path: '/auth/mobile-pair/deny',
    binding: 'signed-in',
    why: 'a signed-in member denies a phone for the bound workspace',
  },
  {
    transport: 'http',
    path: '/auth/mobile-pair/',
    binding: 'credential',
    why: 'the phone proves the pairing code the bound workspace issued',
  },
  {
    transport: 'http',
    path: '/auth/',
    binding: 'credential',
    why: 'the identity library and the server-transfer claim prove their own token in the bound workspace',
  },
  {
    transport: 'http',
    path: '/mcp',
    binding: 'credential',
    why: "the session's tools; the relay token was issued by the bound workspace",
  },
  {
    transport: 'http',
    path: '/assistant/mcp',
    binding: 'token',
    why: "outside assistants (POD-9276): the workspace is the one the verified access token's `podium_ws` names, never a selector's; the route then reads the token's connection and its member there on every call",
  },
  {
    transport: 'http',
    path: '/machine-upload/',
    binding: 'credential',
    why: "a daemon's uploads (POD-9060); the machine upload token is signed with the bound workspace's key and names its machine",
  },
  {
    transport: 'http',
    path: '/live/where',
    binding: 'credential',
    why: "the live directory (POD-9106): a daemon proves its machine key against the bound workspace's machine rows, a client app its member sign-in in the bound workspace; a caller that proves neither is answered as for an unknown workspace",
  },
  // Belongs to no workspace.
  {
    transport: 'http',
    path: '/platform/',
    binding: 'unbound',
    why: "the hosted edition's platform routes (its identity library, sign-up, workspace creation, billing webhooks): account-wide, authenticated by the edition itself",
  },
  {
    transport: 'hook',
    path: 'plugin onRequest',
    binding: 'unbound',
    why: "a plugin's router hop, which runs before the edge (server.ts native fetch): it may forward a request to the process that serves its workspace; a plugin route that serves data is a Hono route and is bound like any other",
  },
  {
    transport: 'unix',
    path: 'control socket',
    binding: 'unbound',
    why: "the self-hosted user's own unix socket (file permissions are its credential); it acts on the install's one workspace, and a hosted server creates none",
  },
  { transport: 'http', path: '/health', binding: 'unbound', why: 'process liveness' },
  { transport: 'http', path: '/ready', binding: 'unbound', why: 'process traffic readiness' },
  {
    transport: 'http',
    path: '/operator/',
    binding: 'unbound',
    why: "the deployment operator's view of this process (POD-8104): what it holds per workspace, and a drain; behind the operator token, hosted only, reached on the process's own address",
  },
  {
    transport: 'http',
    path: '/internal/',
    binding: 'unbound',
    why: "the cloud control plane's end reports (POD-8516): behind the cloud callback token, reached on the process's own address in the private network; the report names its workspace",
  },
  {
    transport: 'http',
    path: '/import/',
    binding: 'unbound',
    why: "a hosted import of a moved workspace (POD-9040, modules/workspace-import/routes.ts): the source server's calls, behind the one-time import grant, which names the workspace; hosted only",
  },
  {
    transport: 'http',
    path: '/version',
    binding: 'unbound',
    why: "this binary's build, the same for every workspace",
  },
  {
    transport: 'http',
    path: '/.well-known/',
    binding: 'unbound',
    why: 'the installation reachability and locate proofs; they name the installation',
  },
  {
    transport: 'http',
    path: '/readiness',
    binding: 'unbound',
    why: "the process's own readiness, read before a workspace is chosen",
  },
  {
    transport: 'http',
    path: '/setup/',
    binding: 'unbound',
    why: "the installation's first-run setup; not registered on a hosted server",
  },
  {
    transport: 'http',
    path: '/updates/',
    binding: 'unbound',
    why: "the installation's development release feed; off on a hosted server",
  },
]

/**
 * The page loads and static files a hosted server serves to anybody: the web
 * shell, `/w/<slug>` pages, the phone site, and files with a static extension.
 */
const STATIC_EXACT = new Set(['/', '/index.html', '/desktop', '/workspace', '/mobile'])
const STATIC_PREFIXES = ['/w/', '/mobile/', '/assets/']
const STATIC_EXTENSION =
  /\.(?:js|mjs|css|svg|png|jpg|jpeg|gif|webp|ico|webmanifest|woff2?|ttf|map|wasm|txt)$/

/** Whether a hosted server may answer this GET path unbound. */
export function isStaticPath(pathname: string): boolean {
  return (
    STATIC_EXACT.has(pathname) ||
    STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix)) ||
    STATIC_EXTENSION.test(pathname)
  )
}

/**
 * A path no row names.
 *
 * - Self-hosted: a page load or a static file belongs to no workspace; any
 *   other method is bound.
 * - Hosted: only the static paths ({@link isStaticPath}) are unbound. Every
 *   other request, a GET too, is bound, and the edge itself admits only a
 *   member of the bound workspace, so a route added without a row fails
 *   closed.
 */
export function fallbackEntry(
  method: string,
  mode: ServerMode = 'self-hosted',
  pathname = '*',
): EntryPoint {
  const read = method === 'GET' || method === 'HEAD'
  if (read && (mode === 'self-hosted' || isStaticPath(pathname))) {
    return {
      transport: 'http',
      path: '*',
      binding: 'unbound',
      why: 'the web shell and static files',
    }
  }
  return {
    transport: 'http',
    path: '*',
    binding: 'member',
    why: 'any other route (a route added without a row): bound; on hosted the edge itself admits only a member',
  }
}

/** The socket rows' paths: answered by an upgrade, never by the HTTP app. */
export const SOCKET_ENTRY_PATHS: ReadonlySet<string> = new Set(
  WORKSPACE_ENTRY_POINTS.filter((entry) => entry.transport === 'socket').map((e) => e.path),
)

function matches(entry: EntryPoint, pathname: string): boolean {
  if (entry.path.endsWith('/')) {
    return pathname === entry.path.slice(0, -1) || pathname.startsWith(entry.path)
  }
  return pathname === entry.path || pathname.startsWith(`${entry.path}/`)
}

/**
 * The entry point a request reaches, by the path Hono routes: decoded, the
 * way `c.req.path` is (`hono/utils/url` `getPath`), so `/%66iles/asset` is the
 * `/files/` row. A plugin's own rows come after the server's, so they cannot
 * shadow one.
 */
export function entryPointOf(
  method: string,
  pathname: string,
  upgrade: boolean,
  mode: ServerMode = 'self-hosted',
  pluginRows: readonly EntryPoint[] = [],
): EntryPoint {
  pathname = pathname.replace(/^\/desktop-stream\/workspace\/[^/]+\//, '/desktop-stream/')
  const transport =
    upgrade && (SOCKET_ENTRY_PATHS.has(pathname) || pathname.startsWith('/desktop-stream/'))
      ? 'socket'
      : 'http'
  for (const entry of WORKSPACE_ENTRY_POINTS) {
    if (entry.transport === transport && matches(entry, pathname)) return entry
  }
  if (upgrade) {
    const socket = pluginRows.find(
      (entry) => entry.transport === 'socket' && matches(entry, pathname),
    )
    if (socket) return socket
  }
  for (const entry of pluginRows) {
    if (entry.transport === transport && matches(entry, pathname)) return entry
  }
  return fallbackEntry(method, mode, pathname)
}

/** The path a request is routed by: Hono's decoded path. */
export function routedPath(request: Request): string {
  return getPath(request)
}

// ---------------------------------------------------------------------------
// The selector
// ---------------------------------------------------------------------------

export const WORKSPACE_ID_HEADER = 'Podium-Workspace-Id'
export const WORKSPACE_HEADER = 'Podium-Workspace'
export const WORKSPACE_QUERY = 'workspace'
/**
 * A hosted workspace id (a registry KSUID). Any other `?workspace=` value or artifact path
 * segment is a slug (POD-9106, POD-9421).
 */
export const WORKSPACE_ID_SHAPE = /^ws_[0-9A-Za-z]{27}$/
/** The paths under `/files/` whose first segment names the workspace. */
const ARTIFACT_WORKSPACE_PREFIXES = ['/files/artifact/workspace/', '/files/view/workspace/']

export interface WorkspaceSelector {
  readonly source: 'id-header' | 'header' | 'query' | 'artifact-path' | 'desktop-path'
  readonly value: string
}

export type SelectorRead =
  | { kind: 'selectors'; selectors: readonly WorkspaceSelector[] }
  | { kind: 'invalid'; source: WorkspaceSelector['source'] }

/** Every selector the request carries, highest priority first. */
export function readWorkspaceSelectors(request: Request): SelectorRead {
  const url = new URL(request.url)
  const selectors: WorkspaceSelector[] = []
  const add = (source: WorkspaceSelector['source'], value: string | null) => {
    if (value === null) return true
    if (!value.trim()) return false
    selectors.push({ source, value })
    return true
  }
  if (!add('id-header', request.headers.get(WORKSPACE_ID_HEADER))) {
    return { kind: 'invalid', source: 'id-header' }
  }
  if (!add('header', request.headers.get(WORKSPACE_HEADER))) {
    return { kind: 'invalid', source: 'header' }
  }
  const queries = url.searchParams.getAll(WORKSPACE_QUERY)
  if (queries.length > 1) return { kind: 'invalid', source: 'query' }
  if (!add('query', queries[0] ?? null)) return { kind: 'invalid', source: 'query' }
  const artifactPrefix = ARTIFACT_WORKSPACE_PREFIXES.find((prefix) =>
    url.pathname.startsWith(prefix),
  )
  if (artifactPrefix) {
    const encoded = url.pathname.slice(artifactPrefix.length).split('/')[0] ?? ''
    let decoded = ''
    try {
      decoded = decodeURIComponent(encoded)
    } catch {
      decoded = ''
    }
    if (!add('artifact-path', decoded)) return { kind: 'invalid', source: 'artifact-path' }
  }
  if (url.pathname.startsWith('/desktop-stream/workspace/')) {
    const encoded = url.pathname.slice('/desktop-stream/workspace/'.length).split('/')[0] ?? ''
    let decoded = ''
    try {
      decoded = decodeURIComponent(encoded)
    } catch {
      /* refused below */
    }
    if (!add('desktop-path', decoded)) return { kind: 'invalid', source: 'desktop-path' }
  }
  return { kind: 'selectors', selectors }
}

// ---------------------------------------------------------------------------
// The edge
// ---------------------------------------------------------------------------

/** A workspace a request may be bound to, and its own member resolver. */
export interface ServedWorkspace {
  readonly id: WorkspaceId
  /** The workspace's slug, when it has one. */
  readonly slug: string | null
  /** Resolves a request to a member of THIS workspace. */
  readonly memberOfRequest: MemberOfRequest
}

/**
 * What the edge needs of a workspace's data composition (`workspace-composition.ts`): its id
 * and its member resolver. Typed here, not imported, so the edge stays below the compositions.
 */
export interface EdgeComposition {
  readonly id: WorkspaceId
  readonly memberOfRequest: MemberOfRequest
  /** Writes one request of a support member to the workspace's audit trail (POD-8549). */
  readonly recordSupportAccess?: (access: SupportAccess) => Promise<void>
}

/** A support member's request the edge's support rules refuse (POD-8549). */
const SUPPORT_REFUSAL: EdgeRefusal = {
  status: 403,
  body: { error: 'support_refused', message: 'Podium support can only read this workspace.' },
}

/** What the edge needs of the process's data host (`workspace-host.ts`). */
export interface EdgeHost<C extends EdgeComposition> {
  holdLoaded?(id: WorkspaceId, why: 'request'): WorkspaceHold<C> | undefined
  acquire(id: WorkspaceId, why: 'request'): Promise<WorkspaceHold<C>>
}

/**
 * What a `token` route answers the edge (POD-9276): the workspace its verified token names, and
 * how the route tells its caller that the host will not hold that workspace.
 */
export interface TokenNamedWorkspace {
  readonly workspaceId: WorkspaceId
  refused(code: HostRefusal['code']): Response
}

export type EdgeRefusalCode =
  | 'not_found'
  | 'workspace_deleted'
  | 'workspace_required'
  | 'workspace_selector_invalid'
  | 'workspace_selector_conflict'
  | 'workspace_loading'
  | 'server_at_capacity'
  | 'workspace_unavailable'
  | 'workspace_moving'
  | 'admission_refused'

export interface EdgeRefusal {
  readonly status: 400 | 401 | 403 | 404 | 410 | 429 | 503
  /** `reason`: the kind of a suspended workspace's suspension, to its members (POD-8491). */
  readonly body: { error: string; message?: string; reason?: string }
  /** Seconds, sent as `Retry-After`. */
  readonly retryAfter?: number
}

interface TrpcCapacityRefusal {
  readonly status: 429
  readonly body: TRPCErrorResponse | TRPCErrorResponse[]
  readonly retryAfter: number
}

/** Refused before dispatch: one ordinary tRPC error per procedure in the request. */
function httpCapacityRefusal(request: Request): EdgeRefusal | TrpcCapacityRefusal {
  const message = 'Too many workspace HTTP requests; retry shortly.'
  const path = routedPath(request)
  if (!path.startsWith('/trpc/'))
    return { status: 429, retryAfter: 1, body: { error: 'workspace_http_limit', message } }
  const url = new URL(request.url)
  const errorFor = (procedure: string): TRPCErrorResponse => ({
    error: {
      message,
      code: TRPC_ERROR_CODES_BY_KEY.TOO_MANY_REQUESTS,
      data: {
        code: 'TOO_MANY_REQUESTS',
        httpStatus: 429,
        path: procedure,
        refusalCode: 'workspace_http_limit',
        retryAfterMs: 1_000,
      },
    },
  })
  const procedures = path.slice('/trpc/'.length)
  return {
    status: 429,
    retryAfter: 1,
    body:
      url.searchParams.get('batch') === '1'
        ? procedures.split(',').map(errorFor)
        : errorFor(procedures),
  }
}

/** A public status probe answered from shared identity, with no data host hold. */
interface AnonymousStatusAnswer {
  readonly status: 200
  readonly body: Awaited<ReturnType<typeof authStatusPrompt>> & {
    readonly authed: false
    readonly readiness?: ServerReadiness
  }
  readonly retryAfter?: undefined
}

/**
 * THE CALLER AN ENTRY POINT IS FOR, as its log records name it (POD-8545): a member route's
 * member, a machine link's daemon, the operator, `/mcp`'s agent. None for a route whose caller
 * proves itself later (a sign-in, an invitation) or that belongs to nobody. A tRPC procedure
 * narrows it to the principal it resolved (trpc.ts).
 */
export function entryPrincipal(entry: EntryPoint): LogPrincipal | undefined {
  if (entry.path === '/daemon' || entry.path === '/machine' || entry.path === '/machine-upload/')
    return 'daemon'
  if (entry.path === '/operator/') return 'operator'
  if (entry.path === '/mcp') return 'agent'
  if (entry.path === '/assistant/mcp') return 'assistant'
  return entry.binding === 'member' || entry.binding === 'signed-in' ? 'member' : undefined
}

/** The request's own log fields: its id, and the caller its entry point is for. */
function requestLogFields(request: Request, entry: EntryPoint): WorkLogFields {
  const principal = entryPrincipal(entry)
  return { requestId: requestIdOf(request), ...(principal === undefined ? {} : { principal }) }
}

/**
 * A request's statements name the `api` role and its entry point (POD-8545,
 * store/executor/query-tags.ts); a tRPC procedure names itself in place of `/trpc/`.
 */
function serveAsApi<T>(entry: EntryPoint, fn: () => T): T {
  return runWithQueryRoute('api', `http ${entry.path}`, fn)
}

export type EdgeAnswer =
  | { kind: 'unbound'; entry: EntryPoint }
  | { kind: 'bound'; entry: EntryPoint; workspace: ServedWorkspace }
  | { kind: 'answered'; entry: EntryPoint; answer: AnonymousStatusAnswer | Response }
  | { kind: 'refused'; entry: EntryPoint; refusal: EdgeRefusal }
  /**
   * A machine link (`/daemon`, `/machine`) to a suspended or deleted workspace (POD-8491):
   * upgraded as to any workspace, with nothing loaded. The socket proves the machine's key
   * and is then closed with `close` (gateway/suspended-machine-proof.ts).
   */
  | {
      kind: 'suspended'
      entry: EntryPoint
      workspaceId: WorkspaceId
      close: { readonly code: number; readonly reason: string }
    }

export interface WorkspaceEdgeOptions<C extends EdgeComposition = EdgeComposition> {
  readonly mode: ServerMode
  /**
   * THE PROCESS'S DATA HOST (POD-8102): a bound request holds its workspace's data
   * composition (a `request` hold) until its response body ended; the host loads one on the
   * first request for it. Self-hosted: it serves the one workspace, which a permanent hold
   * keeps loaded.
   */
  readonly host: EdgeHost<C>
  /**
   * In-flight HTTP requests per hosted workspace, until the response body ends.
   * The api host supplies its resolved limit; socket-only and Sync hosts omit it.
   */
  readonly httpRequests?: number
  /** Hosted identity can resolve a sign-in without opening the workspace's store. */
  readonly sharedIdentity?: {
    readonly core: Pick<IdentityCore, 'workspace'>
    readonly factsOf: MemberOfRequest['factsOf']
  }
  /** The same public readiness projection the ordinary auth status handler returns. */
  readonly statusReadiness?: () => ServerReadiness
  /**
   * Hosted credential routes must refuse an unknown workspace using the same contract
   * as a failed credential in an existing one. Undefined leaves other entry points alone.
   * This callback never admits a caller or creates a workspace composition.
   */
  readonly credentialNotFound?: (
    request: Request,
    workspaceId: WorkspaceId,
  ) => Promise<Response | undefined>
  /**
   * THE WORKSPACE OF A `token` ENTRY POINT (POD-9276): the route's own check of the request's
   * token, which names the workspace, or the route's answer to a request it refuses. Absent: the
   * server does not serve the route, and answers 404.
   */
  readonly tokenWorkspace?: (request: Request) => Promise<TokenNamedWorkspace | Response>
  /**
   * Answers a refusal or a shared-identity status response of the HTTP middleware. The server
   * passes its CORS handling here, so a cross-origin client can read the response.
   * Absent: plain JSON.
   */
  readonly respond?: (
    c: Context,
    answer: EdgeRefusal | AnonymousStatusAnswer | TrpcCapacityRefusal,
  ) => Response | Promise<Response>
  /**
   * The entry points plugins declare for the routes they register
   * (`PodiumPlugin.entryPoints`). Matched after the server's own rows.
   */
  readonly pluginEntryPoints?: readonly EntryPoint[]
  /**
   * A WORKSPACE SLUG TO ITS ID (POD-9106; design POD-9105 section 8): a hosted `api` process
   * resolves the slug of `Podium-Workspace`, and a `?workspace=` value or an artifact path
   * segment that is not an id, through the hosted edition (its `workspaces` and
   * `workspace_slug_history`). Undefined for an unknown slug. Absent (a machine or Sync process, a self-hosted server): by id only, as before.
   */
  readonly resolveSlug?: (slug: string, request: Request) => Promise<WorkspaceId | undefined>
  /**
   * THE FAILED-ADMISSION COUNTS (POD-8093, admission-refusals.ts), hosted only: a caller over
   * them is refused `429 admission_refused` before its workspace is held (so before any load),
   * and a member refusal of the edge's own counts for its caller.
   */
  readonly admission?: {
    blocked(request: Request, workspaceId: WorkspaceId): boolean
    record(request: Request, workspaceId: WorkspaceId): void
  }
  /**
   * THE MEMBERSHIP TEST OF A SUSPENDED OR DELETED WORKSPACE (POD-8491, workspace-suspension.ts):
   * whether the request's signed-in account is an active member of it, read without loading it.
   * Only a member is told why it is refused; anybody else gets the answer for an unknown
   * workspace. Absent: nobody is a member (self-hosted never suspends).
   */
  readonly accountMember?: (
    request: Request,
    workspaceId: WorkspaceId,
  ) => Promise<MemberRefusal | { kind: 'member' }>
}

export interface WorkspaceEdge {
  /**
   * Binds `request` (an HTTP request, or a socket upgrade when `upgrade`) and
   * records the result for {@link workspaceOf}. Asked again for the same
   * `Request`, it answers the same. With a host, a bound request holds its workspace until
   * {@link release}.
   */
  bind(request: Request, upgrade?: boolean): Promise<EdgeAnswer>
  /**
   * End the request's hold on its workspace (idempotent; nothing for an unbound request).
   * `linger: false`: the request admitted nobody, so its end starts no idle time.
   */
  release(request: Request, options?: { linger?: boolean }): void
  /** The Hono middleware that binds every HTTP request and refuses what it must. */
  readonly middleware: MiddlewareHandler
  /**
   * For `signed-in` entry points: refuses a signed-in account that is not a
   * member of the bound workspace. Self-hosted runs this after CORS and
   * readiness. Hosted runs the same check during binding.
   */
  readonly signedInGate: MiddlewareHandler
  readonly mode: ServerMode
}

const bindings = new WeakMap<Request, ServedWorkspace>()
const compositions = new WeakMap<Request, EdgeComposition>()
const requestHolds = new WeakMap<Request, (options?: { linger?: boolean }) => void>()
/** The slug an artifact path named, once the edge resolved it to the workspace it binds. */
const artifactPathSlugs = new WeakMap<Request, string>()

/**
 * THE WORKSPACE A REQUEST IS BOUND TO, by id. Throws for a request the edge did not bind:
 * that is a route registered outside the entry-point table, a defect.
 */
export function boundWorkspaceOf(request: Request): WorkspaceId {
  const bound = bindings.get(request)
  if (!bound) {
    throw new Error(
      `${new URL(request.url).pathname} reached a workspace handler without a workspace binding`,
    )
  }
  return bound.id
}

/**
 * Whether an artifact path's workspace segment names the workspace the request is bound to: by
 * its id, or by the slug the edge resolved to it (POD-9421).
 */
export function artifactPathNamesBoundWorkspace(request: Request, segment: string): boolean {
  return segment === boundWorkspaceOf(request) || segment === artifactPathSlugs.get(request)
}

/** The bound workspace's id, or undefined for an unbound request. */
export function maybeBoundWorkspaceOf(request: Request): WorkspaceId | undefined {
  return bindings.get(request)?.id
}

/**
 * THE DATA COMPOSITION A REQUEST IS BOUND TO (POD-8102): every handler behind the edge reads
 * its workspace's parts here. Held for the request by the edge. Throws for a request the edge
 * did not bind to a composition.
 */
export function workspaceOf<C extends EdgeComposition = EdgeComposition>(request: Request): C {
  const composition = compositions.get(request)
  if (!composition) {
    throw new Error(
      `${new URL(request.url).pathname} reached a workspace handler without a workspace binding`,
    )
  }
  return composition as C
}

/** Test support and compositions without the edge: record a binding directly. */
export function recordWorkspaceBinding(
  request: Request,
  workspace: ServedWorkspace,
  composition?: EdgeComposition,
): void {
  bindings.set(request, workspace)
  if (composition) compositions.set(request, composition)
}

function refusal(
  status: EdgeRefusal['status'],
  error: EdgeRefusalCode,
  message: string,
): EdgeRefusal {
  return { status, body: { error, message } }
}

/** A caller over its failed admissions (POD-8093, admission-refusals.ts). */
const ADMISSION_REFUSAL: EdgeRefusal = {
  status: 429,
  body: {
    error: 'admission_refused',
    message: 'Too many refused sign-ins from this address; retry in a minute.',
  },
  retryAfter: 60,
}

/**
 * A suspended or deleted workspace, as its members are told (POD-8491): 403 with the kind of
 * its strongest suspension and its member-visible text, or 410.
 */
function memberStateAnswer(error: HostRefusal): EdgeRefusal {
  if (error.code === 'workspace_deleted')
    return refusal(410, 'workspace_deleted', 'This workspace is being deleted.')
  return {
    status: 403,
    body: {
      error: 'workspace_suspended',
      reason: error.suspension?.kind ?? 'billing',
      message: error.suspension?.message ?? '',
    },
  }
}

/** The answer to a host's refusal (POD-8102): unknown workspace 404, otherwise 503. */
function hostRefusal(code: string): EdgeRefusal {
  if (code === 'workspace_not_served') return WORKSPACE_NOT_FOUND
  if (code === 'workspace_loading') return { status: 503, body: { error: code }, retryAfter: 2 }
  if (code === 'server_at_capacity') return { status: 503, body: { error: code } }
  if (code === 'workspace_moving')
    return refusal(503, 'workspace_moving', 'The workspace is moving; retry shortly.')
  return refusal(503, 'workspace_unavailable', 'The workspace cannot be loaded now; retry shortly.')
}

export function createWorkspaceEdge<C extends EdgeComposition = EdgeComposition>(
  options: WorkspaceEdgeOptions<C>,
): WorkspaceEdge {
  const { mode, host, sharedIdentity } = options
  const httpRequests = mode === 'hosted' ? options.httpRequests : undefined
  // Only active, admitted requests occupy this ledger. Entries leave at zero; an idle
  // workspace keeps no counter, and active counters are never evicted to admit more work.
  const httpInFlight = new Map<WorkspaceId, number>()

  // A signed-in row leaves an anonymous caller to its handler. Both checks
  // apply to plugin rows, even when the plugin installed no middleware.
  const gate = (
    entry: EntryPoint,
    request: Request,
    id: WorkspaceId,
    caller: MemberRefusal | { kind: 'member' },
  ): EdgeRefusal | undefined => {
    if (caller.kind === 'member') return
    if (entry.binding === 'signed-in' && caller.kind !== 'not-a-member') return
    // Keep the existing failed-admission budget for dials, people routes and
    // unlisted paths. Ordinary client reads and status probes never consumed it.
    if (
      entry.transport === 'socket' ||
      entry.path === '*' ||
      (entry.binding === 'signed-in' && entry.path !== '/auth/status')
    )
      options.admission?.record(request, id)
    return refusalAnswer(caller)
  }

  type Found =
    | {
        workspace: ServedWorkspace
        composition: C
        release: (options?: { linger?: boolean }) => void
      }
    | { refusal: EdgeRefusal }
    | { answer: AnonymousStatusAnswer | Response }
    | { suspended: { workspaceId: WorkspaceId; close: { code: number; reason: string } } }

  /** Hold `id` in the host for this request; a refusal when the host says no. */
  const hold = async (id: WorkspaceId, request: Request, entry: EntryPoint): Promise<Found> => {
    // A caller over its failed admissions loads nothing (POD-8093).
    if (options.admission?.blocked(request, id)) return { refusal: ADMISSION_REFUSAL }
    const loaded = host.holdLoaded?.(id, 'request')
    if (
      !loaded &&
      mode === 'hosted' &&
      sharedIdentity &&
      (entry.binding === 'member' || entry.binding === 'signed-in')
    ) {
      // Detached identity reads memberships directly. Only the composition can admit a
      // member; an anonymous status probe needs just the public sign-in prompt.
      const identity = sharedIdentity.core.workspace(id)
      try {
        const caller = await identity.resolve(request, sharedIdentity.factsOf(request))
        const denied = gate(entry, request, id, caller)
        if (denied) return { refusal: denied }
        if (
          caller.kind === 'unauthenticated' &&
          entry.transport === 'http' &&
          entry.path === '/auth/status' &&
          (request.method === 'GET' || request.method === 'HEAD')
        ) {
          const readiness = options.statusReadiness?.()
          return {
            answer: {
              status: 200,
              body: {
                ...(await authStatusPrompt(identity)),
                authed: false,
                ...(readiness ? { readiness } : {}),
              },
            },
          }
        }
      } finally {
        identity.release()
      }
    }
    try {
      return heldFor(loaded ?? (await host.acquire(id, 'request')))
    } catch (error) {
      if (
        error instanceof HostRefusal &&
        error.code === 'workspace_not_served' &&
        entry.binding === 'credential' &&
        entry.transport === 'http'
      ) {
        const answer = await options.credentialNotFound?.(request, id)
        if (answer) return { answer }
      }
      if (
        error instanceof HostRefusal &&
        (error.code === 'workspace_suspended' || error.code === 'workspace_deleted')
      ) {
        // A machine link is told only once it proved its key (gateway/suspended-machine-proof).
        if (entry.transport === 'socket' && entryPrincipal(entry) === 'daemon')
          return {
            suspended: {
              workspaceId: id,
              close:
                error.code === 'workspace_deleted'
                  ? WORKSPACE_DELETED_CLOSE
                  : WORKSPACE_SUSPENDED_CLOSE,
            },
          }
        const denied = await stateRefusal(error, request, entry, id)
        if (
          denied === WORKSPACE_NOT_FOUND &&
          entry.binding === 'credential' &&
          entry.transport === 'http'
        ) {
          // A nonmember gets the same credential refusal as an unknown workspace.
          // A member's lifecycle answer and a daemon's proof handshake stay above it.
          const answer = await options.credentialNotFound?.(request, id)
          if (answer) return { answer }
        }
        return { refusal: denied }
      }
      if (error instanceof Error && 'code' in error && typeof error.code === 'string')
        return { refusal: hostRefusal(error.code) }
      throw error
    }
  }

  /**
   * A SUSPENDED OR DELETED WORKSPACE (POD-8491): a member is told so; anybody else gets exactly
   * what an unknown workspace answers them (POD-8453): the member gate's refusal where it would
   * have refused them before the load (an anonymous caller's 401), else 404.
   */
  const stateRefusal = async (
    error: HostRefusal,
    request: Request,
    entry: EntryPoint,
    id: WorkspaceId,
  ): Promise<EdgeRefusal> => {
    const caller = options.accountMember
      ? await options.accountMember(request, id)
      : ({ kind: 'unauthenticated' } as const)
    if (caller.kind === 'member') return memberStateAnswer(error)
    if (
      mode === 'hosted' &&
      sharedIdentity &&
      (entry.binding === 'member' || entry.binding === 'signed-in')
    )
      return gate(entry, request, id, caller) ?? WORKSPACE_NOT_FOUND
    return WORKSPACE_NOT_FOUND
  }

  const heldFor = (held: WorkspaceHold<C>): Found => {
    const composition = held.workspace
    return {
      workspace: { id: composition.id, slug: null, memberOfRequest: composition.memberOfRequest },
      composition,
      release: (options) => held.release(options),
    }
  }

  /** The workspace the route's verified token names, held; whatever else the request says. */
  const workspaceOfToken = async (request: Request): Promise<Found> => {
    const named = await options.tokenWorkspace?.(request)
    if (named === undefined) return { refusal: refusal(404, 'not_found', 'Not found.') }
    if (named instanceof Response) return { answer: named }
    try {
      return heldFor(
        host.holdLoaded?.(named.workspaceId, 'request') ??
          (await host.acquire(named.workspaceId, 'request')),
      )
    } catch (error) {
      if (error instanceof HostRefusal) return { answer: named.refused(error.code) }
      log.warn('the workspace of a token could not be held', { err: error })
      return { answer: named.refused('workspace_unavailable') }
    }
  }

  const workspaceOfSelectors = async (request: Request, entry: EntryPoint): Promise<Found> => {
    // Self-hosted: the one workspace; a selector, if any, was an outer router's.
    if (mode === 'self-hosted') {
      return await hold(SELF_HOSTED_WORKSPACE_ID, request, entry)
    }
    const read = readWorkspaceSelectors(request)
    if (read.kind === 'invalid') {
      return {
        refusal: refusal(
          400,
          'workspace_selector_invalid',
          `The workspace selector (${read.source}) is empty, repeated or not decodable.`,
        ),
      }
    }
    // A slug is the api process's to resolve (POD-9106): the live directory answers the id, and
    // live dials and `/feed` carry it, so a machine or Sync process takes the id only.
    let selectors = read.selectors
    if (options.resolveSlug) {
      const resolveSlug = options.resolveSlug
      const isSlug = (selector: WorkspaceSelector) =>
        selector.source === 'header' ||
        // The web app builds both from the slug in its own address.
        ((selector.source === 'query' || selector.source === 'artifact-path') &&
          !WORKSPACE_ID_SHAPE.test(selector.value))
      const ids = new Map<string, WorkspaceId | undefined>()
      try {
        for (const selector of selectors)
          if (isSlug(selector) && !ids.has(selector.value))
            ids.set(selector.value, await resolveSlug(selector.value, request))
      } catch (error) {
        log.warn('a workspace slug could not be resolved', { err: error })
        return {
          refusal: refusal(
            503,
            'workspace_unavailable',
            'The workspace could not be looked up; retry shortly.',
          ),
        }
      }
      if ([...ids.values()].some((id) => id === undefined)) return { refusal: WORKSPACE_NOT_FOUND }
      // A resolved header slug now names an id, as `Podium-Workspace-Id` would.
      selectors = selectors.map((selector): WorkspaceSelector => {
        if (!isSlug(selector)) return selector
        const value = ids.get(selector.value) as string
        if (selector.source === 'artifact-path') artifactPathSlugs.set(request, selector.value)
        return selector.source === 'header'
          ? { source: 'id-header', value }
          : { ...selector, value }
      })
    }
    // By id only: a process without the slug lookup takes no slug in `Podium-Workspace`.
    if (selectors.some((selector) => selector.source === 'header')) {
      return {
        refusal: refusal(
          400,
          'workspace_selector_invalid',
          `This process takes the workspace by id: send the id the live directory answered in ${WORKSPACE_ID_HEADER} or ?workspace=, not a slug in ${WORKSPACE_HEADER}.`,
        ),
      }
    }
    const [first, ...rest] = selectors
    if (!first) {
      return {
        refusal: refusal(
          400,
          'workspace_required',
          `This server serves many workspaces: name one by id with the ${WORKSPACE_ID_HEADER} header or ?workspace=.`,
        ),
      }
    }
    if (rest.some((other) => other.value !== first.value)) {
      return {
        refusal: refusal(
          400,
          'workspace_selector_conflict',
          'The request names more than one workspace.',
        ),
      }
    }
    return await hold(asWorkspaceId(first.value), request, entry)
  }

  const answers = new WeakMap<Request, Promise<EdgeAnswer>>()
  /** Requests the member gate refused: they admitted nobody. */
  const refusedByGate = new WeakSet<Request>()
  /** A bound hosted request that proved no active member, whatever status its handler returns. */
  const admittedNobody = new WeakSet<Request>()

  const decide = async (request: Request, upgrade: boolean): Promise<EdgeAnswer> => {
    const entry = entryPointOf(
      request.method,
      routedPath(request),
      upgrade,
      mode,
      options.pluginEntryPoints,
    )
    // A CORS preflight carries no selector and no credential; the request it
    // asks about is bound when it comes.
    if (entry.binding === 'unbound' || (request.method === 'OPTIONS' && !upgrade)) {
      return { kind: 'unbound', entry }
    }
    const found =
      entry.binding === 'token'
        ? await workspaceOfToken(request)
        : await workspaceOfSelectors(request, entry)
    if ('refusal' in found) return { kind: 'refused', entry, refusal: found.refusal }
    if ('answer' in found) return { kind: 'answered', entry, answer: found.answer }
    if ('suspended' in found) return { kind: 'suspended', entry, ...found.suspended }
    bindings.set(request, found.workspace)
    if (found.composition) compositions.set(request, found.composition)
    if (found.release) requestHolds.set(request, found.release)
    // The token is the caller's credential: no sign-in is read, and the route decides.
    if (entry.binding === 'token') return { kind: 'bound', entry, workspace: found.workspace }
    if (mode === 'hosted') {
      // The first resolution reads the member row. Keep that read under the
      // request's workspace and HTTP query tags, as it was in the route guard.
      const resolve = () => resolveBoundMember(request, found.workspace)
      const caller = upgrade
        ? await resolve()
        : await runInWorkspaceLog(found.workspace.id, () => serveAsApi(entry, resolve))
      if (caller.kind !== 'member') admittedNobody.add(request)
      // Credential routes prove passwords, invitations and tokens themselves. Resolving their
      // member here controls only the hold's idle time; an outsider must still reach them.
      if (entry.binding === 'credential')
        return { kind: 'bound', entry, workspace: found.workspace }
      const denied = gate(entry, request, found.workspace.id, caller)
      if (denied) return { kind: 'refused', entry, refusal: denied }
      // A SUPPORT MEMBER (POD-8549): admitted only where its entry point's support rule says so,
      // and every request recorded on the trail. A tRPC request is recorded per procedure, by the
      // procedure middleware, which also applies each procedure's own rule.
      if (caller.kind === 'member' && caller.role === 'support') {
        const admitted = supportEdgeAdmits(entry.path, request.method, upgrade, routedPath(request))
        if (!admitted || entry.path !== '/trpc/') {
          await found.composition?.recordSupportAccess?.({
            grantId: caller.memberId,
            accountId: caller.accountId,
            route: upgrade ? `socket ${entry.path}` : `${request.method} ${routedPath(request)}`,
            outcome: admitted ? 'applied' : 'refused',
          })
        }
        if (!admitted) return { kind: 'refused', entry, refusal: SUPPORT_REFUSAL }
      }
    }
    return { kind: 'bound', entry, workspace: found.workspace }
  }

  const bind = (request: Request, upgrade = false): Promise<EdgeAnswer> => {
    let answer = answers.get(request)
    if (!answer) {
      answer = decide(request, upgrade).catch((error) => {
        release(request, { linger: false })
        throw error
      })
      answers.set(request, answer)
    }
    return answer
  }

  const release = (request: Request, options?: { linger?: boolean }): void => {
    const end = requestHolds.get(request)
    if (!end) return
    requestHolds.delete(request)
    end(admittedNobody.has(request) ? { linger: false } : options)
  }

  const respond = async (
    c: Context,
    refused: EdgeRefusal | AnonymousStatusAnswer | TrpcCapacityRefusal,
  ): Promise<Response> => {
    c.header('cache-control', 'no-store')
    if (refused.retryAfter !== undefined) c.header('retry-after', String(refused.retryAfter))
    return options.respond
      ? await options.respond(c, refused)
      : c.json(refused.body, refused.status)
  }

  const middleware: MiddlewareHandler = async (c: Context, next) => {
    const request = c.req.raw
    const answer = await bind(request)
    if (answer.entry.path === '/mcp' || answer.entry.path === '/auth/login')
      c.header('cache-control', 'no-store')
    if (answer.kind === 'answered')
      return answer.answer instanceof Response ? answer.answer : await respond(c, answer.answer)
    if (answer.kind === 'refused' || answer.kind === 'suspended') {
      // Refused here: it admitted nobody, so its end starts no idle time (POD-8093). A machine
      // link's path over plain HTTP is no machine link: answered as an unknown workspace.
      release(request, { linger: false })
      return await respond(c, answer.kind === 'refused' ? answer.refusal : WORKSPACE_NOT_FOUND)
    }
    // EVERY ADMITTED REQUEST NAMES ITSELF (POD-8545): its records carry its id and caller.
    const fields = requestLogFields(request, answer.entry)
    if (answer.kind === 'unbound') {
      return await runWithWorkLog(fields, () => serveAsApi(answer.entry, next))
    }
    // A BOUND REQUEST IS ITS WORKSPACE'S WORK (POD-8104): its records, and those of what it
    // starts, name the workspace, and its wall time from here to its settle (the handler
    // returned, or its streamed body ended) counts toward the workspace's requests.
    const workspaceId = answer.workspace.id
    if (httpRequests !== undefined) {
      const inFlight = httpInFlight.get(workspaceId) ?? 0
      if (inFlight >= httpRequests) {
        release(request, { linger: false })
        return await respond(c, httpCapacityRefusal(request))
      }
      httpInFlight.set(workspaceId, inFlight + 1)
    }
    const startedAt = performance.now()
    let settled = false
    const settle = (linger?: { linger: boolean }): void => {
      if (settled) return
      settled = true
      if (httpRequests !== undefined) {
        const remaining = (httpInFlight.get(workspaceId) ?? 0) - 1
        if (remaining <= 0) httpInFlight.delete(workspaceId)
        else httpInFlight.set(workspaceId, remaining)
      }
      release(request, linger)
      recordWorkspaceEntry(workspaceId, 'request', performance.now() - startedAt)
    }
    const held = requestHolds.has(request)
    const entry = answer.entry
    // Its loop time up to its first `await` is its workspace's (POD-8459).
    await measureWorkspaceLoop(workspaceId, () =>
      runInWorkspaceLog(
        workspaceId,
        () =>
          serveAsApi(
            entry,
            async () => await serveBound(c, next, { workspaceId, settle, held, fields, entry }),
          ),
        fields,
      ),
    )
  }

  /** A bound request: served, and settled when its body ended. */
  const serveBound = async (
    c: Context,
    next: () => Promise<void>,
    bound: {
      workspaceId: WorkspaceId
      settle: (linger?: { linger: boolean }) => void
      held: boolean
      fields: WorkLogFields
      entry: EntryPoint
    },
  ): Promise<void> => {
    const { workspaceId, settle } = bound
    // A request answered 401, or refused by the member gate, admitted nobody: its end starts no
    // idle time, so a data composition loaded only for it drops at once (POD-8093).
    const lingerOf = (): { linger: boolean } | undefined =>
      c.res?.status === 401 || refusedByGate.has(c.req.raw) ? { linger: false } : undefined
    // THE REQUEST HOLDS ITS WORKSPACE UNTIL ITS BODY ENDED (POD-8102, design 3.2): a streamed
    // body releases it when it ends or is cancelled, any other answer when the handler returned.
    // A request without a hold (a lookup-served edge) settles when its handler returned.
    let streamed = false
    try {
      await next()
      const body = c.res?.body
      if (body && bound.held) {
        streamed = true
        const linger = lingerOf()
        const done = () => settle(linger)
        const reader = body.getReader()
        const pull = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
          try {
            const { done: ended, value } = await reader.read()
            if (ended) {
              controller.close()
              done()
            } else controller.enqueue(value)
          } catch (error) {
            done()
            controller.error(error)
          }
        }
        const stream = new ReadableStream<Uint8Array>({
          // The body is read on the server's turn, after the handler: in the workspace's log
          // context still, so a body produced while it is read names it (POD-8104).
          pull: (controller) =>
            runInWorkspaceLog(
              workspaceId,
              () => serveAsApi(bound.entry, () => pull(controller)),
              bound.fields,
            ),
          async cancel(reason) {
            done()
            await reader.cancel(reason)
          },
        })
        c.res = new Response(stream, c.res)
      }
    } finally {
      if (!streamed) settle(lingerOf())
    }
  }

  const signedInGate: MiddlewareHandler = async (c: Context, next) => {
    if (mode === 'hosted') return await next()
    const answer = await bind(c.req.raw)
    if (answer.kind !== 'bound' || answer.entry.binding !== 'signed-in') return await next()
    const caller = await resolveBoundMember(c.req.raw, answer.workspace)
    const denied = gate(answer.entry, c.req.raw, answer.workspace.id, caller)
    if (denied) {
      refusedByGate.add(c.req.raw)
      return await respond(c, denied)
    }
    return await next()
  }

  return { bind, release, middleware, signedInGate, mode }
}

async function resolveBoundMember(
  request: Request,
  workspace: ServedWorkspace,
): Promise<MemberResolution> {
  const resolution = await workspace.memberOfRequest(request)
  if (resolution.kind !== 'member') return resolution
  // A member is a member OF the workspace it was resolved in, and its
  // principal says so (POD-7483). A resolver that stamps another workspace is
  // a configuration defect: logged, and the caller is nobody here.
  if (!actsInOrReport(resolution.principal, workspace.id, 'edge-member')) {
    return { kind: 'not-a-member', accountId: resolution.accountId }
  }
  return { ...resolution, workspaceId: workspace.id }
}

/**
 * The one member resolver of a server behind the edge: a bound request is resolved in its
 * workspace.
 *
 * An unbound request belongs to nobody on hosted: it is `unauthenticated`,
 * whatever it carries. On self-hosted it is resolved in the install's one
 * workspace (the HTTPS page check on a page load needs that), when that is loaded.
 */
export function boundMemberOfRequest(deps: {
  readonly mode: ServerMode
  /** The connection facts, the same in every workspace of the process. */
  readonly factsOf: MemberOfRequest['factsOf']
  /** Self-hosted: the install's one workspace's resolver, when it is loaded. */
  readonly fallback?: () => ServedWorkspace | undefined
}): MemberOfRequest {
  const memberOfRequest = async (request: Request): Promise<MemberResolution> => {
    const workspace =
      bindings.get(request) ?? (deps.mode === 'self-hosted' ? deps.fallback?.() : undefined)
    if (!workspace) return { kind: 'unauthenticated' }
    return await resolveBoundMember(request, workspace)
  }
  return Object.assign(memberOfRequest, { factsOf: deps.factsOf })
}

/**
 * The URL of a call this server makes to itself for workspace `id`: on hosted
 * it carries the selector the edge reads (the in-process MCP endpoint).
 */
export function selfCallUrl(url: string, mode: ServerMode, id: WorkspaceId): string {
  if (mode !== 'hosted') return url
  const parsed = new URL(url)
  parsed.searchParams.set(WORKSPACE_QUERY, id)
  return parsed.href
}
