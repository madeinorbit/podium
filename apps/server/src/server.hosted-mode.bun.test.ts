/**
 * A hosted server (POD-7308): `startServer({ mode: 'hosted' })` on each store
 * engine turns off every shortcut that trusts the machine it runs on. One test
 * per shortcut; a self-hosted boot of the same shape is the control that shows
 * each one is there when the mode allows it.
 *
 * And its workspace edge (POD-7309): every listed entry point of the real
 * server is bound to the workspace the process loaded, refuses a request that
 * names none, and refuses one that names another workspace of the same
 * database, which this process did not load.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asUserId, asWorkspaceId } from '@podium/model'
import { serverControlSocketPath } from '@podium/runtime/user-socket'
import { userCommandPrincipal } from './command-principal'
import { ChannelTargets } from './modules/updates/channel-targets'

import { appRouter } from './router'
import { type ServerHandle, startServer } from './server'
import type { ServerMode } from './server-mode'
import { DATABASE_URL_ENV, StoreDatabase, storeLocation } from './store'
import { bunPgTestDatabase } from './test-support/pg-test-host'
import { requestPartsOf } from './test-support/request-parts'
import { cookieOf, httpsFacts } from './test-support/test-identity'
import { type EntryPoint, WORKSPACE_ENTRY_POINTS } from './workspace-edge'

/** The workspace a hosted fixture loads, and its slug. */
const HOSTED_WORKSPACE = 'ws_hosted_a'
/** Another workspace of the same database, which the process did not load. */
const OTHER_WORKSPACE = 'ws_hosted_b'
/** A workspace no row of the database holds. */
const MISSING_WORKSPACE = 'ws_hosted_missing'

const ENV_KEYS = [
  'PODIUM_STATE_DIR',
  DATABASE_URL_ENV,
  'PODIUM_MODE',
  'PODIUM_UPDATE_FEED_POLLING',
  'PODIUM_DEV_SOURCE_ROOT',
]

/** A first-run server (no deployment mode chosen yet) whose config waives sign-in on this machine. */
function bootFixture(engine: 'sqlite' | 'pg', mode: ServerMode) {
  const fixture = {
    root: '',
    server: undefined as unknown as ServerHandle,
    pg: undefined as Awaited<ReturnType<typeof bunPgTestDatabase>> | undefined,
    caller: undefined as unknown as ReturnType<typeof appRouter.createCaller>,
    origin: () => `http://127.0.0.1:${fixture.server.port}`,
  }
  const previous = new Map<string, string | undefined>()

  beforeAll(async () => {
    fixture.root = mkdtempSync(join(tmpdir(), `server-${mode}-`))
    for (const key of ENV_KEYS) previous.set(key, process.env[key])
    process.env.PODIUM_STATE_DIR = fixture.root
    delete process.env.PODIUM_MODE
    process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
    // A source checkout, so the development release publisher would start if allowed.
    process.env.PODIUM_DEV_SOURCE_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
    writeFileSync(
      join(fixture.root, 'config.json'),
      JSON.stringify({ configVersion: 2, persistence: 'systemd', auth: { openMode: true } }),
    )
    if (engine === 'pg') {
      fixture.pg = await bunPgTestDatabase()
      process.env[DATABASE_URL_ENV] = fixture.pg.url
    } else delete process.env[DATABASE_URL_ENV]
    if (mode === 'hosted') {
      // Provisioned before the start: a hosted server names no workspace (POD-8102).
      const provisioning = await StoreDatabase.open(storeLocation(), null, {
        bootWorkspace: HOSTED_WORKSPACE,
      })
      await provisioning.close()
    }
    fixture.server = await startServer({
      apiAndMachineInOneProcessForTests: true,
      port: 0,
      mode,
      ...(mode === 'hosted'
        ? { holdForTests: [HOSTED_WORKSPACE], identityWithoutSeamForTests: true as const }
        : {}),
      skipSyncWorkerForTests: true,
    })
    // A hosted workspace is created with its first admin by the root (in the
    // cloud, together with the creator's membership). Only the self-hosted
    // install's `local` workspace has one from its migrations.
    if (mode === 'hosted') {
      await fixture.server.identity.memberships.adopt({
        by: 'setup',
        role: 'admin',
        status: 'active',
        account: { kind: 'new', name: 'Founder', email: 'founder@example.test' },
      })
    }
    const admin = await fixture.server.registry.sessionStore.users.earliestAdmin()
    if (!admin) throw new Error('Missing boot administrator')
    // The workspace this server loads: a command refuses a principal of another one (POD-7483).
    const principal = userCommandPrincipal(
      fixture.server.registry.sessionStore.workspaceId,
      asUserId(admin.id),
      'admin',
    )
    fixture.caller = appRouter.createCaller({
      // The edge binds a request to its data composition (POD-8186): the held workspace's.
      ...requestPartsOf(fixture.server.registry),
      repos: fixture.server.registry.services.repos,

      principal,
      capability: principal.capability,
      serverPlacement: { kind: 'external' },
    })
  }, 120_000)

  afterAll(async () => {
    await fixture.server?.close()
    await fixture.pg?.drop()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (fixture.root) rmSync(fixture.root, { recursive: true, force: true })
  }, 60_000)

  return fixture
}

/** The host-local setup bootstrap: a first-run tRPC read with no sign-in, from this machine. */
const bootstrapRead = async (origin: string, headers: Record<string, string> = {}) =>
  await fetch(`${origin}/trpc/setup.info?input=%7B%7D`, { headers: { origin, ...headers } })

/** Names the hosted fixture's workspace by its id (POD-8102: the router resolved any slug). */
const NAMES_LOADED = { 'Podium-Workspace-Id': HOSTED_WORKSPACE }

/**
 * A concrete path an entry point answers, with `query`. The client socket's
 * wire check (its `sync.http.v1` capability) runs before the edge, so its
 * sample offers it.
 */
const samplePath = (entry: EntryPoint, query: Record<string, string> = {}) => {
  const path = entry.path.endsWith('/') ? `${entry.path}sample` : entry.path
  const params = new URLSearchParams(query)
  if (path === '/client') params.set('cap', 'sync.http.v1')
  const search = params.toString()
  return search ? `${path}?${search}` : path
}
// /feed belongs to the separate Sync process; its edge is covered by sync-process.core-process.
const BOUND = WORKSPACE_ENTRY_POINTS.filter(
  (entry) => entry.binding !== 'unbound' && entry.path !== '/feed',
)

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`hosted server (${engine})`, () => {
    const f = bootFixture(engine, 'hosted')

    it('reads one mode and derives its capabilities from it', () => {
      expect(f.server.capabilities.mode).toBe('hosted')
      expect(f.server.registry.sessionStore.hostMachine).toBeNull()
      expect(existsSync(join(f.root, 'machine.json'))).toBe(false)
    })

    it('creates no control socket: no login password, member recovery or host sign-in', () => {
      // `podium setup`'s password, `podium auth recovery-link` and `podium auth
      // mint-session` (/v1/host-sign-in) are served only on this socket.
      expect(f.server.capabilities.controlSocket).toBe(false)
      expect(existsSync(serverControlSocketPath({ instanceId: f.server.instanceId }))).toBe(false)
    })

    it('admits no request by the same-machine rule, whatever authOpenMode says', async () => {
      const status = await fetch(`${f.origin()}/auth/status`, { headers: NAMES_LOADED })
      expect(await status.json()).toMatchObject({ error: 'https_required' })
      expect(await f.server.identity.signInRequired()).toBe(true)
    })

    it('acts as no earliest admin for the setup bootstrap', async () => {
      expect(await (await fetch(`${f.origin()}/readiness`)).json()).toMatchObject({
        server: {
          capabilities: {
            hosted: true,
            serverUpdates: false,
            serverTransfer: false,
            setupRoutes: false,
            hostSignIn: false,
            hostMachine: false,
          },
        },
        state: 'unconfigured',
      })
      const response = await bootstrapRead(f.origin(), NAMES_LOADED)
      expect(response.status).not.toBe(200)
    })

    it('serves no /setup/* route', async () => {
      expect((await fetch(`${f.origin()}/setup/config`)).status).toBe(404)
      expect((await fetch(`${f.origin()}/setup/mobile`)).status).toBe(404)
    })

    it('refuses a lock held as the shared operator with a typed error', async () => {
      await expect(
        f.caller.lock.acquire({ repoPath: '/repo', name: 'merge:main' }),
      ).rejects.toMatchObject({
        name: 'HostedModeRefusal',
        code: 'PRECONDITION_FAILED',
        feature: 'operator-lock',
      })
    })

    describe('the workspace edge', () => {
      /** A member of the loaded workspace, signed in; over HTTPS as the proxy reports it. */
      let asMember: Record<string, string>
      beforeAll(async () => {
        expect(f.server.registry.sessionStore.workspaceId).toBe(HOSTED_WORKSPACE)
        expect(f.server.identity.workspaceId).toBe(HOSTED_WORKSPACE)
        await f.server.registry.sessionStore.database.provisionWorkspace(
          asWorkspaceId(OTHER_WORKSPACE),
        )
        const memberships = f.server.identity.memberships
        const { invitation } = await memberships.invite({
          actor: { system: 'host' },
          role: 'member',
          email: 'member@example.test',
        })
        await memberships.accept({
          token: invitation.token,
          account: {
            kind: 'new',
            name: 'Member',
            email: 'member@example.test',
            password: 'member password 1',
          },
        })
        const issued = await f.server.identity.core.signIn.password(
          {
            email: 'member@example.test',
            password: 'member password 1',
            device: { kind: 'browser' },
            delivery: 'cookie',
          },
          httpsFacts(),
        )
        if ('refused' in issued) throw new Error(`sign-in refused: ${issued.refused}`)
        asMember = { cookie: cookieOf(issued), 'x-forwarded-proto': 'https' }
      })

      const send = (
        entry: EntryPoint,
        headers: Record<string, string>,
        query: Record<string, string> = {},
      ) =>
        fetch(`${f.origin()}${samplePath(entry, query)}`, {
          method: entry.transport === 'socket' ? 'GET' : 'POST',
          headers: {
            ...asMember,
            ...headers,
            ...(entry.transport === 'socket'
              ? { upgrade: 'websocket', connection: 'Upgrade' }
              : {}),
          },
        })
      const expectRefusal = async (response: Response, entry: EntryPoint, error: string) => {
        expect(await response.json(), entry.path).toMatchObject({ error })
      }

      it('refuses every served bound entry point a request that names no workspace', async () => {
        for (const entry of BOUND) {
          const response = await send(entry, {})
          expect(response.status, entry.path).toBe(400)
          await expectRefusal(response, entry, 'workspace_required')
        }
        expect((await fetch(`${f.origin()}/feed`)).status).toBe(404)
      })

      it('refuses every bound entry point a request that names a workspace that does not exist', async () => {
        for (const entry of BOUND) {
          for (const naming of [{ 'Podium-Workspace-Id': MISSING_WORKSPACE }]) {
            const response = await send(entry, naming)
            expect(response.status, entry.path).toBe(404)
            await expectRefusal(response, entry, 'workspace_not_found')
          }
          const query = await send(entry, {}, { workspace: MISSING_WORKSPACE })
          expect(query.status, entry.path).toBe(404)
        }
        const artifact = await fetch(
          `${f.origin()}/files/artifact/workspace/${MISSING_WORKSPACE}/iss_1/art_1/index.html`,
          { headers: asMember },
        )
        expect(artifact.status).toBe(404)
        // Nothing was loaded for it (POD-8102): existence is read before any load.
        expect(f.server.hosts.data.loaded(asWorkspaceId(MISSING_WORKSPACE))).toBeUndefined()
      })

      it('hides a non-member’s workspace before reporting readiness', async () => {
        const loadsBefore = f.server.hosts.data.counts().loads
        const response = await fetch(`${f.origin()}/trpc/machines.list`, {
          headers: { ...asMember, 'Podium-Workspace-Id': OTHER_WORKSPACE },
        })
        // This fixture has no shared identity core. Only the composition can judge membership.
        expect(response.status).toBe(404)
        expect(await response.text()).toBe('{"error":"workspace_not_found"}')
        expect(f.server.hosts.data.counts().loads).toBe(loadsBefore + 1)
      })

      it('passes a request that names the loaded workspace, by slug or id, on to its route', async () => {
        // This first-run fixture's readiness blocks the data plane, so past
        // the edge a data route answers the readiness gate's 503 and the
        // status route reports the blocked control plane: both are the routes
        // behind the edge answering, never a workspace refusal.
        for (const naming of [NAMES_LOADED, { 'Podium-Workspace-Id': HOSTED_WORKSPACE }]) {
          const status = await fetch(`${f.origin()}/auth/status`, {
            headers: { ...asMember, ...naming },
          })
          expect(status.status).toBe(200)
          expect(await status.json()).toMatchObject({
            readiness: {
              state: 'unconfigured',
              server: { capabilities: { hosted: true, setupRoutes: false, hostSignIn: false } },
            },
          })
          const query = await fetch(`${f.origin()}/trpc/machines.list`, {
            headers: { ...asMember, ...naming },
          })
          expect(query.status).toBe(503)
          expect(await query.json()).toMatchObject({ error: 'server_not_ready' })
        }
      })

      it('serves the unbound routes without a selector', async () => {
        for (const path of ['/health', '/version']) {
          expect((await fetch(`${f.origin()}${path}`)).status, path).toBe(200)
        }
        // The readiness route answers this first-run server's state itself
        // (503 while unconfigured); the edge did not refuse it.
        expect(await (await fetch(`${f.origin()}/readiness`)).json()).toMatchObject({
          state: 'unconfigured',
        })
      })
    })

    it('is no installation: no well-known answers and no installation field on /version (POD-8091)', async () => {
      // The locate proof's preflight answers wherever the route is registered.
      const preflight = await fetch(`${f.origin()}/.well-known/podium/locate`, {
        method: 'OPTIONS',
      })
      expect(preflight.status).toBe(404)
      const proof = await fetch(`${f.origin()}/.well-known/podium/locate`, {
        method: 'POST',
        body: '{}',
      })
      expect(proof.status).toBe(404)
      expect(
        (await fetch(`${f.origin()}/.well-known/podium?challenge=${'c'.repeat(16)}`)).status,
      ).toBe(404)
      const loadsBefore = f.server.hosts.data.counts().loads
      const text = await (await fetch(`${f.origin()}/version`)).text()
      const body = JSON.parse(text) as Record<string, unknown> & {
        components: Record<string, unknown>
      }
      for (const field of [
        'installationId',
        'installationPublicKey',
        'stableLink',
        'installKind',
        'feedScoping',
        'daemonConnected',
        'target',
      ]) {
        expect(body, field).not.toHaveProperty(field)
      }
      expect(body.components).not.toHaveProperty('daemon')
      expect(text).not.toContain(HOSTED_WORKSPACE)
      // The process's own fields stay.
      expect(body).toHaveProperty('wireVersion')
      expect(body).toHaveProperty('process')
      expect(f.server.hosts.data.counts().loads).toBe(loadsBefore)
    })

    it('runs no server update or rollout: the fleet and the checks refuse, a channel refreshes nothing (POD-8408)', async () => {
      const refusal = {
        code: 'PRECONDITION_FAILED',
        message:
          'Server updates and server moves run only on a self-hosted server. This installation is updated by its deployment.',
      }
      await expect(f.caller.updates.fleet()).rejects.toMatchObject(refusal)
      await expect(f.caller.updates.checkNow()).rejects.toMatchObject(refusal)
      await expect(f.caller.updates.checkSpace()).rejects.toMatchObject(refusal)
      await expect(f.caller.updates.repairPayload({ id: 'machine-a' })).rejects.toMatchObject(
        refusal,
      )
      // The workspace's channel is its own row; no update target follows it here.
      const data = f.server.hosts.data.loaded(asWorkspaceId(HOSTED_WORKSPACE))
      if (data === undefined) throw new Error('the hosted workspace is not loaded')
      expect(data.capabilities.serverUpdates).toBe(false)
      const refresh = spyOn(ChannelTargets.prototype, 'refreshTarget')
      try {
        await f.caller.setup.setChannel({ channel: 'edge' })
        expect(await f.caller.setup.channel()).toMatchObject({
          scope: 'workspace',
          channel: 'edge',
        })
        expect(refresh).not.toHaveBeenCalled()
      } finally {
        refresh.mockRestore()
      }
    })

    it('publishes no development release', async () => {
      expect(await f.caller.updates.proposal()).toBeNull()
      await expect(
        f.caller.updates.approveProposal({ headSha: 'a'.repeat(40), version: '0.0.1' }),
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'This server does not publish development releases.',
      })
    })
  })
}

describe('self-hosted server of the same shape (control)', () => {
  const f = bootFixture('sqlite', 'self-hosted')

  it('has its control socket, setup routes and host-local bootstrap', async () => {
    expect(f.server.capabilities.mode).toBe('self-hosted')
    expect(await (await fetch(`${f.origin()}/readiness`)).json()).toMatchObject({
      server: {
        capabilities: {
          hosted: false,
          serverUpdates: true,
          serverTransfer: true,
          setupRoutes: true,
          hostSignIn: true,
          hostMachine: true,
        },
      },
    })
    expect(existsSync(serverControlSocketPath({ instanceId: f.server.instanceId }))).toBe(true)
    expect((await fetch(`${f.origin()}/setup/config`)).status).toBe(200)
    expect((await fetch(`${f.origin()}/setup/mobile`)).status).toBe(200)
    expect((await bootstrapRead(f.origin())).status).toBe(200)
  })

  it('answers its installation routes and reports its installation on /version (POD-8091)', async () => {
    const preflight = await fetch(`${f.origin()}/.well-known/podium/locate`, { method: 'OPTIONS' })
    expect(preflight.status).toBe(204)
    const body = (await (await fetch(`${f.origin()}/version`)).json()) as Record<
      string,
      unknown
    > & {
      components: { daemon?: { state: string } }
    }
    // Field by field, the installation's part of the answer as before.
    expect(body.installationId).toMatch(/^pdm_[A-Za-z0-9_-]{43}$/)
    expect(body.installationPublicKey).toEqual(expect.any(String))
    expect(body.installKind).toEqual(expect.stringMatching(/^(installed|source)$/))
    expect(body.feedScoping).toEqual(expect.any(String))
    expect(typeof body.daemonConnected).toBe('boolean')
    expect(body.components.daemon).toEqual({
      state: body.daemonConnected ? 'connected' : 'disconnected',
    })
  })

  it('needs no selector, and reads none (POD-7309)', async () => {
    expect(f.server.registry.sessionStore.workspaceId).toBe('local')
    for (const headers of [{}, { 'Podium-Workspace': 'some-slug' }]) {
      const status = await fetch(`${f.origin()}/auth/status`, { headers })
      expect(status.status).toBe(200)
    }
  })
})
