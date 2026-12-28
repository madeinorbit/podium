/** The real HTTP route must refuse CSRF before running a query or minting a pairing grant. */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asUserId, asWorkspaceId } from '@podium/model'
import { TRPC_MAX_BATCH_SIZE, TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { createTRPCClient, httpBatchLink, type TRPCClient } from '@trpc/client'
import type { AppRouter } from './router'
import { startServer } from './server'
import { DATABASE_URL_ENV, StoreDatabase, storeLocation } from './store'
import { cookieOf, httpsFacts } from './test-support/test-identity'

/**
 * A module of the web or phone app, by path: a literal import would put those apps, which have
 * their own path aliases and platform types, into the typecheck project of this file.
 */
const appModule = async (path: string) => await import(path)
const phoneWebCredentials = await appModule('../../mobile/src/client/profile-credentials.web')

// The phone browser uses cookies; only its platform adapter is supplied by the harness.
mock.module('../../mobile/node_modules/react-native', () => ({ Platform: { OS: 'web' } }))
// Bun does not apply Metro's .web suffix resolution; use the actual browser adapter.
mock.module('../../mobile/src/client/profile-credentials', () => phoneWebCredentials)

/** The clients call `fetch`; Bun's type also has its `preconnect`, which none of them uses. */
const asFetch = (send: (...ask: Parameters<typeof fetch>) => Promise<Response>) =>
  send as typeof fetch

async function appClients(origin: string, browserFetch: typeof fetch) {
  const [{ makeTrpc }, { makeMobileTrpc }, { makeIssueClient }] = await Promise.all([
    appModule('../../web/src/app/trpc'),
    appModule('../../mobile/src/client/trpc'),
    import('../../../packages/issue-client/src/client'),
  ])
  return {
    web: makeTrpc(origin, { fetch: browserFetch }) as TRPCClient<AppRouter>,
    phoneWeb: makeMobileTrpc(origin, null, undefined, undefined, {
      fetch: browserFetch,
    }) as TRPCClient<AppRouter>,
    cli: makeIssueClient(origin, { fetchImpl: browserFetch }),
  }
}

const WORKSPACE = asWorkspaceId('ws_csrf')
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
  let bearer: string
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
    // Hosted readers require sealed install secrets; the provisioner owns the
    // legacy plaintext install key until this seals it.
    await provisioning.sealInstallSecrets()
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
    const nativeSignIn = await server.identity.core.deviceSignIns.create(
      adopted.account!.id,
      { kind: 'phone' },
      'bearer',
      httpsFacts(),
    )
    bearer = nativeSignIn.bearer!
    member = {
      cookie: cookieOf(issued),
      'x-forwarded-proto': 'https',
      'Podium-Workspace-Id': WORKSPACE,
    }
    await server.registry.sessionStore.machines.upsertMachine({
      id: asMachineId('csrf-machine'),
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

  it.each([
    'http://localhost:5173',
    'https://localhost:9',
    'http://127.0.0.1:5173',
    'http://[::1]:5173',
    'tauri://localhost',
    'http://tauri.localhost',
  ])('refuses local Origin %s at every hosted mutation gate', async (requestOrigin) => {
    const mint = spyOn(server.registry.services.machines, 'mintPairingCode')
    for (const path of [
      '/trpc/machines.pairingCode',
      '/auth/login',
      '/auth/logout',
      '/auth/members/invite',
      '/auth/admin/setup/finish',
      '/auth/client-sessions/revoke',
      '/auth/admin/sign-ins/revoke',
      '/auth/mobile-pair/start',
    ]) {
      const response = await fetch(`${origin()}${path}`, {
        method: 'POST',
        headers: {
          ...member,
          host: 'api.example.test',
          origin: requestOrigin,
          'content-type': 'application/json',
        },
        body: '{}',
      })
      expect({ path, status: response.status, body: await response.json() }).toEqual({
        path,
        status: 403,
        body: { error: 'Origin refused' },
      })
      expect(response.headers.get('access-control-allow-origin')).toBeNull()
    }
    expect(mint).not.toHaveBeenCalled()
  })

  it.each([
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://[::1]:5173',
    'tauri://localhost',
  ])('does not reflect local preflight Origin %s on hosted routes', async (requestOrigin) => {
    for (const path of ['/trpc/settings.viewer', '/auth/login']) {
      const response = await fetch(`${origin()}${path}`, {
        method: 'OPTIONS',
        headers: {
          host: 'api.example.test',
          origin: requestOrigin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      })
      expect(response.status).toBe(204)
      expect(response.headers.get('access-control-allow-origin')).toBeNull()
    }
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

  it('preserves explicit bearer queries without the browser-only JSON header', async () => {
    const response = await send('settings.viewer', {
      headers: { authorization: `Bearer ${bearer}`, origin: 'https://native.example.test' },
    })
    expect(response.status).toBe(200)
  })

  it('preserves explicit bearer multipart mutations', async () => {
    const response = await send('machines.pairingCode', {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}` },
      body: new FormData(),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ result: { data: { code: expect.any(String) } } })
  })

  it('does not fall back to a cookie when an explicit bearer is invalid', async () => {
    const response = await send('settings.viewer', {
      headers: { authorization: 'Bearer invalid' },
    })
    expect(response.status).toBe(401)
  })

  it('serves the production web, phone-web and CLI clients with a signed-in cookie', async () => {
    // Bun has no browser cookie jar. Supply the cookie and trusted HTTPS hop,
    // leaving the request method and Content-Type entirely to each real client.
    const browserFetch = asFetch((input, init) =>
      fetch(input, {
        ...init,
        headers: { ...member, ...Object.fromEntries(new Headers(init?.headers)) },
      }),
    )
    const clients = await appClients(origin(), browserFetch)
    await expect(clients.web.settings.viewer.query()).resolves.toBeDefined()
    await expect(clients.phoneWeb.settings.viewer.query()).resolves.toBeDefined()
    await expect(clients.cli.issues.list.query({})).resolves.toBeDefined()
  })

  it('splits a large query burst in the production web, phone and CLI clients', async () => {
    const sizes: number[] = []
    const browserFetch = asFetch((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      sizes.push(url.pathname.slice('/trpc/'.length).split(',').length)
      return fetch(input, {
        ...init,
        headers: { ...member, ...Object.fromEntries(new Headers(init?.headers)) },
      })
    })
    const clients = await appClients(origin(), browserFetch)
    for (const query of [
      () => clients.web.settings.viewer.query(),
      () => clients.phoneWeb.settings.viewer.query(),
      () => clients.cli.issues.list.query({}),
    ]) {
      sizes.length = 0
      const results = await Promise.all(Array.from({ length: TRPC_MAX_BATCH_SIZE * 2 + 1 }, query))
      expect(results).toHaveLength(TRPC_MAX_BATCH_SIZE * 2 + 1)
      expect(sizes).toEqual([TRPC_MAX_BATCH_SIZE, TRPC_MAX_BATCH_SIZE, 1])
    }
  })
})

it('protects self-hosted open mode and serves its production clients', async () => {
  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
  const root = mkdtempSync(join(tmpdir(), 'podium-open-csrf-'))
  let server: Awaited<ReturnType<typeof startServer>> | undefined
  try {
    process.env.PODIUM_STATE_DIR = root
    process.env.PODIUM_MODE = 'all-in-one'
    process.env.PODIUM_DEVELOPMENT = '1'
    process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
    delete process.env[DATABASE_URL_ENV]
    delete process.env.PODIUM_ALLOWED_ORIGINS
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        configVersion: 2,
        mode: 'all-in-one',
        persistence: 'systemd',
      }),
    )
    server = await startServer({
      port: 0,
      apiAndMachineInOneProcessForTests: true,
      skipSyncWorkerForTests: true,
    })
    const origin = `http://127.0.0.1:${server.port}`
    expect((await fetch(`${origin}/trpc/quota.refresh`)).status).toBe(403)
    expect(
      (
        await fetch(`${origin}/trpc/machines.pairingCode`, {
          method: 'POST',
          body: new FormData(),
        })
      ).status,
    ).toBe(415)
    const clients = await appClients(origin, fetch)
    await expect(clients.web.settings.viewer.query()).resolves.toBeDefined()
    await expect(clients.phoneWeb.settings.viewer.query()).resolves.toBeDefined()
    await expect(clients.cli.issues.list.query({})).resolves.toBeDefined()
  } finally {
    await server?.close()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
}, 120_000)
