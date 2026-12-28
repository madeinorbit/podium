/**
 * TEST SUPPORT FOR THE ASSISTANT ENDPOINT (POD-9276), shared with the tool tasks:
 *
 *  - {@link createTestIssuer}: a stand-in for the hosted sign-in server: signing keys, the
 *    published set as the plugin hands it over, and access tokens that follow the contract, with
 *    any claim or header changed for the negative cases;
 *  - {@link assistantHarness}: the real endpoint behind the real workspace edge, over a composed
 *    server (`makeOracle`: its services, its store, its fixture daemon), with one member and one
 *    connected assistant;
 *  - {@link mcpClient}: the official SDK client, for either protocol era.
 *
 * Call `disposeOracles()` in `afterEach`.
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { firstAdminMemberId, type UserId, type WorkspaceId } from '@podium/model'
import { Hono } from 'hono'
import { exportJWK, generateKeyPair, type JWK, type JWTPayload, SignJWT } from 'jose'
import { limitRequestBody } from '../../edge-limits'
import { memberFacts } from '../../store/fixtures/test-support'
import type { DataComposition } from '../../workspace-composition'
import { createWorkspaceEdge } from '../../workspace-edge'
import { HostRefusal, type HostRefusalCode } from '../../workspace-host'
import { makeOracle } from '../sessions/oracle-support'
import type { AssistantMcpLimits } from './limits'
import { ASSISTANT_SCOPE, type PluginAssistantEndpoint } from './resource'
import { type AssistantAuditLine, AssistantEndpoint } from './route'
import type { AssistantTool } from './tools'

export const TEST_API_ORIGIN = 'https://api.podium.test'
export const TEST_RESOURCE = `${TEST_API_ORIGIN}/assistant/mcp`
export const TEST_ISSUER = `${TEST_API_ORIGIN}/platform/auth`
/** Where the web app shows the harness's workspace: `ctx.origin`. */
export const TEST_WORKSPACE_PAGE = 'https://app.podium.test/w/acme'
export const TEST_CLIENT = {
  clientId: 'https://chatgpt.example/client.json',
  clientName: 'ChatGPT',
}

interface SigningKey {
  readonly kid: string
  readonly privateKey: CryptoKey
  readonly publicJwk: JWK
}

async function signingKey(kid: string): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true })
  return {
    kid,
    privateKey,
    publicJwk: { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' },
  }
}

export interface MintOptions {
  /** Claims to set; `undefined` takes a default claim away. */
  readonly claims?: Record<string, unknown>
  /** The JOSE `typ`; `at+jwt`. */
  readonly typ?: string
  /** Sign with this key instead of the current one. */
  readonly key?: SigningKey
}

export interface TokenSubject {
  readonly accountId: string
  readonly workspaceId: string
  readonly connectionId: string
  readonly clientId?: string
}

export async function createTestIssuer(now: () => number = Date.now) {
  const published: SigningKey[] = [await signingKey('key-1')]
  let reads = 0
  let broken = false
  return {
    /** The plugin's `keys()`. */
    keys: async () => {
      reads += 1
      if (broken) throw new Error('the platform database is away')
      return { keys: published.map((key) => key.publicJwk) }
    },
    keyReads: () => reads,
    /** From now on the keys cannot be read. */
    breakKeys: () => {
      broken = true
    },
    /** A new key signs from now on; the old one stays published. */
    rotate: async () => {
      published.unshift(await signingKey(`key-${published.length + 1}`))
    },
    /** A key nobody published, under a published name by default. */
    strayKey: async (kid = 'key-1') => await signingKey(kid),
    mint: async (subject: TokenSubject, options: MintOptions = {}): Promise<string> => {
      const key = options.key ?? (published[0] as SigningKey)
      const iat = Math.floor(now() / 1000)
      const claims: JWTPayload = {
        iss: TEST_ISSUER,
        aud: TEST_RESOURCE,
        sub: subject.accountId,
        podium_ws: subject.workspaceId,
        podium_connection: subject.connectionId,
        client_id: subject.clientId ?? TEST_CLIENT.clientId,
        scope: `openid ${ASSISTANT_SCOPE} offline_access`,
        iat,
        exp: iat + 3600,
        jti: crypto.randomUUID(),
        ...options.claims,
      }
      for (const [name, value] of Object.entries(claims))
        if (value === undefined) delete claims[name]
      return await new SignJWT(claims)
        .setProtectedHeader({ alg: 'ES256', kid: key.kid, typ: options.typ ?? 'at+jwt' })
        .sign(key.privateKey)
    },
  }
}

export interface AssistantHarnessOptions {
  readonly tools?: readonly AssistantTool[]
  readonly limits?: AssistantMcpLimits
  readonly allowedOrigins?: ReadonlySet<string>
}

/** The account of the harness's member. */
export const TEST_ACCOUNT = 'acct_robin'

export async function assistantHarness(options: AssistantHarnessOptions = {}) {
  let clock = Date.now()
  const now = () => clock
  const oracle = await makeOracle({ now })
  const { store, reg } = oracle
  await store.repos.addRepo('/r', oracle.machineId)
  const member: UserId = firstAdminMemberId()
  await memberFacts(store).setAccount(member, TEST_ACCOUNT)
  /** The memberships the hosted identity would answer: member id to account id. */
  const memberships = new Map<string, string>([[member, TEST_ACCOUNT]])
  const composition = {
    id: store.workspaceId,
    store,
    services: reg.services,
    identity: {
      workspace: {
        memberships: { accountOfActiveMember: async (id: string) => memberships.get(id) },
        catchUp: async () => ({ applied: 0 }),
      },
    },
    memberOfRequest: Object.assign(async () => ({ kind: 'unauthenticated' as const }), {
      factsOf: () => ({ scheme: 'https' as const, sameMachine: false, clientAddress: null }),
    }),
  } as unknown as DataComposition

  const issuer = await createTestIssuer(now)
  const config: PluginAssistantEndpoint = {
    resource: TEST_RESOURCE,
    issuer: TEST_ISSUER,
    keys: issuer.keys,
    workspaceAppUrl: async () => TEST_WORKSPACE_PAGE,
  }
  const audit: AssistantAuditLine[] = []
  /** Every workspace the edge asked the host for, and what the host refuses. */
  const asked: WorkspaceId[] = []
  const refusals = new Map<string, HostRefusalCode>()
  const holds = { open: 0 }
  /** One process: its own endpoint, its own edge, over the same database. */
  const process = () => {
    const endpoint = new AssistantEndpoint({
      config,
      countedLimits: store.database.countedLimits,
      callerAddress: (request) => request.headers.get('x-test-address') ?? '203.0.113.7',
      // A key nobody knows is asked for at once, so a rotation is seen in a test.
      keys: { cooldownMs: 0 },
      tools: options.tools ?? [],
      ...(options.limits ? { limits: options.limits } : {}),
      ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
      audit: (line) => audit.push(line),
      now,
    })
    const edge = createWorkspaceEdge<DataComposition>({
      mode: 'hosted',
      host: {
        acquire: async (id) => {
          asked.push(id)
          const code = refusals.get(id)
          if (code) throw new HostRefusal(code, id)
          if (id !== composition.id) throw new HostRefusal('workspace_not_served', id)
          holds.open += 1
          return {
            workspace: composition,
            release: () => {
              holds.open -= 1
            },
          }
        },
      },
      tokenWorkspace: (request) => endpoint.workspaceOfToken(request),
    })
    const app = new Hono()
    app.use('*', async (c, next) => await edge.middleware(c, next))
    app.use('*', limitRequestBody)
    endpoint.register(app)
    return app
  }
  const app = process()

  const connected = await reg.services.assistantConnections.connect(member, TEST_CLIENT)
  if (!connected.ok) throw new Error(`refused: ${connected.reason}`)
  const { connection } = connected
  const subject: TokenSubject = {
    accountId: TEST_ACCOUNT,
    workspaceId: store.workspaceId,
    connectionId: connection.id,
  }
  const token = async (mint: MintOptions & { subject?: Partial<TokenSubject> } = {}) =>
    await issuer.mint({ ...subject, ...mint.subject }, mint)

  return {
    oracle,
    store,
    services: reg.services,
    member,
    memberships,
    connection,
    issuer,
    audit,
    asked,
    refusals,
    holds,
    app,
    /** Another `api` process over the same database. */
    process,
    token,
    /** Move the clock of the endpoint, the services and the tokens. */
    advance: (ms: number) => {
      clock += ms
    },
    /** POST one JSON-RPC message, in the 2025 shape unless the headers say otherwise. */
    post: async (
      body: unknown,
      init: { token?: string; headers?: Record<string, string>; on?: Hono; query?: string } = {},
    ): Promise<Response> =>
      await (init.on ?? app).fetch(
        new Request(`${TEST_RESOURCE}${init.query ?? ''}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
            ...init.headers,
          },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
      ),
    client: async (era: 'legacy' | 'modern' = 'legacy', bearer?: string): Promise<Client> =>
      await mcpClient(app, bearer ?? (await token()), era),
  }
}

export type AssistantHarness = Awaited<ReturnType<typeof assistantHarness>>

/** The official SDK client over `app`: `legacy` speaks 2025-11-25, `modern` 2026-07-28. */
export async function mcpClient(
  app: Hono,
  token: string,
  era: 'legacy' | 'modern',
): Promise<Client> {
  const client = new Client(
    { name: `test-assistant-${era}`, version: '0.1' },
    era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  )
  const fetchApp = async (input: string | URL | Request, init?: RequestInit) =>
    await app.fetch(new Request(input, init))
  await client.connect(
    new StreamableHTTPClientTransport(new URL(TEST_RESOURCE), {
      fetch: fetchApp,
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  )
  return client
}

/** The one JSON-RPC answer of a response, streamed or not. */
export async function rpcAnswer(response: Response): Promise<{
  // biome-ignore lint/suspicious/noExplicitAny: each method answers its own shape
  result?: any
  error?: { code: number; message: string; data?: { reason?: string } }
}> {
  const text = await response.text()
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream'))
    return JSON.parse(text)
  const data = text.split('\n').filter((line) => line.startsWith('data:') && line.length > 6)
  return JSON.parse((data.at(-1) ?? 'data:null').slice(5))
}

export const LIST_TOOLS = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
export const callTool = (name: string, args: object = {}) => ({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name, arguments: args },
})
