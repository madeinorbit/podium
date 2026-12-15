/**
 * THE INSTALLATION'S SERVICES AND THE PROCESS'S LOG WRITERS, OUT OF THE REGISTRY (POD-8148).
 *
 * A registry built without the installation's services (a server without its own machine,
 * every registry of a hosted process) still serves every published effect kind: the two the
 * installation runs fail at once with `not_available_on_this_server`, and everything a
 * workspace's machines and clients do (an update status frame, an update of one machine, a
 * session and its terminal) works as before. The process builds one of each log writer
 * however many registries it holds, and a crash a client of one workspace reports reaches
 * only that workspace's bus.
 */

import { asMachineId, firstAdminMemberId, mintDeviceId } from '@podium/model'
import type { ServerMessage, UpdateTarget } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import { SessionRegistry } from './live/relay'
import { SERVED_EFFECT_KINDS } from './modules/effects/published-input'
import { SERVER_MOVE_EFFECT_KIND } from './modules/fleet/server-move-effect'
import { NOT_AVAILABLE_ON_THIS_SERVER } from './modules/operations/instance-effect-kinds'
import { disposeOracles, makeOracle, type Oracle } from './modules/sessions/oracle-support'
import { appliedReply, envelope, submit } from './modules/sync-write/outbox-test-support'
import { UPDATE_EFFECT_KIND, updateEffectTarget } from './modules/updates/update-effect'
import { openProcessLogWriters, type ProcessLogWriters } from './process-log-writers'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { servedEffectKinds } from './server'
import { OPERATOR } from './test-support/capabilities'
import { attachTestClient } from './test-support/client-transport'
import { settledEffects } from './test-support/effects'
import { attachHostDaemon } from './test-support/host-daemon'
import { pinMachineChannel } from './test-support/machine-records'
import { requestPartsOf } from './test-support/request-parts'
import { openWorkspaceStores } from './test-support/workspace-stores'

const counted = vi.hoisted(() => ({ logs: 0, fleetLogs: 0, mobileVersions: 0 }))

vi.mock('./modules/logs/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./modules/logs/service')>()
  class CountedLogIngestService extends actual.LogIngestService {
    constructor(...args: ConstructorParameters<typeof actual.LogIngestService>) {
      super(...args)
      counted.logs++
    }
  }
  return { ...actual, LogIngestService: CountedLogIngestService }
})
vi.mock('./modules/logs/fleet-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./modules/logs/fleet-store')>()
  class CountedFleetLogStore extends actual.FleetLogStore {
    constructor(...args: ConstructorParameters<typeof actual.FleetLogStore>) {
      super(...args)
      counted.fleetLogs++
    }
  }
  return { ...actual, FleetLogStore: CountedFleetLogStore }
})
vi.mock('./gateway/mobile-client-versions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./gateway/mobile-client-versions')>()
  class CountedMobileClientVersions extends actual.MobileClientVersions {
    constructor(...args: ConstructorParameters<typeof actual.MobileClientVersions>) {
      super(...args)
      counted.mobileVersions++
    }
  }
  return { ...actual, MobileClientVersions: CountedMobileClientVersions }
})

const registries: SessionRegistry[] = []
const writers: ProcessLogWriters[] = []
const stores: { close(): Promise<void> }[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await disposeOracles()
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const opened of writers.splice(0)) await opened.close()
  for (const store of stores.splice(0)) await store.close()
})

/** A resolved release target with the artifact a resolved one always has. */
const target = (version = '0.4.2'): UpdateTarget =>
  ({
    version,
    critical: false,
    trust: 'release',
    artifacts: {
      headless: {
        delivery: 'feed',
        platforms: {
          'linux-x86_64': {
            url: `https://example.test/podium-headless-${version}.tar.gz`,
            digest: 'sha256-fixture',
            signature: 'sig',
          },
        },
      },
    },
  }) as UpdateTarget

const OTHER = asMachineId('other-box')

async function withoutInstallation(): Promise<Oracle> {
  return await makeOracle({
    offlineMachines: [{ id: OTHER, name: 'Other box' }],
    installation: false,
  })
}

/** Poll until the record leaves `pending`/`running`, then let its runner settle. */
async function settled(o: Oracle, id: string) {
  for (let i = 0; i < 200; i++) {
    const status = (await o.store.effects.get(id))?.status
    if (status !== undefined && status !== 'pending' && status !== 'running') break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await settledEffects(o.store, o.reg.live.effects?.runner)
  return await o.store.effects.get(id)
}

describe('a registry built without the installation’s services', () => {
  it('serves every published effect kind, and has no server move, reconciler or their operations', async () => {
    const o = await withoutInstallation()
    const kinds = o.reg.live.effects?.executors.kinds() ?? []
    expect([...kinds].sort()).toEqual([...SERVED_EFFECT_KINDS].sort())
    expect(o.reg.live.serverTransfer).toBeUndefined()
    expect(o.reg.live.updatesReconciler).toBeUndefined()
    expect(o.reg.live.operations.kinds.get('update')).toBeUndefined()
    expect(o.reg.live.operations.kinds.get('server-move')).toBeUndefined()
  })

  it('fails a server.update record with not_available_on_this_server instead of leaving it pending', async () => {
    const o = await withoutInstallation()
    const id = mintDeviceId('eff_')
    appliedReply(
      await submit(
        o,
        envelope(
          'effects.create',
          {
            id,
            kind: UPDATE_EFFECT_KIND,
            target: updateEffectTarget(o.store.hostMachine!.id),
            input: {},
          },
          `m-${id}`,
        ),
      ),
    )
    const row = await settled(o, id)
    expect(row?.status).toBe('failed')
    expect(row?.error?.code).toBe(NOT_AVAILABLE_ON_THIS_SERVER)
  })

  it('fails a server.move record with not_available_on_this_server', async () => {
    const o = await withoutInstallation()
    const id = mintDeviceId('eff_')
    appliedReply(
      await submit(
        o,
        envelope(
          'effects.create',
          {
            id,
            kind: SERVER_MOVE_EFFECT_KIND,
            target: { kind: 'machine', id: OTHER },
            input: {
              targetMachineId: OTHER,
              publicUrl: 'https://podium.example.test',
              bindHost: '0.0.0.0',
              confirmation: 'TRANSFER SERVER',
            },
          },
          `m-${id}`,
        ),
      ),
    )
    const row = await settled(o, id)
    expect(row?.status).toBe('failed')
    expect(row?.error?.code).toBe(NOT_AVAILABLE_ON_THIS_SERVER)
  })

  it('accepts a daemon’s update status frame, and a machine.update reaches that daemon', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, {
      instanceId: 'installation-services-test',
      installation: null,
    })
    registries.push(registry)
    const machineId = asMachineId('shared')
    await registry.sessionStore.machines.upsertMachine({
      id: machineId,
      name: 'Shared machine',
      hostname: 'shared',
      tokenHash: 'shared-token',
      ownerUserId: firstAdminMemberId(),
      podiumManaged: false,
    })
    const daemon: unknown[] = []
    await registry.gateway.attachDaemon(machineId, (message) => daemon.push(message))
    await registry.live.machines.setMachineBuild(
      machineId,
      { appVersion: '0.4.1' },
      ['update.delivery.feed', 'update.delivery.bundle'],
      '2026-12-09T00:00:00.000Z',
    )
    // The release feed is the network: the target is set here instead.
    vi.spyOn(registry.live.updates.targets, 'refreshTarget').mockResolvedValue(true)
    await registry.live.updates.targets.setTarget('dev', target())
    const caller = appRouter.createCaller({
      ...requestPartsOf(registry),
      serverPlacement: { kind: 'external' },
      repos: registry.services.repos,
      capability: OPERATOR,
      principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin'),
    })
    await pinMachineChannel(caller, 'shared', 'dev')

    const { outcome } = await caller.machines.applyUpdate({ id: 'shared' })
    expect(outcome).toEqual({ result: 'granted', version: '0.4.2' })
    const grant = daemon.find(
      (message): message is { type: 'updateGrant'; grantId: string } =>
        (message as { type?: unknown }).type === 'updateGrant',
    )
    expect(grant).toBeDefined()

    await registry.gateway.routeDaemonFrame(machineId, {
      type: 'updateStatus',
      grantId: grant!.grantId,
      targetVersion: '0.4.2',
      version: '0.4.1',
      state: 'downloading',
    })
    expect((await registry.live.updates.fleet()).find((row) => row.id === machineId)).toMatchObject(
      { state: 'downloading' },
    )
  })

  it('starts a session and attaches its terminal', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, {
      instanceId: 'installation-services-test',
      installation: null,
    })
    registries.push(registry)
    const daemon: ControlMessage[] = []
    await attachHostDaemon(registry, (message) => daemon.push(message))
    const { sessionId } = await registry.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/a',
    })
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    const sent: ServerMessage[] = []
    const client = attachTestClient(registry.clientGateway, (message) => sent.push(message))
    await registry.clientGateway.routeClientFrame(client, { type: 'attach', sessionId })
    expect(sent.some((message) => message.type === 'attached')).toBe(true)
    await registry.clientGateway.routeClientFrame(client, {
      type: 'input',
      input: { stream: 'fixture', seq: 1 },
      sessionId,
      data: 'eA==',
    })
    expect(daemon).toContainEqual(
      expect.objectContaining({
        type: 'input',
        input: { stream: 'fixture', seq: 1, clientId: client },
        sessionId,
        data: 'eA==',
      }),
    )
  })
})

describe('the log writers are the process’s', () => {
  it('two registries on two workspaces share one of each writer, and a crash reaches only its own bus', async () => {
    counted.logs = 0
    counted.fleetLogs = 0
    counted.mobileVersions = 0
    // The interval timers a log writer starts: the versions file's checkpoint is the only one.
    const writerTimers: string[] = []
    const realSetInterval = globalThis.setInterval
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      handler: Parameters<typeof setInterval>[0],
      ms?: number,
      ...rest: unknown[]
    ) => {
      const stack = new Error().stack ?? ''
      if (/mobile-client-versions|modules[\\/]logs[\\/]/.test(stack)) writerTimers.push(stack)
      return realSetInterval(handler, ms, ...rest)
    }) as typeof setInterval)
    const [storeA, storeB] = await openWorkspaceStores(['ws_logs_a', 'ws_logs_b'], {
      path: ':memory:',
    })
    // The first store owns the database both are workspaces of.
    stores.push(storeA)
    const shared = openProcessLogWriters()
    writers.push(shared)
    const a = await SessionRegistry.create(storeA, undefined, {
      instanceId: 'installation-services-test',
      installation: null,
      logWriters: shared,
    })
    registries.push(a)
    const b = await SessionRegistry.create(storeB, undefined, {
      instanceId: 'installation-services-test',
      installation: null,
      logWriters: shared,
    })
    registries.push(b)

    expect(counted).toEqual({ logs: 1, fleetLogs: 1, mobileVersions: 1 })
    expect(writerTimers).toHaveLength(1)
    // Each through its own workspace's door, which files its machines in its folder (POD-8104).
    expect(a.live.fleetLogs.shared).toBe(shared.fleetLogs)
    expect(b.live.fleetLogs.shared).toBe(shared.fleetLogs)
    expect(a.live.fleetLogs.workspaceId).toBe(storeA.workspaceId)
    expect(b.live.fleetLogs.workspaceId).toBe(storeB.workspaceId)

    const onA = vi.fn()
    const onB = vi.fn()
    a.dataEvents.on('client.crashed', onA)
    b.dataEvents.on('client.crashed', onB)
    b.services.logs.crash({
      origin: { role: 'web', v: '0.1.3' },
      err: { name: 'TypeError', message: 'boom' },
      snapshot: [],
    })
    expect(onB).toHaveBeenCalledTimes(1)
    expect(onA).not.toHaveBeenCalled()
  })
})

describe('the served effect kinds are the build’s', () => {
  it('servedEffectKinds() answers the published list with no workspace composed', () => {
    expect(servedEffectKinds()).toBe(SERVED_EFFECT_KINDS)
  })

  it('the list is what a registry with and one without the installation’s services serve', async () => {
    const withInstallation = await makeOracle()
    const without = await withoutInstallation()
    const sorted = [...servedEffectKinds()].sort()
    expect([...(withInstallation.reg.live.effects?.executors.kinds() ?? [])].sort()).toEqual(sorted)
    expect([...(without.reg.live.effects?.executors.kinds() ?? [])].sort()).toEqual(sorted)
  })
})
