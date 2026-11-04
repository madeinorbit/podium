/**
 * THE ASSISTANT MCP ENDPOINT (POD-6314, design §2, §3.1, §3.5).
 *
 * `POST <public origin>/assistant/mcp` — Streamable HTTP, stateless, served by
 * the official MCP TypeScript SDK (`createMcpHandler`, default
 * `legacy: 'stateless'`), so one tool registry answers 2026-07-28 clients
 * (`server/discover`, per-request `_meta`) and 2025-11-25 clients
 * (`initialize`). A 2025 client's `GET` for a standalone SSE stream gets 405,
 * which is correct for stateless serving.
 *
 * Every request passes, in order, BEFORE any MCP server instance exists:
 *
 *  1. the endpoint is on: a public URL is configured (it defines the token
 *     audience); otherwise 404;
 *  2. Host and Origin: the SDK checks neither. Host must be the public host or
 *     loopback (a proxy that rewrites Host to its upstream); a browser Origin
 *     must be the public origin or a configured allowed origin. 403 otherwise;
 *  3. the per-IP rate limit (client IP through the server's trustedProxyHops);
 *  4. the bearer token (token.ts): 401 + `WWW-Authenticate` naming the
 *     protected-resource metadata, or 403 insufficient_scope;
 *  5. the body bound (413), JSON parse (400);
 *  6. the member: the issuer maps `sub` to a member, who must exist and be
 *     enabled. Nothing creates or claims a member;
 *  7. the connection (design §3.1 step 4): made on first use with its home
 *     issue, refused when revoked (a token issued before the revoke stays dead),
 *     then the per-connection rate limit, then the live principal — refused
 *     when the member is disabled or the home issue is closed (paused),
 *     archived or gone.
 *
 * A refusal at 6–7 is a JSON-RPC error whose message is the sentence the
 * person needs ("… is closed, so ChatGPT is paused. Reopen it to resume."), with
 * `data.reason` the typed reason. Every request, served or refused, writes one
 * audit line: connection, tool, task, outcome, plus the protocol era, version
 * and clientInfo the design asks to log until 2025-era clients are gone.
 */

import {
  type AuthInfo,
  bearerAuthChallengeResponse,
  createMcpHandler,
  fromJsonSchema,
  isLegacyRequest,
  McpServer,
  validateHostHeader,
  verifyBearerToken,
} from '@modelcontextprotocol/server'
import { createLogger, describeError } from '@podium/logger'
import { asUserId, type UserId } from '@podium/model'
import type { Hono } from 'hono'
import type { FetchImplementation } from 'jose'
import { withRepoNames } from '../assistant-connections/repo-names'
import type { AssistantConnectionService } from '../assistant-connections/service'
import type { IssueCaller } from '../issues/command-ctx'
import {
  type AssistantMcpLimits,
  BodyTooLarge,
  DEFAULT_ASSISTANT_MCP_LIMITS,
  FixedWindowLimiter,
  readBoundedText,
} from './limits'
import {
  ASSISTANT_MCP_PATH,
  ASSISTANT_SCOPE,
  assistantMcpResource,
  PROTECTED_RESOURCE_METADATA_PATH,
  PROTECTED_RESOURCE_METADATA_ROOT_PATH,
  protectedResourceMetadata,
  protectedResourceMetadataUrl,
  publicOriginOf,
  SELF_JWKS_PATH,
} from './resource'
import type { AssistantSteering } from './steering'
import { oneLine } from './task-tools'
import {
  type AssistantTrustedIssuer,
  JwksCache,
  type JwksCacheOptions,
  tokenClaimsOf,
  verifyAssistantToken,
} from './token'
import type { AssistantReads, AssistantTool, AssistantToolContext } from './tools'

const log = createLogger('server:assistant-mcp')

/** JSON-RPC error code for a refusal by Podium's own policy (not a protocol error). */
export const ASSISTANT_REFUSED = -32003

/** Why a call with a valid token was refused. The connection reasons come from the connection service. */
export type AssistantRefusalReason =
  | 'not-a-member'
  | 'member-disabled'
  | 'revoked'
  | 'home-issue-closed'
  | 'home-issue-archived'
  | 'home-issue-missing'
  | 'unavailable'

/**
 * The plugin seam's shape (plugin-auth.ts `auth.assistant`): issuers a
 * composition adds, and whether this server's own issuer is trusted at all
 * (false also turns its own authorization server off, POD-6326). Read on every
 * request, so a plugin's `register` may fill it after boot.
 */
export interface AssistantIssuerSeam {
  issuers: AssistantTrustedIssuer[]
  trustSelfIssuer: boolean
}

/** One audit record per request (design §4: connection, tool, task, outcome). */
export interface AssistantAuditLine {
  outcome: string
  status: number
  method?: string
  tool?: string
  task?: string
  /** The ask a steering call named (`reply`'s choice.askId), as given. */
  ask?: string
  /** What a steering call did: `delivered`, `already-answered` or `refused`. */
  result?: string
  connection?: string
  member?: string
  client?: string
  era?: 'legacy' | 'modern'
  protocolVersion?: string
  clientInfo?: { name?: string; version?: string }
  ip?: string
  ms: number
}

export interface AssistantMcpRouteDeps {
  /** The configured public URL; the endpoint is off (404) without one. */
  publicUrl(): string | undefined
  issuers: AssistantIssuerSeam
  /** Fetch for the self issuer's JWKS: in-process (`app.fetch`), never the network. */
  selfFetch: FetchImplementation
  users: { get(id: UserId): Promise<unknown | undefined> }
  connections: Pick<
    AssistantConnectionService,
    'connectForToken' | 'resolvePrincipal' | 'touchLastUsed'
  >
  issueCommands: {
    dispatch(caller: IssueCaller, router: string, proc: string, input: unknown): Promise<unknown>
  }
  tools: readonly AssistantTool[]
  /** The reads the tools need beyond the issue commands (tools.ts). */
  reads: AssistantReads
  /** The person's steering paths `reply` runs as the member (steering.ts). */
  steering: AssistantSteering
  /** The client IP, resolved through the server's trustedProxyHops. */
  clientIp(request: Request): string | undefined
  /** Browser origins allowed besides the public origin (config `allowedOrigins`). */
  allowedOrigins?: ReadonlySet<string>
  limits?: AssistantMcpLimits
  jwks?: JwksCacheOptions
  /** Where audit lines go; defaults to the `server:assistant-mcp` logger. */
  audit?(line: AssistantAuditLine): void
  serverVersion?: string
  /** Milliseconds; tests move it for rate-limit windows. */
  now?(): number
}

const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]']

const CALL_CONTEXT = 'podiumAssistantCall'

function callContextOf(authInfo: AuthInfo | undefined): AssistantToolContext {
  const ctx = authInfo?.extra?.[CALL_CONTEXT] as AssistantToolContext | undefined
  if (!ctx) throw new Error('assistant MCP: tool called without a connection context')
  return ctx
}

/** One fresh MCP server per request, listing exactly the registry's tools. */
function buildServer(tools: readonly AssistantTool[], version: string): McpServer {
  const server = new McpServer(
    { name: 'podium', title: 'Podium', version },
    // Declared even with an empty registry, so tools/list answers [] rather than
    // "method not found"; nothing else (resources, prompts) is offered.
    { capabilities: { tools: {} } },
  )
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        ...(tool.title ? { title: tool.title } : {}),
        description: tool.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(tool.inputSchema),
        ...(tool.outputSchema ? { outputSchema: fromJsonSchema(tool.outputSchema) } : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      },
      async (args: Record<string, unknown>, extra: { http?: { authInfo?: AuthInfo } }) => {
        const ctx = callContextOf(extra.http?.authInfo)
        try {
          return await tool.run(args ?? {}, ctx)
        } catch (error) {
          // The SDK serves a thrown error's message as the tool's text; keep
          // whatever it echoes on its one line (POD-6334), naming a repo by its
          // name rather than its absolute path (POD-6348).
          if (error instanceof Error) {
            const paths = await ctx.reads.repoPaths().catch(() => [])
            error.message = oneLine(withRepoNames(error.message, paths))
          }
          throw error
        }
      },
    )
  }
  return server
}

interface CallFacts {
  id?: string | number | null
  method?: string
  tool?: string
  args?: Record<string, unknown>
  protocolVersion?: string
  clientInfo?: { name?: string; version?: string }
}

const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion'
const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo'

function shortString(value: unknown, max = 120): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined
}

function clientInfoOf(value: unknown): CallFacts['clientInfo'] {
  if (!value || typeof value !== 'object') return undefined
  const info = value as { name?: unknown; version?: unknown }
  return { name: shortString(info.name), version: shortString(info.version, 40) }
}

/** What the audit line needs from a JSON-RPC message, read without trusting it. */
function factsOf(message: unknown, request: Request): CallFacts {
  if (!message || typeof message !== 'object') return {}
  const m = message as { id?: unknown; method?: unknown; params?: unknown }
  const params = (m.params && typeof m.params === 'object' ? m.params : {}) as Record<
    string,
    unknown
  >
  const meta = (params._meta && typeof params._meta === 'object' ? params._meta : {}) as Record<
    string,
    unknown
  >
  const method = shortString(m.method)
  return {
    id: typeof m.id === 'string' || typeof m.id === 'number' ? m.id : null,
    method,
    ...(method === 'tools/call' ? { tool: shortString(params.name) } : {}),
    ...(method === 'tools/call' && params.arguments && typeof params.arguments === 'object'
      ? { args: params.arguments as Record<string, unknown> }
      : {}),
    protocolVersion:
      shortString(meta[META_PROTOCOL_VERSION], 20) ??
      (method === 'initialize' ? shortString(params.protocolVersion, 20) : undefined) ??
      shortString(request.headers.get('mcp-protocol-version'), 20),
    clientInfo: clientInfoOf(
      meta[META_CLIENT_INFO] ?? (method === 'initialize' ? params.clientInfo : undefined),
    ),
  }
}

function jsonRpcError(
  id: CallFacts['id'],
  code: number,
  message: string,
  status: number,
  data?: Record<string, unknown>,
  headers?: Record<string, string>,
): Response {
  return Response.json(
    { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } },
    { status, ...(headers ? { headers } : {}) },
  )
}

/** The outcome word for one JSON-RPC response message. */
function messageOutcome(body: unknown): string {
  const message = body as { error?: { code?: number }; result?: { isError?: boolean } } | null
  if (message?.error) return `error:${message.error.code ?? 'unknown'}`
  if (message?.result?.isError) return 'tool-error'
  return 'ok'
}

/** The outcome word for a response the MCP handler produced. */
async function handledOutcome(response: Response): Promise<string> {
  if (response.status >= 400) return `error:http-${response.status}`
  if (!(response.headers.get('content-type') ?? '').includes('application/json')) return 'ok'
  try {
    return messageOutcome(await response.clone().json())
  } catch {
    // not one JSON-RPC message: leave it as served
  }
  return 'ok'
}

/** Read at most this much of a streamed answer for its outcome word. */
const SSE_OUTCOME_MAX_BYTES = 1024 * 1024

/** The outcome word of a streamed (SSE) answer: its last JSON-RPC message's. */
function streamedOutcome(text: string): string {
  let outcome = 'ok'
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue
    try {
      outcome = messageOutcome(JSON.parse(line.slice(5)))
    } catch {
      // a data line that is not JSON is not a JSON-RPC message
    }
  }
  return outcome
}

/**
 * THE AUDIT LINE OF A STREAMED ANSWER IS WRITTEN WHEN THE STREAM ENDS (POD-6316).
 *
 * A 2025-11-25 client accepts `text/event-stream`, and the SDK then answers
 * with a stream whose tool call runs while the body is read: the Response
 * exists before the tool has run. Writing the line on the Response alone left
 * out what the tool noted (the task, a steering call's ask and result) and read
 * every tool error as `ok`. So the body is passed through unchanged and the
 * line is written once it ends, or once the client cancels it.
 */
function auditWhenStreamEnds(response: Response, write: (outcome: string) => void): Response {
  const body = response.body
  if (!body) {
    write('ok')
    return response
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let seen = ''
  let written = false
  const once = (outcome: string) => {
    if (written) return
    written = true
    write(outcome)
  }
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) {
          once(streamedOutcome(seen))
          controller.close()
          return
        }
        if (seen.length < SSE_OUTCOME_MAX_BYTES)
          seen += decoder.decode(chunk.value, { stream: true })
        controller.enqueue(chunk.value)
      } catch (error) {
        once('error:stream')
        controller.error(error)
      }
    },
    async cancel(reason) {
      once('cancelled')
      await reader.cancel(reason)
    },
  })
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

export function registerAssistantMcpRoute(app: Hono, deps: AssistantMcpRouteDeps): void {
  const limits = deps.limits ?? DEFAULT_ASSISTANT_MCP_LIMITS
  const now = deps.now ?? Date.now
  const ipLimiter = new FixedWindowLimiter(limits.perIp, now)
  const connectionLimiter = new FixedWindowLimiter(limits.perConnection, now)
  const jwks = new JwksCache(deps.jwks)
  const audit =
    deps.audit ?? ((line: AssistantAuditLine) => log.info('assistant mcp call', { ...line }))
  const handler = createMcpHandler(() => buildServer(deps.tools, deps.serverVersion ?? '1'), {
    legacy: 'stateless',
    maxRequestBodySize: limits.maxBodyBytes,
    onerror: (error) => log.warn('assistant mcp handler error', { error: describeError(error) }),
  })

  const selfIssuers = new Map<string, AssistantTrustedIssuer>()
  /** This server's own issuer: its public origin, keys from its own JWKS. */
  const selfIssuer = (origin: string): AssistantTrustedIssuer => {
    let issuer = selfIssuers.get(origin)
    if (!issuer) {
      issuer = {
        issuer: origin,
        jwksUri: `${origin}${SELF_JWKS_PATH}`,
        fetch: deps.selfFetch,
        // Self-hosted: `sub` IS the member id. Existence and enabled are checked after.
        memberForSubject: async (sub) => sub,
      }
      selfIssuers.set(origin, issuer)
    }
    return issuer
  }
  /** Trusted issuers, in the order the metadata lists them: compositions first. */
  const trustedIssuers = (origin: string): AssistantTrustedIssuer[] => [
    ...deps.issuers.issuers,
    ...(deps.issuers.trustSelfIssuer ? [selfIssuer(origin)] : []),
  ]

  const metadata = () => {
    const origin = publicOriginOf(deps.publicUrl())
    if (!origin) return new Response('Not Found', { status: 404 })
    return Response.json(
      protectedResourceMetadata(
        origin,
        trustedIssuers(origin).map((i) => i.issuer),
      ),
      // Public discovery document: any origin may read it (RFC 9728 clients run in browsers too).
      { headers: { 'access-control-allow-origin': '*', 'cache-control': 'max-age=300' } },
    )
  }
  app.get(PROTECTED_RESOURCE_METADATA_PATH, metadata)
  app.get(PROTECTED_RESOURCE_METADATA_ROOT_PATH, metadata)

  app.all(ASSISTANT_MCP_PATH, async (c) => {
    const started = now()
    const request = c.req.raw
    const line: Omit<AssistantAuditLine, 'outcome' | 'status' | 'ms'> = {}
    const finish = (outcome: string, response: Response): Response => {
      audit({ ...line, outcome, status: response.status, ms: now() - started })
      return response
    }

    // 1. On only with a public URL: it is the token audience.
    const origin = publicOriginOf(deps.publicUrl())
    if (!origin) return c.notFound()
    const ip = deps.clientIp(request)
    if (ip) line.ip = ip

    // 2. Host and Origin, before anything else reads the request.
    const host = request.headers.get('host') ?? new URL(request.url).host
    const hostCheck = validateHostHeader(host, [new URL(origin).hostname, ...LOOPBACK_HOSTNAMES])
    if (!hostCheck.ok) {
      return finish(
        'refused:host',
        jsonRpcError(null, -32000, 'Forbidden: this server does not answer for that host', 403),
      )
    }
    const browserOrigin = request.headers.get('origin')
    if (
      browserOrigin !== null &&
      browserOrigin !== origin &&
      !deps.allowedOrigins?.has(browserOrigin)
    ) {
      return finish(
        'refused:origin',
        jsonRpcError(null, -32000, 'Forbidden: requests from this origin are not allowed', 403),
      )
    }

    // 3. Per-IP budget, before any token work.
    const ipBudget = ipLimiter.take(ip ?? 'unknown')
    if (!ipBudget.ok) {
      return finish(
        'rate-limited:ip',
        jsonRpcError(
          null,
          ASSISTANT_REFUSED,
          'Too many requests. Try again shortly.',
          429,
          {
            reason: 'rate-limited',
          },
          { 'retry-after': String(ipBudget.retryAfterSeconds) },
        ),
      )
    }

    // 4. The bearer token.
    const resource = assistantMcpResource(origin)
    const resourceMetadataUrl = protectedResourceMetadataUrl(origin)
    let authInfo: AuthInfo
    try {
      authInfo = await verifyBearerToken(request.headers.get('authorization'), {
        verifier: {
          verifyAccessToken: (token) =>
            verifyAssistantToken(token, {
              issuers: trustedIssuers(origin),
              resource,
              jwks,
              now: () => Math.floor(now() / 1000),
            }),
        },
        requiredScopes: [ASSISTANT_SCOPE],
        expectedResource: new URL(resource),
        resourceMetadataUrl,
      })
    } catch (error) {
      const response = bearerAuthChallengeResponse(error, {
        requiredScopes: [ASSISTANT_SCOPE],
        resourceMetadataUrl,
      })
      const code = (error as { code?: unknown })?.code
      return finish(`unauthorized:${typeof code === 'string' ? code : 'error'}`, response)
    }
    const claims = tokenClaimsOf(authInfo)
    line.client = claims.clientName

    if (request.method !== 'POST') {
      // Stateless Streamable HTTP has no GET stream and no session to DELETE.
      return finish(
        'ok',
        new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } }),
      )
    }

    // 5. Body bound and parse.
    let message: unknown
    try {
      message = JSON.parse(await readBoundedText(request, limits.maxBodyBytes))
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        return finish(
          'refused:too-large',
          jsonRpcError(
            null,
            -32600,
            `Request body is larger than ${limits.maxBodyBytes} bytes`,
            413,
          ),
        )
      }
      return finish('refused:parse', jsonRpcError(null, -32700, 'Parse error', 400))
    }
    if (Array.isArray(message)) {
      return finish(
        'refused:batch',
        jsonRpcError(null, -32600, 'JSON-RPC batches are not supported', 400),
      )
    }
    const facts = factsOf(message, request)
    Object.assign(line, {
      ...(facts.method ? { method: facts.method } : {}),
      ...(facts.tool ? { tool: facts.tool } : {}),
      ...(facts.protocolVersion ? { protocolVersion: facts.protocolVersion } : {}),
      ...(facts.clientInfo ? { clientInfo: facts.clientInfo } : {}),
    })
    try {
      line.era = (await isLegacyRequest(request, message)) ? 'legacy' : 'modern'
    } catch {
      // classification only feeds the log
    }
    const refuse = (reason: AssistantRefusalReason, text: string): Response =>
      finish(
        `refused:${reason}`,
        // A notification has no id to answer; refuse it at the HTTP level.
        jsonRpcError(facts.id, ASSISTANT_REFUSED, text, facts.id == null ? 403 : 200, { reason }),
      )

    // 6. The member: looked up, never created.
    const memberId = await claims.issuer.memberForSubject(claims.sub)
    if (!memberId) {
      return refuse(
        'not-a-member',
        `The account ${claims.clientName} signed in with is not a member of this Podium. Connect it again with a member's account.`,
      )
    }
    line.member = memberId
    const member = asUserId(memberId)
    if (!(await deps.users.get(member))) {
      return refuse(
        'member-disabled',
        `The Podium account ${claims.clientName} acts for is disabled or was removed, so ${claims.clientName} cannot act.`,
      )
    }

    // 7. The token's own connection (a bound token), or one made on first use
    //    (an unbound token, never after a revoke); then its live principal.
    let connected: Awaited<ReturnType<AssistantMcpRouteDeps['connections']['connectForToken']>>
    try {
      connected = await deps.connections.connectForToken(
        member,
        claims.clientId,
        claims.clientName,
        claims.connectionId !== undefined ? { connectionId: claims.connectionId } : {},
      )
    } catch (error) {
      log.warn('assistant connection could not be made', { error: describeError(error) })
      return refuse(
        'unavailable',
        `Podium could not set up ${claims.clientName}'s connection: ${error instanceof Error ? error.message : 'unknown error'}.`,
      )
    }
    if (!connected.ok) return refuse(connected.reason, connected.message)
    const connection = connected.connection
    line.connection = connection.id
    const connectionBudget = connectionLimiter.take(connection.id)
    if (!connectionBudget.ok) {
      return finish(
        'rate-limited:connection',
        jsonRpcError(
          facts.id,
          ASSISTANT_REFUSED,
          `${claims.clientName} is sending too many requests. Try again in ${connectionBudget.retryAfterSeconds} seconds.`,
          429,
          { reason: 'rate-limited' },
          { 'retry-after': String(connectionBudget.retryAfterSeconds) },
        ),
      )
    }
    const resolved = await deps.connections.resolvePrincipal(connection)
    if (!resolved.ok) return refuse(resolved.reason, resolved.message)
    const principal = resolved.principal

    // Serve: the SDK builds a fresh server for this one request.
    const callContext: AssistantToolContext = {
      principal,
      connection,
      issueCommand: async (proc, input) =>
        await deps.issueCommands.dispatch(
          { capability: principal.capability, principal },
          'issues',
          proc,
          input,
        ),
      noteTask: (taskId) => {
        line.task = taskId
      },
      noteSteering: (note) => {
        if (note.ask !== undefined) line.ask = note.ask.slice(0, 200)
        if (note.result !== undefined) line.result = note.result
      },
      origin,
      reads: deps.reads,
      steering: deps.steering,
      now,
    }
    let response: Response
    try {
      response = await handler.fetch(request, {
        authInfo: { ...authInfo, extra: { ...authInfo.extra, [CALL_CONTEXT]: callContext } },
        parsedBody: message,
      })
    } catch (error) {
      log.warn('assistant mcp request failed', { error: describeError(error) })
      return finish('error:internal', jsonRpcError(facts.id, -32603, 'Internal error', 500))
    }
    await deps.connections.touchLastUsed(connection.id)
    /** The task the call named, when the tool noted none (it was refused first). */
    const fillTask = () => {
      if (line.task || !facts.args) return
      const task = facts.args.task ?? facts.args.taskId ?? facts.args.task_id ?? facts.args.issueId
      if (typeof task === 'string') line.task = task.slice(0, 64)
    }
    if (
      response.status < 400 &&
      (response.headers.get('content-type') ?? '').includes('text/event-stream')
    ) {
      return auditWhenStreamEnds(response, (outcome) => {
        fillTask()
        audit({ ...line, outcome, status: response.status, ms: now() - started })
      })
    }
    fillTask()
    return finish(await handledOutcome(response), response)
  })
}
