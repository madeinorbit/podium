import {
  clientSendsThroughSubmit,
  type IssueContractName,
  type LockCommandName,
} from '@podium/commands'
import {
  deviceSignInCookieName,
  PlanLimitBody,
  readHttpsRequiredRefusal,
  type SyncSubmitTransport,
  TRPC_MAX_BATCH_SIZE,
  TRPC_REQUEST_HEADERS,
  writesThroughSubmit,
} from '@podium/protocol'
import { createTRPCClient, httpBatchLink } from '@trpc/client'

/** One issue procedure endpoint. Query and mutate are the same call over both
 *  transports (HTTP tRPC routes by procedure type; the daemon relay POSTs
 *  {router, proc, input} either way), so the shape carries both. */
export interface IssueProc {
  query(input?: unknown): Promise<unknown>
  mutate(input?: unknown): Promise<unknown>
}

/**
 * The issue-tracker client seam: `client.<router>.<proc>.query|mutate(input)`.
 * STRUCTURAL on purpose — this package must not import the server's AppRouter
 * (packages never import apps), so the command bodies treat results as unknown
 * and cast at the use site (they always have). Server-side implementations
 * (the typed tRPC client, IssueCommandDispatcher.asIssueTrpc) cast themselves
 * to this seam.
 *
 * The proc-name union is NOT hand-maintained any more (#248): it
 * derives from @podium/commands' ISSUE_COMMAND_NAMES, which POD-311 made a DERIVATION
 * over the contract table (`Object.keys(ISSUE_CONTRACTS)`) rather than a hand-typed
 * array — so the client shape, the server registry and the contracts cannot drift
 * apart, because there is only one list. It is the same list
 * the server's command registry is `satisfies`-checked against — so a command
 * body calling an unknown or renamed proc breaks compilation, not runtime.
 */
type IssueProcName = IssueContractName

/** The lock router (advisory named lease locks) — `podium lock`
 *  / `podium merge-lock` drive these; the union derives from the same protocol
 *  list the server registry is satisfies-checked against. */
type LockProcName = LockCommandName

/** Instruction-first workflow API used by `podium workflow`. Kept structural
 * for the same reason as issues: this leaf package never imports AppRouter. */
type WorkflowProcName =
  | 'list'
  | 'get'
  | 'create'
  | 'revise'
  | 'fork'
  | 'publish'
  | 'bindings'
  | 'runs'
  | 'prime'
  | 'status'
  | 'checkpoint'
  | 'assignStep'
  | 'skip'
  | 'retry'
  | 'adopt'

export interface IssueTrpc {
  issues: Record<IssueProcName, IssueProc>
  repos: { inferFromPath: IssueProc }
  lock: Record<LockProcName, IssueProc>
  /** The PendingInteraction aggregate (POD-2020, spec §4) — `podium
   *  interactions` drives these. The union is hand-typed rather than derived
   *  from `@podium/commands`, and deliberately: two of the three are READS, and
   *  the contract table holds only writes (a `visibility` class describes what a
   *  command writes). The write half is checked at the server registry's
   *  `satisfies Record<InteractionContractName, …>`. */
  interactions: Record<'list' | 'forSession' | 'answer', IssueProc>
  features?: { state: IssueProc }
  workflows: Record<WorkflowProcName, IssueProc>
  /** Read-only, and here only so `--machine <name>` can be resolved to the id the
   *  issue contracts take. Optional because the operator-side HTTP client and the
   *  relay both reach it, but the drift/unit fakes have no reason to stub it. */
  machines?: { list: IssueProc }
  /** Read-only here: `--profile` names resolve on the server; `show` reads the
   *  list to print a profile's NAME rather than its id (POD-6107). */
  agentProfiles?: { list: IssueProc }
}

/**
 * True when `text` is a tRPC response envelope (single or batched). tRPC answers an
 * ordinary procedure failure with a 4xx/5xx whose body IS an envelope — `{error:{message,
 * code,data}}` — and that message ("issue is not proposed") is the whole point, so those
 * must keep flowing to the link. What must NOT flow is a body from OUTSIDE tRPC, e.g. the
 * auth guard's `{"error":"unauthorized"}` (apps/server/src/auth-route.ts:101).
 *
 * The discriminator is the TYPE of `result`/`error`, not its presence: the auth guard's
 * `error` is a string, tRPC's is always an object.
 */
function isTrpcEnvelope(text: string): boolean {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return false
  }
  const items = Array.isArray(body) ? body : [body]
  if (items.length === 0) return false
  return items.every((item) => {
    if (!item || typeof item !== 'object') return false
    const { result, error } = item as { result?: unknown; error?: unknown }
    return (
      (typeof result === 'object' && result !== null) ||
      (typeof error === 'object' && error !== null)
    )
  })
}

/** The message for a response tRPC cannot parse. Names the status and the body, because
 *  the body is where the real cause is; a 401 also names the fix.
 *
 *  The 401 has TWO cases and they need different advice. "Mint a session" is actively
 *  misleading when a session was already sent — it tells the operator to do the thing they
 *  just did, and never says the credential was rejected. `carriedCredential` splits them. */
function describeNonEnvelope(status: number, text: string, carriedCredential: boolean): string {
  try {
    const guidance = readHttpsRequiredRefusal(JSON.parse(text))
    if (guidance) return `${guidance.message}\nHTTPS setup: ${guidance.docsUrl}`
  } catch {
    // An ordinary non-JSON transport failure keeps its existing description.
  }
  const detail = text.trim() ? `: ${text.trim().slice(0, 500)}` : ''
  if (status === 401 && carriedCredential)
    return (
      `HTTP 401 unauthorized${detail} — the session this CLI carried was rejected; it has ` +
      'expired or been revoked. Mint a fresh one with `podium auth mint-session` ' +
      '(`podium auth sessions` shows what the server still holds).'
    )
  if (status === 401)
    return (
      `HTTP 401 unauthorized${detail} — this Podium instance is password-protected and the ` +
      'CLI carried no session. Mint one with `podium auth mint-session`, or set ' +
      'PODIUM_SESSION_TOKEN to an existing session token.'
    )
  return `HTTP ${status} from the Podium server${detail}`
}

export interface IssueClientOptions {
  /** Operation links supplied by the app before the HTTP batch transport. */
  links?: Parameters<typeof createTRPCClient>[0]['links']
  /** A signed device sign-in token (the same value a browser receives) sent as a
   *  cookie on every call. Absent = no cookie, which is correct on an instance with no
   *  password configured: `clientAuthGuard` passes those through.
   *
   *  A function is asked once, when the first call is made, and its answer is
   *  used for every call of this client. A rejection fails that call with the
   *  function's own message. */
  sessionToken?: string | (() => Promise<string | undefined>)
  /** Also send the token as `Authorization: Bearer` to an HTTPS server: a sign-in a native
   *  client received as a bearer (the CLI on a paired machine, POD-9037). The server reads a
   *  bearer only over HTTPS, and refuses one that arrives over plain HTTP, so none is sent
   *  there; the cookie stands alone, as before. */
  bearer?: boolean
  /** Stable hosted workspace selector sent before authentication. */
  workspaceId?: string
  /** Injected in tests. */
  fetchImpl?: typeof fetch
}

/** Typed-transport tRPC client for the issue tracker. baseUrl e.g. http://localhost:18787
 *  (no trailing /trpc).
 *
 *  AUTHORIZATION (POD-1376): this used to carry none, on the assumption that "a caller who
 *  reaches /trpc is the operator (the login session gates that surface)". That assumption
 *  was false on a password-protected instance — the surface IS reachable and answers 401,
 *  so every direct/operator CLI call failed. `sessionToken` carries the operator's
 *  credential; constrained agents still go through their daemon relay, which applies scope.
 *
 *  The wire shape is the server's AppRouter; this client is deliberately untyped
 *  against it (see IssueTrpc) — procedure names route by path exactly as before. */
export function makeIssueClient(baseUrl: string, opts: IssueClientOptions = {}): IssueTrpc {
  const doFetch = opts.fetchImpl ?? fetch
  const origin = new URL(baseUrl)
  const sendCookie =
    origin.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
  let lazyToken: Promise<string | undefined> | undefined
  const resolvedSessionToken = (): Promise<string | undefined> => {
    const { sessionToken } = opts
    if (typeof sessionToken !== 'function') return Promise.resolve(sessionToken)
    lazyToken ??= sessionToken()
    return lazyToken
  }
  // The CALL SIGNATURE, not `typeof fetch`: under Bun's lib types the global also
  // carries a `preconnect` method, and a wrapper is not obliged to reimplement it —
  // `httpBatchLink` only ever calls this.
  const guardedFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const headers = new Headers(init?.headers)
    const sessionToken = await resolvedSessionToken()
    if (sessionToken && sendCookie) {
      headers.set(
        'cookie',
        `${deviceSignInCookieName(origin.protocol)}=${encodeURIComponent(sessionToken)}`,
      )
      if (opts.bearer && origin.protocol === 'https:')
        headers.set('authorization', `Bearer ${sessionToken}`)
    }
    const { workspaceId } = opts
    if (workspaceId) headers.set('Podium-Workspace-Id', workspaceId)
    const res = await doFetch(input as never, { ...init, headers })
    if (res.ok) return res
    // Read once: a Response body can only be consumed once, so hand the link a fresh
    // Response built from the same text rather than the drained original.
    const text = await res.text().catch(() => '')
    if (!isTrpcEnvelope(text))
      throw new Error(describeNonEnvelope(res.status, text, Boolean(sessionToken)))
    return new Response(text, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }
  return sendWritesThroughSubmit(
    createTRPCClient({
      links: [
        ...(opts.links ?? []),
        httpBatchLink({
          url: `${baseUrl}/trpc`,
          maxItems: TRPC_MAX_BATCH_SIZE,
          headers: TRPC_REQUEST_HEADERS,
          fetch: guardedFetch,
        }),
      ],
    }) as unknown as IssueTrpc,
  )
}

/** IssueTrpc client that relays each call to the local daemon's issue endpoint (agent path).
 *  `client.<router>.<proc>.query|mutate(input)` → POST {router, proc, input, outsideScope?}. */
export function makeRelayIssueClient(
  endpoint: string,
  opts?: { outsideScope?: boolean; fetchImpl?: typeof fetch },
): IssueTrpc {
  const doFetch = opts?.fetchImpl ?? fetch
  const call =
    (router: string, proc: string) =>
    async (input: unknown): Promise<unknown> => {
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          router,
          proc,
          ...(input !== undefined ? { input } : {}),
          ...(opts?.outsideScope ? { outsideScope: true } : {}),
        }),
      })
      // The daemon answers a rejected relay as 200 {ok:false,error}; non-2xx means a
      // transport-level failure (e.g. an empty-body 404/413) whose body isn't JSON.
      // Surface the status rather than letting `res.json()` throw "Unexpected end of
      // JSON input" and mask the real error.
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`issue relay HTTP ${res.status}${text ? `: ${text}` : ''}`)
      }
      const body = (await res.json()) as {
        ok: boolean
        result?: unknown
        error?: string
        planLimit?: unknown
        canUpgrade?: boolean
      }
      if (!body.ok) {
        const limit = PlanLimitBody.safeParse(body.planLimit)
        throw Object.assign(
          new Error(body.error ?? 'issue relay failed'),
          limit.success ? { planLimit: limit.data, canUpgrade: body.canUpgrade === true } : {},
        )
      }
      return body.result
    }
  const procProxy = (router: string) =>
    new Proxy(
      {},
      {
        get: (_t, proc) => {
          if (typeof proc !== 'string') return undefined
          const fn = call(router, proc)
          return { mutate: fn, query: fn }
        },
      },
    )
  return sendWritesThroughSubmit(
    new Proxy(
      {},
      { get: (_t, router) => (typeof router === 'string' ? procProxy(router) : undefined) },
    ) as unknown as IssueTrpc,
  )
}

/**
 * The listed issue writes (`SYNCED_ISSUE_COMMANDS`) of `client`, sent on the sync
 * write entry point (ADR 12 D2, POD-6413), whichever transport the client rides:
 * the operator's tRPC, or an agent's relay, which serves `sync.submit` too.
 * LEGACY(remove-after: 2027-03): a server without `sync.submit`, or without the
 * command on it yet, takes the command's own route.
 *
 * A refusal that asks for the caller's confirmation keeps the hint the route has
 * always given an agent: re-run with `--outside-scope`.
 */
export function sendWritesThroughSubmit(client: IssueTrpc): IssueTrpc {
  const issues = writesThroughSubmit(
    client as unknown as SyncSubmitTransport,
    client.issues,
    'issues',
    clientSendsThroughSubmit,
    {
      refused: (command, error) =>
        error.refusal.kind === 'confirmation-required' && error.refusal.message === undefined
          ? new Error(`${command} is outside your scope; re-run with --outside-scope to confirm`)
          : error,
    },
  )
  return new Proxy(client, {
    get: (target, name, receiver) =>
      name === 'issues' ? issues : Reflect.get(target, name, receiver),
  })
}
