import { createLogger } from '@podium/logger'
import type { SessionId, ThreadId } from '@podium/model'
import type { Context, Hono } from 'hono'
import { CLIENT_ERROR_DIAGNOSTICS, failureForClient } from './client-error-diagnostics'

const log = createLogger('server:mcp')

/** The header a session's tool mount sends its session tool token on (POD-7776). */
export const MCP_SESSION_HEADER = 'x-podium-mcp-session'

/**
 * The superagent's per-turn thread token header (issue #67).
 * LEGACY: part 3 of POD-7770's cut removes it, when the superagent's session is mounted with
 * the session tool token like any other session.
 */
export const MCP_THREAD_HEADER = 'x-podium-mcp-thread'

/**
 * WHO CALLS (POD-7776): every call the route lets through names its caller. A session's agent
 * is named by its session tool token; the superagent's per-turn mount still names its thread
 * (LEGACY: part 3 of POD-7770's cut removes the thread arm). There is no anonymous caller.
 */
export type McpCaller =
  | { readonly sessionId: SessionId; readonly threadId?: undefined }
  | { readonly threadId: ThreadId; readonly sessionId?: undefined }

/**
 * A provider of MCP tools shaped per superagent thread — implemented by SuperagentService and
 * the issue tools it bridges (issue #67). The route itself takes a {@link McpRouteProvider};
 * part 3 of POD-7770's cut maps a calling session to a thread inside the superagent module.
 */
export interface McpToolProvider {
  /** `threadId` (when the transport resolved one) lets the provider shape specs
   *  per thread — e.g. advertise the `confirmed` gate param on start-capable
   *  tools for concierge callers, so harness clients that validate args against
   *  the advertised schema can actually pass the flag. */
  mcpToolSpecs(
    threadId?: ThreadId,
  ):
    | Promise<Array<{ name: string; description: string; inputSchema: unknown }>>
    | Array<{ name: string; description: string; inputSchema: unknown }>
  /** `threadId` (when the transport resolved one) scopes the call to the
   *  superagent thread it runs for — gate + session provenance (issue #67). */
  callMcpTool(name: string, args: Record<string, unknown>, threadId?: ThreadId): Promise<string>
}

/**
 * What the `/mcp` route serves (POD-7776): every call names its caller. Mapping a calling
 * session to a superagent thread is the provider's own business (part 3 of POD-7770's cut).
 */
export interface McpRouteProvider {
  /** The caller lets the provider shape specs per caller (the concierge gate's `confirmed`). */
  mcpToolSpecs(
    caller: McpCaller,
  ):
    | Promise<Array<{ name: string; description: string; inputSchema: unknown }>>
    | Array<{ name: string; description: string; inputSchema: unknown }>
  /** The caller scopes the call — gate + session provenance (issue #67). */
  callMcpTool(name: string, args: Record<string, unknown>, caller: McpCaller): Promise<string>
}

const PROTOCOL_VERSION = '2024-11-05'

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: { name?: string; arguments?: Record<string, unknown> }
}

/**
 * Minimal MCP server over HTTP (JSON-RPC POST) exposing Podium's orchestrator
 * tools to a harness agent. Stateless and tools-only: `initialize`, `tools/list`,
 * `tools/call`, with `notifications/*` acknowledged. Gated by a bearer token (the
 * loopback HTTP surface is same-trust, but the token stops stray local processes).
 *
 * Caller identity (POD-7776): the server-wide token is the first gate; the caller is then named
 * by an opaque token in a header of its own, never by a raw id or the URL (the URL leaks into
 * process lists and logs). A session's tool mount sends its session tool token in
 * {@link MCP_SESSION_HEADER}; `resolveSession` maps it to the session from the database, so a
 * server restart or a second server process recognises the same session. The superagent's
 * per-turn mount still sends its per-thread token in {@link MCP_THREAD_HEADER} (issue #67;
 * LEGACY: part 3 of POD-7770's cut removes it). A call that names no known caller is refused
 * with 401: no tool runs "blind".
 */
export function registerMcpRoute(
  app: Hono,
  provider: McpRouteProvider,
  token: string,
  opts?: {
    /** The session a session tool token names (`SessionToolTokens.sessionOf`). */
    resolveSession?: (sessionToken: string) => Promise<SessionId | undefined>
    /** LEGACY: part 3 of POD-7770's cut. The superagent thread a per-thread token names. */
    resolveThread?: (threadToken: string) => ThreadId | undefined
    /** Whether a failed tool call's text carries its cause chain
     *  ({@link CLIENT_ERROR_DIAGNOSTICS}, the default). A fault answers with a
     *  generic sentence and a log reference either way (POD-7617); on, the
     *  chain follows it, and the server log keeps it always (POD-7615). */
    diagnostics?: boolean
  },
): void {
  const diagnostics = opts?.diagnostics ?? CLIENT_ERROR_DIAGNOSTICS
  const tokenOf = (header: string | undefined): string | undefined =>
    header?.replace(/^Bearer\s+/i, '')

  // Streamable-HTTP transport handshake: a modern MCP client (codex 0.144.5's
  // rmcp) OPENS the connection with `GET /mcp` to look for a server-initiated
  // SSE stream, and may `DELETE /mcp` to end a session. Podium is POST-only
  // JSON-RPC (no server push, no client-driven session teardown), so the spec's
  // answer for both is 405 Method Not Allowed — which tells the client to fall
  // back to plain POST. Without this the GET falls through to a 404, and rmcp
  // mis-reads that as an OAuth challenge, probes `/.well-known/oauth-*`, finds
  // nothing, and the transport worker quits with `Auth(AuthorizationRequired)`,
  // killing the whole harness turn (POD-1021).
  app.on(['GET', 'DELETE'], '/mcp', (c) => c.body(null, 405, { allow: 'POST' }))

  const unauthorized = (c: Context) =>
    c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }, 401)

  /** The caller the request's headers name, or `undefined` for none the server knows. */
  const callerOf = async (
    header: (name: string) => string | undefined,
  ): Promise<McpCaller | undefined> => {
    const sessionToken = header(MCP_SESSION_HEADER)
    if (sessionToken) {
      const sessionId = await opts?.resolveSession?.(sessionToken)
      return sessionId ? { sessionId } : undefined
    }
    // LEGACY: part 3 of POD-7770's cut removes the superagent's per-thread token.
    const threadToken = header(MCP_THREAD_HEADER)
    if (threadToken) {
      const threadId = opts?.resolveThread?.(threadToken)
      return threadId ? { threadId } : undefined
    }
    return undefined
  }

  app.post('/mcp', async (c) => {
    const supplied = c.req.header('x-podium-mcp-token') ?? tokenOf(c.req.header('authorization'))
    if (!token || supplied !== token) return unauthorized(c)
    const caller = await callerOf((name) => c.req.header(name))
    if (!caller) return unauthorized(c)

    let body: JsonRpcRequest
    try {
      body = (await c.req.json()) as JsonRpcRequest
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } },
        400,
      )
    }

    const id = body.id ?? null
    const method = body.method ?? ''

    if (method === 'initialize') {
      return c.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'podium', version: '1.0.0' },
        },
      })
    }
    if (method.startsWith('notifications/')) {
      // Notifications carry no id and expect no response body.
      return c.body(null, 202)
    }
    if (method === 'tools/list') {
      // The same caller as tools/call: the advertised schemas must match what
      // the call path enforces (the concierge confirmed-gate adds a `confirmed`
      // param — if it's absent from the listed schema, schema-strict harness
      // clients strip it and the gate can never be satisfied).
      return c.json({
        jsonrpc: '2.0',
        id,
        result: { tools: await provider.mcpToolSpecs(caller) },
      })
    }
    if (method === 'tools/call') {
      const name = body.params?.name
      if (!name) {
        return c.json({ jsonrpc: '2.0', id, error: { code: -32602, message: 'missing tool name' } })
      }
      try {
        const text = await provider.callMcpTool(name, body.params?.arguments ?? {}, caller)
        return c.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } })
      } catch (err) {
        // A refusal keeps its words; a fault answers with a generic sentence
        // and the reference this line logs it under (POD-7617).
        const { text, reference } = failureForClient(err, diagnostics)
        log.warn('mcp tool call failed', {
          tool: name,
          ...(reference === undefined ? {} : { reference }),
          err,
        })
        return c.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `error: ${text}` }],
            isError: true,
          },
        })
      }
    }
    return c.json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `method not found: ${method}` },
    })
  })
}
