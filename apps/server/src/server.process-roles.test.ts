import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseServerProcessRoles, type ServerProcessRole } from '@podium/runtime/config'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { JanitorHost, StartJanitorWorkerFn } from './janitor-host'
import { startServer } from './server'

/**
 * ONE BINARY, SEVERAL ROLES (POD-7332; POD-6954 design 4.1 and 4.12).
 *
 * A server process runs any mix of `api` (the HTTP app), `machine` (the client
 * request socket and daemon links) and `worker` (the janitor and every background
 * job). Naming none is those three, which is how every self-hosted server runs.
 * `sync` is the Sync process, a program of its own (POD-7766): `startServer`
 * refuses it, and so does any list that names it with another role.
 *
 * Each case boots a real server and asserts both halves of "exactly that
 * part": what answers on its listener, and which loops it started. Loops are
 * read twice over: the names the composition root reports as it starts them,
 * and the registry's own sweep timers, which a process without the worker role
 * must not create at all.
 */
const priorEnv = {
  stateDir: process.env.PODIUM_STATE_DIR,
  roles: process.env.PODIUM_SERVER_ROLES,
}

const ALL: readonly ServerProcessRole[] = ['api', 'machine', 'worker']

/** The registry's periodic sweeps (relay.ts): created only with the worker role. */
const REGISTRY_SWEEPS = [
  'messageSweep',
  'credentialExpirySweep',
  'queuedInputSweep',
  'pendingUploadSweep',
] as const

function fakeJanitor(): JanitorHost {
  return {
    progressVersion: () => 1,
    state: () => 'running',
    reason: () => undefined,
    close: async () => {},
  }
}

describe('server process roles', () => {
  let stateDir: string
  let handle: Awaited<ReturnType<typeof startServer>> | undefined
  let janitorStarts: number

  const janitor: StartJanitorWorkerFn = async () => {
    janitorStarts += 1
    return fakeJanitor()
  }

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-server-roles-'))
    process.env.PODIUM_STATE_DIR = stateDir
    delete process.env.PODIUM_SERVER_ROLES
    janitorStarts = 0
  })

  afterEach(async () => {
    await handle?.close()
    handle = undefined
    for (const [key, value] of [
      ['PODIUM_STATE_DIR', priorEnv.stateDir],
      ['PODIUM_SERVER_ROLES', priorEnv.roles],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(stateDir, { recursive: true, force: true })
  })

  async function boot(
    roles?: readonly string[],
    extra: Pick<Parameters<typeof startServer>[0] & object, 'backgroundWorker'> = {},
  ): Promise<NonNullable<typeof handle>> {
    handle = await startServer({
      port: 0,
      janitorWorkerForTests: janitor,
      ...(roles ? { roles } : {}),
      ...extra,
    })
    return handle
  }

  /**
   * A stand-in for the background worker child (POD-7291): a process that idles until it is
   * stopped. The supervisor starts it as it would the real one; what the child runs is
   * `background-jobs.core-process.bun.test.ts`'s.
   */
  const STUB_CHILD = {
    command: () => ({
      file: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      env: { PATH: process.env.PATH ?? '' },
    }),
  }

  const url = (path: string): string => `http://127.0.0.1:${handle?.port}${path}`

  /** What the listener answers for each role's surface. */
  async function surfaces(): Promise<{
    health: number
    api: number
    machine: number
    feed: number
    worker: number
  }> {
    const health = (await fetch(url('/health'))).status
    // The api: the HTTP app's own version route.
    const api = (await fetch(url('/version'))).status
    // Machine: a socket path asked without the capability it needs is refused by
    // the socket plane itself (426), never by the HTTP app.
    const machine = (await fetch(url('/client'))).status
    // The Sync process's socket path is never this process's (POD-7766).
    const feed = (await fetch(url('/feed'))).status
    // The worker: the janitor's maintenance channel refuses a missing credential.
    const worker = (
      await fetch(url('/maintenance/handshake'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).status
    return { health, api, machine, feed, worker }
  }

  /** Wait for the parts that start after the handle resolves (the janitor). */
  async function settled(server: NonNullable<typeof handle>, part?: string): Promise<void> {
    const deadline = Date.now() + 5_000
    while (part !== undefined && !server.started().has(part) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // A janitor start is awaited off the listen path; give a non-start the same window.
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  /** Every started part belongs to a role this process runs. */
  function expectOnlyRoles(server: NonNullable<typeof handle>, roles: readonly string[]): void {
    for (const part of server.started()) {
      const owner = part.split('.')[0] as string
      if (owner === 'listener') continue
      expect(roles, `'${part}' started in a process running ${roles.join(',')}`).toContain(owner)
    }
  }

  function registrySweeps(server: NonNullable<typeof handle>): Record<string, boolean> {
    const fields = server.registry as unknown as Record<string, unknown>
    return Object.fromEntries(REGISTRY_SWEEPS.map((name) => [name, fields[name] !== undefined]))
  }

  it('runs every role when none is named: the self-hosted default, its background jobs in one child', async () => {
    // The child is what a server with no role list starts outside a test runner (POD-7291).
    const server = await boot(undefined, { backgroundWorker: STUB_CHILD })
    await settled(server, 'worker.janitor')
    await settled(server, 'worker.backgroundWorker')
    expect([...server.roles].sort()).toEqual([...ALL].sort())
    expect(await surfaces()).toEqual({
      health: 200,
      api: 200,
      machine: 426,
      feed: 404,
      worker: 401,
    })
    for (const part of [
      'listener',
      'api.http',
      'machine.sockets',
      'worker.janitor',
      'worker.identitySweep',
      'machine.messaging',
      'worker.snapshotCatalogue',
      'worker.updateTargetRefresh',
      'worker.tempFileSweep',
    ]) {
      expect(server.started(), part).toContain(part)
    }
    // Lane `worker` of the background jobs runs in the child, not on this process's loop.
    expect(server.started()).toContain('worker.backgroundWorker')
    expect(server.started()).not.toContain('worker.jobs')
    expect(server.jobs().backgroundWorker?.name).toBe('background worker')
    expect(janitorStarts).toBe(1)
    expect(server.localDaemonLink).toBeDefined()
    expect(server.registry.backgroundWork).toBe(true)
    expect(Object.values(registrySweeps(server))).toEqual(REGISTRY_SWEEPS.map(() => true))
  })

  it('api alone serves the HTTP app and starts no socket plane and no background work', async () => {
    const server = await boot(['api'])
    await settled(server)
    expect([...server.roles]).toEqual(['api'])
    expect(await surfaces()).toMatchObject({ health: 200, api: 200, feed: 404, worker: 404 })
    // No socket plane: `/client` is not upgraded here.
    expect((await surfaces()).machine).not.toBe(426)
    expect(server.started()).toContain('listener')
    expect(server.started()).toContain('api.http')
    expectOnlyRoles(server, ['api'])
    expect(janitorStarts).toBe(0)
    expect(server.localDaemonLink).toBeUndefined()
    expect(server.registry.backgroundWork).toBe(false)
    expect(Object.values(registrySweeps(server))).toEqual(REGISTRY_SWEEPS.map(() => false))
  })

  it('machine alone accepts /client, /daemon and /machine, refuses /feed, and answers no HTTP route but /health', async () => {
    const server = await boot(['machine'])
    await settled(server)
    expect(await surfaces()).toEqual({
      health: 200,
      api: 404,
      machine: 426,
      feed: 404,
      worker: 404,
    })
    expect((await fetch(url('/trpc/auth.status'))).status).toBe(404)
    expect(server.started()).toContain('listener')
    expect(server.started()).toContain('machine.sockets')
    expect(server.started()).toContain('machine.messaging')
    expectOnlyRoles(server, ['machine'])
    expect(janitorStarts).toBe(0)
    // The in-process daemon link is a daemon link: the machine role's.
    expect(server.localDaemonLink).toBeDefined()
    expect(server.registry.backgroundWork).toBe(false)
    expect(Object.values(registrySweeps(server))).toEqual(REGISTRY_SWEEPS.map(() => false))
  })

  it('worker alone runs the janitor, the sweeps and the background jobs behind a loopback-only listener', async () => {
    const server = await boot(['worker'])
    await settled(server, 'worker.janitor')
    await settled(server, 'worker.jobs')
    expect(await surfaces()).toEqual({
      health: 200,
      api: 404,
      machine: 404,
      feed: 404,
      worker: 401,
    })
    // No public port: the listener is the janitor's private channel.
    expect(server.started()).toContain('listener.loopback')
    expect(server.started()).not.toContain('listener')
    for (const part of [
      'worker.janitor',
      'worker.identitySweep',
      'worker.updateTargetRefresh',
      'worker.tempFileSweep',
      // POD-7291: a worker-only process runs lane `worker` of the background jobs itself.
      'worker.jobs',
    ]) {
      expect(server.started(), part).toContain(part)
    }
    // ... and starts no background worker child.
    expect(server.started()).not.toContain('worker.backgroundWorker')
    expectOnlyRoles(server, ['worker'])
    expect(janitorStarts).toBe(1)
    expect(server.localDaemonLink).toBeUndefined()
    expect(server.registry.backgroundWork).toBe(true)
    expect(Object.values(registrySweeps(server))).toEqual(REGISTRY_SWEEPS.map(() => true))
  })

  it('reads PODIUM_SERVER_ROLES when the root names none; an explicit list wins', async () => {
    process.env.PODIUM_SERVER_ROLES = 'machine'
    const fromEnv = await boot()
    expect([...fromEnv.roles]).toEqual(['machine'])
    await fromEnv.close()
    handle = undefined
    const explicit = await boot(['api', 'worker'])
    expect([...explicit.roles].sort()).toEqual(['api', 'worker'])
  })

  it('an explicit list of every role runs machine-link jobs without a child', async () => {
    // Only a worker-only process runs lane `worker` when roles are named; this one warns.
    const server = await boot(['api', 'machine', 'worker'])
    await settled(server, 'worker.janitor')
    await settled(server, 'worker.machineLinkJobs')
    expect(server.started()).not.toContain('worker.jobs')
    expect(server.started()).not.toContain('worker.backgroundWorker')
    expect(server.jobs().runners.map((runner) => runner.lane)).toEqual(['machine-link'])
  })

  it('refuses to boot a role it does not know or does not have', async () => {
    await expect(startServer({ port: 0, roles: ['api', 'cache'] })).rejects.toThrow(
      /unknown server role 'cache'/,
    )
    await expect(startServer({ port: 0, roles: ['room'] })).rejects.toThrow(
      /'room' role is not in this build/,
    )
    process.env.PODIUM_SERVER_ROLES = 'worker,'
    expect([...parseServerProcessRoles(process.env.PODIUM_SERVER_ROLES)]).toEqual(['worker'])
  })

  it('refuses sync with another role, naming machine, and leaves sync alone to startServerProcess (POD-7766)', async () => {
    for (const list of ['api,sync', 'sync,worker', 'machine,sync', 'api,sync,worker']) {
      expect(() => parseServerProcessRoles(list), list).toThrow(/'machine'/)
    }
    expect([...parseServerProcessRoles('sync')]).toEqual(['sync'])
    await expect(startServer({ port: 0, roles: ['api', 'sync'] })).rejects.toThrow(/'machine'/)
    await expect(startServer({ port: 0, roles: ['sync'] })).rejects.toThrow(/startServerProcess/)
  })
})
