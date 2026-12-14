/** The real HTTP route must refuse CSRF before running a query or minting a pairing grant. */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asUserId } from '@podium/model'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from './router'
import { startServer } from './server'
import { DATABASE_URL_ENV, StoreDatabase, storeLocation } from './store'
import { cookieOf, httpsFacts } from './test-support/test-identity'

const WORKSPACE = 'ws_csrf'
const ENV_KEYS = [
  'PODIUM_STATE_DIR',
  DATABASE_URL_ENV,
  'PODIUM_MODE',
  'PODIUM_DEVELOPMENT',
  'PODIUM_UPDATE_FEED_POLLING',
  'PODIUM_ALLOWED_ORIGINS',
] as const

describe('hosted tRPC CSRF boundary', () => {
  const previous = new Map<string, string | undefined>()
  let stateDir: string
  let server: Awaited<ReturnType<typeof startServer>>
  let member: Record<string, string>
  const origin = () => `http://127.0.0.1:${server.port}`
  const send = (path: string, init: RequestInit = {}) =>
    fetch(`${origin()}/trpc/${path}`, {
      ...init,
      headers: { ...member, ...Object.fromEntries(new Headers(init.headers)) },
    })

  beforeAll(async () => {
    for (const key of ENV_KEYS) previous.set(key, process.env[key])
    stateDir = mkdtempSync(join(tmpdir(), 'podium-trpc-csrf-'))
    process.env.PODIUM_STATE_DIR = stateDir
    process.env.PODIUM_MODE = 'server'
    process.env.PODIUM_DEVELOPMENT = '1'
    process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
    process.env.PODIUM_ALLOWED_ORIGINS = 'https://app.example.test'
    delete process.env[DATABASE_URL_ENV]
    const provisioning = await StoreDatabase.open(storeLocation(), null, {
      bootWorkspace: WORKSPACE,
    })
    await provisioning.close()
    server = await startServer({
      port: 0,
      mode: 'hosted',
      apiAndMachineInOneProcessForTests: true,
      identityWithoutSeamForTests: true,
      holdForTests: [WORKSPACE],
      skipSyncWorkerForTests: true,
    })
    const adopted = await server.identity.memberships.adopt({
      by: 'setup',
      role: 'admin',
      status: 'active',
      account: { kind: 'new', name: 'Owner', email: 'owner@example.test' },
    })
    const issued = await server.identity.core.deviceSignIns.create(
      adopted.account!.id,
      { kind: 'browser' },
      'cookie',
      httpsFacts(),
    )
    member = {
      cookie: cookieOf(issued),
      'x-forwarded-proto': 'https',
      'Podium-Workspace-Id': WORKSPACE,
    }
    await server.registry.sessionStore.machines.upsertMachine({
      id: 'csrf-machine',
      name: 'Test machine',
      hostname: 'machine.example.test',
      tokenHash: 'unused',
      ownerUserId: asUserId(adopted.memberId),
    })
  }, 120_000)

  afterAll(async () => {
    await server?.close()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (stateDir) rmSync(stateDir, { recursive: true, force: true })
  }, 60_000)

  afterEach(() => mock.restore())

  it('refuses a navigation to a side-effecting GET query without a preflighted header', async () => {
    const ask = spyOn(server.registry.services.machineQueries, 'ask')
    const response = await send('quota.refresh?input=%7B%7D')
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 403 })
    expect(ask).not.toHaveBeenCalled()
  })

  it('refuses a same-site multipart mutation', async () => {
    const mint = spyOn(server.registry.services.machines, 'mintPairingCode')
    const response = await send('machines.pairingCode', {
      method: 'POST',
      headers: { origin: origin() },
      body: new FormData(),
    })
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 415 })
    expect(mint).not.toHaveBeenCalled()
  })

  it('refuses a JSON mutation from a foreign origin', async () => {
    const mint = spyOn(server.registry.services.machines, 'mintPairingCode')
    const response = await send('machines.pairingCode', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    })
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 403 })
    expect(mint).not.toHaveBeenCalled()
  })

  it('refuses a navigation to a batch containing side-effecting queries', async () => {
    const response = await send('quota.refresh,usage.summary?batch=1&input=%7B%7D')
    expect(response.status).toBe(403)
  })

  it.each([
    'text/plain',
    'application/x-www-form-urlencoded',
    'application/octet-stream',
  ])('refuses a mutation with %s even with the signed-in cookie', async (contentType) => {
    const mint = spyOn(server.registry.services.machines, 'mintPairingCode')
    const response = await send('machines.pairingCode', {
      method: 'POST',
      headers: { origin: origin(), 'content-type': contentType },
      body: '{}',
    })
    expect(response.status).toBe(415)
    expect(mint).not.toHaveBeenCalled()
  })

  it.each([
    'null',
    'not an origin',
    'https://neighbour.example.test',
  ])('refuses a JSON request with Origin %s', async (requestOrigin) => {
    const response = await send('settings.viewer', {
      headers: { ...TRPC_REQUEST_HEADERS, origin: requestOrigin },
    })
    expect(response.status).toBe(403)
  })

  it.each([
    undefined,
    'tauri://localhost',
    'https://app.example.test',
  ])('serves the supported tRPC client with Origin %s', async (requestOrigin) => {
    const client = createTRPCClient<AppRouter>({
      links: [
        httpBatchLink({
          url: `${origin()}/trpc`,
          headers: {
            ...member,
            ...TRPC_REQUEST_HEADERS,
            ...(requestOrigin ? { origin: requestOrigin } : {}),
          },
        }),
      ],
    })
    await expect(client.settings.viewer.query()).resolves.toBeDefined()
    await expect(client.machines.pairingCode.mutate({})).resolves.toMatchObject({
      code: expect.any(String),
    })
  })

  it('allows JSON media type parameters and case', async () => {
    const response = await send('settings.viewer', {
      headers: { 'content-type': 'Application/JSON; charset=utf-8' },
    })
    expect(response.status).toBe(200)
  })

  it('answers the allowed client preflight without a sign-in or JSON header', async () => {
    const response = await fetch(`${origin()}/trpc/settings.viewer`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.example.test',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'content-type,podium-workspace-id',
      },
    })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.test')
    expect(response.headers.get('access-control-allow-headers')).toContain('content-type')
  })
})
