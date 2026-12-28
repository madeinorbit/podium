/** A server without a host install, on each store engine, with a separate daemon and PTY. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asMachineId, asUserId } from '@podium/model'
import { directPtyDurableForTests } from '@podium/process/durable'
import { SERVER_MOVE_CAPABILITY, wireSchemaDigest } from '@podium/protocol'
import { type DaemonHandle, startDaemon } from '../../daemon/src/daemon'
import { shellCommand } from '../../daemon/src/test-support/harness-drivers'
import { userCommandPrincipal } from './command-principal'
import { createMemberOfRequest } from './identity/member-of-request'
import { sha256 } from './modules/machines/enrollment'

import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { type ServerHandle, startServer } from './server'
import { DATABASE_URL_ENV } from './store'
import { bunPgTestDatabase } from './test-support/pg-test-host'
import { requestPartsOf } from './test-support/request-parts'

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the remote daemon/session')
    await Bun.sleep(20)
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`server without a host machine (${engine})`, () => {
    let root: string
    let server: ServerHandle
    let daemon: DaemonHandle | undefined
    let pg: Awaited<ReturnType<typeof bunPgTestDatabase>> | undefined
    let caller: ReturnType<typeof appRouter.createCaller>
    const machineId = asMachineId('remote-daemon')
    const machineToken = 'remote-daemon-test-token'
    const previous = new Map<string, string | undefined>()
    const origin = () => `http://127.0.0.1:${server.port}`
    const launches: string[] = []

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'no-host-'))
      for (const key of [
        'PODIUM_STATE_DIR',
        DATABASE_URL_ENV,
        'PODIUM_MODE',
        'PODIUM_UPDATE_FEED_POLLING',
        'PODIUM_DEV_SOURCE_ROOT',
      ])
        previous.set(key, process.env[key])
      process.env.PODIUM_STATE_DIR = root
      process.env.PODIUM_MODE = 'all-in-one'
      process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
      process.env.PODIUM_DEV_SOURCE_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
      if (engine === 'pg') {
        pg = await bunPgTestDatabase()
        process.env[DATABASE_URL_ENV] = pg.url
      } else delete process.env[DATABASE_URL_ENV]
      server = await startServer({
        apiAndMachineInOneProcessForTests: true,
        port: 0,
        hostMachine: false,
        skipSyncWorkerForTests: true,
      })
      const admin = await server.registry.sessionStore.users.earliestAdmin()
      if (!admin) throw new Error('Missing boot administrator')
      const principal = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, asUserId(admin.id), 'admin')
      caller = appRouter.createCaller({
        ...requestPartsOf(server.registry),
        repos: server.registry.services.repos,
        principal,
        capability: principal.capability,
        serverPlacement: { kind: 'external' },
      })
    }, 120_000)

    afterAll(async () => {
      await daemon?.close({ reapSessions: true })
      await server?.close()
      await pg?.drop()
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      if (root) rmSync(root, { recursive: true, force: true })
    }, 60_000)

    it('boots without a machine identity file or machine row and satisfies the handover gate', async () => {
      const store = server.registry.sessionStore
      expect(store.hostMachine).toBeNull()
      expect(store.database.hostMachine).toBeNull()
      expect(server.registry.live.machines.hostMachine).toBeNull()
      expect(existsSync(join(root, 'machine.json'))).toBe(false)
      expect(await store.machines.listMachines()).toEqual([])
      expect((await fetch(origin() + '/health')).status).toBe(200)
      expect(await (await fetch(origin() + '/version')).json()).toMatchObject({
        daemonConnected: true,
      })
    })

    it('connects a separate daemon and starts a real session on it', async () => {
      const store = server.registry.sessionStore
      const admin = await store.users.earliestAdmin()
      await store.machines.upsertMachine({
        id: machineId,
        name: 'Remote daemon',
        hostname: 'remote.example.test',
        tokenHash: sha256(machineToken),
        ownerUserId: asUserId(admin!.id),
        assignment: { server: false, agentExecution: true },
      })
      const remoteRoot = join(root, 'remote')
      mkdirSync(remoteRoot)
      daemon = await startDaemon({
        serverUrl: `ws://127.0.0.1:${server.port}/daemon`,
        machineId,
        machineToken,
        identityDir: remoteRoot,
        homesDir: join(remoteRoot, 'homes'),
        hooks: { port: 0, settingsDir: join(remoteRoot, 'hooks') },
        agentRelay: { port: 0 },
        discovery: { background: false, cachePath: ':memory:', homeDir: remoteRoot },
        metrics: { background: false },
        backend: 'none',
        durable: directPtyDurableForTests(),
        exitStopsServer: true,
        launch: (_kind, options) => {
          launches.push(options.cwd)
          return shellCommand({
            cmd: process.execPath,
            args: ['-e', 'setInterval(() => {}, 1000)'],
            cwd: options.cwd,
          })
        },
      })
      await until(() => server.registry.live.machines.linkedHere(machineId))
      expect(daemon.connected).toBe(true)
      const { sessionId } = await caller.sessions.create({
        agentKind: 'shell',
        machineId,
        cwd: remoteRoot,
      })
      await until(() =>
        server.registry.live.sessions
          .residentRunningFacts()
          .some((s) => s.sessionId === sessionId && s.status === 'live'),
      )
      expect(launches).toContain(remoteRoot)
      expect(await store.sessions.getSession(sessionId)).toMatchObject({ machineId })
      expect(existsSync(join(root, 'machine.json'))).toBe(false)
      for (const machine of await server.registry.live.machines.listMachines()) {
        expect(machine.availability?.server).toBe(false)
        expect(machine.serverMoveEligibility?.eligible).toBe(false)
      }
      await server.registry.live.machines.setMachineBuild(
        machineId,
        { appVersion: 'test', wireSchemaDigest: wireSchemaDigest() },
        [SERVER_MOVE_CAPABILITY],
        new Date().toISOString(),
      )
      expect(
        (await server.registry.live.machines.recordFacts([machineId]))[0]?.see.serverMoveSupported,
      ).toBe(false)
    }, 60_000)

    it('refuses self-update through its existing precondition', async () => {
      await expect(caller.updates.start()).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message:
          'Server updates and server moves run only on a self-hosted server. This installation is updated by its deployment.',
      })
      expect(await caller.setup.channel()).toMatchObject({ updateScope: 'fleet-only' })
    })

    it('refuses development publication through its existing precondition', async () => {
      expect(await caller.updates.proposal()).toBeNull()
      await expect(
        caller.updates.approveProposal({ headSha: 'a'.repeat(40), version: '0.0.1' }),
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'This server does not publish development releases.',
      })
    })

    it('refuses payload repair without a named machine', async () => {
      await expect(caller.updates.repairPayload()).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message:
          'Server updates and server moves run only on a self-hosted server. This installation is updated by its deployment.',
      })
    })

    it('refuses server move through its existing precondition', async () => {
      await expect(
        caller.machines.moveServer({
          targetMachineId: machineId,
          publicUrl: 'https://podium.example.test',
          bindHost: '0.0.0.0',
          confirmation: 'TRANSFER SERVER',
        }),
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message:
          'Server updates and server moves run only on a self-hosted server. This installation is updated by its deployment.',
      })
      // The server move is the installation's (POD-8148): a server without its own machine
      // builds none.
      expect(server.registry.live.serverTransfer).toBeUndefined()
    })

    it('refuses host enrollment with a typed precondition', async () => {
      const admin = await server.registry.sessionStore.users.earliestAdmin()
      await expect(
        server.registry.services.hostSetup.completeHostSetup(asUserId(admin!.id), true),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    })

    it('treats loopback sign-in, HTTPS gates and pairing as remote', async () => {
      const memberOfRequest = createMemberOfRequest({
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        identity: server.identity,
        users: server.registry.sessionStore.users,
        trustedProxyHops: 0,
        hostMachine: null,
      })
      const request = new Request(origin() + '/auth/status', {
        headers: { 'x-podium-peer-address': '127.0.0.1' },
      })
      expect(memberOfRequest.factsOf(request).sameMachine).toBe(false)
      expect(await memberOfRequest(request)).toEqual({ kind: 'https_required' })
      expect(await server.identity.signInRequired()).toBe(true)
      expect(await (await fetch(origin() + '/auth/status')).json()).toMatchObject({
        error: 'https_required',
      })
      expect((await fetch(origin() + '/sync/bootstrap')).status).toBe(400)
    })
  })
}
