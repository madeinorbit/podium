import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type JobKindRef, NO_PAYLOAD } from './modules/jobs/kinds'
import { PlanLimitReached } from './plan-limits'
import type {
  PluginMachineWorkspace,
  PluginWorkspace,
  PodiumPluginHooks,
  WorkspaceLimits,
} from './plugins'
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
  const hookOrder: string[] = []
  let ping: JobKindRef<undefined>
  // The per-workspace hooks (POD-8184), on the same path as in a server of many workspaces.
  const workspaces: PluginWorkspace[] = []
  const machineWorkspaces: PluginMachineWorkspace[] = []
  const workspaceLogins: unknown[] = []
  // The plan's limits the plugin answers (POD-8439); none unless a case sets them.
  let limits: WorkspaceLimits | null = null
  const limitsAsked: string[] = []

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
          jobKinds: (kinds) => {
            hookOrder.push('jobKinds')
            ping = kinds.define({
              kind: 'test-cloud.ping',
              payload: NO_PAYLOAD,
              maxItems: 1,
              run: async () => 'done',
            })
          },
          // Bound like any data route: its handler reads the request's workspace.
          entryPoints: [
            { transport: 'http', path: '/cloud/', binding: 'member', why: 'the test plugin route' },
          ],
          // Async on purpose: startServer must AWAIT registration before it listens.
          register: async (hooks) => {
            hookOrder.push('register')
            await hooks.jobs.schedule(ping, {
              key: 'boot',
              payload: undefined,
              dueAt: 4_000_000_000_000,
            })
            seen = hooks
            // @ts-expect-error `register` offers no registry: a plugin acts per workspace.
            void hooks.bus
            // @ts-expect-error `register` offers no live services either.
            void hooks.live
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
          workspaceLimits: async (workspaceId) => {
            limitsAsked.push(workspaceId)
            return limits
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

  it('register is offered the app, config, role and jobs, and no registry', () => {
    // No workspace lifecycle either (POD-8490): a self-hosted process never suspends.
    expect(Object.keys(seen ?? {}).sort()).toEqual(['config', 'hono', 'jobs', 'role'])
    expect(Object.keys(seen?.jobs ?? {})).toEqual(['schedule'])
    expect(seen?.lifecycle).toBeUndefined()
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
    expect(machineWorkspaces[0]?.services).toBe(data?.services)
    expect(machineWorkspaces[0]?.live).toBe(handle.registry.live)
    expect(machineWorkspaces[0]?.bus).toBe(handle.registry.live.bus)
  })

  it('plugins register in list order, awaited', () => {
    expect(registered).toEqual(['test-cloud', 'second'])
  })

  it('declares kinds before register can schedule an install-level job', async () => {
    expect(hookOrder).toEqual(['jobKinds', 'register'])
    expect(await handle.database.jobs.get('', ping.kind, 'boot')).toMatchObject({
      lane: 'worker',
      dueAt: 4_000_000_000_000,
    })
  })

  it('fails boot for a kind outside the plugin prefix', async () => {
    await expect(
      startServer({
        port: 0,
        plugins: [
          {
            name: 'test',
            register: () => undefined,
            jobKinds: (kinds) =>
              void kinds.define({
                kind: 'other.ping',
                payload: NO_PAYLOAD,
                maxItems: 1,
                run: async () => 'done',
              }),
          },
        ],
      }),
    ).rejects.toThrow("plugin 'test': job kind 'other.ping' must start with 'test.'")
  })

  it('fails boot when two plugins define the same kind', async () => {
    const plugin = {
      name: 'test',
      register: () => undefined,
      jobKinds: (kinds: import('./plugins').PluginJobKinds) =>
        void kinds.define({
          kind: 'test.ping',
          payload: NO_PAYLOAD,
          maxItems: 1,
          run: async () => 'done',
        }),
    }
    await expect(startServer({ port: 0, plugins: [plugin, plugin] })).rejects.toThrow(
      "job kind 'test.ping' is defined twice",
    )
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

  it("the plugin's plan limits refuse an invitation and a pairing code past them", async () => {
    const data = handle.permanent?.data
    if (!data) throw new Error('no permanent workspace')
    const taken = (await data.identity.workspace.memberships.list()).filter(
      (m) => m.status === 'active' || m.status === 'invited',
    ).length
    const live = await data.store.machines.liveCount()
    limits = { members: taken, machines: live, upgradeUrl: 'https://plans.example/up' }
    try {
      await expect(
        data.identity.workspace.memberships.invite({
          actor: { system: 'host' },
          role: 'member',
          email: 'over-the-plan@example.com',
        }),
      ).rejects.toMatchObject({ code: 'plan-limit', seats: { allowed: taken, current: taken } })
      const refused = await data.services.machines.mintPairingCode({}).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(refused).toBeInstanceOf(PlanLimitReached)
      expect((refused as PlanLimitReached).body()).toEqual({
        code: 'plan_limit_reached',
        limit: 'machines',
        allowed: live,
        current: live,
        upgradeUrl: 'https://plans.example/up',
      })
      expect(new Set(limitsAsked)).toEqual(new Set([data.id]))
    } finally {
      limits = null
    }
  })
})
