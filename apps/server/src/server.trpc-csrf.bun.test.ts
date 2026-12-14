/** The real HTTP route must refuse CSRF before running a query or minting a pairing grant. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  }, 120_000)

  afterAll(async () => {
    await server?.close()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (stateDir) rmSync(stateDir, { recursive: true, force: true })
  }, 60_000)

  it('refuses a navigation to a side-effecting GET query without a preflighted header', async () => {
    const response = await send('quota.refresh?input=%7B%7D')
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 403 })
  })

  it('refuses a same-site multipart mutation', async () => {
    const response = await send('machines.pairingCode', {
      method: 'POST',
      headers: { origin: origin() },
      body: new FormData(),
    })
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 415 })
  })

  it('refuses a JSON mutation from a foreign origin', async () => {
    const response = await send('machines.pairingCode', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    })
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 403 })
  })
})
