import { asSessionId, type SessionId } from '@podium/model'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { type McpCaller, type McpRouteProvider, registerMcpRoute } from './mcp-route'

/** A session tool token the fixture's resolver knows (POD-7776). */
const SESSION_TOKEN = 'session-token-s1'
const S1 = asSessionId('s1')
const resolveSession = async (token: string): Promise<SessionId | undefined> =>
  token === SESSION_TOKEN ? S1 : undefined

const provider: McpRouteProvider = {
  mcpToolSpecs: () => [
    {
      name: 'list_sessions',
      description: 'List sessions',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
  callMcpTool: async (name, args) => {
    if (name === 'boom') throw new Error('kaboom')
    return `ran ${name} with ${JSON.stringify(args)}`
  },
}

function app(): Hono {
  const a = new Hono()
  registerMcpRoute(a, provider, { resolveSession })
  return a
}

interface RpcResponse {
  result?: {
    protocolVersion?: string
    capabilities?: { tools?: unknown }
    tools?: Array<{ name: string; inputSchema?: unknown }>
    content?: Array<{ text: string }>
    isError?: boolean
  }
  error?: { code: number; message: string }
}

function rpc(method: string, params?: unknown, token = SESSION_TOKEN) {
  return app().request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-podium-mcp-session': token,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
}

const json = async (res: Response): Promise<RpcResponse> => (await res.json()) as RpcResponse

describe('registerMcpRoute', () => {
  it.each(['', 'wrong'])('rejects an empty or unknown session token (%j)', async (token) => {
    const res = await rpc('tools/list', undefined, token)
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: 'unauthorized' },
    })
  })

  it('handles initialize', async () => {
    const body = await json(await rpc('initialize'))
    expect(body.result?.protocolVersion).toBeDefined()
    expect(body.result?.capabilities?.tools).toBeDefined()
  })

  it('lists tools', async () => {
    const body = await json(await rpc('tools/list'))
    expect(body.result?.tools?.[0]?.name).toBe('list_sessions')
    expect(body.result?.tools?.[0]?.inputSchema).toEqual({ type: 'object', properties: {} })
  })

  it('calls a tool and returns its text content', async () => {
    const body = await json(await rpc('tools/call', { name: 'list_sessions', arguments: { a: 1 } }))
    expect(body.result?.content?.[0]?.text).toBe('ran list_sessions with {"a":1}')
    expect(body.result?.isError).toBeUndefined()
  })

  it('reports a tool error as isError content, not a transport failure', async () => {
    const res = await rpc('tools/call', { name: 'boom' })
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.result?.isError).toBe(true)
    expect(body.result?.content?.[0]?.text).toContain('kaboom')
  })

  it('acknowledges notifications with 202 and no body', async () => {
    const res = await rpc('notifications/initialized')
    expect(res.status).toBe(202)
  })
})

// Streamable-HTTP transport handshake (POD-1021): modern MCP clients (codex
// 0.144.5's rmcp) open the connection with `GET /mcp` looking for a
// server-initiated SSE stream. Podium is POST-only JSON-RPC, so the spec's
// answer is 405 — without it the GET 404s and rmcp mis-reads that as an OAuth
// challenge, dying with `Auth(AuthorizationRequired)` and killing the turn.
describe('registerMcpRoute streamable-HTTP handshake', () => {
  it('answers GET /mcp with 405 + Allow: POST so a client falls back to POST', async () => {
    const res = await app().request('/mcp', {
      method: 'GET',
    })
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toContain('POST')
  })

  it('answers DELETE /mcp with 405 (no client-driven session termination)', async () => {
    const res = await app().request('/mcp', {
      method: 'DELETE',
    })
    expect(res.status).toBe(405)
  })
})

// Only a stored session tool token identifies a caller; an unknown token runs no tool.
describe('registerMcpRoute caller identity', () => {
  function callerApp() {
    const seen: McpCaller[] = []
    const a = new Hono()
    registerMcpRoute(
      a,
      {
        mcpToolSpecs: (caller) => {
          seen.push(caller)
          return []
        },
        callMcpTool: async (name, _args, caller) => {
          seen.push(caller)
          return `ran ${name} as ${caller.sessionId}`
        },
      },
      {
        resolveSession,
      },
    )
    const request = (method: string, headers: Record<string, string>) =>
      a.request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: { name: 't', arguments: {} },
        }),
      })
    const call = (headers: Record<string, string>) => request('tools/call', headers)
    return { seen, call, request }
  }

  it.each<Record<string, string>>([
    { 'x-podium-mcp-session': SESSION_TOKEN },
    { 'x-podium-mcp-token': SESSION_TOKEN },
    { authorization: `Bearer ${SESSION_TOKEN}` },
  ])('resolves the session tool token in %j for both provider methods', async (headers) => {
    const { seen, call, request } = callerApp()
    const response = await call(headers)
    expect(response.status).toBe(200)
    const body = await json(response)
    expect(body.result?.content?.[0]?.text).toBe('ran t as s1')
    expect((await request('tools/list', headers)).status).toBe(200)
    expect(seen).toEqual([{ sessionId: S1 }, { sessionId: S1 }])
  })

  it('refuses with 401 a call that names no known caller, and runs nothing', async () => {
    const { seen, call, request } = callerApp()
    const callers: Record<string, string>[] = [
      {},
      { 'x-podium-mcp-session': 'forged' },
      { 'x-podium-mcp-token': 'forged' },
      { authorization: 'Bearer forged' },
      { authorization: SESSION_TOKEN },
      { authorization: `Basic ${SESSION_TOKEN}` },
      { 'x-podium-mcp-thread': 'forged' },
      // A forged session token is not rescued by a valid thread token.
      { 'x-podium-mcp-session': 'forged', 'x-podium-mcp-thread': 'tok-1' },
    ]
    for (const headers of callers) {
      const response = await call(headers)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'unauthorized' },
      })
      expect((await request('tools/list', headers)).status).toBe(401)
      expect((await request('initialize', headers)).status).toBe(401)
    }
    expect(seen).toEqual([])
  })

  it('requires a session resolver even when a token is supplied', async () => {
    const a = new Hono()
    registerMcpRoute(a, provider)
    const res = await a.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-podium-mcp-session': SESSION_TOKEN,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(res.status).toBe(401)
  })

  it('admits a session token without requiring any other credential to match', async () => {
    const { seen, call } = callerApp()
    const res = await call({
      'x-podium-mcp-session': SESSION_TOKEN,
      'x-podium-mcp-token': 'unrelated',
      authorization: 'Bearer unrelated',
    })
    expect(res.status).toBe(200)
    expect(seen).toEqual([{ sessionId: S1 }])
  })
})
