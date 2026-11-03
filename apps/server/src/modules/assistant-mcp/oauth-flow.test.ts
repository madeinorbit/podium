/**
 * END TO END WITH THE SELF-HOSTED AUTHORIZATION SERVER (POD-6314 acceptance 11).
 *
 * The real POD-6318 OAuth server and this route share one app and one store,
 * the way server.ts mounts them. A signed-in browser goes through authorize,
 * consent and the code exchange; the access token it gets is then used by the
 * official MCP SDK client against `/assistant/mcp`. The route reads the self
 * issuer's keys from the server's real `/oauth/jwks`, in-process. Nothing here
 * is a stand-in for the token contract: issuer, audience, `typ`, claims and
 * keys are whatever the authorization server issues.
 */

import { firstAdminMemberId, type UserId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import {
  authorizeAndAllow,
  exchangeCode,
  type Harness,
  ISSUER,
  openHarness,
  RESOURCE,
  refresh,
} from '../oauth/test-support'
import {
  type AssistantMcpHarness,
  appFetch,
  assistantMcpHarness,
  INITIALIZE_2025,
  mcpClient,
  TEST_ORIGIN,
  TEST_RESOURCE,
} from './test-support'

let oauth: Harness | undefined

afterEach(async () => {
  await oauth?.close()
  oauth = undefined
})

/** The OAuth harness over the real connection service, with this route mounted on its app. */
async function openBoth(): Promise<{ oauth: Harness; mcp: AssistantMcpHarness; admin: UserId }> {
  const admin = firstAdminMemberId() as unknown as UserId
  let mcp: AssistantMcpHarness | undefined
  oauth = await openHarness(
    { memberEnabled: async (id) => id === admin },
    {
      connections: async (store) => {
        const built = await assistantMcpHarness({ store })
        mcp = built
        // As server.ts wires the OAuth server's connection seam.
        return {
          getOrCreate: async (member, clientId, clientName) =>
            await built.connections.getOrCreate(member, clientId, clientName),
          active: async (member, clientId) => {
            const active = await store.assistantConnections.activeFor(member, clientId)
            return active
              ? { id: active.id, since: Math.floor(Date.parse(active.createdAt) / 1000) }
              : undefined
          },
        }
      },
    },
  )
  if (!mcp) throw new Error('the connection seam was not built')
  mcp.mountOn(oauth.app, appFetch(oauth.app))
  return { oauth, mcp, admin }
}

async function signInAndGetTokens(h: Harness, member: UserId) {
  const browser = h.browser()
  h.signIn(browser, member)
  const { callback, verifier } = await authorizeAndAllow(h, browser)
  const code = callback.searchParams.get('code')
  if (!code) throw new Error('no code on the callback')
  const exchanged = await exchangeCode(h, code, verifier)
  expect(exchanged.status).toBe(200)
  return {
    accessToken: exchanged.body.access_token as string,
    refreshToken: exchanged.body.refresh_token as string,
  }
}

describe('a token from the self-hosted authorization server (acceptance 11)', () => {
  it('both harnesses name the same issuer and resource', () => {
    expect(ISSUER).toBe(TEST_ORIGIN)
    expect(RESOURCE).toBe(TEST_RESOURCE)
  })

  it('is accepted by the endpoint in both eras, through the connection consent created', async () => {
    const { oauth: h, mcp, admin } = await openBoth()
    const { accessToken, refreshToken } = await signInAndGetTokens(h, admin)
    // Allow made the connection before any token existed.
    const consented = await mcp.connections.listForMember(admin)
    expect(consented).toHaveLength(1)

    for (const era of ['legacy', 'modern'] as const) {
      const client = await mcpClient(appFetch(h.app), accessToken, era)
      expect((await client.listTools()).tools).toEqual([])
      await client.close()
    }
    // A refreshed access token works the same way.
    const refreshed = await refresh(h, refreshToken)
    expect(refreshed.status).toBe(200)
    const again = await mcpClient(appFetch(h.app), refreshed.body.access_token as string, 'legacy')
    await again.listTools()
    await again.close()

    expect((await mcp.connections.listForMember(admin)).map((c) => c.id)).toEqual(
      consented.map((c) => c.id),
    )
    const served = mcp.audit.filter((line) => line.method === 'tools/list')
    expect(served.map((line) => [line.era, line.outcome, line.connection])).toEqual([
      ['legacy', 'ok', consented[0]!.id],
      ['modern', 'ok', consented[0]!.id],
      ['legacy', 'ok', consented[0]!.id],
    ])
    expect(mcp.audit.filter((line) => /^(unauthorized|refused)/.test(line.outcome))).toEqual([])
  })

  it('names that authorization server, exactly as it names itself', async () => {
    const { oauth: h } = await openBoth()
    const resource = await (
      await h.app.request(`${ISSUER}/.well-known/oauth-protected-resource/assistant/mcp`)
    ).json()
    const server = await (
      await h.app.request(`${ISSUER}/.well-known/oauth-authorization-server`)
    ).json()
    expect(resource.resource).toBe(RESOURCE)
    expect(resource.authorization_servers).toEqual([server.issuer])
    expect(server.jwks_uri).toBe(`${ISSUER}/oauth/jwks`)
  })

  it('after the connection is revoked, the next call fails and the refresh token is dead', async () => {
    const { oauth: h, mcp, admin } = await openBoth()
    const { accessToken, refreshToken } = await signInAndGetTokens(h, admin)
    const client = await mcpClient(appFetch(h.app), accessToken, 'legacy')
    await client.listTools()
    await client.close()

    const [connection] = await mcp.connections.listForMember(admin)
    // The route's clock starts when its harness is built; move it past the token's iat.
    mcp.advance(5 * 60_000)
    await mcp.connections.revoke(admin, connection!.id)

    const refused = await appFetch(h.app)(TEST_RESOURCE, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(INITIALIZE_2025),
    })
    const body = (await refused.json()) as {
      error?: { message: string; data?: { reason?: string } }
    }
    expect(body.error?.data?.reason).toBe('revoked')
    expect(body.error?.message).toMatch(/revoked\. Connect it again/)
    // No connection came back to life.
    expect((await mcp.connections.listForMember(admin)).every((c) => c.revokedAt !== null)).toBe(
      true,
    )

    const afterRevoke = await refresh(h, refreshToken)
    expect(afterRevoke.body.error).toBe('invalid_grant')
  })
})

/** One raw tools/list call over the shared app: its JSON-RPC body. */
async function callWith(h: Harness, token: string) {
  const response = await appFetch(h.app)(TEST_RESOURCE, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  // A served call streams one SSE event; a refusal is plain JSON.
  const text = await response.text()
  const data = text.startsWith('event:') ? /^data: (.*)$/m.exec(text)?.[1] : text
  return JSON.parse(data ?? 'null') as {
    result?: unknown
    error?: { message: string; data?: { reason?: string } }
  }
}

describe('revoking survives clock skew (POD-6327, security review F1)', () => {
  it('a token issued before the revoke stays refused when the issuer clock runs ahead, and no connection is made', async () => {
    const { oauth: h, mcp, admin } = await openBoth()
    const { accessToken } = await signInAndGetTokens(h, admin)
    // The issuer's clock is 20 s AHEAD of the resource server's, inside the
    // 30 s tolerance: the token's iat is 20 s in the route's future.
    mcp.advance(-20_000)
    expect((await callWith(h, accessToken)).result).toBeDefined()
    const [connection] = await mcp.connections.listForMember(admin)
    await mcp.connections.updateRepos(admin, connection!.id, [])
    await mcp.connections.revoke(admin, connection!.id)

    // The same bearer, replayed at once: its iat is LATER than the revoke on
    // the route's clock, yet it was minted before the revoke.
    const replay = await callWith(h, accessToken)
    expect(replay.error?.data?.reason).toBe('revoked')
    const rows = await mcp.connections.listForMember(admin)
    expect(rows.map((c) => c.id)).toEqual([connection!.id])
    expect(rows.every((c) => c.revokedAt !== null)).toBe(true)
  })

  it('a fresh consent after the revoke reconnects, with a new connection the old token cannot reach', async () => {
    const { oauth: h, mcp, admin } = await openBoth()
    const { accessToken: old } = await signInAndGetTokens(h, admin)
    mcp.advance(-20_000)
    expect((await callWith(h, old)).result).toBeDefined()
    const [revoked] = await mcp.connections.listForMember(admin)
    await mcp.connections.revoke(admin, revoked!.id)

    // The person connects again: consent makes the new connection.
    const { accessToken: fresh } = await signInAndGetTokens(h, admin)
    const active = (await mcp.connections.listForMember(admin)).filter((c) => c.revokedAt === null)
    expect(active).toHaveLength(1)
    expect(active[0]!.id).not.toBe(revoked!.id)
    expect(active[0]!.homeIssueId).not.toBe(revoked!.homeIssueId)
    expect((await callWith(h, fresh)).result).toBeDefined()
    expect(mcp.audit.at(-1)?.connection).toBe(active[0]!.id)

    // The pre-revoke token still does not reach the new connection.
    expect((await callWith(h, old)).error?.data?.reason).toBe('revoked')
    expect((await mcp.connections.listForMember(admin)).length).toBe(2)
  })
})
