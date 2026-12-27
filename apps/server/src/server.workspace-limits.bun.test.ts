/**
 * WORKSPACE LIMITS AND THE LOAD GATE IN A SERVING PROCESS (POD-8093; design POD-8084), on each
 * store engine: one hosted process with every role, its limits set small, and twelve provisioned
 * workspaces it does not name.
 *
 * - acceptance 1, 2: six workspaces dialled at once never run more than two live loads; a caller
 *   that waits past the load wait is refused `workspace_loading` and served on a retry; every
 *   workspace is served and loaded once;
 * - acceptance 3: past six live workspaces a new one is refused `server_at_capacity` while the
 *   six keep answering; an idle one gives its place;
 * - acceptance 4: wrong-key dials of every workspace load nothing live and never enter the gate;
 *   after ten from one address, that address is refused `429 admission_refused` before any
 *   statement runs, and a caller from another address is not;
 * - acceptance 8: `/operator/version` carries the process's totals and limits, never a workspace id.
 *
 * The gate's timing at scale (400 workspaces), the socket limits, the read leases and the byte
 * share are proved by workspace-host.test.ts, wsServer.client-auth.test.ts,
 * scheduler-read-leases.test.ts and ordered-client-send.pump.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import WebSocket from 'ws'
import { liveDial } from './test-support/live-dial'
import { operatorFetch } from './test-support/many-workspaces/operator-fetch'
import type { HoldReason, Hosted, HostRefusal, WorkspaceHost } from './workspace-host'

const { startServer } = await import('./server')
const { startSyncProcess } = await import('./sync-process')
const { SessionRegistry } = await import('./live/relay')
const { DATABASE_URL_ENV, StoreDatabase, storeLocation } = await import('./store')
const { bunPgTestDatabase } = await import('./test-support/pg-test-host')
const { probeStatements } = await import('./store/executor/statement-probe')

const IDS: readonly WorkspaceId[] = Array.from({ length: 12 }, (_, i) =>
  asWorkspaceId(`ws_limits_${String(i).padStart(2, '0')}`),
)
const LIMITS = {
  loadConcurrency: 2,
  maxLoaded: 6,
  clientSockets: 200,
  daemonLinks: 100,
  httpRequests: 8,
}
/** Short, so that callers of a queued load are refused and retry within the test. */
const LOAD_WAIT_MS = 40

const until = async (check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Retry the same queued or running load within the fixture's setup/test budget. */
async function acquire<C extends Hosted>(
  host: WorkspaceHost<C>,
  id: WorkspaceId,
  why: HoldReason,
  refused: string[] = [],
) {
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      return await host.acquire(id, why)
    } catch (error) {
      const code = (error as HostRefusal).code
      refused.push(code)
      if (code !== 'workspace_loading' || Date.now() >= deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`a hosted process with small workspace limits (${engine})`, () => {
    const prior = {
      stateDir: process.env.PODIUM_STATE_DIR,
      databaseUrl: process.env[DATABASE_URL_ENV],
      mode: process.env.PODIUM_MODE,
      polling: process.env.PODIUM_UPDATE_FEED_POLLING,
      development: process.env.PODIUM_DEVELOPMENT,
      operatorTokens: process.env.PODIUM_OPERATOR_TOKENS,
    }
    let stateDir: string
    let database: Awaited<ReturnType<typeof bunPgTestDatabase>> | undefined
    let server: Awaited<ReturnType<typeof startServer>>
    const origin = () => `http://127.0.0.1:${server.port}`
    const proxied = (workspaceId: string, address = '198.51.100.1') => ({
      'x-forwarded-proto': 'https',
      'x-forwarded-for': address,
      'Podium-Workspace-Id': workspaceId,
    })
    const live = () => {
      const host = server.hosts.live
      if (!host) throw new Error('this process has no live host')
      return host
    }
    const acquireLive = (id: WorkspaceId, refused: string[] = []) =>
      acquire(live(), id, 'client-socket', refused)
    /** Auth and caller-routing probes start after data loads, outside their 40 ms wait. */
    const withData = async <T>(id: WorkspaceId, run: () => Promise<T>): Promise<T> => {
      const held = await acquire(server.hosts.data, id, 'request')
      try {
        return await run()
      } finally {
        held.release({ linger: false })
      }
    }
    /** Drain every live workspace, then every data composition once no live one holds it. */
    const dropAll = async () => {
      for (const id of live().loadedIds()) await live().drain(id, 'moved')
      await until(() => {
        const counts = live().counts()
        return counts.loaded + counts.loading + counts.draining === 0
      }, 'the live host is empty')
      for (const id of server.hosts.data.loadedIds()) await server.hosts.data.drain(id, 'moved')
    }

    beforeAll(async () => {
      stateDir = mkdtempSync(join(tmpdir(), `podium-limits-${engine}-`))
      process.env.PODIUM_STATE_DIR = stateDir
      process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
      process.env.PODIUM_MODE = 'server'
      process.env.PODIUM_DEVELOPMENT = '1'
      process.env.PODIUM_OPERATOR_TOKENS = JSON.stringify({
        test_operator: 'hosted-test-operator-token-with-32-characters',
      })
      if (engine === 'pg') {
        database = await bunPgTestDatabase()
        process.env[DATABASE_URL_ENV] = database.url
      } else delete process.env[DATABASE_URL_ENV]
      const [first, ...rest] = IDS as [WorkspaceId, ...WorkspaceId[]]
      const provisioning = await StoreDatabase.open(storeLocation(), null, { bootWorkspace: first })
      for (const id of rest) await provisioning.provisionWorkspace(id)
      // SQLite migrations and the PG test template contain legacy install secrets.
      // A hosted process requires envelopes before it starts; this provisioner owns them.
      await provisioning.sealInstallSecrets()
      await provisioning.close()
      server = await startServer({
        port: 0,
        mode: 'hosted',
        // One process holds the hosted edge and the workspaces it loads (POD-8647): a test's
        // shape; a deployment runs them in separate pools.
        apiAndMachineInOneProcessForTests: true,
        identityWithoutSeamForTests: true,
        trustedProxyHops: 1,
        idleDropMs: 60_000,
        skipSyncWorkerForTests: true,
        workspaceLimits: LIMITS,
        // The test's 127.0.0.1 peer is in the router prefix; 127.0.0.2 is outside it.
        routerAddresses: ['127.0.0.0/31'],
        loadWaitMs: LOAD_WAIT_MS,
      })
      // Each workspace's first data load writes its one-time identity import marks; done here,
      // a refused dial later writes nothing.
      for (const id of IDS) {
        const held = await acquire(server.hosts.data, id, 'request')
        held.release({ linger: false })
      }
      await dropAll()
    }, 180_000)

    afterAll(async () => {
      await server?.close()
      await database?.drop()
      for (const [key, value] of [
        ['PODIUM_STATE_DIR', prior.stateDir],
        [DATABASE_URL_ENV, prior.databaseUrl],
        ['PODIUM_MODE', prior.mode],
        ['PODIUM_UPDATE_FEED_POLLING', prior.polling],
        ['PODIUM_DEVELOPMENT', prior.development],
        ['PODIUM_OPERATOR_TOKENS', prior.operatorTokens],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(stateDir, { recursive: true, force: true })
    }, 60_000)

    it('runs at most two live loads at once; a late caller is refused workspace_loading and served on retry', async () => {
      const loads = live().counts().loads
      const refusedBefore = live().counts().refusals.workspace_loading ?? 0
      // As many as the capacity: none is refused for it.
      const dialled = IDS.slice(0, LIMITS.maxLoaded)
      let mostRunning = 0
      let mostQueued = 0
      const sample = setInterval(() => {
        const counts = live().counts()
        mostRunning = Math.max(mostRunning, counts.loadsRunning)
        mostQueued = Math.max(mostQueued, counts.loadsQueued)
      }, 1)
      const refused: string[] = []
      try {
        const holds = await Promise.all(dialled.map((id) => acquireLive(id, refused)))
        expect(holds.map((hold) => hold.workspace.id)).toEqual([...dialled])
        for (const hold of holds) hold.release({ linger: false })
      } finally {
        clearInterval(sample)
      }
      console.log(
        `LOAD_GATE ${engine} mostRunning=${mostRunning} mostQueued=${mostQueued} refused=${refused.length}`,
      )
      expect(mostRunning).toBeLessThanOrEqual(LIMITS.loadConcurrency)
      expect(new Set(refused)).toEqual(new Set(refused.length ? ['workspace_loading'] : []))
      // Every workspace loaded once: a caller that gave up left its load in place.
      expect(live().counts().loads).toBe(loads + dialled.length)
      expect(live().counts().refusals.workspace_loading ?? 0).toBe(refusedBefore + refused.length)
      // A load whose callers had all given up idles for its idle time: drained here.
      await dropAll()
    }, 120_000)

    it('refuses a seventh live workspace server_at_capacity while the six keep answering; an idle one gives its place', async () => {
      const six = IDS.slice(0, 6)
      const holds = []
      for (const id of six) holds.push(await acquireLive(id))
      const before = live().counts().refusals.server_at_capacity ?? 0
      await expect(live().acquire(IDS[6] as WorkspaceId, 'client-socket')).rejects.toMatchObject({
        code: 'server_at_capacity',
      })
      expect(live().counts().refusals.server_at_capacity).toBe(before + 1)
      for (const id of six) {
        const response = await fetch(`${origin()}/auth/status`, { headers: proxied(id) })
        expect(response.status).toBe(200)
        await response.arrayBuffer()
      }
      expect(live().loaded(IDS[6] as WorkspaceId)).toBeUndefined()
      // The first one's socket leaves: it waits for its idle time, and the seventh takes its place.
      holds[0]?.release()
      const seventh = await acquireLive(IDS[6] as WorkspaceId)
      expect(live().loaded(IDS[0] as WorkspaceId)).toBeUndefined()
      expect(live().loadedIds()).toHaveLength(6)
      for (const hold of [...holds.slice(1), seventh]) hold.release({ linger: false })
      await dropAll()
    }, 60_000)

    it('loads nothing live for wrong-key dials and refuses an address past ten refusals before any statement', async () => {
      const registries = SessionRegistry.constructed
      const liveLoads = live().counts().loads
      let entered = 0
      const sample = setInterval(() => {
        const counts = live().counts()
        entered = Math.max(entered, counts.loadsRunning + counts.loadsQueued)
      }, 1)
      try {
        // One wrong-key dial of each workspace, each from its own address: none is counted
        // against another.
        for (const [i, id] of IDS.entries()) {
          const answer = await wrongKeyDial(proxied(id, `192.0.2.${i + 1}`))
          expect(answer.rejected).toBe('auth-failed')
        }
        // Ten from one address P, at several workspaces.
        const P = '203.0.113.7'
        for (let i = 0; i < 10; i++) {
          const answer = await wrongKeyDial(proxied(IDS[i % IDS.length] as string, P))
          expect(answer.rejected).toBe('auth-failed')
        }
        expect(SessionRegistry.constructed).toBe(registries)
        expect(live().counts().loads).toBe(liveLoads)
        expect(entered).toBe(0)
        // The eleventh, a socket or a request, is refused before anything is read.
        const statements: string[] = []
        const detach = probeStatements(server.database, (observation) => {
          statements.push(observation.key)
        })
        let blockedDial: { status: number; body: string; retryAfter: string | undefined }
        let blockedRequest: Response
        try {
          blockedDial = await upgradeAnswer('/daemon', proxied(IDS[11] as string, P))
          blockedRequest = await fetch(`${origin()}/auth/status`, {
            headers: proxied(IDS[3] as string, P),
          })
        } finally {
          detach()
        }
        expect(statements).toEqual([])
        expect(blockedDial.status).toBe(429)
        expect(blockedDial.retryAfter).toBe('60')
        expect(blockedDial.body).toContain('admission_refused')
        expect(blockedRequest.status).toBe(429)
        expect(await blockedRequest.json()).toMatchObject({ error: 'admission_refused' })
        // A caller from another address Q reaches the same workspaces.
        const Q = '198.51.100.9'
        const fromQ = await withData(IDS[3] as WorkspaceId, () =>
          fetch(`${origin()}/auth/status`, {
            headers: proxied(IDS[3] as string, Q),
          }),
        )
        expect(fromQ.status).toBe(200)
        await fromQ.arrayBuffer()
        expect((await wrongKeyDial(proxied(IDS[11] as string, Q))).rejected).toBe('auth-failed')
      } finally {
        clearInterval(sample)
      }
      expect(live().counts().loads).toBe(liveLoads)
      await dropAll()
    }, 60_000)

    it('reports the totals and limits on /operator/version and never a workspace id', async () => {
      // From outside the front's address: the front itself gets 404 for the operator paths.
      const response = await operatorFetch(`${origin()}/operator/version`, {
        headers: { authorization: 'Bearer hosted-test-operator-token-with-32-characters' },
      })
      expect(response.status).toBe(200)
      const text = await response.text()
      for (const id of IDS) expect(text).not.toContain(id)
      const body = JSON.parse(text) as {
        process: {
          liveHost: {
            loadsRunning: number
            loadsQueued: number
            loads: number
            drops: number
            refusals: Record<string, number>
          }
          limits: typeof LIMITS
          refusals: Record<string, number>
          admissionRefusalsRecorded: number
        }
      }
      expect(body.process.limits).toEqual(LIMITS)
      expect(body.process.liveHost.loadsRunning).toBe(0)
      expect(body.process.liveHost.loadsQueued).toBe(0)
      expect(body.process.liveHost.loads).toBeGreaterThanOrEqual(13)
      expect(body.process.liveHost.drops).toBeGreaterThanOrEqual(13)
      expect(body.process.liveHost.refusals.server_at_capacity).toBe(1)
      expect(body.process.refusals.admission_refused).toBe(2)
      expect(body.process.admissionRefusalsRecorded).toBe(IDS.length + 10 + 1)
    })

    it('uses forwarded callers only for socket peers inside the router prefix', async () => {
      const requestFrom = (peer: string, address: string, path: string) =>
        withData(
          IDS[0] as WorkspaceId,
          () =>
            new Promise<{ status: number; body: string }>((resolve, reject) => {
              const req = httpRequest({
                hostname: '127.0.0.1',
                port: server.port,
                localAddress: peer,
                path,
                headers: proxied(IDS[0] as string, address),
              })
              req.once('response', (incoming) => {
                let body = ''
                incoming.setEncoding('utf8')
                incoming.on('data', (chunk) => {
                  body += chunk
                })
                incoming.once('end', () => resolve({ status: incoming.statusCode ?? 0, body }))
                incoming.once('error', reject)
              })
              req.once('error', reject)
              req.end()
            }),
        )
      const P = '203.0.113.17'
      // An unknown hosted route requires membership; each anonymous request is an admission
      // refusal. Ten from the router block the forwarded caller, while its neighbour is served.
      for (let i = 0; i < 10; i++)
        expect((await requestFrom('127.0.0.1', P, '/router-prefix-probe')).status).toBe(401)
      const blocked = await requestFrom('127.0.0.1', P, '/auth/status')
      expect(blocked.status).toBe(429)
      expect(JSON.parse(blocked.body)).toMatchObject({ error: 'admission_refused' })
      expect((await requestFrom('127.0.0.1', '198.51.100.17', '/auth/status')).status).toBe(200)
      // An actual socket peer outside /31 cannot select P's blocked key with its header.
      expect((await requestFrom('127.0.0.2', P, '/auth/status')).status).toBe(200)
      // Its own failures all count against that peer even when each claims a different caller.
      for (let i = 0; i < 10; i++)
        expect(
          (await requestFrom('127.0.0.2', `192.0.2.${i + 1}`, '/router-prefix-probe')).status,
        ).toBe(401)
      const outside = await requestFrom('127.0.0.2', '198.51.100.18', '/auth/status')
      expect(outside.status).toBe(429)
      expect(JSON.parse(outside.body)).toMatchObject({ error: 'admission_refused' })
      expect((await requestFrom('127.0.0.1', '198.51.100.18', '/auth/status')).status).toBe(200)
      await dropAll()
    }, 60_000)

    it('refuses malformed router settings when either hosted process starts', async () => {
      const options = {
        port: 0,
        mode: 'hosted',
        identityWithoutSeamForTests: true,
        routerAddresses: ['fd00::/129'],
      } as const
      const message = 'PODIUM_ROUTER_ADDRESSES must contain IP addresses or CIDR prefixes'
      await expect(startServer(options)).rejects.toThrow(message)
      await expect(startSyncProcess({ ...options, location: storeLocation() })).rejects.toThrow(
        message,
      )
    })

    /** A `/daemon` dial whose first frame names a machine that is not enrolled. */
    async function wrongKeyDial(
      headers: Record<string, string>,
    ): Promise<{ rejected: string | undefined; code: number }> {
      return await withData(asWorkspaceId(headers['Podium-Workspace-Id'] as string), async () => {
        const socket = new WebSocket(liveDial(`ws://127.0.0.1:${server.port}/daemon`), { headers })
        let rejected: string | undefined
        socket.on('message', (raw) => {
          const frame = JSON.parse(raw.toString()) as { type?: string; reason?: string }
          if (frame.type === 'peerHelloRejected') rejected = frame.reason
        })
        socket.once('open', () =>
          socket.send(
            JSON.stringify({
              type: 'peerHello',
              credential: {
                kind: 'machineKey',
                machineHint: '00000000-0000-4000-8000-00000000dead',
              },
            }),
          ),
        )
        const code = await new Promise<number>((resolve) => {
          socket.once('close', (closeCode) => resolve(closeCode))
          socket.once('error', () => resolve(0))
        })
        return { rejected, code }
      })
    }

    /**
     * A socket upgrade answered with HTTP, read as the response it is: the raw upgrade request
     * sees the same boundary on every runner (Bun's `ws` has no `unexpected-response`).
     */
    function upgradeAnswer(
      path: string,
      headers: Record<string, string>,
    ): Promise<{ status: number; body: string; retryAfter: string | undefined }> {
      return new Promise((resolve, reject) => {
        const req = httpRequest({
          hostname: '127.0.0.1',
          port: server.port,
          path,
          headers: {
            ...headers,
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
            'Sec-WebSocket-Version': '13',
          },
        })
        req.once('response', (incoming) => {
          let body = ''
          incoming.setEncoding('utf8')
          incoming.on('data', (chunk) => {
            body += chunk
          })
          incoming.on('end', () =>
            resolve({
              status: incoming.statusCode ?? 0,
              body,
              retryAfter: incoming.headers['retry-after'] as string | undefined,
            }),
          )
        })
        req.once('upgrade', (_response, socket) => {
          socket.destroy()
          reject(new Error(`${path} was upgraded`))
        })
        req.once('error', reject)
        req.end()
      })
    }
  })
}
