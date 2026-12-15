/**
 * THE OPERATOR ROUTES OF A HOSTED PROCESS (POD-8104, acceptance 5), on each store engine: one
 * hosted process with every role, two provisioned workspaces, `PODIUM_OPERATOR_TOKENS` set.
 *
 * - without the token, or with a wrong one, `401`;
 * - with it, the figures of each workspace the process holds or worked for: A after a request
 *   of A, B not at all;
 * - `POST /operator/workspaces/<A>/drain` drains A (reason `moved`) from both hosts, and A loads
 *   again at its next request;
 * - `/version` carries none of these figures and no workspace id.
 *
 * That the routes are absent on a self-hosted process, or without a token, is
 * `operator-routes.test.ts` (the condition) and `workspace-log-context.core-process` (a
 * self-hosted process with the token set answers 404).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asWorkspaceId } from '@podium/model'
import { serverCapabilities } from './server-mode'

const { startServer } = await import('./server')
const { DATABASE_URL_ENV, StoreDatabase, storeLocation } = await import('./store')
const { bunPgTestDatabase } = await import('./test-support/pg-test-host')
const { OPERATOR_TOKENS_ENV } = await import('./operator-routes')
const { cookieOf, httpsFacts } = await import('./test-support/test-identity')

const A = asWorkspaceId('ws_operator_a')
const B = asWorkspaceId('ws_operator_b')
const TOKEN = 'operator-route-test-token-with-32-characters'

interface Listed {
  process: { holderId: string }
  workspaces: {
    workspaceId: string
    data: { state: string; holds: Record<string, number>; loadMs: number | null } | null
    live: unknown
    entries: { request: { count: number; wallMs: number } }
    statementsLastMinute: number
  }[]
}

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`the operator routes of a hosted process (${engine})`, () => {
    const keys = [
      'PODIUM_STATE_DIR',
      DATABASE_URL_ENV,
      'PODIUM_MODE',
      'PODIUM_UPDATE_FEED_POLLING',
      OPERATOR_TOKENS_ENV,
    ] as const
    const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    let stateDir: string
    let database: Awaited<ReturnType<typeof bunPgTestDatabase>> | undefined
    let server: Awaited<ReturnType<typeof startServer>>
    let memberCookie: string | undefined
    const dropped: string[] = []
    const origin = () => `http://127.0.0.1:${server.port}`
    const operator = (path: string, init: RequestInit = {}, token: string | null = TOKEN) =>
      fetch(`${origin()}${path}`, {
        ...init,
        headers: token === null ? {} : { authorization: `Bearer ${token}` },
      })
    /** A bound request of the workspace: it loads the workspace's data composition. */
    const requestIn = async (workspaceId: string) => {
      // An admitted member request, with an explicit fixture hold so setup
      // cannot idle the composition before the operator's assertions.
      const hold = await server.hosts.data.acquire(asWorkspaceId(workspaceId), 'request')
      try {
        if (memberCookie === undefined) {
          const identity = hold.workspace.identity.workspace
          await identity.memberships.adopt({
            by: 'setup',
            role: 'admin',
            status: 'active',
            account: {
              kind: 'new',
              name: 'Member',
              email: 'person@example.com',
              password: 'operator route member password',
            },
          })
          const issued = await identity.core.signIn.password(
            {
              email: 'person@example.com',
              password: 'operator route member password',
              device: { kind: 'browser' },
              delivery: 'cookie',
            },
            httpsFacts(),
          )
          if ('refused' in issued) throw new Error(`sign-in refused: ${issued.refused}`)
          memberCookie = cookieOf(issued)
        }
        const response = await fetch(`${origin()}/auth/status`, {
          headers: {
            'x-forwarded-proto': 'https',
            'Podium-Workspace-Id': workspaceId,
            cookie: memberCookie,
          },
        })
        await response.text()
        expect(response.status).toBe(200)
        return response.status
      } finally {
        hold.release()
      }
    }

    beforeAll(async () => {
      stateDir = mkdtempSync(join(tmpdir(), `podium-operator-${engine}-`))
      process.env.PODIUM_STATE_DIR = stateDir
      process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
      process.env.PODIUM_MODE = 'server'
      process.env[OPERATOR_TOKENS_ENV] = JSON.stringify({ op_1: TOKEN })
      if (engine === 'pg') {
        database = await bunPgTestDatabase()
        process.env[DATABASE_URL_ENV] = database.url
      } else delete process.env[DATABASE_URL_ENV]
      const provisioning = await StoreDatabase.open(storeLocation(), null, {
        bootWorkspace: A,
        capabilities: serverCapabilities({ mode: 'hosted' }),
      })
      await provisioning.provisionWorkspace(B)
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
      })
      server.hosts.data.onDropped((id, reason) => dropped.push(`data ${id} ${reason}`))
      server.hosts.live?.onDropped((id, reason) => dropped.push(`live ${id} ${reason}`))
    }, 120_000)

    afterAll(async () => {
      await server?.close()
      await database?.drop()
      for (const key of keys) {
        const value = prior[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(stateDir, { recursive: true, force: true })
    }, 60_000)

    it('answers 401 without the token and with a wrong one', async () => {
      expect((await operator('/operator/workspaces', {}, null)).status).toBe(401)
      expect((await operator('/operator/workspaces', {}, 'wrong')).status).toBe(401)
      const drain = await operator(`/operator/workspaces/${A}/drain`, { method: 'POST' }, 'wrong')
      expect(drain.status).toBe(401)
      expect(server.hosts.data.loadedIds()).toEqual([])
    })

    it("lists what it holds of A after A's request, and nothing of B", async () => {
      await requestIn(A)
      const response = await operator('/operator/workspaces')
      expect(response.status).toBe(200)
      const body = (await response.json()) as Listed
      expect(body.workspaces.map((workspace) => workspace.workspaceId)).toEqual([A])
      const [a] = body.workspaces
      expect(a?.data?.state).toBe('serving')
      expect(typeof a?.data?.loadMs).toBe('number')
      expect(a?.entries.request.count).toBe(1)
      expect(a?.entries.request.wallMs).toBeGreaterThan(0)
      console.log(`[POD-8104] ${engine}: operator figures of A: ${JSON.stringify(a)}`)
    })

    it('drains A from both hosts, and A loads again at its next request', async () => {
      const loads = server.hosts.data.counts().loads
      const response = await operator(`/operator/workspaces/${A}/drain`, { method: 'POST' })
      expect(response.status).toBe(200)
      expect(server.hosts.data.loaded(A)).toBeUndefined()
      expect(dropped).toContain(`data ${A} moved`)
      await requestIn(A)
      expect(server.hosts.data.counts().loads).toBe(loads + 1)
      expect(server.hosts.data.loaded(A)).toBeDefined()
    })

    it('serves process and runtime diagnostics only to the operator', async () => {
      expect((await operator('/operator/version', {}, null)).status).toBe(401)
      expect((await operator('/operator/version', {}, 'wrong')).status).toBe(401)
      const response = await operator('/operator/version')
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      const body = await response.json()
      expect(typeof body.process.holderId).toBe('string')
      expect(body.runtime).toBeDefined()
      expect(body.components).toBeDefined()
    })

    it('keeps the figures off /version', async () => {
      const response = await fetch(`${origin()}/version`)
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(
        Object.keys(body)
          .filter((key) => !['web', 'mobileWeb', 'sourceDigest', 'appUrl'].includes(key))
          .sort(),
      ).toEqual([
        'appVersion',
        'instanceId',
        'minSupportedVersion',
        'wireSchemaDigest',
        'wireVersion',
      ])
      const text = JSON.stringify(body)
      for (const absent of [A, B, 'statementsLastMinute', 'entries', 'wallMs'])
        expect(text).not.toContain(absent)
    })
  })
}
