import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PodiumPluginHooks } from './plugins'
import { startServer } from './server'

// The cloud plugin seam (docs/offline-sync-architecture.md §4 rule 2, issue
// #157): a private module composes in at build time via startServer plugins —
// the OSS tree ships none and never references cloud code by path. This test
// plugin exercises exactly what the seam promises: route registration on the
// live Hono app, and typed access to the composed modules/bus/config/role.
const priorStateDir = process.env.PODIUM_STATE_DIR!

describe('startServer plugin seam', () => {
  let stateDir: string
  let handle: Awaited<ReturnType<typeof startServer>>
  let seen: PodiumPluginHooks | undefined
  const registered: string[] = []
  const logins: unknown[] = []

  beforeAll(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-plugin-'))
    writeFileSync(
      join(stateDir, 'config.json'),
      JSON.stringify({ configVersion: 2, mode: 'all-in-one', persistence: 'systemd' }),
    )
    process.env.PODIUM_STATE_DIR = stateDir
    handle = await startServer({
      skipSyncWorkerForTests: true,
      port: 0,
      plugins: [
        {
          name: 'test-cloud',
          // Async on purpose: startServer must AWAIT registration before it listens.
          register: async (hooks) => {
            seen = hooks
            hooks.bus.on('auth.login', (event) => {
              logins.push(event)
            })
            registered.push('test-cloud')
            hooks.hono.get('/cloud/ping', async (c) =>
              c.json({
                pong: true,
                sessions: (await hooks.modules.sessions.listSessions(undefined, 'rpc')).length,
              }),
            )
          },
        },
        // Plugins run in order — the seam is a list, not a set.
        { name: 'second', register: () => void registered.push('second') },
      ],
    })
  })

  afterAll(async () => {
    await handle.close()
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(stateDir, { recursive: true, force: true })
  })

  it('a plugin-registered route is served by the running server', async () => {
    const res = await fetch(`http://127.0.0.1:${handle.port}/cloud/ping`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ pong: true, sessions: 0 })
  })

  it('hooks hand the plugin the LIVE composition, not copies', () => {
    expect(seen?.modules).toBe(handle.registry.modules)
    expect(seen?.bus).toBe(handle.registry.bus)
    expect(seen?.role).toEqual({ hub: true })
    expect(seen?.config).toBeTypeOf('object')
  })

  it('plugins register in list order, awaited', () => {
    expect(registered).toEqual(['test-cloud', 'second'])
  })

  it('core surfaces are untouched by plugin registration', async () => {
    const health = await fetch(`http://127.0.0.1:${handle.port}/health`)
    expect(await health.text()).toBe('ok')
  })

  it('forwards a self-hosted auth.login from the data composition to the plugin bus', async () => {
    const { invitation } = await handle.identity.memberships.invite({
      actor: { system: 'host' },
      role: 'member',
      email: 'observer@example.com',
    })
    const joined = await handle.identity.memberships.accept({
      token: invitation.token,
      account: {
        kind: 'new',
        name: 'Observer',
        email: 'observer@example.com',
        password: 'observer-password',
      },
    })
    const response = await fetch(`http://127.0.0.1:${handle.port}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'observer@example.com', password: 'observer-password' }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, memberId: joined.memberId })
    expect(logins).toEqual([{ userId: joined.memberId, delivery: 'cookie' }])
  })
})
