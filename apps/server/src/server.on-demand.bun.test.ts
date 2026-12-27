/**
 * WORKSPACES LOADED ON DEMAND (POD-8102; design POD-8084), in one hosted API and machine process
 * and no workspace named, on each store engine:
 *
 * - `/operator/version` reports process totals only: the hosts' counts, the holder id and how many
 *   registries were built, never a workspace id (design point 19, acceptance 9);
 * - an unknown workspace id is `404 workspace_not_found` and opens nothing (acceptance 9);
 * - a request naming a provisioned workspace loads its data composition, and it is dropped once
 *   idle (acceptance 9);
 * - a `/daemon` or `/machine` dial with a machine key that is not enrolled, a pairing frame with
 *   an unknown code and a `/client` dial by a non-member build no registry, load nothing live and
 *   leave no data composition behind, write nothing (the statement probe), and take no live hold
 *   of a workspace already live, whose idle time they therefore do not move (acceptance 4).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asIssueId, asMachineId, asSessionId, asUserId, asWorkspaceId } from '@podium/model'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_REPO_ROOT_CHECK,
  type ClientSwitchTrace,
} from '@podium/protocol'
import type { LoopAccountingHandle } from '@podium/runtime/loop-accounting'
import { fixtureWriteScope } from '@podium/sync/testing'
import WebSocket from 'ws'
import { userCommandPrincipal } from './command-principal'
import { IN_PROCESS_DAEMON_LINK } from './gateway/daemon-link-kind'
import {
  MobileClientVersions,
  type MobileVersionFile,
  mobileVersionHistory,
} from './gateway/mobile-client-versions'
import { perfPrincipal } from './modules/perf/principal'
import { DEPLOYMENT, perf } from './modules/perf/registry'
import { Session } from './modules/sessions/session'
import { appRouter } from './router'
import { serverCapabilities } from './server-mode'
import { memberFacts } from './store/fixtures/test-support'
import { issueRowFixture } from './test-support/issue-row'
import { liveDial } from './test-support/live-dial'
import { requestPartsOf } from './test-support/request-parts'
import { seedRows } from './test-support/seed-rows'
import { seedSessionRow } from './test-support/session-row-seed'
import { SYNC_WIRE_HEADERS } from './test-support/sync-wire-header'

const { startServer } = await import('./server')
const { SessionRegistry } = await import('./live/relay')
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
      development: process.env.PODIUM_DEVELOPMENT,
      operatorTokens: process.env.PODIUM_OPERATOR_TOKENS,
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
      process.env.PODIUM_DEVELOPMENT = '1'
      process.env.PODIUM_OPERATOR_TOKENS = JSON.stringify({
        test_operator: 'hosted-test-operator-token-with-32-characters',
      })
      if (engine === 'pg') {
        database = await bunPgTestDatabase()
        process.env[DATABASE_URL_ENV] = database.url
      } else delete process.env[DATABASE_URL_ENV]
      // Two provisioned workspaces; the server names neither.
      const provisioning = await StoreDatabase.open(storeLocation(), null, {
        bootWorkspace: A,
        capabilities: serverCapabilities({ mode: 'hosted' }),
      })
      await provisioning.provisionWorkspace(B)
      await provisioning.close()
      server = await startServer({
        port: 0,
        mode: 'hosted',
        // Request costs and live holds belong to these roles; a worker's independent
        // installation probes must not enter the request's statement count.
        roles: ['api', 'machine'],
        // One process holds the hosted edge and the workspaces it loads (POD-8647): a test's
        // shape; a deployment runs them in separate pools.
        apiAndMachineInOneProcessForTests: true,
        identityWithoutSeamForTests: true,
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
        ['PODIUM_DEVELOPMENT', prior.development],
        ['PODIUM_OPERATOR_TOKENS', prior.operatorTokens],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(stateDir, { recursive: true, force: true })
    }, 60_000)

    it('answers repeated anonymous version probes without statements or diagnostics', async () => {
      for (let request = 0; request < 2; request++) {
        const statements: string[] = []
        const detach = probeStatements(server.database, (observation) =>
          statements.push(observation.key),
        )
        try {
          const response = await fetch(`${origin()}/version`)
          expect(response.status).toBe(200)
          const body = await response.json()
          for (const field of ['process', 'runtime', 'components'])
            expect(body).not.toHaveProperty(field)
          expect(typeof body.instanceId).toBe('string')
          expect(typeof body.wireVersion).toBe('number')
          expect(typeof body.wireSchemaDigest).toBe('string')
        } finally {
          detach()
        }
        expect(statements).toEqual([])
      }
    })

    it('holds nothing at start and reports process totals only on /operator/version', async () => {
      expect(server.hosts.data.loadedIds()).toEqual([])
      expect(server.hosts.live?.loadedIds()).toEqual([])
      expect(server.permanent).toBeUndefined()
      const response = await fetch(`${origin()}/operator/version`, {
        headers: { authorization: 'Bearer hosted-test-operator-token-with-32-characters' },
      })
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

    it('checks lifecycle and legacy identity for an unknown workspace, returns 404 and opens nothing', async () => {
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
      // POD-8491 first checks lifecycle state. An absent row also checks the feed identity
      // for pre-lifecycle workspaces, without composing either a data or a live workspace.
      expect(statements, JSON.stringify(statements)).toHaveLength(2)
      expect(statements[0]).toContain('from "workspace_state"')
      expect(statements[1]).toContain('from "sync_feed"')
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: 'workspace_not_found' })
      expect(server.hosts.data.counts().loads).toBe(loads)
      expect(server.hosts.data.loadedIds()).toEqual([])
    })

    it('loads a workspace on the first request naming it and drops it once idle', async () => {
      const loads = server.hosts.data.counts().loads
      const registries = SessionRegistry.constructed
      const response = await fetch(`${origin()}/auth/status`, { headers: proxied(B) })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ needsAuth: true, authed: false })
      expect(server.hosts.data.counts().loads).toBe(loads + 1)
      // A request loads data only: no live composition, no registry.
      expect(server.hosts.live?.loaded(B)).toBeUndefined()
      expect(SessionRegistry.constructed).toBe(registries)
      await until(() => server.hosts.data.loaded(B) === undefined, 'B is dropped')
    })

    it('an unadmitted sign-in page request without a workspace starts no load or idle time', async () => {
      const before = server.hosts.data.counts()
      const response = await fetch(`${origin()}/auth/status`)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: 'workspace_required' })
      expect(server.hosts.data.counts()).toEqual(before)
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

    it('exposes runtime health with two live workspaces and no workspace id in /operator/version', async () => {
      const live = server.hosts.live
      if (!live) throw new Error('this process has no live host')
      const a = await live.acquire(A, 'client-socket')
      const b = await live.acquire(B, 'client-socket')
      try {
        let response: Response
        let text: string
        const deadline = Date.now() + 7000
        for (;;) {
          response = await fetch(`${origin()}/operator/version`, {
            headers: { authorization: 'Bearer hosted-test-operator-token-with-32-characters' },
          })
          expect(response.status).toBe(200)
          text = await response.text()
          if (JSON.parse(text).process.load.liveWorkspaces === 2) break
          if (Date.now() >= deadline) throw new Error('operator runtime sample did not refresh')
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        expect(text).not.toContain(A)
        expect(text).not.toContain(B)
        const body = JSON.parse(text)
        expect(body.process.load).toMatchObject({
          liveWorkspaces: 2,
          sessionsInMemory: expect.any(Number),
          busyMsLastMinute: expect.any(Number),
          eventLoopDelayP99Ms: expect.any(Number),
          score: expect.any(Number),
        })
        expect(body.runtime).toMatchObject({
          readErrors: { jobLag: false, machineCommands: false },
          jobLag: expect.any(Array),
          machineCommands: expect.any(Array),
          eventLoopDelayP99Ms: expect.any(Number),
          wakeUps: { latencyMs: expect.any(Object), pollHealedDeliveries: expect.any(Number) },
          holderChecks: { refusals: expect.any(Object), takeovers: expect.any(Object) },
        })
      } finally {
        a.release({ linger: false })
        b.release({ linger: false })
      }
      await until(() => live.counts().loaded === 0, 'both health workspaces are dropped')
    }, 15_000)

    it('serves file queries and perf snapshots only from their workspace with matching ids', async () => {
      const live = server.hosts.live!
      const a = await live.acquire(A, 'client-socket')
      const b = await live.acquire(B, 'client-socket')
      const machineId = asMachineId('shared-cache-machine')
      const memberId = asUserId('shared-cache-member')
      const sessionId = asSessionId('shared-cache-session')
      const issueId = asIssueId('shared-cache-issue')
      const root = '/shared-cache-repo'
      const asks = { a: 0, b: 0 }
      const scope = fixtureWriteScope()
      const accounting = {
        snapshot: () => ({ level: 'accounting', component: 'server', windows: [], minutes: [] }),
      } as unknown as LoopAccountingHandle
      try {
        const callers = []
        for (const [held, tag, utilizationPct] of [
          [a, 'a', 13],
          [b, 'b', 71],
        ] as const) {
          const { registry, data } = held.workspace
          const store = data.store
          await memberFacts(store).create({
            id: memberId,
            displayName: `${tag} member`,
            role: 'member',
            createdAt: '2026-12-01T00:00:00.000Z',
            disabledAt: null,
          })
          await store.machines.upsertMachine({
            id: machineId,
            name: `${tag} machine`,
            hostname: 'machine.example.com',
            tokenHash: `${tag}-token`,
            ownerUserId: memberId,
          })
          await store.repos.addRepo(root, machineId)
          const repo = (await store.repos.listRepos(machineId)).find((row) => row.path === root)!
          await seedRows(store, async () => {
            await store.issues.upsertIssue(
              scope,
              issueRowFixture({
                id: issueId,
                ownerUserId: memberId,
                createdByActor: memberId,
                createdByOnBehalfOf: memberId,
                repoPath: root,
                repoId: repo.repoId,
                title: `${tag} issue`,
                machineId,
                parentId: null,
                blockedBy: [],
                humanQuestionAskedBy: null,
              }),
            )
            const resident = new Session({
              sessionId,
              durableLabel: 'shared-cache-session',
              ownerUserId: memberId,
              agentKind: 'codex',
              cwd: root,
              title: `${tag} session`,
              origin: { kind: 'spawn' },
              createdAt: '2026-12-01T00:00:00.000Z',
              geometry: { cols: 80, rows: 24 },
              machineId,
              toDaemon: () => {},
              issueId,
            })
            resident.status = 'hibernated'
            await seedSessionRow(store, scope, resident.toRow())
          })
          const send = (message: import('@podium/protocol/daemon').ControlMessage) => {
            if (message.type !== 'machineQuery' || message.kind !== 'file.search') return
            asks[tag]++
            expect(message.request).toMatchObject({ cwd: root, repoRoot: root })
            void registry.gateway.routeDaemonFrame(machineId, {
              type: 'machineQueryAnswer',
              id: message.id,
              ok: true,
              answer: { paths: [`${tag}-only.ts`] },
            })
          }
          registry.daemonLinks.connected(machineId, IN_PROCESS_DAEMON_LINK, send)
          await registry.gateway.attachDaemon(machineId, send, [
            CAP_MACHINE_QUERIES_V1,
            CAP_REPO_ROOT_CHECK,
          ])
          await registry.live.hostMetrics.onHostMetrics(machineId, {
            hostname: 'machine.example.com',
            sampledAt: '2026-12-01T00:00:00.000Z',
            memory: { totalBytes: 0, availableBytes: 0, swapTotalBytes: 0, swapFreeBytes: 0 },
            loop: {
              at: '2026-12-01T00:00:00.000Z',
              component: 'daemon',
              level: 'accounting',
              utilizationPct,
              blockedPct: 0,
              stalls: 0,
              stallP50Ms: 0,
              stallP99Ms: 0,
              stallMaxMs: 0,
              heapUsedBytes: 0,
              rssBytes: 0,
              selfCostPct: 0,
            },
          })
          const principal = userCommandPrincipal(data.id, memberId, 'member')
          const caller = appRouter.createCaller({
            // The edge binds a request to its data composition (POD-8186): this workspace's.
            ...requestPartsOf(registry),
            repos: registry.services.repos,
            capability: principal.capability,
            principal,
            boundWorkspace: data.id,
            loopAccounting: accounting,
            // Production binds this narrow callback for the answering workspace.
            linkedLoopMinutes: () => registry.live.hostMetrics.loopMinutes(),
          })
          callers.push(caller)
          const trace: ClientSwitchTrace = {
            switchId: `${tag}-switch`,
            startedAt: 1,
            sessionId,
            issueId,
            mode: 'chat',
            cold: false,
            totalMs: utilizationPct,
            timedOut: false,
            marks: [],
            meta: { workspaceContent: `${tag}-content` },
          }
          await caller.perf.report(trace)
        }
        const query = {
          machineId,
          kind: 'file.search',
          request: { cwd: root, query: '', limit: 10 },
        }
        expect(await callers[0]!.machineQueries.ask(query)).toEqual({
          ok: true,
          answer: { paths: ['a-only.ts'] },
        })
        expect(await callers[1]!.machineQueries.ask(query)).toEqual({
          ok: true,
          answer: { paths: ['b-only.ts'] },
        })
        expect(asks).toEqual({ a: 1, b: 1 })
        const refA = perfPrincipal(A, { kind: 'user', user: memberId } as never)
        const refB = perfPrincipal(B, { kind: 'user', user: memberId } as never)
        perf.record('phase', 'a-only-phase', 13, refA)
        perf.record('phase', 'b-only-phase', 71, refB)
        perf.record('phase', 'deployment-only', 99, DEPLOYMENT)
        const snapshot = await callers[1]!.perf.snapshot()
        expect(snapshot.clientSwitches.map((trace) => trace.switchId)).toEqual(['b-switch'])
        expect(snapshot.byPrincipal[refB.digest]?.phases['b-only-phase']?.lastMs).toBe(71)
        expect(snapshot.byPrincipal[refA.digest]).toBeUndefined()
        expect(JSON.stringify(snapshot)).not.toContain('a-content')
        expect(JSON.stringify(snapshot)).not.toContain('a-only-phase')
        expect(snapshot).not.toHaveProperty('rpc')
        expect(snapshot).not.toHaveProperty('phases')
        expect(snapshot.loop).not.toHaveProperty('server')
        expect(snapshot.loop?.daemons[machineId]?.utilizationPct).toBe(71)
        expect(perf.snapshotFor(refA)?.clientSwitches[0]?.switchId).toBe('a-switch')
        expect(perf.snapshotFor(refB)?.clientSwitches[0]?.switchId).toBe('b-switch')
        await live.drain(A, 'moved')
        await server.hosts.data.drain(A, 'moved')
        expect(perf.snapshotFor(refA)).toBeUndefined()
        expect(perf.snapshot().byPrincipal[refA.digest]).toBeUndefined()
        expect(perfPrincipal(A, { kind: 'user', user: memberId } as never)).not.toBe(refA)
        expect(perfPrincipal(B, { kind: 'user', user: memberId } as never)).toBe(refB)
        expect(await callers[1]!.machineQueries.ask(query)).toEqual({
          ok: true,
          answer: { paths: ['b-only.ts'] },
        })
        expect(asks).toEqual({ a: 1, b: 2 })
      } finally {
        a.release({ linger: false })
        b.release({ linger: false })
        await live.drain(A, 'moved')
        await live.drain(B, 'moved')
        await server.hosts.data.drain(A, 'moved')
        await server.hosts.data.drain(B, 'moved')
      }
    }, 30_000)

    it('keeps matching client ids in their workspace records', async () => {
      const a = await server.hosts.data.acquire(A, 'request')
      const b = await server.hosts.data.acquire(B, 'request')
      const versionsPath = join(stateDir, 'workspace-version-fixture.json')
      const versions = new MobileClientVersions(versionsPath)
      try {
        for (const [data, version] of [
          [a.workspace, '1.0.0+12'],
          [b.workspace, '1.0.0+13'],
        ] as const) {
          versions.connected(data.id, 'same-client', { role: 'mobile', v: version })
        }
        const file = JSON.parse(readFileSync(versionsPath, 'utf8')) as MobileVersionFile
        expect(mobileVersionHistory(file, B)?.versions.map((row) => row.appVersion)).toEqual([
          '1.0.0+13',
        ])
        expect(mobileVersionHistory(file, A)?.versions.map((row) => row.appVersion)).toEqual([
          '1.0.0+12',
        ])
      } finally {
        versions.close()
        a.release({ linger: false })
        b.release({ linger: false })
      }
    })

    describe('a caller refused before the live load', () => {
      const dial = async (
        path: '/daemon' | '/machine' | '/client',
        frame: unknown,
      ): Promise<{ frames: string[]; code: number; body?: string }> => {
        const socket = new WebSocket(liveDial(`ws://127.0.0.1:${server.port}${path}`), {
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
        await (
          await fetch(`${origin()}/sync/bootstrap`, {
            headers: { ...proxied(A), ...SYNC_WIRE_HEADERS },
          })
        ).arrayBuffer()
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
        // One write in all: the pairing code tried is counted against the limit every process
        // shares (pairing-admission.ts). The machine keys and the client app write nothing.
        expect(writes).toEqual([expect.stringMatching(/^insert into "counted_limits" /i)])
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
        // The holds a caller takes. The workspace's own work holds (`effect`, `recovery`) are not
        // a caller's: an effect record an earlier case left in A is run by the runner's sweep,
        // which may land inside this window.
        const callerHolds: string[] = []
        live.acquire = async (...args) => {
          if (args[1] !== 'effect' && args[1] !== 'recovery') callerHolds.push(args[1])
          return await acquire(...args)
        }
        try {
          await refusedDials()
          await dial('/client', undefined)
        } finally {
          live.acquire = acquire
          held.release({ linger: false })
        }
        expect(callerHolds).toEqual([])
        await until(() => live.loaded(A) === undefined, 'A is dropped')
        await until(() => server.hosts.data.loaded(A) === undefined, 'A data is dropped')
      })
    })
  })
}
