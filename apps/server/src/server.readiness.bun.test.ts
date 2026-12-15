/** Public readiness is process health on hosted, installation machine health on self-hosted. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asWorkspaceId, type ServerReadiness } from '@podium/model'
import { type ServerHandle, startServer } from './server'
import { type ServerMode, serverCapabilities } from './server-mode'
import { DATABASE_URL_ENV, StoreDatabase, storeLocation } from './store'
import { currentQueryRoute } from './store/executor/query-tags'
import { probeStatements } from './store/executor/statement-probe'
import { bunPgTestDatabase } from './test-support/pg-test-host'
import { cookieOf, httpsFacts } from './test-support/test-identity'

const A = asWorkspaceId('ws_readiness_0')
const B = asWorkspaceId('ws_readiness_1')
const WORKSPACES = [
  A,
  B,
  ...Array.from({ length: 4 }, (_, index) => asWorkspaceId(`ws_readiness_${index + 2}`)),
]
const MACHINE = asMachineId('readiness-machine')
const HOLDER = 'readiness-holder'
const ENV_KEYS = [
  'PODIUM_STATE_DIR',
  DATABASE_URL_ENV,
  'PODIUM_MODE',
  'PODIUM_DEVELOPMENT',
  'PODIUM_CONNECT',
  'PODIUM_UPDATE_FEED_POLLING',
]

function fixture(engine: 'sqlite' | 'pg', mode: ServerMode) {
  let server: ServerHandle
  let root: string
  let pg: Awaited<ReturnType<typeof bunPgTestDatabase>> | undefined
  let previous: Map<string, string | undefined>

  beforeAll(async () => {
    previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
    root = mkdtempSync(join(tmpdir(), 'server-readiness-'))
    Object.assign(process.env, {
      PODIUM_STATE_DIR: root,
      PODIUM_MODE: 'server',
      PODIUM_DEVELOPMENT: '1',
      PODIUM_CONNECT: 'off',
      PODIUM_UPDATE_FEED_POLLING: 'off',
    })
    if (engine === 'pg') {
      pg = await bunPgTestDatabase()
      process.env[DATABASE_URL_ENV] = pg.url
    } else delete process.env[DATABASE_URL_ENV]
    if (mode === 'hosted') {
      const provisioning = await StoreDatabase.open(storeLocation(), null, {
        bootWorkspace: A,
        capabilities: serverCapabilities({ mode }),
      })
      try {
        for (const id of WORKSPACES.slice(1)) await provisioning.provisionWorkspace(id)
      } finally {
        await provisioning.close()
      }
    }
    server = await startServer({
      port: 0,
      mode,
      roles: ['api'],
      hostMachine: false,
      backgroundWorker: 'off',
      syncChild: 'off',
      skipSyncWorkerForTests: true,
      trustedProxyHops: 1,
      ...(mode === 'hosted' ? { identityWithoutSeamForTests: true as const } : {}),
    })
  }, 120_000)

  afterAll(async () => {
    await server?.close()
    await pg?.drop()
    for (const [key, value] of previous ?? []) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (root) rmSync(root, { recursive: true, force: true })
  }, 60_000)

  return {
    server: () => server,
    async read(headers?: Record<string, string>) {
      const statements: string[] = []
      const detach = probeStatements(server.database, (observation) => {
        if (currentQueryRoute().route === 'http /readiness') statements.push(observation.sql)
      })
      try {
        const response = await fetch(`http://127.0.0.1:${server.port}/readiness`, { headers })
        expect(response.status).toBe(200)
        return { body: (await response.json()) as ServerReadiness, statements }
      } finally {
        detach()
      }
    },
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`hosted public readiness (${engine})`, () => {
    const f = fixture(engine, 'hosted')

    it('runs zero database statements with zero, one or six loaded workspaces', async () => {
      const server = f.server()
      const holds: { release(options: { linger: boolean }): void }[] = []
      const results = []
      try {
        for (const count of [0, 1, WORKSPACES.length]) {
          while (holds.length < count) {
            const id = WORKSPACES[holds.length]
            if (!id) throw new Error('the readiness fixture is missing a workspace')
            holds.push(await server.hosts.data.acquire(id, 'request'))
          }
          expect(server.hosts.data.loadedIds()).toHaveLength(count)
          const result = await f.read()
          console.log(
            `READINESS_STATEMENTS ${JSON.stringify({ engine, loaded: count, statements: result.statements.length, state: result.body.state })}`,
          )
          results.push(result)
        }
        expect(results.map((result) => result.statements.length)).toEqual([0, 0, 0])
        for (const result of results) {
          expect(result.body).toMatchObject({ state: 'ready', reason: null })
        }
      } finally {
        for (const hold of holds) hold.release({ linger: false })
        for (const id of WORKSPACES) await server.hosts.data.drain(id, 'moved')
      }
    })

    it('keeps anonymous and workspace A member readiness independent of a machine in B', async () => {
      const server = f.server()
      const a = await server.hosts.data.acquire(A, 'request')
      const b = await server.hosts.data.acquire(B, 'request')
      try {
        const identity = a.workspace.identity.workspace
        const email = 'readiness-member@example.com'
        const password = 'readiness password 1'
        await identity.memberships.adopt({
          by: 'setup',
          role: 'admin',
          status: 'active',
          account: { kind: 'new', name: 'Readiness member', email, password },
        })
        const issued = await identity.core.signIn.password(
          { email, password, device: { kind: 'browser' }, delivery: 'cookie' },
          httpsFacts(),
        )
        if ('refused' in issued) throw new Error(`sign-in refused: ${issued.refused}`)
        const headers = {
          cookie: cookieOf(issued),
          'x-forwarded-proto': 'https',
          'Podium-Workspace-Id': A,
        }
        expect(await a.workspace.store.machineLinks.machineIds()).toEqual([])
        const anonymousBefore = await f.read()
        const memberBefore = await f.read(headers)
        await b.workspace.store.machineLinks.hold(MACHINE, HOLDER, 'http://127.0.0.1:1', Date.now())
        const anonymousAfter = await f.read()
        const memberAfter = await f.read(headers)
        console.log(
          `READINESS_WORKSPACE ${JSON.stringify({ engine, before: memberBefore.body.state, after: memberAfter.body.state })}`,
        )
        expect(memberAfter.body).toEqual(memberBefore.body)
        expect(anonymousAfter.body).toEqual(anonymousBefore.body)
        expect(memberAfter.body).toEqual(anonymousAfter.body)
        expect(
          [anonymousBefore, memberBefore, anonymousAfter, memberAfter].map(
            (result) => result.statements.length,
          ),
        ).toEqual([0, 0, 0, 0])
        expect(await a.workspace.store.machineLinks.machineIds()).toEqual([])
      } finally {
        await b.workspace.store.machineLinks.release(MACHINE, HOLDER)
        a.release({ linger: false })
        b.release({ linger: false })
        await server.hosts.data.drain(A, 'moved')
        await server.hosts.data.drain(B, 'moved')
      }
    })
  })

  describe(`self-hosted public readiness (${engine})`, () => {
    const f = fixture(engine, 'self-hosted')

    it('still checks the installation workspace machine links on every request', async () => {
      const server = f.server()
      const [id] = server.hosts.data.loadedIds()
      if (!id) throw new Error('the installation workspace is not loaded')
      const store = server.hosts.data.loaded(id)?.store
      if (!store) throw new Error('the installation store is not loaded')
      const before = await f.read()
      expect(before.body).toMatchObject({ state: 'degraded', reason: 'agent_unavailable' })
      expect(before.statements.filter((sql) => sql.includes('machine_links'))).toHaveLength(1)
      await store.machineLinks.hold(MACHINE, HOLDER, 'http://127.0.0.1:1', Date.now())
      try {
        const linked = await f.read()
        expect(linked.body).toMatchObject({ state: 'ready', reason: null })
        expect(linked.statements.filter((sql) => sql.includes('machine_links'))).toHaveLength(1)
      } finally {
        await store.machineLinks.release(MACHINE, HOLDER)
      }
      expect((await f.read()).body).toMatchObject({
        state: 'degraded',
        reason: 'agent_unavailable',
      })
    })
  })
}
