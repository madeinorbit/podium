import type { MobileWebIdentity } from '@podium/protocol'
import { CLIENT_WIRE_VERSION, MIN_CLIENT_WIRE_VERSION } from '@podium/protocol'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { liveCensus } from './live/live-census'
import { ProcessRuntimeHealth } from './runtime-health'
import { registerVersionRoute } from './server'
import { openTestStore } from './test-support/open-test-store'
import { countStatements } from './test-support/statement-count'

type VersionBody = {
  wireVersion: number
  appVersion: string
  instanceId: string
  minSupportedVersion: number
}

async function fetchVersion(
  instanceId = 'default',
  appVersion?: () => string,
): Promise<{ status: number; body: VersionBody }> {
  const app = new Hono()
  registerVersionRoute(app, { instanceId, ...(appVersion ? { appVersion } : {}) })
  const res = await app.request('/version')
  return { status: res.status, body: (await res.json()) as VersionBody }
}

describe('GET /version', () => {
  // Stripped-down route tests fall back to process.env.PODIUM_APP_VERSION; startServer
  // injects the source identity captured at boot. Save/restore the env around each test
  // so the global mutation cannot leak to sibling suites.
  let savedAppVersion: string | undefined
  let savedInstance: string | undefined
  beforeEach(() => {
    savedAppVersion = process.env.PODIUM_APP_VERSION
    savedInstance = process.env.PODIUM_INSTANCE
  })
  afterEach(() => {
    if (savedAppVersion === undefined) delete process.env.PODIUM_APP_VERSION
    else process.env.PODIUM_APP_VERSION = savedAppVersion
    if (savedInstance === undefined) delete process.env.PODIUM_INSTANCE
    else process.env.PODIUM_INSTANCE = savedInstance
  })

  it('reports the wire + app version as JSON', async () => {
    const { status, body } = await fetchVersion()
    expect(status).toBe(200)
    expect(body.wireVersion).toBe(CLIENT_WIRE_VERSION)
    expect(body.minSupportedVersion).toBe(MIN_CLIENT_WIRE_VERSION)
    expect(typeof body.appVersion).toBe('string')
    expect(body.instanceId).toBe('default')
  })

  it('keeps self-hosted update and pairing fields without sampling private load', async () => {
    const app = new Hono()
    const runtimeHealth = vi.fn(async () => {
      throw new Error('anonymous probe sampled load')
    })
    const processTotals = vi.fn(() => {
      throw new Error('anonymous probe sampled totals')
    })
    registerVersionRoute(app, {
      instanceId: 'default',
      installationId: 'installation',
      daemonConnected: () => true,
      runtimeHealth,
      processTotals,
    })
    const response = await app.request('/version')
    expect.soft(runtimeHealth).not.toHaveBeenCalled()
    expect.soft(processTotals).not.toHaveBeenCalled()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ installationId: 'installation', daemonConnected: true })
    expect(body).not.toHaveProperty('process')
    expect(body).not.toHaveProperty('runtime')
  })

  it('retains child readiness but confines socket counts to diagnostics', async () => {
    const app = new Hono()
    const child = { name: 'child', state: 'running' as const, ready: true, restarts: 0, sockets: 4 }
    const diagnostics = registerVersionRoute(app, {
      instanceId: 'default',
      sync: () => child,
      machine: () => child,
    })
    const body = await (await app.request('/version')).json()
    for (const name of ['machine', 'sync']) {
      expect(body).toHaveProperty(['components', name, 'ready'], true)
      expect(body).not.toHaveProperty(['components', name, 'sockets'])
      expect(await diagnostics()).toHaveProperty(['components', name, 'sockets'], 4)
    }
  })

  it('keeps hosted anonymous version build-only without statements', async () => {
    const store = await openTestStore(':memory:')
    const health = new ProcessRuntimeHealth({
      jobLag: () => store.database.jobs.lag('worker'),
      commandAge: () => store.database.runtimeCommandAge([store.workspaceId]),
      live: () => ({ liveWorkspaces: 1, sessionsInMemory: 2 }),
    })
    const deps = {
      hosted: true,
      instanceId: 'private-instance',
      installationId: 'private-installation',
      sourceDigest: () => 'private-source',
      appUrl: () => 'https://app.example.com',
      appVersion: () => '1.2.3',
      web: () => ({ present: true, digest: 'web-build' }),
      mobileWeb: () => ({ present: true, digest: 'phone-build' }),
      runtimeHealth: () => health.snapshot(),
      processTotals: () => ({
        holderId: 'private-holder',
        dataHost: {
          loaded: 1,
          loading: 0,
          draining: 0,
          loadsRunning: 0,
          loadsQueued: 0,
          loads: 1,
          drops: 0,
          refusals: {},
        },
        liveHost: null,
        registriesConstructed: 1,
        liveCensus: liveCensus(),
      }),
    }
    const app = new Hono()
    registerVersionRoute(app, deps)
    try {
      for (let request = 0; request < 2; request++) {
        const measured = await countStatements(store, async () => {
          const response = await app.request('/version')
          expect(response.status).toBe(200)
          return await response.json()
        })
        expect.soft(measured.statements, 'anonymous version database statements').toBe(0)
        expect.soft(measured.result).toEqual({
          wireVersion: CLIENT_WIRE_VERSION,
          minSupportedVersion: MIN_CLIENT_WIRE_VERSION,
          wireSchemaDigest: expect.any(String),
          appVersion: '1.2.3',
          instanceId: 'private-instance',
          sourceDigest: 'private-source',
          appUrl: 'https://app.example.com',
          web: { present: true, digest: 'web-build' },
          mobileWeb: { present: true, digest: 'phone-build' },
        })
      }
    } finally {
      health.close()
      await store.close()
    }
  })

  it('never evaluates private providers for hosted build probes', async () => {
    const privateRead = vi.fn(() => {
      throw new Error('private provider called')
    })
    const app = new Hono()
    registerVersionRoute(app, {
      hosted: true,
      instanceId: 'private-instance',
      runtimeHealth: privateRead,
      processTotals: privateRead,
      stableLink: privateRead,
      visibilityGrade: privateRead,
      updateTarget: privateRead,
      installKind: privateRead,
      daemonConnected: privateRead,
      backgroundWorker: privateRead,
      sync: privateRead,
      machine: privateRead,
      liveVersion: privateRead,
    })
    const response = await app.request('/version')
    expect(response.status).toBe(200)
    expect(Object.keys(await response.json()).sort()).toEqual([
      'appVersion',
      'instanceId',
      'minSupportedVersion',
      'wireSchemaDigest',
      'wireVersion',
    ])
    expect(privateRead).not.toHaveBeenCalled()
  })

  it('coalesces operator runtime samples for five seconds and refreshes on expiry', async () => {
    let now = 0
    const jobLag = vi.fn(async () => [])
    const commandAge = vi.fn(async () => [])
    const health = new ProcessRuntimeHealth({
      jobLag,
      commandAge,
      now: () => now,
      live: () => ({ liveWorkspaces: 1, sessionsInMemory: 2 }),
    })
    try {
      const [first, concurrent] = await Promise.all([health.diagnostics(), health.diagnostics()])
      expect(concurrent).toBe(first)
      now = 4999
      expect(await health.diagnostics()).toBe(first)
      expect(jobLag).toHaveBeenCalledTimes(1)
      expect(commandAge).toHaveBeenCalledTimes(1)
      now = 5000
      expect(await health.diagnostics()).not.toBe(first)
      expect(jobLag).toHaveBeenCalledTimes(2)
      expect(commandAge).toHaveBeenCalledTimes(2)
    } finally {
      health.close()
    }
  })

  it('retries an operator sample after a failed fill', async () => {
    const live = vi
      .fn(() => ({ liveWorkspaces: 0, sessionsInMemory: 0 }))
      .mockImplementationOnce(() => {
        throw new Error('sample failed')
      })
    const health = new ProcessRuntimeHealth({
      jobLag: async () => [],
      commandAge: async () => [],
      live,
    })
    try {
      await expect(health.diagnostics()).rejects.toThrow('sample failed')
      expect((await health.diagnostics()).load.liveWorkspaces).toBe(0)
      expect(live).toHaveBeenCalledTimes(2)
    } finally {
      health.close()
    }
  })

  it('names the installation when the server has one, and omits it otherwise (PDM-51)', async () => {
    const app = new Hono()
    registerVersionRoute(app, { instanceId: 'default', installationId: `pdm_${'a'.repeat(43)}` })
    const body = (await (await app.request('/version')).json()) as { installationId?: string }
    expect(body.installationId).toBe(`pdm_${'a'.repeat(43)}`)
    expect((await fetchVersion()).body).not.toHaveProperty('installationId')
  })

  it('advertises the installation public key next to the id, both-or-neither (POD-4533)', async () => {
    const app = new Hono()
    registerVersionRoute(app, {
      instanceId: 'default',
      installationId: `pdm_${'a'.repeat(43)}`,
      installationPublicKey: `ed25519:${'B'.repeat(43)}`,
    })
    expect(await (await app.request('/version')).json()).toMatchObject({
      installationId: `pdm_${'a'.repeat(43)}`,
      installationPublicKey: `ed25519:${'B'.repeat(43)}`,
    })
    // A key without its id advertises neither: a key alone is not an identity.
    const keyOnly = new Hono()
    registerVersionRoute(keyOnly, {
      instanceId: 'default',
      installationPublicKey: `ed25519:${'B'.repeat(43)}`,
    })
    const body = (await (await keyOnly.request('/version')).json()) as Record<string, unknown>
    expect(body).not.toHaveProperty('installationPublicKey')
  })

  it('reports the baked PODIUM_APP_VERSION as appVersion', async () => {
    process.env.PODIUM_APP_VERSION = '9.9.9'
    const { status, body } = await fetchVersion()
    expect(status).toBe(200)
    expect(body.appVersion).toBe('9.9.9')
    // Full contract shape stays intact alongside the baked version.
    expect(body.wireVersion).toBe(CLIENT_WIRE_VERSION)
    expect(body.minSupportedVersion).toBe(MIN_CLIENT_WIRE_VERSION)
  })

  it('reports the source identity captured by the server at boot', async () => {
    delete process.env.PODIUM_APP_VERSION
    const { body } = await fetchVersion('default', () => 'dev+abc1234')
    expect(body.appVersion).toBe('dev+abc1234')
  })

  it('reports the selected instance identity', async () => {
    process.env.PODIUM_INSTANCE = 'wrong-ambient-value'
    const { body } = await fetchVersion('blue')
    expect(body.instanceId).toBe('blue')
  })

  it("falls back to 'dev' when PODIUM_APP_VERSION is unset", async () => {
    delete process.env.PODIUM_APP_VERSION
    const { body } = await fetchVersion()
    expect(body.appVersion).toBe('dev')
  })

  /**
   * The phone website's checkout comes from here and nowhere else (POD-1980): a
   * page fetching `/mobile/podium-build.json` gets the same 404 whether the
   * export is stale-without-a-stamp or was never built, and Update needs those
   * two answered differently.
   */
  describe('the phone website it serves', () => {
    const versionWith = async (mobileWeb?: () => MobileWebIdentity) => {
      const app = new Hono()
      registerVersionRoute(app, { instanceId: 'default', ...(mobileWeb ? { mobileWeb } : {}) })
      return (await (await app.request('/version')).json()) as { mobileWeb?: MobileWebIdentity }
    }

    it('publishes the phone export and the commit it was built from', async () => {
      const body = await versionWith(() => ({ present: true, digest: '47a01e3' }))
      expect(body.mobileWeb).toEqual({ present: true, digest: '47a01e3' })
    })

    it('publishes a phone export that names no commit, so it can be called behind', async () => {
      const body = await versionWith(() => ({ present: true }))
      expect(body.mobileWeb).toEqual({ present: true })
    })

    it('says nothing at all when there is no phone website here', async () => {
      expect(await versionWith(() => ({ present: false }))).not.toHaveProperty('mobileWeb')
      expect(await versionWith()).not.toHaveProperty('mobileWeb')
    })

    it('answers the rest of the probe even when the disk read throws', async () => {
      const app = new Hono()
      registerVersionRoute(app, {
        instanceId: 'default',
        mobileWeb: () => {
          throw new Error('EIO')
        },
      })
      const res = await app.request('/version')
      expect(res.status).toBe(200)
      expect(await res.json()).not.toHaveProperty('mobileWeb')
    })
  })
})
