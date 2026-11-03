/**
 * The assistant MCP endpoint (POD-6314): one `describe` per acceptance item,
 * over the real connection service, issue service and command dispatcher, with
 * the official MCP SDK client where a protocol exchange is the point.
 */

import type { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { registerMcpRoute } from '../../mcp-route'
import { DEFAULT_ASSISTANT_MCP_LIMITS } from './limits'
import {
  ASSISTANT_SCOPE,
  PROTECTED_RESOURCE_METADATA_PATH,
  PROTECTED_RESOURCE_METADATA_ROOT_PATH,
} from './resource'
import {
  type AssistantMcpHarness,
  assistantMcpHarness,
  createTestIssuer,
  INITIALIZE_2025,
  mcpClient,
  TEST_ORIGIN,
  TEST_RESOURCE,
} from './test-support'
import type { AssistantTool } from './tools'

const METADATA_URL = `${TEST_ORIGIN}${PROTECTED_RESOURCE_METADATA_PATH}`
/** The test issuer's default `client_id`. */
const CHATGPT = 'https://chatgpt.com/oauth/client.json'

/** A test tool: reports the connection the call runs as, and reads the home issue through the dispatcher. */
const whoami: AssistantTool = {
  name: 'whoami',
  description: 'Test tool: the connection this call runs as.',
  inputSchema: { type: 'object', properties: {} },
  run: async (_args, ctx) => {
    ctx.noteTask(ctx.connection.homeIssueId)
    const home = (await ctx.issueCommand('get', { id: ctx.connection.homeIssueId })) as {
      title?: string
    } | null
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            connection: ctx.connection.id,
            onBehalfOf: ctx.principal.onBehalfOf,
            home: ctx.connection.homeIssueId,
            homeTitle: home?.title,
          }),
        },
      ],
    }
  },
}

function textOf(result: unknown): any {
  const content = (result as { content?: Array<{ text?: string }> }).content
  return JSON.parse(content?.[0]?.text ?? 'null')
}

/** tools/list over the raw route, 2025 shape: a JSON-RPC answer or error. */
async function listTools(h: AssistantMcpHarness, token: string, headers?: Record<string, string>) {
  return await h.post(
    { jsonrpc: '2.0', id: 7, method: 'tools/list' },
    {
      token,
      headers: { 'mcp-protocol-version': '2025-11-25', ...headers },
    },
  )
}

async function refusalOf(response: Response): Promise<{ reason: string; message: string }> {
  expect(response.status).toBe(200)
  const body = (await response.json()) as {
    error?: { code: number; message: string; data?: { reason: string } }
  }
  expect(body.error?.code).toBe(-32003)
  return { reason: body.error!.data!.reason, message: body.error!.message }
}

describe('both protocol eras through the SDK client (acceptance 1)', () => {
  it('a 2025-11-25 client initializes, lists the tools and calls one as its connection', async () => {
    const h = await assistantMcpHarness({ tools: [whoami] })
    const client = await mcpClient(h.fetch, await h.self.mint(h.admin), 'legacy')
    expect(client.getServerVersion()?.name).toBe('podium')
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['whoami'])
    const [connection] = await h.connections.listForMember(h.admin)
    const me = textOf(await client.callTool({ name: 'whoami', arguments: {} }))
    expect(me).toMatchObject({
      connection: connection!.id,
      onBehalfOf: h.admin,
      home: connection!.homeIssueId,
      homeTitle: 'ChatGPT',
    })
    await client.close()
    const initialize = h.audit.find((line) => line.method === 'initialize')!
    expect(initialize).toMatchObject({
      era: 'legacy',
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'test-assistant-legacy', version: '0.1' },
      outcome: 'ok',
    })
    // Later 2025 calls carry their version in the header.
    expect(h.audit.find((line) => line.method === 'tools/list')).toMatchObject({
      era: 'legacy',
      protocolVersion: '2025-11-25',
    })
  })

  it('a 2026-07-28 client discovers, lists the tools and calls one, with clientInfo on every call', async () => {
    const h = await assistantMcpHarness({ tools: [whoami] })
    const client = await mcpClient(h.fetch, await h.self.mint(h.admin), 'modern')
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['whoami'])
    expect(textOf(await client.callTool({ name: 'whoami', arguments: {} })).onBehalfOf).toBe(
      h.admin,
    )
    await client.close()
    const methods = h.audit.map((line) => line.method)
    expect(methods).toEqual(['server/discover', 'tools/list', 'tools/call'])
    for (const line of h.audit) {
      expect(line).toMatchObject({
        era: 'modern',
        protocolVersion: '2026-07-28',
        clientInfo: { name: 'test-assistant-modern' },
        outcome: 'ok',
      })
    }
  })

  it('refuses a tool its own registry does not list, such as an internal /mcp tool', async () => {
    const h = await assistantMcpHarness({ tools: [whoami] })
    const client = await mcpClient(h.fetch, await h.self.mint(h.admin), 'modern')
    for (const name of ['list_sessions', 'issue_create', 'spawn_session']) {
      await expect(client.callTool({ name, arguments: {} })).rejects.toThrow(/not found/)
    }
    await client.close()
  })

  it('an empty registry still answers tools/list', async () => {
    const h = await assistantMcpHarness()
    const client = await mcpClient(h.fetch, await h.self.mint(h.admin), 'legacy')
    expect((await client.listTools()).tools).toEqual([])
    await client.close()
  })

  it('answers GET with 405 once the token is valid (stateless: no SSE stream)', async () => {
    const h = await assistantMcpHarness()
    const response = await h.app.fetch(
      new Request(TEST_RESOURCE, {
        headers: { authorization: `Bearer ${await h.self.mint(h.admin)}` },
      }),
    )
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
  })
})

describe('the token check (acceptance 2)', () => {
  const expectChallenge = (response: Response, status = 401) => {
    expect(response.status).toBe(status)
    const challenge = response.headers.get('www-authenticate') ?? ''
    expect(challenge).toMatch(/^Bearer /)
    expect(challenge).toContain(`resource_metadata="${METADATA_URL}"`)
    return challenge
  }

  it('refuses a request without a token', async () => {
    const h = await assistantMcpHarness()
    expectChallenge(await h.post(INITIALIZE_2025))
  })

  it('refuses a token for another audience', async () => {
    const h = await assistantMcpHarness()
    const token = await h.self.mint(h.admin, { claims: { aud: `${TEST_ORIGIN}/mcp` } })
    expect(expectChallenge(await h.post(INITIALIZE_2025, { token }))).toContain(
      'not issued for this resource',
    )
  })

  it('refuses a token from an issuer that is not trusted', async () => {
    const h = await assistantMcpHarness()
    const stranger = await createTestIssuer('https://evil.example')
    const token = await stranger.mint(h.admin)
    expect(expectChallenge(await h.post(INITIALIZE_2025, { token }))).toContain('not trusted')
  })

  it('refuses a token whose signature does not verify', async () => {
    const h = await assistantMcpHarness()
    // Same kid as the published key, different key.
    const token = await h.self.mint(h.admin, { key: await h.self.strayKey('key-1') })
    expect(expectChallenge(await h.post(INITIALIZE_2025, { token }))).toContain(
      'signature is invalid',
    )
  })

  it('refuses an expired token', async () => {
    const h = await assistantMcpHarness()
    const token = await h.self.mint(h.admin, {
      issuedAt: Math.floor(Date.now() / 1000) - 7200,
      expiresIn: 3600,
    })
    expect(expectChallenge(await h.post(INITIALIZE_2025, { token }))).toContain('expired')
  })

  it('refuses a token without the podium.tasks scope: 403 insufficient_scope, with the challenge', async () => {
    const h = await assistantMcpHarness()
    const token = await h.self.mint(h.admin, { claims: { scope: 'openid offline_access' } })
    const challenge = expectChallenge(await h.post(INITIALIZE_2025, { token }), 403)
    expect(challenge).toContain('error="insufficient_scope"')
    expect(challenge).toContain(`scope="${ASSISTANT_SCOPE}"`)
  })

  it('refuses a JWT that is not an access token (typ), one without client_id, and one older than an hour', async () => {
    const h = await assistantMcpHarness()
    const now = Math.floor(Date.now() / 1000)
    for (const token of [
      await h.self.mint(h.admin, { typ: 'JWT' }),
      await h.self.mint(h.admin, { claims: { client_id: undefined } }),
      await h.self.mint(h.admin, { issuedAt: now - 5400, expiresIn: 7200 }),
      'not-a-jwt',
    ]) {
      expectChallenge(await h.post(INITIALIZE_2025, { token }))
    }
    expect(await h.connections.listForMember(h.admin)).toEqual([])
  })

  it("fetches the issuer's JWKS once, and again when a token names a key it has not seen (rotation)", async () => {
    const h = await assistantMcpHarness()
    expect((await listTools(h, await h.self.mint(h.admin))).status).toBe(200)
    expect((await listTools(h, await h.self.mint(h.admin))).status).toBe(200)
    expect(h.self.fetchCount()).toBe(1)
    await h.self.rotate()
    h.advance(1000)
    expect((await listTools(h, await h.self.mint(h.admin))).status).toBe(200)
    expect(h.self.fetchCount()).toBe(2)
  })
})

describe('internal and external credentials do not cross (acceptance 3)', () => {
  const INTERNAL = 'internal-mcp-token'
  const before = (app: Hono) =>
    registerMcpRoute(
      app,
      {
        mcpToolSpecs: () => [{ name: 'list_sessions', description: 'x', inputSchema: {} }],
        callMcpTool: async () => 'ran',
      },
      INTERNAL,
    )

  it('the internal /mcp token is refused by /assistant/mcp', async () => {
    const h = await assistantMcpHarness({ before })
    const response = await h.post(INITIALIZE_2025, { token: INTERNAL })
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=')
  })

  it('a valid assistant token is refused by the internal /mcp', async () => {
    const h = await assistantMcpHarness({ before })
    const token = await h.self.mint(h.admin)
    const response = await h.app.fetch(
      new Request(`${TEST_ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    )
    expect(response.status).toBe(401)
    // ...and the same token works on its own route.
    expect((await listTools(h, token)).status).toBe(200)
  })
})

describe('connection refusals (acceptance 4)', () => {
  it('a revoked connection is refused, and the token stays dead; a fresh consent reconnects', async () => {
    const h = await assistantMcpHarness()
    const token = await h.self.mint(h.admin)
    expect((await listTools(h, token)).status).toBe(200)
    const [connection] = await h.connections.listForMember(h.admin)
    h.advance(1500)
    await h.connections.revoke(h.admin, connection!.id)
    const refused = await refusalOf(await listTools(h, token))
    expect(refused.reason).toBe('revoked')
    expect(refused.message).toMatch(/revoked\. Connect it again/)
    // The old token never makes a fresh connection.
    expect((await h.connections.listForMember(h.admin)).length).toBe(1)
    // An unbound token minted after the revoke cannot prove it is newer
    // either: iat is no proof of a new authorization (POD-6327).
    h.advance(2000)
    const later = await h.self.mint(h.admin, { issuedAt: Math.floor((Date.now() + 3500) / 1000) })
    expect((await refusalOf(await listTools(h, later))).reason).toBe('revoked')
    expect((await h.connections.listForMember(h.admin)).length).toBe(1)
    // The person connects again: consent makes the connection, and the tokens
    // minted for it are bound to it.
    const consented = await h.connections.getOrCreate(h.admin, CHATGPT, 'ChatGPT')
    expect(consented.id).not.toBe(connection!.id)
    const fresh = await h.self.mint(h.admin, { claims: { podium_connection: consented.id } })
    const served = await listTools(h, fresh)
    expect(served.status).toBe(200)
    await served.text()
    expect(h.audit.at(-1)?.connection).toBe(consented.id)
    const after = await h.connections.listForMember(h.admin)
    expect(after.length).toBe(2)
    expect(after.filter((c) => c.revokedAt === null).map((c) => c.id)).toEqual([consented.id])
  })

  // Security review F1 (POD-6319): the issuer's clock 20 s ahead of this
  // server's, inside the 30 s tolerance, so the pre-revoke token's iat is
  // later than the revoke on this server's clock.
  for (const bound of [true, false]) {
    it(`a pre-revoke ${bound ? 'bound' : 'unbound'} token with an accepted future iat stays refused, and makes no connection`, async () => {
      const h = await assistantMcpHarness()
      const issuedAt = Math.floor(Date.now() / 1000) + 20
      let token = await h.self.mint(h.admin, { issuedAt })
      if (bound) {
        const consented = await h.connections.getOrCreate(h.admin, CHATGPT, 'ChatGPT')
        token = await h.self.mint(h.admin, {
          issuedAt,
          claims: { podium_connection: consented.id },
        })
      }
      const first = await listTools(h, token)
      expect(first.status).toBe(200)
      await first.text()
      const [before] = await h.connections.listForMember(h.admin)
      await h.connections.updateRepos(h.admin, before!.id, [])
      await h.connections.revoke(h.admin, before!.id)
      expect(Date.parse((await h.connections.get(before!.id))!.revokedAt!)).toBeLessThan(
        issuedAt * 1000,
      )

      const replay = await refusalOf(await listTools(h, token))
      expect(replay.reason).toBe('revoked')
      const rows = await h.connections.listForMember(h.admin)
      expect(rows.map((c) => c.id)).toEqual([before!.id])
      expect(rows[0]!.revokedAt).not.toBeNull()
    })
  }

  it('a bound token reaches only its own connection: not a foreign, unknown or other-client one', async () => {
    const h = await assistantMcpHarness()
    const robin = await h.addMember()
    const robins = await h.connections.getOrCreate(robin, CHATGPT, 'ChatGPT')
    const claude = await h.connections.getOrCreate(h.admin, 'claude', 'Claude')
    for (const podium_connection of [robins.id, claude.id, 'ac_unknown']) {
      const token = await h.self.mint(h.admin, { claims: { podium_connection } })
      expect((await refusalOf(await listTools(h, token))).reason).toBe('revoked')
    }
    // None of them made a connection for the admin's ChatGPT.
    expect(
      (await h.connections.listForMember(h.admin)).filter((c) => c.clientId === CHATGPT),
    ).toEqual([])
    // A malformed binding is not a token at all.
    const bad = await h.self.mint(h.admin, { claims: { podium_connection: 42 } })
    expect((await listTools(h, bad)).status).toBe(401)
  })

  it('a disabled member is refused, with words that say so', async () => {
    const h = await assistantMcpHarness()
    const robin = await h.addMember()
    const token = await h.self.mint(robin)
    expect((await listTools(h, token)).status).toBe(200)
    await h.store.users.disable(robin, new Date().toISOString())
    const refused = await refusalOf(await listTools(h, token))
    expect(refused.reason).toBe('member-disabled')
    expect(refused.message).toMatch(/disabled/)
  })

  it('a closed home issue pauses the connection; reopening resumes it', async () => {
    const h = await assistantMcpHarness()
    const token = await h.self.mint(h.admin)
    expect((await listTools(h, token)).status).toBe(200)
    const [connection] = await h.connections.listForMember(h.admin)
    await h.svc.crud.close(connection!.homeIssueId)
    const refused = await refusalOf(await listTools(h, token))
    expect(refused.reason).toBe('home-issue-closed')
    expect(refused.message).toMatch(/paused\. Reopen it to resume/)
    await h.svc.crud.update(connection!.homeIssueId, { stage: 'backlog', closedReason: null })
    expect((await listTools(h, token)).status).toBe(200)
  })

  it('a self-issued token for a member id that does not exist is refused, and no member is created', async () => {
    const h = await assistantMcpHarness()
    const before = (await h.store.users.list()).length
    // Self-hosted `sub` IS the member id: a removed member reads like a disabled one.
    const refused = await refusalOf(await listTools(h, await h.self.mint('usr_nobody')))
    expect(refused.reason).toBe('member-disabled')
    expect(refused.message).toMatch(/disabled or was removed/)
    expect((await h.store.users.list()).length).toBe(before)
    expect(await h.connections.listForMember('usr_nobody' as never)).toEqual([])
  })

  it('each refusal has its own words', async () => {
    const h = await assistantMcpHarness()
    const robin = await h.addMember()
    const messages = new Set<string>()
    // revoked
    const t1 = await h.self.mint(h.admin)
    await listTools(h, t1)
    const [c1] = await h.connections.listForMember(h.admin)
    h.advance(1500)
    await h.connections.revoke(h.admin, c1!.id)
    messages.add((await refusalOf(await listTools(h, t1))).message)
    // paused
    const t2 = await h.self.mint(robin, { claims: { client_id: 'claude', client_name: 'Claude' } })
    await listTools(h, t2)
    const [c2] = await h.connections.listForMember(robin)
    await h.svc.crud.close(c2!.homeIssueId)
    messages.add((await refusalOf(await listTools(h, t2))).message)
    // disabled
    await h.store.users.disable(robin, new Date().toISOString())
    messages.add((await refusalOf(await listTools(h, t2))).message)
    expect(messages.size).toBe(3)
  })

  it('a refused notification gets 403 with the same JSON-RPC error (it has no id to answer)', async () => {
    const h = await assistantMcpHarness()
    const token = await h.self.mint(h.admin)
    await listTools(h, token)
    const [connection] = await h.connections.listForMember(h.admin)
    await h.svc.crud.close(connection!.homeIssueId)
    const response = await h.post(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { token, headers: { 'mcp-protocol-version': '2025-11-25' } },
    )
    expect(response.status).toBe(403)
    expect(((await response.json()) as any).error.data.reason).toBe('home-issue-closed')
  })
})

describe('the first valid call creates the connection (acceptance 5)', () => {
  it('creates the connection and its home issue once; later calls reuse them', async () => {
    const h = await assistantMcpHarness()
    expect(await h.connections.listForMember(h.admin)).toEqual([])
    const token = await h.self.mint(h.admin)
    const first = await mcpClient(h.fetch, token, 'legacy')
    await first.listTools()
    await first.close()
    const [connection, ...more] = await h.connections.listForMember(h.admin)
    expect(more).toEqual([])
    expect(connection).toMatchObject({
      clientId: 'https://chatgpt.com/oauth/client.json',
      clientName: 'ChatGPT',
      memberId: h.admin,
    })
    expect(connection!.lastUsedAt).not.toBeNull()
    const home = await h.store.issues.getIssue(connection!.homeIssueId)
    expect(home).toMatchObject({ title: 'ChatGPT', parentId: null })
    // A second client session, a new token: the same connection and home issue.
    const second = await mcpClient(h.fetch, await h.self.mint(h.admin), 'modern')
    await second.listTools()
    await second.close()
    const after = await h.connections.listForMember(h.admin)
    expect(after.map((c) => c.id)).toEqual([connection!.id])
    expect(after[0]!.homeIssueId).toBe(connection!.homeIssueId)
  })

  it('names the connection after the client_id host when the token has no client_name', async () => {
    const h = await assistantMcpHarness()
    const token = await h.self.mint(h.admin, {
      claims: { client_name: undefined, client_id: 'https://claude.ai/oauth/mcp-client.json' },
    })
    expect((await listTools(h, token)).status).toBe(200)
    expect((await h.connections.listForMember(h.admin))[0]!.clientName).toBe('claude.ai')
  })
})

describe('the plugin seam: a composition adds its issuer (acceptance 6)', () => {
  const WS = 'ws_test_1'
  async function withCloud() {
    const h = await assistantMcpHarness()
    const robin = await h.addMember()
    const cloud = await createTestIssuer('https://auth.cloud.test', { jwksPath: '/api/auth/jwks' })
    const accounts = new Map([['acct_robin', robin as string]])
    const lookups: string[] = []
    h.issuers.issuers.push({
      issuer: cloud.issuer,
      jwksUri: cloud.jwksUri,
      fetch: cloud.fetch,
      // Stands in for `auth.findMemberByAccount(sub)`: a lookup, never a create.
      memberForSubject: async (sub) => {
        lookups.push(sub)
        return accounts.get(sub)
      },
      requiredClaims: { podium_ws: WS },
    })
    return { h, robin, cloud, lookups }
  }

  it("accepts the composition's issuer and maps sub through its member lookup", async () => {
    const { h, robin, cloud, lookups } = await withCloud()
    const token = await cloud.mint('acct_robin', { claims: { podium_ws: WS } })
    const client = await mcpClient(h.fetch, token, 'modern')
    await client.listTools()
    await client.close()
    expect(lookups).toContain('acct_robin')
    expect((await h.connections.listForMember(robin)).length).toBe(1)
    expect(await h.connections.listForMember(h.admin)).toEqual([])
  })

  it('refuses its token without podium_ws, or for another workspace', async () => {
    const { h, cloud } = await withCloud()
    for (const claims of [{}, { podium_ws: 'ws_other' }]) {
      const response = await listTools(h, await cloud.mint('acct_robin', { claims }))
      expect(response.status).toBe(401)
      expect(response.headers.get('www-authenticate')).toContain('another workspace')
    }
  })

  it('refuses an account that is no member of this workspace', async () => {
    const { h, cloud } = await withCloud()
    const refused = await refusalOf(
      await listTools(h, await cloud.mint('acct_stranger', { claims: { podium_ws: WS } })),
    )
    expect(refused.reason).toBe('not-a-member')
  })

  it('lists its issuer first in the metadata, and can turn the self issuer off', async () => {
    const { h, cloud } = await withCloud()
    const doc = async () =>
      (await (await h.app.fetch(new Request(METADATA_URL))).json()) as {
        authorization_servers: string[]
      }
    expect((await doc()).authorization_servers).toEqual([cloud.issuer, TEST_ORIGIN])
    h.issuers.trustSelfIssuer = false
    expect((await doc()).authorization_servers).toEqual([cloud.issuer])
    expect((await listTools(h, await h.self.mint(h.admin))).status).toBe(401)
  })
})

describe('abuse limits and the audit line (acceptance 7)', () => {
  it('limits requests per client IP, before the token is checked', async () => {
    const h = await assistantMcpHarness({
      limits: { ...DEFAULT_ASSISTANT_MCP_LIMITS, perIp: { limit: 2, windowMs: 60_000 } },
    })
    const ip = { 'x-test-ip': '198.51.100.9' }
    expect((await h.post(INITIALIZE_2025, { headers: ip })).status).toBe(401)
    expect((await h.post(INITIALIZE_2025, { headers: ip })).status).toBe(401)
    const limited = await h.post(INITIALIZE_2025, { headers: ip })
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    // Another address has its own budget; the window resets.
    expect(
      (await h.post(INITIALIZE_2025, { headers: { 'x-test-ip': '198.51.100.10' } })).status,
    ).toBe(401)
    h.advance(60_000)
    expect((await h.post(INITIALIZE_2025, { headers: ip })).status).toBe(401)
    expect(h.self.fetchCount()).toBe(0)
  })

  it('limits requests per connection, whatever IP they come from', async () => {
    const h = await assistantMcpHarness({
      limits: { ...DEFAULT_ASSISTANT_MCP_LIMITS, perConnection: { limit: 2, windowMs: 60_000 } },
    })
    const token = await h.self.mint(h.admin)
    expect((await listTools(h, token, { 'x-test-ip': '192.0.2.1' })).status).toBe(200)
    expect((await listTools(h, token, { 'x-test-ip': '192.0.2.2' })).status).toBe(200)
    const limited = await listTools(h, token, { 'x-test-ip': '192.0.2.3' })
    expect(limited.status).toBe(429)
    expect(((await limited.json()) as any).error.data.reason).toBe('rate-limited')
    expect(h.audit.at(-1)).toMatchObject({ outcome: 'rate-limited:connection', status: 429 })
  })

  it('refuses a body over the size bound with 413, declared or streamed', async () => {
    const h = await assistantMcpHarness({
      limits: { ...DEFAULT_ASSISTANT_MCP_LIMITS, maxBodyBytes: 1024 },
    })
    const token = await h.self.mint(h.admin)
    const big = JSON.stringify({ ...INITIALIZE_2025, padding: 'x'.repeat(4096) })
    expect((await h.post(big, { token })).status).toBe(413)
    const encoder = new TextEncoder()
    const streamed = await h.app.fetch(
      new Request(TEST_RESOURCE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: new ReadableStream({
          start(controller) {
            for (let i = 0; i < 8; i++) controller.enqueue(encoder.encode('x'.repeat(512)))
            controller.close()
          },
        }),
        // @ts-expect-error Bun/undici need duplex for a stream body
        duplex: 'half',
      }),
    )
    expect(streamed.status).toBe(413)
    expect(h.audit.filter((line) => line.outcome === 'refused:too-large').length).toBe(2)
    expect(await h.connections.listForMember(h.admin)).toEqual([])
  })

  it('writes one audit line per call: connection, tool, task, outcome — served and refused', async () => {
    const h = await assistantMcpHarness({ tools: [whoami] })
    const token = await h.self.mint(h.admin)
    const client = await mcpClient(h.fetch, token, 'modern')
    await client.callTool({ name: 'whoami', arguments: {} })
    await client.close()
    const [connection] = await h.connections.listForMember(h.admin)
    expect(h.audit.at(-1)).toMatchObject({
      outcome: 'ok',
      status: 200,
      method: 'tools/call',
      tool: 'whoami',
      task: connection!.homeIssueId,
      connection: connection!.id,
      member: h.admin,
      client: 'ChatGPT',
      ip: '203.0.113.7',
    })
    await h.svc.crud.close(connection!.homeIssueId)
    await h.post(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'whoami', arguments: { taskId: 'POD-1' } },
      },
      { token, headers: { 'mcp-protocol-version': '2025-11-25' } },
    )
    expect(h.audit.at(-1)).toMatchObject({
      outcome: 'refused:home-issue-closed',
      method: 'tools/call',
      tool: 'whoami',
      connection: connection!.id,
    })
    await h.post(INITIALIZE_2025)
    expect(h.audit.at(-1)).toMatchObject({ outcome: 'unauthorized:invalid_token', status: 401 })
    expect(typeof h.audit.at(-1)!.ms).toBe('number')
  })
})

describe('protected-resource metadata (acceptance 8)', () => {
  it('serves an RFC 9728 document at the path-suffixed and the bare well-known URL', async () => {
    const h = await assistantMcpHarness()
    for (const path of [PROTECTED_RESOURCE_METADATA_PATH, PROTECTED_RESOURCE_METADATA_ROOT_PATH]) {
      const response = await h.app.fetch(new Request(`${TEST_ORIGIN}${path}`))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('application/json')
      const doc = (await response.json()) as Record<string, unknown>
      // RFC 9728 §2: `resource` is REQUIRED and is the resource's identifier:
      // an https URL with no fragment, equal to the URL the token `aud` names.
      expect(typeof doc.resource).toBe('string')
      const resource = new URL(doc.resource as string)
      expect(resource.protocol).toBe('https:')
      expect(resource.hash).toBe('')
      expect(doc.resource).toBe(TEST_RESOURCE)
      // §3.3: the path-suffixed URL must be the one derived from `resource`.
      expect(`${resource.origin}/.well-known/oauth-protected-resource${resource.pathname}`).toBe(
        METADATA_URL,
      )
      // OPTIONAL members, typed as §2 defines them.
      expect(doc.authorization_servers).toEqual([TEST_ORIGIN])
      for (const issuer of doc.authorization_servers as string[]) {
        const url = new URL(issuer)
        expect(url.protocol).toBe('https:')
        expect(url.search + url.hash).toBe('')
      }
      expect(doc.scopes_supported).toEqual([ASSISTANT_SCOPE])
      for (const method of doc.bearer_methods_supported as string[])
        expect(['header', 'body', 'query']).toContain(method)
      expect(typeof doc.resource_name).toBe('string')
    }
  })

  it('the 401 challenge points at that document', async () => {
    const h = await assistantMcpHarness()
    const challenge = (await h.post(INITIALIZE_2025)).headers.get('www-authenticate')!
    const url = /resource_metadata="([^"]+)"/.exec(challenge)![1]!
    expect(url).toBe(METADATA_URL)
    expect((await h.app.fetch(new Request(url))).status).toBe(200)
  })
})

describe('Host and Origin are checked before the handler (acceptance 9)', () => {
  it('refuses a foreign Host before the token is even read', async () => {
    const h = await assistantMcpHarness()
    const token = await h.self.mint(h.admin)
    const response = await listTools(h, token, { host: 'evil.example' })
    expect(response.status).toBe(403)
    expect(h.self.fetchCount()).toBe(0)
    expect(await h.connections.listForMember(h.admin)).toEqual([])
    expect(h.audit.at(-1)).toMatchObject({ outcome: 'refused:host', status: 403 })
  })

  it('accepts the public host and loopback (a proxy that rewrites Host)', async () => {
    const h = await assistantMcpHarness()
    const token = await h.self.mint(h.admin)
    expect((await listTools(h, token, { host: 'podium.test' })).status).toBe(200)
    expect((await listTools(h, token, { host: '127.0.0.1:4800' })).status).toBe(200)
  })

  it('refuses a browser Origin that is not allowed; accepts its own and configured ones', async () => {
    const h = await assistantMcpHarness({ allowedOrigins: new Set(['https://app.podium.test']) })
    const token = await h.self.mint(h.admin)
    for (const origin of ['https://evil.example', 'null', 'http://podium.test']) {
      const refused = await listTools(h, token, { origin })
      expect(refused.status).toBe(403)
    }
    expect(h.self.fetchCount()).toBe(0)
    expect((await listTools(h, token, { origin: TEST_ORIGIN })).status).toBe(200)
    expect((await listTools(h, token, { origin: 'https://app.podium.test' })).status).toBe(200)
  })
})

describe('the endpoint is off without a public URL', () => {
  it('answers 404 to the route and the metadata', async () => {
    const { Hono } = await import('hono')
    const { registerAssistantMcpRoute } = await import('./route')
    const app = new Hono()
    registerAssistantMcpRoute(app, {
      publicUrl: () => undefined,
      issuers: { issuers: [], trustSelfIssuer: true },
      selfFetch: async () => new Response(null, { status: 404 }),
      users: { get: async () => undefined },
      connections: {} as never,
      issueCommands: { dispatch: async () => undefined },
      tools: [],
      reads: {} as never,
      steering: {} as never,
      clientIp: () => undefined,
    })
    expect((await app.fetch(new Request(TEST_RESOURCE, { method: 'POST' }))).status).toBe(404)
    expect((await app.fetch(new Request(METADATA_URL))).status).toBe(404)
  })
})
