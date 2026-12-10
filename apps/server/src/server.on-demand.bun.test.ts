/**
 * WORKSPACES LOADED ON DEMAND (POD-8102; design POD-8084), in one hosted process with every role
 * and no workspace named, on each store engine:
 *
 * - `/version` reports process totals only: the hosts' counts, the holder id and how many
 *   registries were built, never a workspace id (design point 19, acceptance 9);
 * - an unknown workspace id is `404 workspace_not_served` and opens nothing (acceptance 9);
 * - a request naming a provisioned workspace loads its data composition, and it is dropped once
 *   idle (acceptance 9);
 * - a `/daemon` or `/machine` dial with a machine key that is not enrolled, a pairing frame with
 *   an unknown code and a `/client` dial by a non-member build no registry, load nothing live and
 *   leave no data composition behind, write nothing (the statement probe), and take no live hold
 *   of a workspace already live, whose idle time they therefore do not move (acceptance 4).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asWorkspaceId } from '@podium/model'
import WebSocket from 'ws'

const { startServer } = await import('./server')
const { SessionRegistry } = await import('./relay')
const { DATABASE_URL_ENV, StoreDatabase, storeLocation } = await import('./store')
const { bunPgTestDatabase } = await import('./test-support/pg-test-host')
const { probeStatements } = await import('./store/executor/statement-probe')

const A = asWorkspaceId('ws_on_demand_a')
const B = asWorkspaceId('ws_on_demand_b')
/** Short, so a drop is seen within the test; a refused caller never waits for it. */
const IDLE_DROP_MS = 200

const until = async (check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`a hosted process with no workspace named (${engine})`, () => {
    const prior = {
      stateDir: process.env.PODIUM_STATE_DIR,
      databaseUrl: process.env[DATABASE_URL_ENV],
      mode: process.env.PODIUM_MODE,
      polling: process.env.PODIUM_UPDATE_FEED_POLLING,
    }
    let stateDir: string
    let database: Awaited<ReturnType<typeof bunPgTestDatabase>> | undefined
    let server: Awaited<ReturnType<typeof startServer>>
    const origin = () => `http://127.0.0.1:${server.port}`
    const proxied = (workspaceId: string) => ({
      'x-forwarded-proto': 'https',
      'Podium-Workspace-Id': workspaceId,
    })

    beforeAll(async () => {
      stateDir = mkdtempSync(join(tmpdir(), `podium-on-demand-${engine}-`))
      process.env.PODIUM_STATE_DIR = stateDir
      process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
      process.env.PODIUM_MODE = 'server'
      if (engine === 'pg') {
        database = await bunPgTestDatabase()
        process.env[DATABASE_URL_ENV] = database.url
      } else delete process.env[DATABASE_URL_ENV]
      // Two provisioned workspaces; the server names neither.
      const provisioning = await StoreDatabase.open(storeLocation(), null, { bootWorkspace: A })
      await provisioning.provisionWorkspace(B)
      await provisioning.close()
      server = await startServer({
        port: 0,
        mode: 'hosted',
        trustedProxyHops: 1,
        idleDropMs: IDLE_DROP_MS,
        skipSyncWorkerForTests: true,
      })
    }, 120_000)

    afterAll(async () => {
      await server?.close()
      await database?.drop()
      for (const [key, value] of [
        ['PODIUM_STATE_DIR', prior.stateDir],
        [DATABASE_URL_ENV, prior.databaseUrl],
        ['PODIUM_MODE', prior.mode],
        ['PODIUM_UPDATE_FEED_POLLING', prior.polling],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(stateDir, { recursive: true, force: true })
    }, 60_000)

    it('holds nothing at start and reports process totals only on /version', async () => {
      expect(server.hosts.data.loadedIds()).toEqual([])
      expect(server.hosts.live?.loadedIds()).toEqual([])
      expect(server.permanent).toBeUndefined()
      const response = await fetch(`${origin()}/version`)
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).not.toContain(A)
      expect(text).not.toContain(B)
      const body = JSON.parse(text) as {
        process: {
          holderId: string
          dataHost: { loaded: number }
          liveHost: { loaded: number } | null
          registriesConstructed: number
        }
      }
      expect(body.process.dataHost.loaded).toBe(0)
      expect(body.process.liveHost?.loaded).toBe(0)
      expect(typeof body.process.holderId).toBe('string')
      expect(body.process.registriesConstructed).toBe(SessionRegistry.constructed)
    })

    it('answers an unknown workspace 404 workspace_not_served with one read and opens nothing', async () => {
      const loads = server.hosts.data.counts().loads
      const statements: string[] = []
      const detach = probeStatements(server.database, (observation) => {
        statements.push(observation.key)
      })
      let response: Response
      try {
        response = await fetch(`${origin()}/auth/status`, {
          headers: proxied('ws_on_demand_missing'),
        })
      } finally {
        detach()
      }
      expect(statements).toHaveLength(1)
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: 'workspace_not_served' })
      expect(server.hosts.data.counts().loads).toBe(loads)
      expect(server.hosts.data.loadedIds()).toEqual([])
    })

    it('loads a workspace on the first request naming it and drops it once idle', async () => {
      const loads = server.hosts.data.counts().loads
      const registries = SessionRegistry.constructed
      const response = await fetch(`${origin()}/sync/bootstrap`, { headers: proxied(B) })
      await response.arrayBuffer()
      expect(response.status).not.toBe(404)
      expect(server.hosts.data.counts().loads).toBe(loads + 1)
      // A request loads data only: no live composition, no registry.
      expect(server.hosts.live?.loaded(B)).toBeUndefined()
      expect(SessionRegistry.constructed).toBe(registries)
      await until(() => server.hosts.data.loaded(B) === undefined, 'B is dropped')
    })

    it('runs none of the start work of a self-hosted server (acceptance 15)', () => {
      // The update target refresh with the reconciler's boot sweep, and the lake conversion.
      expect(server.started().has('machine.updateTargetRefresh')).toBe(false)
      expect(server.started().has('worker.lakeConversion')).toBe(false)
    })

    it('loads once for concurrent first holders; a clean reload runs no recovery (acceptance 5, 9)', async () => {
      const live = server.hosts.live
      if (!live) throw new Error('this process has no live host')
      const loads = live.counts().loads
      const [one, two] = await Promise.all([
        live.acquire(B, 'client-socket'),
        live.acquire(B, 'client-socket'),
      ])
      expect(live.counts().loads).toBe(loads + 1)
      expect(one.workspace).toBe(two.workspace)
      expect(server.hosts.live?.loadedIds()).toEqual([B])
      expect(one.workspace.registry.recoveryPasses).toBe(0)
      one.release({ linger: false })
      two.release({ linger: false })
      await until(() => live.loaded(B) === undefined, 'B is dropped')
      expect(server.hosts.live?.loadedIds()).toEqual([])
      // Loaded again after a clean drop: a load, not a recovery.
      const again = await live.acquire(B, 'client-socket')
      expect(live.counts().loads).toBe(loads + 2)
      expect(again.workspace.registry.recoveryPasses).toBe(0)
      again.release({ linger: false })
      await until(() => live.loaded(B) === undefined, 'B is dropped again')
      await until(() => server.hosts.data.loaded(B) === undefined, 'B data is dropped')
    })

    describe('a caller refused before the live load', () => {
      const dial = async (
        path: '/daemon' | '/machine' | '/client',
        frame: unknown,
      ): Promise<{ frames: string[]; code: number; body?: string }> => {
        const socket = new WebSocket(`ws://127.0.0.1:${server.port}${path}`, {
          headers: proxied(A),
        })
        const frames: string[] = []
        socket.on('message', (raw) => frames.push(raw.toString()))
        return await new Promise((resolve, reject) => {
          socket.once('unexpected-response', (_request, response) => {
            const chunks: Buffer[] = []
            response.on('data', (chunk: Buffer) => chunks.push(chunk))
            response.on('end', () =>
              resolve({
                frames,
                code: response.statusCode ?? 0,
                body: Buffer.concat(chunks).toString(),
              }),
            )
          })
          socket.once('open', () => {
            if (frame !== undefined) socket.send(JSON.stringify(frame))
          })
          socket.once('close', (code) => resolve({ frames, code }))
          socket.once('error', (error) => {
            if (!socket.readyState) reject(error)
          })
        })
      }

      const refusedDials = async () => [
        await dial('/daemon', {
          type: 'peerHello',
          credential: {
            kind: 'machineKey',
            machineHint: '00000000-0000-4000-8000-00000000dead',
          },
        }),
        await dial('/machine', {
          type: 'peerHello',
          credential: {
            kind: 'machineKey',
            machineHint: '00000000-0000-4000-8000-00000000beef',
          },
        }),
        await dial('/daemon', {
          type: 'peerHello',
          credential: { kind: 'pairCode', code: 'NO-SUCH-CODE' },
        }),
      ]

      it('builds no registry, writes nothing and keeps no composition for a refused daemon or client', async () => {
        // A's first data load ever writes its one-time identity import marks (report.md,
        // "Writes that remain"); a refused dial after that writes nothing.
        await (await fetch(`${origin()}/sync/bootstrap`, { headers: proxied(A) })).arrayBuffer()
        await until(() => server.hosts.data.loaded(A) === undefined, 'A is dropped', 5_000)
        const registries = SessionRegistry.constructed
        const liveLoads = server.hosts.live?.counts().loads
        const writes: string[] = []
        const detach = probeStatements(server.database, (observation) => {
          // A statement that changes rows, whatever lane it ran in (a store's open check reads
          // in the write lane on SQLite).
          const sql = observation.sql
          const changes =
            /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql) ||
            (/^\s*WITH\b/i.test(sql) && /\b(INSERT|UPDATE|DELETE)\b/i.test(sql))
          if (changes) writes.push(observation.key)
        })
        let refusals: Awaited<ReturnType<typeof refusedDials>>
        let client: Awaited<ReturnType<typeof dial>>
        try {
          refusals = await refusedDials()
          // A non-member's client socket: refused at the upgrade, on the data composition.
          client = await dial('/client', undefined)
        } finally {
          detach()
        }
        expect(writes).toEqual([])
        for (const refusal of refusals) {
          if (refusal.body !== undefined)
            console.log(`REFUSED_UPGRADE ${refusal.code} ${refusal.body}`)
          expect({
            code: refusal.code,
            frames: refusal.frames.map((frame) => JSON.parse(frame)),
          }).toEqual({
            code: 1008,
            frames: [expect.objectContaining({ type: 'peerHelloRejected', reason: 'auth-failed' })],
          })
        }
        expect(client.code).toBeGreaterThanOrEqual(400)
        expect(SessionRegistry.constructed).toBe(registries)
        expect(server.hosts.live?.counts().loads).toBe(liveLoads)
        // Gone at once, not after the idle time: a refused caller admitted nobody.
        await until(() => server.hosts.data.loaded(A) === undefined, 'A is released', IDLE_DROP_MS)
      })

      it('takes no live hold of A when A is already live: its idle time is not moved', async () => {
        const live = server.hosts.live
        if (!live) throw new Error('this process has no live host')
        const held = await live.acquire(A, 'client-socket')
        const acquire = live.acquire.bind(live)
        let liveAcquires = 0
        live.acquire = async (...args) => {
          liveAcquires += 1
          return await acquire(...args)
        }
        try {
          await refusedDials()
          await dial('/client', undefined)
        } finally {
          live.acquire = acquire
          held.release({ linger: false })
        }
        expect(liveAcquires).toBe(0)
        await until(() => live.loaded(A) === undefined, 'A is dropped')
        await until(() => server.hosts.data.loaded(A) === undefined, 'A data is dropped')
      })
    })
  })
}
