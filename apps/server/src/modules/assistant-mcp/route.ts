/**
 * THE PUBLIC ASSISTANT ENDPOINT, `POST <API origin>/assistant/mcp` (POD-9276).
 *
 * Streamable HTTP without sessions, served by the official MCP SDK (`createMcpHandler`,
 * `legacy: 'stateless'`), so one tool registry answers 2026-07-28 clients (`server/discover`)
 * and 2025-11-25 clients (`initialize`). It is not the internal `/mcp` (mcp-route.ts): another
 * credential, other tools, and neither takes the other's.
 *
 * ONE REQUEST, IN TWO HALVES.
 *
 *  1. BEFORE ANY WORKSPACE ({@link AssistantEndpoint.workspaceOfToken}, asked by the workspace
 *     edge): Host and Origin, the token's signature and claims (token.ts), the method, and the
 *     connection's budget. Its answer names the workspace, FROM THE TOKEN AND NOTHING ELSE: a
 *     workspace header, query or body field is not read. The edge then holds that workspace for
 *     the request as it does for every other route.
 *  2. IN THE WORKSPACE ({@link AssistantEndpoint.serve}): the connection is live, it is this
 *     account's and this client's, the account is an active member, and the home issue is open
 *     (`principalOfToken`). Read on every call and never kept, so a revoke or a disabled member
 *     holds on the next call in any process, while the token is still valid.
 *
 * NOTHING OUTLIVES A REQUEST but the issuer's public keys. Any process with the `api` role
 * serves any call.
 *
 * WHAT A REFUSAL SAYS.
 *  - 401 with the protected-resource pointer: no token, a bad one, or one whose connection
 *    ended. The assistant asks its person to connect again.
 *  - 503 "try again": the workspace, the keys or the database cannot answer now, or the
 *    workspace is suspended. Never a 401, which would make the person reconnect for nothing.
 *  - A JSON-RPC error whose message is the sentence the person needs, when the person can end
 *    it in Podium (the home issue is closed, archived or deleted).
 *
 * ONE LOG LINE PER REQUEST, served or refused ({@link AssistantAuditLine}): who, which tool,
 * which task, what came of it. It holds no argument, title or message. Only a request the
 * server's own bounds stop between the halves (body over 1 MiB, too many at once in the
 * workspace) has none.
 */

import {
  bearerAuthChallengeResponse,
  createMcpHandler,
  fromJsonSchema,
  isLegacyRequest,
  McpServer,
  OAuthError,
  OAuthErrorCode,
  validateHostHeader,
} from '@modelcontextprotocol/server'
import type { CountedLimits } from '@podium/identity'
import { createLogger } from '@podium/logger'
import { SyncSubmitRefusedError } from '@podium/protocol'
import type { Hono } from 'hono'
import type { JWTVerifyGetKey } from 'jose'
import { failureTextLogged } from '../../client-error-diagnostics'
import type { ConnectionCommandPrincipal } from '../../command-principal'
import type { DataComposition } from '../../workspace-composition'
import type { TokenNamedWorkspace } from '../../workspace-edge'
import { principalOfToken } from '../assistant-connections/platform-port'
import { withRepoNames } from '../assistant-connections/repo-names'
import { NO_SUCH_PROCEDURE } from '../issues/relay-gate'
import { readableRepos } from '../repos/readable'
import {
  type AssistantMcpLimits,
  type Budget,
  DEFAULT_ASSISTANT_MCP_LIMITS,
  takeBudget,
} from './limits'
import {
  ASSISTANT_MCP_PATH,
  ASSISTANT_SCOPE,
  type AssistantEndpointAddress,
  assistantEndpointAddress,
  type PluginAssistantEndpoint,
  PROTECTED_RESOURCE_METADATA_PATH,
  PROTECTED_RESOURCE_METADATA_ROOT_PATH,
  protectedResourceMetadata,
} from './resource'
import { oneLine } from './text'
import {
  bearerToken,
  checkAssistantToken,
  type TokenKeysOptions,
  tokenKeys,
  type VerifiedAssistantToken,
} from './token'
import {
  ASSISTANT_TOOLS,
  type AssistantReads,
  type AssistantTool,
  type AssistantToolContext,
} from './tools'

const log = createLogger('server:assistant-mcp')

/** JSON-RPC error code of a refusal by Podium's own rules (not a protocol error). */
export const ASSISTANT_REFUSED = -32003

/** One log line per request. Every field is an id, a name of ours or a number. */
export interface AssistantAuditLine {
  readonly outcome: string
  readonly status: number
  readonly ms: number
  readonly workspace?: string
  readonly connection?: string
  readonly client?: string
  readonly member?: string
  readonly method?: string
  readonly tool?: string
  /** The task the call acted on, or the one it named when it was refused first. */
  readonly task?: string
  /** The ask a `reply` named, and what came of it. */
  readonly ask?: string
  readonly result?: string
  readonly era?: 'legacy' | 'modern'
  readonly protocolVersion?: string
}

type AuditFacts = {
  -readonly [K in keyof Omit<
    AssistantAuditLine,
    'outcome' | 'status' | 'ms'
  >]: AssistantAuditLine[K]
}

export interface AssistantEndpointDeps {
  readonly config: PluginAssistantEndpoint
  /** The installation's counted limits: every process counts in the same rows. */
  readonly countedLimits: Pick<CountedLimits, 'count'>
  /** The data composition the workspace edge bound the request to. */
  workspaceOf(request: Request): DataComposition
  /** The caller's address key, as the hosted edge trusts it. */
  callerAddress(request: Request): string
  /** Browser origins the installation allows besides the API's own. */
  readonly allowedOrigins?: ReadonlySet<string>
  /** The build, as clients see it. */
  readonly version?: string
  readonly tools?: readonly AssistantTool[]
  readonly limits?: AssistantMcpLimits
  readonly keys?: TokenKeysOptions
  /** Where the log lines go; tests read them. */
  audit?(line: AssistantAuditLine): void
  /** Milliseconds since the epoch; tests move it. */
  now?(): number
}

/** A request past its first half. */
interface AdmittedCall {
  readonly token: VerifiedAssistantToken
  readonly line: AuditFacts
  finish(outcome: string, response: Response): Response
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

type JsonRpcId = string | number | null

function jsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  status: number,
  extra: { data?: Record<string, unknown>; headers?: Record<string, string> } = {},
): Response {
  const error = { code, message, ...(extra.data ? { data: extra.data } : {}) }
  return Response.json(
    { jsonrpc: '2.0', id, error },
    { status, headers: { 'cache-control': 'no-store', ...extra.headers } },
  )
}

const tryAgain = (id: JsonRpcId, message: string, reason: string, seconds: number): Response =>
  jsonRpcError(id, ASSISTANT_REFUSED, message, 503, {
    data: { reason },
    headers: { 'retry-after': String(seconds) },
  })

const NOT_NOW = 'Podium cannot answer right now. Try again in a moment.'

const tooMany = (budget: Extract<Budget, { ok: false }>): Response =>
  jsonRpcError(
    null,
    ASSISTANT_REFUSED,
    `Too many requests. Try again in ${budget.retryAfterSeconds} seconds.`,
    429,
    {
      data: { reason: 'rate-limited' },
      headers: { 'retry-after': String(budget.retryAfterSeconds) },
    },
  )

const forbidden = (message: string): Response => jsonRpcError(null, -32000, message, 403)

/** The outcome word of one JSON-RPC answer. */
function answerOutcome(body: unknown): string {
  const answer = body as { error?: { code?: number }; result?: { isError?: boolean } } | null
  if (answer?.error) return `error:${answer.error.code ?? 'unknown'}`
  return answer?.result?.isError ? 'tool-error' : 'ok'
}

/** Read at most this much of an answer for its outcome word. */
const OUTCOME_MAX_CHARS = 1024 * 1024

/** The outcome word of a whole answer: its last JSON-RPC message's. */
function outcomeOf(contentType: string, text: string): string {
  let outcome = 'ok'
  const messages = contentType.includes('text/event-stream')
    ? text.split('\n').flatMap((line) => (line.startsWith('data:') ? [line.slice(5)] : []))
    : [text]
  for (const message of messages) {
    try {
      outcome = answerOutcome(JSON.parse(message))
    } catch {
      // not a JSON-RPC message
    }
  }
  return outcome
}

/**
 * THE LINE IS WRITTEN WHEN THE BODY ENDED. A 2025-11-25 client takes an event stream, and the
 * SDK then runs the tool while the body is read: the Response exists before the tool has run.
 */
function whenBodyEnds(response: Response, written: (outcome: string) => void): Response {
  const contentType = response.headers.get('content-type') ?? ''
  let done = false
  const once = (outcome: string) => {
    if (done) return
    done = true
    written(outcome)
  }
  if (!response.body) {
    once('ok')
    return response
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let seen = ''
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) {
          once(outcomeOf(contentType, seen))
          controller.close()
          return
        }
        if (seen.length < OUTCOME_MAX_CHARS) seen += decoder.decode(chunk.value, { stream: true })
        controller.enqueue(chunk.value)
      } catch (error) {
        once('error:stream')
        controller.error(error)
      }
    },
    async cancel(reason) {
      // A client may stop reading as soon as it has its answer.
      once(seen.includes('"jsonrpc"') ? outcomeOf(contentType, seen) : 'cancelled')
      await reader.cancel(reason)
    },
  })
  return new Response(body, response)
}

// ---------------------------------------------------------------------------
// What a message says of itself, for the log
// ---------------------------------------------------------------------------

const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion'

/** An id or a name as the log takes it. Anything else may be somebody's words. */
const plainName = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[\w#:./-]{1,80}$/.test(value) ? value : undefined

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}

interface MessageFacts {
  readonly id: JsonRpcId
  readonly method: string | undefined
  readonly tool: string | undefined
  readonly args: Record<string, unknown>
  readonly protocolVersion: string | undefined
}

function factsOf(message: Record<string, unknown>, request: Request): MessageFacts {
  const params = record(message.params)
  const method = plainName(message.method)
  const { id } = message
  return {
    id: typeof id === 'string' || typeof id === 'number' ? id : null,
    method,
    tool: method === 'tools/call' ? plainName(params.name) : undefined,
    args: record(params.arguments),
    protocolVersion: plainName(
      record(params._meta)[META_PROTOCOL_VERSION] ??
        (method === 'initialize' ? params.protocolVersion : undefined) ??
        request.headers.get('mcp-protocol-version') ??
        undefined,
    ),
  }
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

/** The reads the issue commands do not carry (tools.ts), on this call's workspace. */
function readsOf(
  workspace: Pick<DataComposition, 'store' | 'services'>,
  principal: ConnectionCommandPrincipal,
): AssistantReads {
  const { store, services } = workspace
  return {
    repos: async () => await readableRepos(store, principal),
    openInteractions: async (sessionIds) => {
      // One statement says which sessions have an ask at all; most have none.
      const counts = await store.interactions.openCountsOf(sessionIds)
      const open = [...counts].flatMap(([sessionId, count]) => (count > 0 ? [sessionId] : []))
      return (await Promise.all(open.map((id) => services.interactions.listOpen(id)))).flat()
    },
    createdBy: async (issueId) =>
      (await services.issues.reports.getMeta(issueId))?.createdByActor ?? null,
    interaction: async (id) => await services.interactions.get(id),
  }
}

/** A thrown error as the assistant reads it (see `AssistantTool.run`). */
async function errorText(
  error: unknown,
  tool: string,
  store: DataComposition['store'],
): Promise<string> {
  const words =
    error instanceof SyncSubmitRefusedError
      ? error.message
      : failureTextLogged(error, log, `assistant tool ${tool} failed`, false)
  return oneLine(withRepoNames(words, await store.repos.listRepoPaths().catch(() => [])))
}

/** The MCP server of one request, listing exactly the registry's tools. */
function mcpServer(
  tools: readonly AssistantTool[],
  version: string,
  context: AssistantToolContext,
  store: DataComposition['store'],
): McpServer {
  const server = new McpServer(
    { name: 'podium', title: 'Podium', version },
    // Declared with an empty registry too, so `tools/list` answers []. The list never changes
    // while a client is connected, and nothing else is offered.
    { capabilities: { tools: { listChanged: false } } },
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
      async (args: Record<string, unknown>) => {
        try {
          return await tool.run(args ?? {}, context)
        } catch (error) {
          const text = await errorText(error, tool.name, store)
          return { isError: true, content: [{ type: 'text', text }] }
        }
      },
    )
  }
  return server
}

// ---------------------------------------------------------------------------
// The endpoint
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]']

export class AssistantEndpoint {
  readonly address: AssistantEndpointAddress
  private readonly keys: JWTVerifyGetKey
  private readonly tools: readonly AssistantTool[]
  private readonly limits: AssistantMcpLimits
  private readonly now: () => number
  /** The first half's result, for the second; it ends with the request. */
  private readonly admitted = new WeakMap<Request, AdmittedCall>()

  /** Throws for a malformed configuration: the process does not start with one. */
  constructor(private readonly deps: AssistantEndpointDeps) {
    this.address = assistantEndpointAddress(deps.config)
    this.keys = tokenKeys(this.address.issuer, () => deps.config.keys(), deps.keys)
    this.tools = deps.tools ?? ASSISTANT_TOOLS
    this.limits = deps.limits ?? DEFAULT_ASSISTANT_MCP_LIMITS
    this.now = () => deps.now?.() ?? Date.now()
  }

  /** The endpoint's route and its public metadata (RFC 9728). */
  register(app: Hono): void {
    const metadata = () =>
      Response.json(protectedResourceMetadata(this.address), {
        // A public document: a client that runs in a browser reads it too.
        headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' },
      })
    app.get(PROTECTED_RESOURCE_METADATA_PATH, metadata)
    // For clients that do not put the resource's path behind the well-known segment.
    app.get(PROTECTED_RESOURCE_METADATA_ROOT_PATH, metadata)
    app.all(ASSISTANT_MCP_PATH, async (c) => await this.serve(c.req.raw))
  }

  /** 401 or 403 with the pointer to where the assistant signs in. */
  private challenge(error: OAuthError): Response {
    const response = bearerAuthChallengeResponse(error, {
      requiredScopes: [ASSISTANT_SCOPE],
      resourceMetadataUrl: this.address.metadataUrl,
    })
    response.headers.set('cache-control', 'no-store')
    return response
  }

  private connectionEnded(): Response {
    return this.challenge(
      new OAuthError(
        OAuthErrorCode.InvalidToken,
        'The connection to Podium was revoked. Connect it again.',
      ),
    )
  }

  /**
   * THE FIRST HALF: the workspace the request's token names, or the answer that refuses it. The
   * workspace edge asks this for the endpoint's entry point and binds what it answers.
   */
  async workspaceOfToken(request: Request): Promise<TokenNamedWorkspace | Response> {
    const startedAt = this.now()
    const line: AuditFacts = {}
    const finish = (outcome: string, response: Response): Response => {
      this.audit({ ...line, outcome, status: response.status, ms: this.now() - startedAt })
      return response
    }
    try {
      return await this.admit(request, line, finish)
    } catch (error) {
      // The keys or the counters cannot be read: nothing is known of the token.
      log.warn('an assistant’s token could not be checked', { err: error })
      return finish('unavailable', tryAgain(null, NOT_NOW, 'unavailable', 5))
    }
  }

  private async admit(
    request: Request,
    line: AuditFacts,
    finish: AdmittedCall['finish'],
  ): Promise<TokenNamedWorkspace | Response> {
    const { address, limits } = this
    const host = request.headers.get('host') ?? new URL(request.url).host
    if (!validateHostHeader(host, [new URL(address.origin).hostname, ...LOOPBACK_HOSTNAMES]).ok)
      return finish('refused:host', forbidden('This server does not answer for that host.'))
    // Assistants call from their servers. A web page of another origin has no business here.
    const origin = request.headers.get('origin')
    if (origin !== null && origin !== address.origin && !this.deps.allowedOrigins?.has(origin))
      return finish('refused:origin', forbidden('Requests from this origin are not allowed.'))

    const bearer = bearerToken(request.headers.get('authorization'))
    if (bearer === undefined) {
      // How every client finds the sign-in server: not a failed attempt.
      const error = new OAuthError(OAuthErrorCode.InvalidToken, 'Missing access token')
      return finish('unauthorized:no-token', this.challenge(error))
    }
    const checked = await checkAssistantToken(bearer, address, this.keys, this.now())
    if (!checked.ok) {
      if (!checked.signed) {
        const budget = await takeBudget(
          this.deps.countedLimits,
          'assistant.token',
          [this.deps.callerAddress(request)],
          limits.madeUpTokens,
          this.now(),
        )
        if (!budget.ok) return finish('rate-limited:address', tooMany(budget))
      }
      return finish(`unauthorized:${checked.error.code}`, this.challenge(checked.error))
    }
    const { token } = checked
    line.workspace = token.workspaceId
    line.connection = token.connectionId
    line.client = token.clientId
    if (request.method !== 'POST') {
      // Without sessions there is no stream to GET and nothing to DELETE.
      const headers = { allow: 'POST', 'cache-control': 'no-store' }
      return finish('refused:method', new Response(null, { status: 405, headers }))
    }
    const budget = await takeBudget(
      this.deps.countedLimits,
      'assistant.connection',
      [token.workspaceId, token.connectionId],
      limits.perConnection,
      this.now(),
    )
    if (!budget.ok) return finish('rate-limited:connection', tooMany(budget))
    this.admitted.set(request, { token, line, finish })
    return {
      workspaceId: token.workspaceId,
      refused: (code) => {
        // The workspace is gone, and every connection with it.
        if (code === 'workspace_not_served' || code === 'workspace_deleted')
          return finish(`refused:${code}`, this.connectionEnded())
        if (code === 'workspace_suspended')
          return finish(
            `refused:${code}`,
            tryAgain(null, 'This Podium workspace is suspended. Try again later.', code, 300),
          )
        return finish(`refused:${code}`, tryAgain(null, NOT_NOW, code, 5))
      },
    }
  }

  /** THE SECOND HALF, in the workspace the edge bound the request to. */
  private async serve(request: Request): Promise<Response> {
    const call = this.admitted.get(request)
    // Only a preflight reaches this unbound; no web page is a client of the endpoint.
    if (!call) return new Response(null, { status: 405, headers: { allow: 'POST' } })
    let facts: MessageFacts | undefined
    try {
      const body = await request.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(body)
      } catch {
        return call.finish('refused:parse', jsonRpcError(null, -32700, 'Parse error', 400))
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const text = 'Send one JSON-RPC message; batches are not supported.'
        return call.finish('refused:message', jsonRpcError(null, -32600, text, 400))
      }
      const message = parsed as Record<string, unknown>
      facts = factsOf(message, request)
      return await this.answer(request, message, facts, call)
    } catch (error) {
      log.warn('an assistant’s request failed', { err: error })
      return call.finish('unavailable', tryAgain(facts?.id ?? null, NOT_NOW, 'unavailable', 5))
    }
  }

  private async answer(
    request: Request,
    message: Record<string, unknown>,
    facts: MessageFacts,
    call: AdmittedCall,
  ): Promise<Response> {
    const { line, token, finish } = call
    const { method, protocolVersion } = facts
    // A name nobody registered is somebody's text.
    const tool = this.tools.find((each) => each.name === facts.tool)?.name
    const era = await isLegacyRequest(request, message).then(
      (legacy) => (legacy ? ('legacy' as const) : ('modern' as const)),
      () => undefined,
    )
    Object.assign(line, {
      ...(method ? { method } : {}),
      ...(tool ? { tool } : {}),
      ...(protocolVersion ? { protocolVersion } : {}),
      ...(era ? { era } : {}),
    })

    const workspace = this.deps.workspaceOf(request)
    const resolved = await principalOfToken(workspace, token)
    if (!resolved.ok) {
      const { reason, message: sentence } = resolved
      if (reason === 'revoked' || reason === 'member-disabled')
        return finish(`refused:${reason}`, this.connectionEnded())
      // A notification has no id to answer: refuse it at the HTTP level.
      const status = facts.id === null ? 403 : 200
      const answer = jsonRpcError(facts.id, ASSISTANT_REFUSED, sentence, status, {
        data: { reason },
      })
      return finish(`refused:${reason}`, answer)
    }
    const { principal, connection } = resolved
    line.member = principal.onBehalfOf
    await workspace.services.assistantConnections.noteUse(connection).catch((error: unknown) => {
      log.warn('the use of an assistant connection was not noted', { err: error })
    })

    const context: AssistantToolContext = {
      principal,
      connection,
      issueCommand: async (proc, input) => {
        const caller = { capability: principal.capability, principal }
        const { issueCommands } = workspace.services
        const result = await issueCommands.dispatch(caller, 'issues', proc, input, 'mcp')
        if (result === NO_SUCH_PROCEDURE) throw new Error(`no issue command named ${proc}`)
        return result
      },
      noteTask: (taskId) => {
        line.task = taskId
      },
      noteSteering: ({ ask, result }) => {
        const named = plainName(ask)
        if (named) line.ask = named
        if (result) line.result = result
      },
      // Only a tool links into Podium; the platform is asked for the workspace's page once.
      origin: tool ? await this.deps.config.workspaceAppUrl(token.workspaceId) : '',
      reads: readsOf(workspace, principal),
      services: workspace.services,
      now: this.now,
    }
    const handler = createMcpHandler(
      () => mcpServer(this.tools, this.deps.version ?? 'dev', context, workspace.store),
      {
        legacy: 'stateless',
        // Nothing the endpoint offers changes, so no client may hold a stream open to hear of
        // it: such a stream would outlive the checks above.
        maxSubscriptions: 0,
        onerror: (error) => log.debug('an assistant’s message was refused', { err: error }),
      },
    )
    const response = await handler.fetch(request, { parsedBody: message })
    response.headers.set('cache-control', 'no-store')
    return whenBodyEnds(response, (outcome) => {
      const named = plainName(facts.args.task)
      if (line.task === undefined && named) line.task = named
      finish(response.status >= 400 ? `error:http-${response.status}` : outcome, response)
    })
  }

  private audit(line: AssistantAuditLine): void {
    if (this.deps.audit) this.deps.audit(line)
    else log.info('assistant call', { ...line })
  }
}
