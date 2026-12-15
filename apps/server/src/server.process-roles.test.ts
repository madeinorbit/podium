import { mkdtempSync, rmSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asWorkspaceId } from '@podium/model'
import { parseServerProcessRoles, type ServerProcessRole } from '@podium/runtime/config'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NO_PAYLOAD } from './modules/jobs/kinds'
import { PortInUseError, startServer } from './server'

/**
 * ONE BINARY, SEVERAL ROLES (POD-7332; POD-6954 design 4.1 and 4.12).
 *
 * A server process runs a mix of `api` (the HTTP app), `machine` (the client
 * request socket and daemon links) and `worker` (background jobs), never `api`
 * with `machine` (POD-8168). Naming none is `api` and `worker`: a self-hosted
 * server runs its machine role in a child of its own
 * (`server.machine-child.bun.test.ts`), which a test runner does not start.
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
const DEFAULT: readonly ServerProcessRole[] = ['api', 'worker']

describe('server process roles', () => {
  let stateDir: string
  let handle: Awaited<ReturnType<typeof startServer>> | undefined

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-server-roles-'))
    process.env.PODIUM_STATE_DIR = stateDir
    delete process.env.PODIUM_SERVER_ROLES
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
    extra: Pick<
      Parameters<typeof startServer>[0] & object,
      | 'backgroundWorker'
      | 'plugins'
      | 'apiAndMachineInOneProcessForTests'
      | 'idleDropMs'
      | 'port'
      | 'host'
    > = {},
  ): Promise<NonNullable<typeof handle>> {
    handle = await startServer({
      port: 0,
      skipSyncWorkerForTests: true,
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
    // The retired private maintenance route is absent under every role.
    const worker = (
      await fetch(url('/maintenance/handshake'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).status
    return { health, api, machine, feed, worker }
  }

  /** Wait for the parts that start after the handle resolves. */
  async function settled(server: NonNullable<typeof handle>, part?: string): Promise<void> {
    const deadline = Date.now() + 5_000
    while (part !== undefined && !server.started().has(part) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // Job startup is off the listen path; give a non-start the same window.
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

  it.each(ALL)('declares plugin kinds before register, once in role %s', async (role) => {
    const calls: string[] = []
    let ping: import('./modules/jobs/kinds').JobKindRef<undefined>
    const server = await boot([role], {
      backgroundWorker: 'off',
      plugins: [
        {
          name: 'test',
          jobKinds: (kinds) => {
            calls.push('jobKinds')
            ping = kinds.define({
              kind: 'test.ping',
              payload: NO_PAYLOAD,
              maxItems: 1,
              run: async () => 'done',
            })
          },
          register: async ({ jobs }) => {
            calls.push('register')
            await jobs.schedule(ping, { key: 'boot', payload: undefined, dueAt: 4_000_000_000_000 })
          },
        },
      ],
    })
    await settled(server)
    expect(calls).toEqual(['jobKinds', 'register'])
    expect(await server.database.jobs.get('', 'test.ping', 'boot')).toMatchObject({
      lane: 'worker',
    })
  })

  it('runs api and worker when none is named: the self-hosted default, its background jobs in one child', async () => {
    // The child is what a server with no role list starts outside a test runner (POD-7291).
    const server = await boot(undefined, { backgroundWorker: STUB_CHILD })
    await settled(server, 'worker.backgroundWorker')
    expect([...server.roles].sort()).toEqual([...DEFAULT].sort())
    const answered = await surfaces()
    expect(answered).toMatchObject({ health: 200, api: 200, feed: 404, worker: 404 })
    // The socket plane is the machine child's: this process upgrades nothing.
    expect(answered.machine).not.toBe(426)
    for (const part of [
      'listener',
      'api.http',
      'worker.signInCarryOverSweep',
      'worker.snapshotCatalogue',
      'worker.tempFileSweep',
    ]) {
      expect(server.started(), part).toContain(part)
    }
    expect(server.started()).not.toContain('machine.sockets')
    expect(server.started()).not.toContain('machine.updateTargetRefresh')
    // Lane `worker` of the background jobs runs in the child, not on this process's loop.
    expect(server.started()).toContain('worker.backgroundWorker')
    expect(server.started()).not.toContain('worker.jobs')
    expect(server.jobs().backgroundWorker?.name).toBe('background worker')
    // No session object in the parent (POD-8102, POD-8168): no live composition, no registry.
    expect(server.permanent?.data).toBeDefined()
    expect(server.permanent?.live).toBeUndefined()
    expect(server.hosts.live).toBeUndefined()
    expect(() => server.registry).toThrow()
    expect(server.started()).not.toContain('worker.identityChanges')
  })

  it('the test option runs api and machine in one process: every loop, no message sweep', async () => {
    const server = await boot(undefined, {
      backgroundWorker: STUB_CHILD,
      apiAndMachineInOneProcessForTests: true,
    })
    await settled(server, 'worker.backgroundWorker')
    expect([...server.roles].sort()).toEqual([...ALL].sort())
    expect(await surfaces()).toEqual({
      health: 200,
      api: 200,
      machine: 426,
      feed: 404,
      worker: 404,
    })
    expect(server.started()).toContain('machine.sockets')
    // The update target's refresh runs on the permanent live composition (POD-8102).
    expect(server.started()).toContain('machine.updateTargetRefresh')
    // The loops of a live composition run with the machine role (POD-8102).
    expect(server.registry.liveLoops).toBe(true)
    expect(
      (server.registry as unknown as Record<string, unknown>).credentialExpirySweep,
    ).toBeUndefined()
    expect(
      (server.registry as unknown as Record<string, unknown>).pendingUploadSweep,
    ).toBeUndefined()
    // No role keeps a message sweep: waiting mail is the `messages.deliver` job's (POD-7917).
    expect((server.registry as unknown as Record<string, unknown>).messageSweep).toBeUndefined()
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
    // An api process calls the pipe but never listens on it (POD-8030).
    expect(server.started()).not.toContain('machine.queryPipe')
    expectOnlyRoles(server, ['api'])
    // An api process holds the workspace's data composition and no session object (POD-8102).
    expect(server.permanent?.data).toBeDefined()
    expect(server.permanent?.live).toBeUndefined()
    expect(server.hosts.live).toBeUndefined()
    expect(() => server.registry).toThrow()
  })

  it('machine alone accepts /client, /daemon and /machine, refuses /feed, and answers no HTTP route but /health', async () => {
    const server = await boot(['machine'])
    await settled(server)
    expect(await surfaces()).toEqual({
      health: 200,
      // `/version` is every role's (POD-8102); the HTTP app is not.
      api: 200,
      machine: 426,
      feed: 404,
      worker: 404,
    })
    expect((await fetch(url('/trpc/auth.status'))).status).toBe(404)
    expect(server.started()).toContain('listener')
    expect(server.started()).toContain('machine.sockets')
    // The pipe other processes pass machine queries over (POD-8030); `/machine-query` is not a
    // path of the public listener.
    expect(server.started()).toContain('machine.queryPipe')
    expect((await fetch(url('/machine-query'), { method: 'POST', body: '{}' })).status).toBe(404)
    expectOnlyRoles(server, ['machine'])
    // The loops run where the links are: the machine role's (POD-8102).
    expect(server.registry.liveLoops).toBe(true)
  })

  it('worker health honors a requested port even when the host requests a network listener', async () => {
    const reservation = createServer()
    await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve))
    const port = (reservation.address() as AddressInfo).port
    await new Promise<void>((resolve, reject) =>
      reservation.close((error) => (error ? reject(error) : resolve())),
    )
    const server = await boot(['worker'], { port, host: '0.0.0.0' })
    expect(server.port).toBe(port)
    expect((await fetch(url('/ready'))).status).toBe(200)
    expect(server.started()).toContain('listener.loopback')
    expect(server.started()).not.toContain('listener')
    expect((await fetch(url('/trpc/auth.status'))).status).toBe(404)
  })

  it('worker health refuses an occupied requested port instead of silently choosing another', async () => {
    const reservation = createServer()
    await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve))
    try {
      const port = (reservation.address() as AddressInfo).port
      await expect(boot(['worker'], { port })).rejects.toMatchObject({
        name: PortInUseError.name,
        port,
      })
    } finally {
      await new Promise<void>((resolve, reject) =>
        reservation.close((error) => (error ? reject(error) : resolve())),
      )
    }
  })

  it('worker alone runs the sweeps and background jobs behind a loopback-only listener', async () => {
    let entered = false
    let releaseJob = () => {}
    const finishJob = new Promise<void>((resolve) => {
      releaseJob = resolve
    })
    let workspaceJob: import('./modules/jobs/kinds').JobKindRef<undefined>
    const server = await boot(['worker'], {
      idleDropMs: 0,
      plugins: [
        {
          name: 'worker-workspace-hold',
          jobKinds: (kinds) => {
            workspaceJob = kinds.define({
              kind: 'worker-workspace-hold.workspace',
              payload: NO_PAYLOAD,
              maxItems: 1,
              run: async () => {
                entered = true
                await finishJob
                return 'done'
              },
            })
          },
          register: async ({ jobs }) => {
            await jobs.schedule(workspaceJob, {
              key: 'held-workspace',
              workspaceId: asWorkspaceId('local'),
              payload: undefined,
            })
          },
        },
      ],
    })
    try {
      await settled(server, 'worker.jobs')
      expect(await surfaces()).toEqual({
        health: 200,
        // `/version` is every role's (POD-8102); the HTTP app is not.
        api: 200,
        machine: 404,
        feed: 404,
        worker: 404,
      })
      expect((await fetch(url('/trpc/auth.status'))).status).toBe(404)
      // No public port: only the health listener is exposed.
      expect(server.started()).toContain('listener.loopback')
      expect(server.started()).not.toContain('listener')
      for (const part of [
        'worker.tempFileSweep',
        // POD-7291: a worker-only process runs lane `worker` of the background jobs itself.
        'worker.jobs',
      ]) {
        expect(server.started(), part).toContain(part)
      }
      // ... and starts no background worker child.
      expect(server.started()).not.toContain('worker.backgroundWorker')
      expectOnlyRoles(server, ['worker'])
      // Jobs acquire a data composition for their run (POD-8296), without a permanent
      // workspace or a live registry. Observe the hold before letting the job finish.
      expect(server.permanent).toBeUndefined()
      expect(server.hosts.live).toBeUndefined()
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 })
      expect(server.hosts.data.figures()).toContainEqual(
        expect.objectContaining({
          id: 'local',
          state: 'serving',
          holds: expect.objectContaining({ job: expect.any(Number) }),
        }),
      )
      expect(server.started()).not.toContain('worker.signInCarryOverSweep')
      expect(server.started()).not.toContain('machine.updateTargetRefresh')
      expect(server.started()).not.toContain('worker.identityChanges')
      const dropped: string[] = []
      const unlisten = server.hosts.data.onDropped((id) => dropped.push(id))
      try {
        releaseJob()
        await vi.waitFor(() => expect(dropped).toContain('local'), { timeout: 10_000 })
      } finally {
        unlisten()
      }
    } finally {
      releaseJob()
    }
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

  it('refuses api with machine, in a list and in the environment (POD-8168)', async () => {
    await expect(startServer({ port: 0, roles: ['api', 'machine'] })).rejects.toThrow(
      /never run in one process/,
    )
    process.env.PODIUM_SERVER_ROLES = 'machine,worker,api'
    await expect(startServer({ port: 0 })).rejects.toThrow(/never run in one process/)
    expect(() => parseServerProcessRoles('api,machine')).toThrow(/never run in one process/)
  })

  it('refuses inline background jobs outside tests', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    try {
      await expect(boot(['api', 'worker'], { backgroundWorker: 'inline' })).rejects.toThrow(
        /inline backgroundWorker is for tests only/,
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('runs no jobs in a combined serving process with named roles', async () => {
    // Only a worker-only process runs lane `worker` when roles are named; this one warns.
    const server = await boot(['worker'], { apiAndMachineInOneProcessForTests: true })
    expect([...server.roles].sort()).toEqual([...ALL].sort())
    await settled(server)
    expect(server.started()).not.toContain('worker.jobs')
    expect(server.started()).not.toContain('worker.backgroundWorker')
    expect(server.jobs().runners).toEqual([])
  })

  it('refuses to boot a role it does not know', async () => {
    await expect(startServer({ port: 0, roles: ['api', 'cache'] })).rejects.toThrow(
      /unknown server role 'cache'/,
    )
    // The live traffic is the `machine` role's: `room` is no role (POD-8095).
    process.env.PODIUM_SERVER_ROLES = 'room'
    await expect(startServer({ port: 0 })).rejects.toThrow(/unknown server role 'room'/)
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
