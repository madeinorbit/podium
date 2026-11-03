/**
 * The assistant MCP mounted by the real server (POD-6314), with a TEST
 * COMPOSITION standing in for Podium Cloud: a plugin that, during `register`,
 * adds its own issuer through `auth.assistant`, maps `sub` with the server's
 * own `findMemberByAccount`, requires `podium_ws`, and turns the self-hosted
 * issuer off, which also turns this server's own authorization server off
 * (POD-6326). Requests go over a real socket, so Host, the readiness boundary
 * and the route order are the production ones.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { noJanitorWorkerForTests } from '../../janitor-host'
import { startServer } from '../../server'
import { PROTECTED_RESOURCE_METADATA_PATH } from './resource'
import { createTestIssuer, mcpClient, type TestIssuer } from './test-support'

const PUBLIC_URL = 'https://podium.example'
const WORKSPACE = 'ws_test_composition'
const prior = process.env.PODIUM_STATE_DIR
let dir: string
let handle: Awaited<ReturnType<typeof startServer>>
let cloud: TestIssuer
let memberId: string
const url = (path: string) => `http://127.0.0.1:${handle.port}${path}`

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'podium-assistant-mcp-'))
  process.env.PODIUM_STATE_DIR = dir
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      configVersion: 2,
      mode: 'all-in-one',
      persistence: 'systemd',
      publicUrl: PUBLIC_URL,
    }),
  )
  cloud = await createTestIssuer('https://auth.cloud.test', {
    resource: `${PUBLIC_URL}/assistant/mcp`,
    jwksPath: '/api/auth/jwks',
  })
  handle = await startServer({
    port: 0,
    janitorWorkerForTests: noJanitorWorkerForTests,
    plugins: [
      {
        name: 'test-cloud-composition',
        async register({ auth }) {
          memberId = (await auth.createMemberForAccount('acct_cloud', 'member', 'Robin', null)).id
          auth.assistant.issuers.push({
            issuer: cloud.issuer,
            jwksUri: cloud.jwksUri,
            fetch: cloud.fetch,
            memberForSubject: async (sub) => (await auth.findMemberByAccount(sub))?.id,
            requiredClaims: { podium_ws: WORKSPACE },
          })
          auth.assistant.trustSelfIssuer = false
        },
      },
    ],
  })
  const store = handle.registry.sessionStore
  await store.repos.addRepo(dir, store.hostMachineId)
})

afterAll(async () => {
  await handle?.close()
  if (prior === undefined) delete process.env.PODIUM_STATE_DIR
  else process.env.PODIUM_STATE_DIR = prior
  rmSync(dir, { recursive: true, force: true })
})

describe('a composition adds its issuer through the plugin seam (acceptance 6, wired)', () => {
  test('its token, mapped through findMemberByAccount, serves both eras and makes one connection', async () => {
    const token = await cloud.mint('acct_cloud', { claims: { podium_ws: WORKSPACE } })
    for (const era of ['legacy', 'modern'] as const) {
      const client = await mcpClient(fetch, token, era, url('/assistant/mcp'))
      // The production registry (POD-6315's task tools and POD-6316's reply),
      // served by the real server.
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
        'list_repos',
        'start_task',
        'list_tasks',
        'get_task',
        'stop_task',
        'reply',
      ])
      // Reads through server.ts's own wiring: the repo registry and the home deck.
      const repos = await client.callTool({ name: 'list_repos', arguments: {} })
      expect(repos.isError).toBeFalsy()
      expect(repos.structuredContent).toEqual({ repos: expect.any(Array) })
      const tasks = await client.callTool({ name: 'list_tasks', arguments: {} })
      expect(tasks.isError).toBeFalsy()
      expect(tasks.structuredContent).toMatchObject({ tasks: [], total: 0, truncated: false })
      await client.close()
    }
    const connections = await handle.registry.modules.assistantConnections.listForMember(
      memberId as never,
    )
    expect(connections.map((c) => c.clientName)).toEqual(['ChatGPT'])
  })

  test('its token without the workspace claim is refused with the challenge', async () => {
    const response = await fetch(url('/assistant/mcp'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${await cloud.mint('acct_cloud')}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain(
      `resource_metadata="${PUBLIC_URL}${PROTECTED_RESOURCE_METADATA_PATH}"`,
    )
  })

  test('the metadata names only the composition issuer once it turns the self issuer off', async () => {
    const doc = (await (await fetch(url(PROTECTED_RESOURCE_METADATA_PATH))).json()) as {
      resource: string
      authorization_servers: string[]
    }
    expect(doc).toMatchObject({
      resource: `${PUBLIC_URL}/assistant/mcp`,
      authorization_servers: [cloud.issuer],
    })
  })

  test('its own authorization server is off: every OAuth path 404s and no connection is made (POD-6326)', async () => {
    const before = await handle.registry.modules.assistantConnections.listForMember(
      memberId as never,
    )
    const form = { 'content-type': 'application/x-www-form-urlencoded' }
    const requests: Array<[string, RequestInit?]> = [
      ['/.well-known/oauth-authorization-server'],
      ['/.well-known/openid-configuration'],
      [
        `/oauth/authorize?client_id=${encodeURIComponent('https://assistant.example/client.json')}&response_type=code&redirect_uri=${encodeURIComponent('https://assistant.example/cb')}&code_challenge=x&code_challenge_method=S256&resource=${encodeURIComponent(`${PUBLIC_URL}/assistant/mcp`)}`,
      ],
      ['/oauth/token', { method: 'POST', headers: form, body: 'grant_type=authorization_code' }],
      ['/oauth/jwks'],
      [
        '/oauth/register',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ redirect_uris: ['https://assistant.example/cb'] }),
        },
      ],
      ['/oauth/interaction/any', { method: 'POST', headers: form, body: 'decision=allow' }],
    ]
    for (const [path, init] of requests) {
      const response = await fetch(url(path), { ...init, redirect: 'manual' })
      expect(response.status, path).toBe(404)
      expect(await response.text(), path).toContain('does not sign assistants in itself')
    }
    const after = await handle.registry.modules.assistantConnections.listForMember(
      memberId as never,
    )
    expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id))
    // The composition's issuer still serves the assistant MCP end to end.
    const client = await mcpClient(
      fetch,
      await cloud.mint('acct_cloud', { claims: { podium_ws: WORKSPACE } }),
      'modern',
      url('/assistant/mcp'),
    )
    const tasks = await client.callTool({ name: 'list_tasks', arguments: {} })
    expect(tasks.isError).toBeFalsy()
    await client.close()
  })

  test('the internal /mcp refuses a valid assistant token (acceptance 3, wired)', async () => {
    const response = await fetch(url('/mcp'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${await cloud.mint('acct_cloud', { claims: { podium_ws: WORKSPACE } })}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(response.status).toBe(401)
  })
})
