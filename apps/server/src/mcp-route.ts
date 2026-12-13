import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { Context, Hono } from 'hono'
import { CLIENT_ERROR_DIAGNOSTICS, failureForClient } from './client-error-diagnostics'

const log = createLogger('server:mcp')

/** The header a session's tool mount sends its session tool token on (POD-7776). */
export const MCP_SESSION_HEADER = 'x-podium-mcp-session'

/** Every tool call names its authenticated session. */
export type McpCaller = { readonly sessionId: SessionId }

/** Tools generated from a shared command registry. */
export interface McpToolProvider {
  mcpToolSpecs():
    | Promise<Array<{ name: string; description: string; inputSchema: unknown }>>
    | Array<{ name: string; description: string; inputSchema: unknown }>
  callMcpTool(name: string, args: Record<string, unknown>): Promise<string>
}

export interface McpRouteProvider {
  /** The provider shapes specs for the authenticated caller. */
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

export function registerMcpRoute(
  app: Hono,
  provider: McpRouteProvider,
  opts?: {
    /**
     * The session a session tool token names (`SessionToolTokens.sessionOf`), in the workspace
     * the edge bound `request` to: a token of another workspace is a token no session has.
     */
    resolveSession?: (sessionToken: string, request: Request) => Promise<SessionId | undefined>
    /** Whether a failed tool call's text carries its cause chain
     *  ({@link CLIENT_ERROR_DIAGNOSTICS}, the default). A fault answers with a
     *  generic sentence and a log reference either way (POD-7617); on, the
     *  chain follows it, and the server log keeps it always (POD-7615). */
    diagnostics?: boolean
  },
): void {
  const diagnostics = opts?.diagnostics ?? CLIENT_ERROR_DIAGNOSTICS
  const tokenOf = (header: string | undefined): string | undefined =>
    header?.match(/^Bearer\s+(.+)$/i)?.[1]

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
  const callerOf = async (request: Request): Promise<McpCaller | undefined> => {
    const header = (name: string) => request.headers.get(name) ?? undefined
    // Mounts send the session token directly, or as the auth bearer Codex transports.
    // Every spelling resolves through the stored session token hash.
    const sessionToken =
      header(MCP_SESSION_HEADER) ?? header('x-podium-mcp-token') ?? tokenOf(header('authorization'))
    if (sessionToken) {
      const sessionId = await opts?.resolveSession?.(sessionToken, request)
      return sessionId ? { sessionId } : undefined
    }
    return undefined
  }

  app.post('/mcp', async (c) => {
    const caller = await callerOf(c.req.raw)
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
      // the call path enforces.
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
