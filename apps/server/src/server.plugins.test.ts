import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PluginMachineWorkspace, PluginWorkspace, PodiumPluginHooks } from './plugins'
import { startServer } from './server'
import type { DataComposition } from './workspace-composition'
import { workspaceOf } from './workspace-edge'

// The cloud plugin seam (docs/offline-sync-architecture.md §4 rule 2, issue
// #157): a private module composes in at build time via startServer plugins —
// the OSS tree ships none and never references cloud code by path. This test
// plugin exercises exactly what the seam promises: route registration on the
// live Hono app with the request's workspace from `workspaceOf`, config and role,
// and each workspace through `onWorkspace` / `onMachineWorkspace` (POD-8184).
// `register` offers no registry (POD-8095).
const priorStateDir = process.env.PODIUM_STATE_DIR!

describe('startServer plugin seam', () => {
  let stateDir: string
  let handle: Awaited<ReturnType<typeof startServer>>
  let seen: PodiumPluginHooks | undefined
  const registered: string[] = []
  // The per-workspace hooks (POD-8184), on the same path as in a server of many workspaces.
  const workspaces: PluginWorkspace[] = []
  const machineWorkspaces: PluginMachineWorkspace[] = []
  const workspaceLogins: unknown[] = []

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
          // Bound like any data route: its handler reads the request's workspace.
          entryPoints: [
            { transport: 'http', path: '/cloud/', binding: 'member', why: 'the test plugin route' },
          ],
          // Async on purpose: startServer must AWAIT registration before it listens.
          register: async (hooks) => {
            seen = hooks
            // @ts-expect-error `register` offers no registry: a plugin acts per workspace.
            void hooks.bus
            // @ts-expect-error `register` offers no registry modules either.
            void hooks.modules
            registered.push('test-cloud')
            hooks.hono.get('/cloud/ping', (c) =>
              c.json({ pong: true, workspace: workspaceOf<DataComposition>(c.req.raw).id }),
            )
          },
          onWorkspace: (workspace) => {
            workspaces.push(workspace)
            return workspace.events.on('auth.login', (event) => {
              workspaceLogins.push(event)
            })
          },
          onMachineWorkspace: (workspace) => {
            machineWorkspaces.push(workspace)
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
    expect(await res.json()).toEqual({ pong: true, workspace: handle.permanent?.data.id })
  })

  it('register is offered the app, config and role, and no registry', () => {
    expect(Object.keys(seen ?? {}).sort()).toEqual(['config', 'hono', 'role'])
    expect(seen?.role).toEqual({ hub: true })
    expect(seen?.config).toBeTypeOf('object')
  })

  it('the per-workspace hooks get the one workspace, once each', () => {
    const data = handle.permanent?.data
    expect(workspaces).toHaveLength(1)
    expect(workspaces[0]?.id).toBe(data?.id)
    expect(workspaces[0]?.services).toBe(data?.services)
    expect(workspaces[0]?.events).toBe(data?.events)
    expect(machineWorkspaces).toHaveLength(1)
    expect(machineWorkspaces[0]?.modules).toBe(handle.registry.modules)
    expect(machineWorkspaces[0]?.bus).toBe(handle.registry.bus)
  })

  it('plugins register in list order, awaited', () => {
    expect(registered).toEqual(['test-cloud', 'second'])
  })

  it('core surfaces are untouched by plugin registration', async () => {
    const health = await fetch(`http://127.0.0.1:${handle.port}/health`)
    expect(await health.text()).toBe('ok')
  })

  it("a self-hosted auth.login reaches the plugin through its workspace's events", async () => {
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
    expect(workspaceLogins).toEqual([{ userId: joined.memberId, delivery: 'cookie' }])
  })
})
