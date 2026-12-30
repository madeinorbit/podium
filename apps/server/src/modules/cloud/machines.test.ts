/**
 * THE CLOUD MACHINE COMMANDS AND JOBS (POD-8516; design record docs/design/cloud-machines.md 5.4
 * and 5.5), driven through a registry's real `sync.submit` entry and the real job runner, with a
 * fake control plane that records every call.
 *
 * - `cloud.createMachine` writes the pending machine row, the cloud row and the create job in the
 *   command's one unit of work, and calls nothing: the machine is in the machines list at once,
 *   offline, before any call to the cloud;
 * - each power command starts a generation and schedules its job; a job whose wish moved on does
 *   nothing, so a sleep after a wake leaves the wake's job without a call;
 * - the reconcile job fails a machine whose runtime the control plane no longer lists, and marks
 *   nothing when the control plane cannot be reached;
 * - another workspace's machine id is refused by every command exactly like an unknown one.
 */

import { CLOUD_MACHINE_CONTRACTS } from '@podium/commands'
import type { MachineId, UserId } from '@podium/model'
import { asMachineId, asUserId } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  CloudOperation,
  CloudOperationKind,
  CloudRuntime,
  CloudRuntimeProvider,
} from '../../cloud-runtime'
import { CloudControlPlaneError } from '../../cloud-runtime'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import type { WorkspaceLimits } from '../../plugins'
import { appRouter } from '../../router'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import { permissiveFixturePrincipal } from '../../test-support/capabilities'
import { runJobNow } from '../../test-support/jobs'
import { requestPartsOf } from '../../test-support/request-parts'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { createJobKinds } from '../jobs/kinds'
import { createMachineCommand } from '../machine-commands/commands'
import { CLOUD_MACHINE_NOT_SHARED } from '../machines/cloud-custody'
import { envelope } from '../sync-write/outbox-test-support'
import { deletePreview } from './delete-preview'
import { judgeSandbox } from './end'
import { defineCloudMachineJobs } from './jobs'
import { CLOUD_MACHINE_JOBS, CLOUD_MACHINE_RECONCILE, type CloudLifecycleKind } from './jobs-refs'
import { CLOUD_MACHINE_UNKNOWN } from './machines'
import { CONNECT_DEADLINE_MS, MACHINE_LOST, NO_CONNECTION, observeCloudMachine } from './observe'
import { applyOperationEnded } from './operation-ended-route'
import { idleSleepDue } from './power'

const AT = '2026-12-14T10:00:00.000Z'
const NOW = Date.parse(AT)

/** Each command's contract version, as a client sends it. */
const VERSION: Record<string, number> = Object.fromEntries(
  Object.values(CLOUD_MACHINE_CONTRACTS).map((contract) => [contract.name, contract.version]),
)

const PLAN = {
  cloudMachines: {
    perMember: 2,
    awakePerMember: 1,
    awakePerWorkspace: 4,
    sizes: ['small', 'medium'],
  },
} satisfies WorkspaceLimits

const open: SessionStore[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await open[0]?.close()
  open.length = 0
})

/** A fake control plane: every call recorded, each runtime it made listed until it is deleted. */
function fakeControlPlane() {
  const calls: string[] = []
  const runtimes = new Map<string, CloudRuntime>()
  let runtimeNumber = 0
  let operations = 0
  let reachable = true
  const operation = (
    runtimeId: string,
    kind: CloudOperationKind,
    status: CloudOperation['status'] = 'running',
  ): CloudOperation => {
    operations += 1
    return {
      id: `op-${operations}`,
      runtimeId,
      kind,
      status,
      error: null,
      createdAt: AT,
      finishedAt: status === 'running' ? null : AT,
    }
  }
  const provider: CloudRuntimeProvider = {
    configured: true,
    capabilities: async () => ({
      enabled: true,
      sizes: ['small', 'medium'],
      providers: [],
      image: { harnesses: [] },
    }),
    createMachine: async (request, key) => {
      calls.push(`create ${request.tenantId} ${key}`)
      const runtime: CloudRuntime = {
        id: `rt-${++runtimeNumber}`,
        tenantId: request.tenantId,
        ownerId: request.ownerId,
        podiumMachineId: request.podiumMachineId,
        size: request.size,
        provider: request.provider ?? 'cloudkin',
        imageVersion: null,
        state: 'provisioning',
        failure: null,
        operation: null,
        createdAt: AT,
      }
      const created = operation(runtime.id, 'create')
      runtime.operation = created
      runtimes.set(runtime.id, runtime)
      return { runtime, operation: created }
    },
    requestOperation: async (runtimeId, request, key) => {
      calls.push(`${request.kind} ${request.tenantId} ${key}`)
      const runtime = runtimes.get(runtimeId)
      const requested = operation(
        runtimeId,
        request.kind,
        request.kind === 'delete' ? 'succeeded' : 'running',
      )
      if (runtime !== undefined) runtime.operation = requested
      if (request.kind === 'delete') runtimes.delete(runtimeId)
      return { operation: requested }
    },
    listRuntimes: async (tenantId) => {
      calls.push(`list ${tenantId}`)
      if (!reachable) throw new TypeError('fetch failed')
      return [...runtimes.values()].filter((runtime) => runtime.tenantId === tenantId)
    },
    getOperation: async () => null,
  }
  return {
    provider,
    calls,
    runtimes,
    unreachable: () => {
      reachable = false
    },
  }
}

type ControlPlane = ReturnType<typeof fakeControlPlane>

/** A workspace's own first admin: its people are its own (POD-7019). */
async function person(
  store: SessionStore,
  user: UserId,
  role: 'admin' | 'member',
): Promise<UserId> {
  await memberFacts(store).create({
    id: user,
    displayName: user,
    email: null,
    role,
    createdAt: AT,
    disabledAt: null,
  })
  return user
}

/** The people of a workspace's tests: written before any registry attaches the change log. */
const adminOf = (store: SessionStore) => asUserId(`usr_admin_${store.workspaceId}`)
const aliceOf = (store: SessionStore) => asUserId(`usr_alice_${store.workspaceId}`)
const bobOf = (store: SessionStore) => asUserId(`usr_bob_${store.workspaceId}`)

/** A workspace with a cloud plan, its admin and a member, and the job kinds over `cloud`. */
async function workspace(
  store: SessionStore,
  cloud: ControlPlane,
  plan: WorkspaceLimits = PLAN,
  now = () => NOW,
) {
  const admin = asUserId((await store.users.earliestAdmin())?.id ?? adminOf(store))
  const alice = aliceOf(store)
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    cloud: { configured: true },
    workspaceLimits: async () => plan,
  })
  const kinds = createJobKinds()
  defineCloudMachineJobs(kinds, () => cloud.provider, now)
  const submitAs = async (
    user: UserId,
    role: 'admin' | 'member',
    command: string,
    input: unknown,
  ) =>
    (
      await registry.services.syncWrite.submitDetailed(
        envelope(command, input, `m-${command}-${Math.random().toString(36).slice(2)}`, {
          version: VERSION[command] ?? 1,
        }),
        userCommandPrincipal(store.workspaceId, user, role),
        'trpc',
      )
    ).reply
  const runJob = async (kind: CloudLifecycleKind | 'reconcile', machineId?: MachineId) =>
    await runJobNow(store.database, kinds, {
      kind: kind === 'reconcile' ? CLOUD_MACHINE_RECONCILE.kind : CLOUD_MACHINE_JOBS[kind].kind,
      workspace: store.workspaceId,
      services: async () => registry.services,
      ...(machineId === undefined ? {} : { key: machineId }),
    })
  const jobOf = async (kind: CloudLifecycleKind, machineId: MachineId) =>
    await store.database.jobs.get(store.workspaceId, CLOUD_MACHINE_JOBS[kind].kind, machineId)
  /** The admin's client: tRPC as the edge binds it. */
  const asAdmin = () => {
    const capability = userCommandPrincipal(store.workspaceId, admin, 'admin').capability
    return appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: registry.services.repos,
      boundWorkspace: store.workspaceId,
      capability,
      principal: permissiveFixturePrincipal(store.workspaceId, capability),
    })
  }
  /** The machines list as the admin's client reads it. */
  const machinesList = async () => await asAdmin().machines.list()
  return { store, registry, admin, alice, submitAs, runJob, jobOf, machinesList, asAdmin }
}

/** Workspaces in one database, each with its admin, Alice and Bob. */
async function stores<const Ids extends readonly [string, ...string[]]>(ids: Ids) {
  const opened = await openWorkspaceStores(ids, { path: ':memory:' })
  open.push(...opened)
  for (const store of opened) {
    if (!(await store.users.earliestAdmin())) await person(store, adminOf(store), 'admin')
    await person(store, aliceOf(store), 'member')
    await person(store, bobOf(store), 'member')
  }
  return opened
}

/** The applied reply's result, or the test fails with the refusal. */
function applied<T>(reply: Awaited<ReturnType<Awaited<ReturnType<typeof workspace>>['submitAs']>>) {
  if (reply.outcome !== 'applied') throw new Error(`refused: ${JSON.stringify(reply)}`)
  return reply.result as T
}

async function createdBy(w: Awaited<ReturnType<typeof workspace>>, name = 'Build box') {
  const { machineId } = applied<{ machineId: MachineId }>(
    await w.submitAs(w.alice, 'member', 'cloud.createMachine', { name, size: 'small' }),
  )
  return machineId
}

describe('cloud.createMachine', () => {
  it('answers a machine id that is in the machines list, offline, before any call to the cloud', async () => {
    const [store] = await stores(['ws_cloud_create'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)

    const machineId = await createdBy(w)

    expect(cloud.calls).toEqual([])
    const listed = (await w.machinesList()).find((machine) => machine.id === machineId)
    expect(listed).toMatchObject({ id: machineId, name: 'Build box', online: false })
    // The three rows of the one unit of work.
    expect(await store.machines.getMachine(machineId)).toMatchObject({
      hostname: '',
      revokedAt: null,
    })
    expect(await store.machines.custodian(machineId)).toBe(w.alice)
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      powerDesired: 'awake',
      powerObserved: 'provisioning',
      generation: 1,
      createdByUserId: w.alice,
    })
    expect(JSON.parse((await w.jobOf('create', machineId))?.payloadJson ?? 'null')).toEqual({
      generation: 1,
    })
    expect(
      await store.database.jobs.get(store.workspaceId, CLOUD_MACHINE_RECONCILE.kind, ''),
    ).toBeDefined()
  })

  it('writes nothing when its unit of work fails: no machine, no cloud row, no job', async () => {
    const [store] = await stores(['ws_cloud_rollback'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const before = (await w.machinesList()).map((machine) => machine.id)
    const schedule = store.database.jobs.schedule.bind(store.database.jobs)
    vi.spyOn(store.database.jobs, 'schedule').mockImplementation(async (row) => {
      if (row.kind === CLOUD_MACHINE_JOBS.create.kind) throw new Error('forced failure')
      return await schedule(row)
    })

    const failed = await w
      .submitAs(w.alice, 'member', 'cloud.createMachine', { name: 'Doomed', size: 'small' })
      .catch((error: unknown) => error)

    expect(failed).toBeInstanceOf(Error)
    expect((await w.machinesList()).map((machine) => machine.id)).toEqual(before)
    expect(await store.cloudMachines.all()).toEqual([])
    expect(cloud.calls).toEqual([])
  })

  it('then runs in the background: the create job makes the runtime once, keyed by its generation', async () => {
    const [store] = await stores(['ws_cloud_create_job'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const machineId = await createdBy(w)

    expect((await w.runJob('create', machineId))?.outcome).toBe('done')
    expect(cloud.calls).toEqual([`create ${store.workspaceId} ${machineId}:create:1`])
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      runtimeRef: 'rt-1',
      operationRef: 'op-1',
      operationKind: 'create',
      powerObserved: 'provisioning',
    })
    // A second run of the same generation finds its operation stored and calls nothing.
    await w.runJob('create', machineId)
    expect(cloud.calls).toHaveLength(1)
  })

  it('is refused when the plan has no cloud machines', async () => {
    const [store] = await stores(['ws_cloud_refused'])
    const cloud = fakeControlPlane()
    const registry = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      cloud: { configured: true },
      workspaceLimits: async () => ({}),
    })
    const alice = aliceOf(store)
    const reply = await registry.services.syncWrite.submitDetailed(
      envelope('cloud.createMachine', { name: 'No plan', size: 'small' }, 'm-no-plan', {
        version: VERSION['cloud.createMachine'],
      }),
      userCommandPrincipal(store.workspaceId, alice, 'member'),
      'trpc',
    )
    expect(reply.reply).toMatchObject({ outcome: 'rejected', refusal: { kind: 'unauthorized' } })
    expect(await store.cloudMachines.all()).toEqual([])
    expect(cloud.calls).toEqual([])
  })
})

describe('sleep and wake on use', () => {
  async function guest() {
    const [store] = await stores(['ws_sleep'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const machineId = await createdBy(w)
    await w.runJob('create', machineId)
    cloud.calls.length = 0
    vi.spyOn(store.machines, 'awaitsEnrollment').mockResolvedValue(false)
    const observe = async (powerObserved: 'awake' | 'asleep') =>
      await store.transact(async () => {
        await store.cloudMachines.observe(machineId, {
          powerObserved,
          observedAt: AT,
          failureCode: null,
          failureReason: null,
        })
      })
    await observe('awake')
    const use = async (sessionId: string) =>
      await store.transact(
        async () =>
          await createMachineCommand(store, {
            id: `use:${sessionId}:1`,
            kind: 'session.interrupt',
            machineId,
            partition: `session:${sessionId}`,
            body: { sessionId, waitMs: 1_000 },
          }),
      )
    const idle = async (settingRevision = 1) =>
      await store.transact(
        async () => await idleSleepDue(store, machineId, { idleSince: AT, settingRevision }),
      )
    const row = () => store.cloudMachines.get(machineId)
    return { store, w, machineId, cloud, use, idle, row, observe }
  }
  it('a stale clock or a command crossing the report cannot put a busy guest to sleep', async () => {
    const { w, machineId, cloud, use, idle, row } = await guest()
    expect((await row())?.sleepAfterMinutes).toBe(10)
    await idle()
    expect((await row())?.powerDesired).toBe('asleep')
    // Change the setting between the transaction and the job.
    applied(
      await w.submitAs(w.alice, 'member', 'cloud.setSleepAfter', {
        machineId,
        sleepAfterMinutes: 0,
      }),
    )
    await w.runJob('sleep', machineId)
    await idle(2)
    expect((await row())?.powerDesired).toBe('awake')
    applied(
      await w.submitAs(w.alice, 'member', 'cloud.setSleepAfter', {
        machineId,
        sleepAfterMinutes: 5,
      }),
    )
    await idle()
    expect((await row())?.powerDesired).toBe('awake')
    await idle(3)
    expect((await row())?.powerDesired).toBe('asleep')
    await use('ses_busy')
    await w.runJob('sleep', machineId)
    await idle(3)
    expect((await row())?.powerDesired).toBe('awake')
    expect(cloud.calls).toEqual([])
  })

  it('a slot taken before the wake blocks the boot and keeps the command', async () => {
    const { w, machineId, cloud, use, idle, row, observe, store } = await guest()
    await idle()
    await observe('asleep')
    const busy = await createdBy(w, 'In use')
    await w.runJob('create', busy)
    cloud.calls.length = 0
    await use('ses_wait')
    await w.runJob('wake', machineId)
    expect(await row()).toMatchObject({
      powerDesired: 'awake',
      failureCode: null,
      capacityWait: { kind: 'wake', reason: 'limit', awake: 1, limit: 1 },
    })
    expect(cloud.calls).toEqual([])
    expect(await store.machineCommands.hasOpen(machineId)).toBe(true)
    const later = await createdBy(w, 'After the wake')
    applied(await w.submitAs(w.alice, 'member', 'cloud.delete', { machineId: busy }))
    await w.runJob('delete', busy)
    await w.runJob('create', later)
    await w.runJob('wake', machineId)
    expect(cloud.calls).toEqual([
      `delete ${store.workspaceId} ${busy}:delete:2`,
      `wake ${store.workspaceId} ${machineId}:wake:3`,
    ])
  })

  it('finds a refused wake in the operation after a lost callback and reuses the disk', async () => {
    const { w, machineId, cloud, use, idle, row, observe } = await guest()
    await idle()
    await observe('asleep')
    await use('ses_command')
    await w.runJob('wake', machineId)
    const runtime = cloud.runtimes.get('rt-1')
    if (!runtime?.operation) throw new Error('Missing wake')
    runtime.state = 'asleep'
    runtime.operation.status = 'failed'
    runtime.operation.error = { code: 'no-capacity', message: 'No room.' }
    await w.runJob('reconcile')
    expect(await row()).toMatchObject({
      powerDesired: 'awake',
      powerObserved: 'asleep',
      capacityWait: { kind: 'wake', reason: 'provider' },
      generation: 4,
      operationRef: null,
      failureCode: null,
    })
    // There is no disk for another sandbox, but this one already has its disk.
    cloud.provider.capabilities = async () => ({
      enabled: true,
      sizes: ['small'],
      image: { harnesses: [] },
      providers: [{ id: 'cloudkin', name: 'Example', sizes: ['small'], available: false }],
    })
    await w.runJob('wake', machineId)
    expect(await row()).toMatchObject({
      runtimeRef: 'rt-1',
      capacityWait: null,
      powerObserved: 'waking',
    })
    expect(cloud.calls.at(-1)).toBe(`wake ${w.store.workspaceId} ${machineId}:wake:4`)
  })

  it.each([
    [403, 'quota_exceeded', 'limit'],
    [404, 'not_found', 'platform-lost'],
  ] as const)('two competing commands and a file read join a wake, retaining both commands on %s', async (status, code, failureCode) => {
    const { store, w, machineId, cloud, use, idle, row, observe } = await guest()
    await idle()
    await observe('asleep')
    await Promise.all([
      use('ses_a'),
      use('ses_b'),
      expect(
        w.registry.live.machineQueries.ask(MACHINE_QUERY_KINDS.dirBrowse, machineId, {}),
      ).rejects.toMatchObject({ reason: 'busy' }),
    ])
    expect(await row()).toMatchObject({ generation: 3, powerDesired: 'awake' })
    const request = vi
      .spyOn(cloud.provider, 'requestOperation')
      .mockRejectedValue(new CloudControlPlaneError(status, code))
    await w.runJob('wake', machineId)
    expect(request).toHaveBeenCalledTimes(1)
    expect(await row()).toMatchObject({
      powerObserved: 'failed',
      failureCode,
      failureReason: expect.any(String),
    })
    for (const id of ['ses_a', 'ses_b']) {
      expect(await store.machineCommands.get(`use:${id}:1`)).toMatchObject({ state: 'waiting' })
    }
  })
})

describe('waiting for an awake place', () => {
  it('admits three requests in order despite reversed jobs, sleep and deletion', async () => {
    const [store] = await stores(['ws_cloud_fifo'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const first = await createdBy(w)
    const second = await createdBy(w)
    const third = await createdBy(w)
    for (const id of [third, second, first, third, second]) await w.runJob('create', id)
    expect(cloud.calls).toEqual([`create ${store.workspaceId} ${first}:create:1`])
    expect((await store.cloudMachines.get(second))?.capacityWait).toMatchObject({
      awake: 1,
      limit: 1,
    })
    expect(await w.jobOf('create', third)).toBeDefined()
    applied(await w.submitAs(w.alice, 'member', 'cloud.sleep', { machineId: first }))
    await w.runJob('sleep', first)
    await w.runJob('create', second)
    expect(cloud.calls).toHaveLength(2)
    await store.transact(
      async () =>
        await applyOperationEnded(store, {
          workspaceId: store.workspaceId,
          runtimeRef: 'rt-1',
          operationId: 'op-2',
          kind: 'sleep',
          status: 'succeeded',
          state: 'asleep',
          failure: null,
        }),
    )
    await w.runJob('create', third)
    await w.runJob('create', second)
    expect(cloud.calls.at(-1)).toBe(`create ${store.workspaceId} ${second}:create:1`)
    applied(await w.submitAs(w.alice, 'member', 'cloud.delete', { machineId: second }))
    await w.runJob('delete', second)
    await w.runJob('create', third)
    expect(cloud.calls.at(-1)).toBe(`create ${store.workspaceId} ${third}:create:1`)
  })

  it.each([
    'asked',
    'by-itself',
  ] as const)('gives the last save priority and starts its deadline after the wake for a delete (%s)', async (end) => {
    const [store] = await stores(['ws_save_capacity'])
    const cloud = fakeControlPlane()
    let now = NOW
    const w = await workspace(store, cloud, PLAN, () => now)
    const id = asMachineId('saving')
    const service = w.registry.services.cloudMachines
    const plan = await service.plan()
    await store.transact(
      async () =>
        await service.createSandbox(
          w.alice,
          {
            machineId: id,
            name: 'Saving',
            size: 'small',
            provider: null,
            madeForIssueId: null,
          },
          plan,
        ),
    )
    await w.runJob('create', id)
    vi.spyOn(store.machines, 'awaitsEnrollment').mockResolvedValue(false)
    await store.transact(async () => {
      await store.cloudMachines.setDesired(id, 'asleep', 1)
      await store.cloudMachines.observe(id, {
        powerObserved: 'asleep',
        observedAt: AT,
        failureCode: null,
        failureReason: null,
      })
    })
    const busy = await createdBy(w)
    await w.runJob('create', busy)
    const queued = await createdBy(w)
    await w.runJob('create', queued)
    if (end === 'asked')
      applied(await w.submitAs(w.alice, 'member', 'cloud.delete', { machineId: id }))
    else await store.transact(async () => await judgeSandbox(store, id, now))
    await w.runJob('delete', id)
    await w.runJob('delete', id)
    expect(await store.cloudMachines.get(id)).toMatchObject({
      powerDesired: 'deleted',
      capacityWait: { kind: 'wake', reason: 'limit' },
    })
    applied(await w.submitAs(w.alice, 'member', 'cloud.delete', { machineId: busy }))
    await w.runJob('delete', busy)
    await w.runJob('create', queued)
    expect((await store.cloudMachines.get(queued))?.capacityWait?.reason).toBe('turn')
    await w.runJob('delete', id)
    const report = async (full: boolean) => {
      const wake = cloud.runtimes.get('rt-1')?.operation
      if (wake?.kind !== 'wake') throw new Error('Missing last-save wake')
      await store.transact(
        async () =>
          await applyOperationEnded(
            store,
            {
              workspaceId: store.workspaceId,
              runtimeRef: 'rt-1',
              operationId: wake.id,
              kind: 'wake',
              status: full ? 'failed' : 'succeeded',
              state: full ? 'asleep' : 'awake',
              failure: full ? { code: 'no-capacity', message: 'No room.' } : null,
            },
            () => now,
          ),
      )
    }
    await report(true)
    expect(await store.cloudMachines.get(id)).toMatchObject({
      powerDesired: 'deleted',
      generation: 4,
      capacityWait: { reason: 'provider' },
    })
    // Twenty minutes on a full host must not spend any of the ten-minute save window.
    now += 20 * 60_000
    await w.runJob('delete', id)
    expect(await store.machineCommands.openOfKind(id, 'cloud.prepareSleep')).toEqual([])
    expect(cloud.calls.some((call) => call.includes(`${id}:delete:`))).toBe(false)
    await report(false)
    const [save] = await store.machineCommands.openOfKind(id, 'cloud.prepareSleep')
    expect(JSON.parse(save?.bodyJson ?? '{}')).toMatchObject({ generation: 4, end })
    expect((await store.machineCommands.get(save?.id ?? ''))?.startBy).toBe(now + 600_000)
    await w.runJob('create', queued)
    expect((await store.cloudMachines.get(queued))?.capacityWait?.reason).toBe('limit')
  })

  it('lets a second member go ahead of a backlog when the one workspace place opens', async () => {
    const [store] = await stores(['ws_cloud_fair'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud, {
      cloudMachines: { ...PLAN.cloudMachines, awakePerWorkspace: 1 },
    })
    const first = await createdBy(w)
    await w.runJob('create', first)
    const second = await createdBy(w)
    const bob = applied<{ machineId: MachineId }>(
      await w.submitAs(bobOf(store), 'member', 'cloud.createMachine', {
        name: 'Other member',
        size: 'small',
      }),
    ).machineId
    await w.runJob('create', bob)
    expect((await store.cloudMachines.get(bob))?.capacityWait).toMatchObject({ awake: 1, limit: 1 })
    applied(await w.submitAs(w.alice, 'member', 'cloud.sleep', { machineId: first }))
    await w.runJob('sleep', first)
    await store.transact(
      async () =>
        await applyOperationEnded(store, {
          workspaceId: store.workspaceId,
          runtimeRef: 'rt-1',
          operationId: 'op-2',
          kind: 'sleep',
          status: 'succeeded',
          state: 'asleep',
          failure: null,
        }),
    )
    await w.runJob('create', second)
    await w.runJob('create', bob)
    expect(cloud.calls.at(-1)).toBe(`create ${store.workspaceId} ${bob}:create:1`)
  })

  it('a start that waits for room at its provider does not hold up a wake behind it', async () => {
    const [store] = await stores(['ws_cloud_aside'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const sleeper = await createdBy(w)
    await w.runJob('create', sleeper)
    applied(await w.submitAs(w.alice, 'member', 'cloud.sleep', { machineId: sleeper }))
    await w.runJob('sleep', sleeper)
    await store.transact(
      async () =>
        await applyOperationEnded(store, {
          workspaceId: store.workspaceId,
          runtimeRef: 'rt-1',
          operationId: 'op-2',
          kind: 'sleep',
          status: 'succeeded',
          state: 'asleep',
          failure: null,
        }),
    )
    const waiting = await createdBy(w)
    await store.transact(async () => {
      const row = await store.cloudMachines.get(waiting)
      if (!row) throw new Error('no row')
      const wait = { kind: 'create', reason: 'provider' } as const
      await store.cloudMachines.setCapacity(waiting, row.generation, wait, row.startOrder)
    })
    applied(await w.submitAs(w.alice, 'member', 'cloud.wake', { machineId: sleeper }))
    await w.runJob('wake', sleeper)
    expect((await store.cloudMachines.get(sleeper))?.capacityWait).toBeNull()
    expect(cloud.calls.at(-1)).toMatch(/^wake /)
  })

  it('reads a raised limit and does not time out the queue', async () => {
    const [store] = await stores(['ws_cloud_raise'])
    const cloud = fakeControlPlane()
    const limits = { ...PLAN.cloudMachines, awakePerWorkspace: 1 }
    let now = NOW
    const w = await workspace(store, cloud, { cloudMachines: limits }, () => now)
    await w.runJob('create', await createdBy(w))
    const second = await createdBy(w)
    await w.runJob('create', second)
    now += 20 * 60_000
    const first = cloud.runtimes.get('rt-1')
    if (first) first.state = 'awake'
    await w.runJob('reconcile')
    expect(await store.cloudMachines.get(second)).toMatchObject({
      capacityWait: { reason: 'limit' },
      failureCode: null,
    })
    limits.awakePerMember = limits.awakePerWorkspace = 2
    await w.runJob('create', second)
    expect(await store.cloudMachines.get(second)).toMatchObject({
      capacityWait: null,
      operationKind: 'create',
      observedAt: new Date(now).toISOString(),
    })
  })

  it('keeps the ticket on no-capacity, ignores repeats and waits until a host has room', async () => {
    const [store] = await stores(['ws_cloud_host'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const id = await createdBy(w)
    const later = await createdBy(w)
    await w.runJob('create', id)
    const report = async () =>
      store.transact(
        async () =>
          await applyOperationEnded(store, {
            workspaceId: store.workspaceId,
            runtimeRef: 'rt-1',
            operationId: 'op-1',
            kind: 'create',
            status: 'failed',
            state: 'failed',
            failure: { code: 'no-capacity', message: 'No room.' },
          }),
      )
    expect(await report()).toBe('applied')
    expect(await report()).toBe('stale')
    cloud.provider.capabilities = async () => {
      throw new Error('offline')
    }
    await w.runJob('create', id)
    expect((await w.jobOf('create', id))?.attempt).toBe(0)
    let available = false
    cloud.provider.capabilities = async () => ({
      enabled: true,
      sizes: ['small'],
      image: { harnesses: [] },
      providers: [{ id: 'cloudkin', name: 'Example', sizes: ['small'], available }],
    })
    await w.runJob('create', later)
    await w.runJob('create', id)
    expect(cloud.calls).toHaveLength(1)
    expect(await store.cloudMachines.get(id)).toMatchObject({
      capacityWait: { reason: 'provider' },
      failureCode: null,
    })
    available = true
    await w.runJob('create', id)
    expect(cloud.calls.slice(1)).toEqual([
      `delete ${store.workspaceId} ${id}:discard:2`,
      `create ${store.workspaceId} ${id}:create:2`,
    ])
  })
})

describe('saved sandbox disks under pressure', () => {
  async function host() {
    const [store] = await stores(['ws_disk_pressure'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud, {
      cloudMachines: { ...PLAN.cloudMachines, awakePerMember: 8, awakePerWorkspace: 8 },
    })
    const service = w.registry.services.cloudMachines
    const plan = await service.plan()
    const make = async (name: string, provider: string | null = 'cloudkin') => {
      const machineId = asMachineId(name)
      await store.transact(
        async () =>
          await service.createSandbox(
            w.alice,
            {
              machineId,
              name,
              size: 'small',
              provider,
              madeForIssueId: null,
            },
            plan,
          ),
      )
      return machineId
    }
    const saved = async (name: string, age: number, provider = 'cloudkin') => {
      const id = await make(name, provider)
      await w.runJob('create', id)
      await store.transact(async () => {
        await store.cloudMachines.setDesired(id, 'asleep', 1)
        await store.cloudMachines.observe(id, {
          powerObserved: 'asleep',
          observedAt: AT,
          failureCode: null,
          failureReason: null,
        })
        await store.cloudMachines.setEnd(id, {
          workSaved: true,
          savedAt: AT,
          unusedSince: new Date(NOW - age * 1000).toISOString(),
          deleteAt: new Date(NOW + 86_400_000).toISOString(),
        })
      })
      return id
    }
    const full = async (id: MachineId, kind: 'create' | 'wake' = 'create') => {
      const row = await store.cloudMachines.get(id)
      if (!row?.runtimeRef || !row.operationRef) throw new Error('No start')
      const { runtimeRef, operationRef } = row
      return await store.transact(
        async () =>
          await applyOperationEnded(
            store,
            {
              workspaceId: store.workspaceId,
              runtimeRef,
              operationId: operationRef,
              kind,
              state: 'failed',
              status: 'failed',
              failure: {
                code: 'no-capacity',
                message: 'All our sandbox hosts are full right now.',
              },
            },
            () => NOW,
          ),
      )
    }
    const deleting = async () =>
      (await store.cloudMachines.all())
        .filter((row) => row.powerDesired === 'deleted')
        .map((row) => row.machineId)
    return { ...w, cloud, make, saved, full, deleting }
  }

  it('uses the workspace order for automatic creates and reclaiming a disk on the next start', async () => {
    const w = await host()
    const { store, cloud } = w
    cloud.provider.capabilities = async () => ({
      enabled: true,
      sizes: ['small'],
      image: { harnesses: [] },
      providers: [
        { id: 'cloudkin', name: 'First', sizes: ['small'], available: true },
        { id: 'boat', name: 'Second', sizes: ['small'], available: false, reason: 'Full' },
      ],
    })
    await store.settings.applyPreferencePatch(
      w.alice,
      { sandboxProviderOrder: ['old', 'boat'] },
      AT,
    )
    const create = vi.spyOn(cloud.provider, 'createMachine')
    await w.runJob('create', await w.make('auto', null))
    expect(create.mock.calls[0]?.[0]).toMatchObject({ providers: ['old', 'boat'] })
    const disk = await w.saved('unused', 30, 'boat')
    const request = await w.make('next', null)
    await w.runJob('create', request)
    expect(create.mock.calls.at(-1)?.[0].provider).toBe('boat')
    await w.full(request)
    expect(await w.deleting()).toEqual([disk])
    await store.settings.applyPreferencePatch(w.alice, { sandboxProviderOrder: ['cloudkin'] }, AT)
    await w.runJob('create', request)
    expect(create.mock.calls.at(-1)?.[0]).toMatchObject({ providers: ['cloudkin'] })
  })

  it('tries the preferred host before fallback, then frees only the oldest safe disk and resumes the ticket', async () => {
    const w = await host()
    const { store, cloud } = w
    await w.saved('other', 100, 'boat')
    const unsafe = await w.saved('unsaved', 90)
    const warning = await w.saved('partial', 80)
    const returning = await w.saved('returning', 70)
    const awake = await w.saved('awake', 60)
    const taken = await w.saved('taken', 50)
    const oldest = await w.saved('older', 40)
    await w.saved('newer', 30)
    await store.transact(async () => {
      await store.cloudMachines.setEnd(unsafe, { workSaved: false })
      await store.cloudMachines.setEnd(warning, { saveProblem: 'File left out' })
      await store.cloudMachines.setEnd(returning, { returnJson: '{"open":{}}' })
      await store.cloudMachines.observe(awake, {
        powerObserved: 'awake',
        observedAt: AT,
        failureCode: null,
        failureReason: null,
      })
    })
    cloud.provider.capabilities = async () => ({
      enabled: true,
      sizes: ['small'],
      image: { harnesses: [] },
      providers: [
        { id: 'cloudkin', name: 'First', sizes: ['small'], available: false },
        { id: 'boat', name: 'Second', sizes: ['small'], available: true },
      ],
    })
    const create = vi.spyOn(cloud.provider, 'createMachine')
    const request = await w.make('next', null)
    await w.runJob('create', request)
    expect(create.mock.calls[0]?.[0].provider).toBe('cloudkin')
    expect(await w.deleting()).toEqual([])
    // A real use wins between admission and the full host's answer.
    applied(await w.submitAs(w.alice, 'member', 'cloud.wake', { machineId: taken }))
    await w.full(request)
    expect(await w.deleting()).toEqual([oldest])
    const ticket = await store.cloudMachines.get(request)
    expect(ticket?.capacityWait?.reason).toBe('provider')
    await w.runJob('create', request)
    expect(create).toHaveBeenCalledTimes(1)
    await w.runJob('delete', oldest)
    expect((await w.jobOf('create', request))?.dueAt).toBeLessThanOrEqual(Date.now() + 1000)
    await w.runJob('create', request)
    expect(await store.cloudMachines.get(request)).toMatchObject({
      capacityWait: null,
      startOrder: ticket?.startOrder,
      requestedProvider: null,
      powerObserved: 'provisioning',
      provider: 'cloudkin',
    })
    expect(await w.deleting()).toEqual([oldest])
  })

  it('coalesces concurrent create and wake refusals, even if a delete finishes between answers', async () => {
    const w = await host()
    const sleeper = await w.saved('sleeper', 100)
    const first = await w.saved('first', 50)
    await w.saved('second', 10)
    const create = await w.make('create')
    await w.runJob('create', create)
    applied(await w.submitAs(w.alice, 'member', 'cloud.wake', { machineId: sleeper }))
    await w.runJob('wake', sleeper)
    await w.full(sleeper, 'wake')
    await w.runJob('delete', first)
    await w.full(create)
    expect(await w.deleting()).toEqual([first])
    await w.runJob('wake', sleeper)
    expect(await w.store.cloudMachines.get(sleeper)).toMatchObject({
      powerObserved: 'waking',
      capacityWait: null,
      runtimeRef: 'rt-1',
    })
  })

  it('checks a waiting ticket against live capacity before dropping a disk', async () => {
    const w = await host()
    const finished = await w.saved('finished', 10)
    await w.store.cloudMachines.setEnd(finished, { unusedSince: null })
    const waiting = await w.make('waiting')
    await w.runJob('create', waiting)
    await w.full(waiting)
    await w.store.cloudMachines.setEnd(finished, { unusedSince: AT })
    w.cloud.provider.capabilities = async () => ({
      enabled: true,
      sizes: ['small'],
      image: { harnesses: [] },
      providers: [{ id: 'cloudkin', name: 'Host', sizes: ['small'], available: false }],
    })
    await w.runJob('create', waiting)
    expect((await w.store.cloudMachines.get(waiting))?.capacityWait).toBeNull()
    expect(await w.deleting()).toEqual([])
  })
})

describe('the power commands', () => {
  it('joins a create already admitted and lets sleep cancel a still queued wake', async () => {
    const [store] = await stores(['ws_cloud_power'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const machineId = await createdBy(w)
    const power = async (command: string) =>
      applied<{ generation: number }>(await w.submitAs(w.alice, 'member', command, { machineId }))
        .generation
    await w.runJob('create', machineId)
    expect(await power('cloud.wake')).toBe(1)
    expect(await power('cloud.sleep')).toBe(2)
    await w.runJob('sleep', machineId)
    await store.transact(
      async () =>
        await applyOperationEnded(store, {
          workspaceId: store.workspaceId,
          runtimeRef: 'rt-1',
          operationId: 'op-2',
          kind: 'sleep',
          status: 'succeeded',
          state: 'asleep',
          failure: null,
        }),
    )
    cloud.calls.length = 0
    expect(await power('cloud.wake')).toBe(3)
    expect(await power('cloud.sleep')).toBe(4)
    expect(await w.jobOf('wake', machineId)).toBeDefined()
    await w.runJob('wake', machineId)
    expect(await w.jobOf('wake', machineId)).toBeUndefined()
    expect(cloud.calls).toEqual([])
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      powerDesired: 'asleep',
      powerObserved: 'asleep',
      capacityWait: null,
    })
  })

  it('delete removes the machine from the workspace once the cloud deleted it', async () => {
    const [store] = await stores(['ws_cloud_delete'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const machineId = await createdBy(w)
    await w.runJob('create', machineId)

    const first = applied<{ generation: number }>(
      await w.submitAs(w.alice, 'member', 'cloud.delete', { machineId }),
    )
    // While it runs: a second delete answers the first, and a wake is refused.
    expect(
      applied<{ generation: number }>(
        await w.submitAs(w.alice, 'member', 'cloud.delete', { machineId }),
      ),
    ).toEqual(first)
    expect(await w.submitAs(w.alice, 'member', 'cloud.wake', { machineId })).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'conflict' },
    })
    expect((await store.machines.getMachine(machineId))?.revokedAt).toBeNull()
    await w.runJob('delete', machineId)

    expect(cloud.calls.at(-1)).toBe(`delete ${store.workspaceId} ${machineId}:delete:2`)
    expect(await store.cloudMachines.get(machineId)).toMatchObject({ powerObserved: 'deleted' })
    expect((await store.machines.getMachine(machineId))?.revokedAt).not.toBeNull()
    // Once deleted, the machine is gone: every command answers as for an unknown one.
    for (const command of ['cloud.delete', 'cloud.wake', 'cloud.sleep']) {
      expect(await w.submitAs(w.alice, 'member', command, { machineId }), command).toEqual({
        outcome: 'rejected',
        refusal: { kind: 'target-not-found', message: CLOUD_MACHINE_UNKNOWN },
      })
    }
  })

  it("needs manage: another member's cloud machine is refused, its admin's is not", async () => {
    const [store] = await stores(['ws_cloud_manage'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const machineId = await createdBy(w)
    const bob = bobOf(store)

    expect(await w.submitAs(bob, 'member', 'cloud.sleep', { machineId })).toMatchObject({
      outcome: 'rejected',
    })
    expect((await store.cloudMachines.get(machineId))?.generation).toBe(1)
    applied(await w.submitAs(w.admin, 'admin', 'cloud.sleep', { machineId }))
    expect((await store.cloudMachines.get(machineId))?.powerDesired).toBe('asleep')
  })
})

describe("a cloud machine is its member's alone (design 5.4)", () => {
  it('is never shared, and never handed to another active member', async () => {
    const [store] = await stores(['ws_cloud_custody'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const machineId = await createdBy(w)
    const bob = bobOf(store)
    const refused = { code: 'PRECONDITION_FAILED', message: CLOUD_MACHINE_NOT_SHARED }

    await expect(
      w.asAdmin().machines.share({
        id: machineId,
        grantee: bob,
        verb: 'use',
        acknowledgeSharedMachine: true,
      }),
    ).rejects.toMatchObject(refused)
    await expect(
      w.asAdmin().machines.transferOwnership({ id: machineId, newOwnerUserId: bob }),
    ).rejects.toMatchObject(refused)
    expect(await store.machines.custodian(machineId)).toBe(w.alice)
    expect(
      (await store.grants.listForResource('machine', machineId)).map((edge) => edge.grantee),
    ).not.toContain(bob)
  })
})

it('distinguishes no answer from a clean checkout before deletion', async () => {
  const [store] = await stores(['ws_cloud_delete_preview'])
  const w = await workspace(store, fakeControlPlane())
  const id = await createdBy(w)
  vi.spyOn(store.machines, 'awaitsEnrollment').mockResolvedValue(false)
  const ask = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ work: [] })
  expect(await deletePreview(store, { ask }, id)).toMatchObject({
    work: [],
    current: false,
    saved: false,
  })
  expect(await deletePreview(store, { ask }, id)).toMatchObject({
    work: [],
    current: true,
    saved: true,
  })
})

describe('the reconcile job', () => {
  it('learns the final placement even when power is unchanged, keeping a failed save visible', async () => {
    const [store] = await stores(['ws_cloud_placement'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const id = await createdBy(w)
    await w.runJob('create', id)
    expect(await store.cloudMachines.get(id)).toMatchObject({ provider: 'cloudkin' })
    const runtime = cloud.runtimes.get('rt-1')
    if (!runtime) throw new Error('Missing runtime')
    const warning = {
      powerObserved: 'awake',
      observedAt: '2026-12-14T09:59:00.000Z',
      failureCode: 'save-failed',
      failureReason: 'The sandbox could not be saved.',
    } as const
    await store.transact(async () => {
      await store.cloudMachines.observe(id, warning)
    })
    cloud.runtimes.set(runtime.id, { ...runtime, provider: 'boat', state: 'awake' })
    await w.runJob('reconcile')
    expect(await store.cloudMachines.get(id)).toMatchObject({
      ...warning,
      requestedProvider: null,
      provider: 'boat',
    })
    cloud.runtimes.set(runtime.id, { ...runtime, provider: 'boat', state: 'asleep' })
    await w.runJob('reconcile')
    expect(await store.cloudMachines.get(id)).toMatchObject({
      powerObserved: 'asleep',
      failureCode: null,
      failureReason: null,
      provider: 'boat',
    })
    // When the disk goes away, a replacement can be placed automatically again.
    await store.transact(async () => {
      await store.cloudMachines.clearRuntimeRef(id, runtime.id)
    })
    expect(await store.cloudMachines.get(id)).toMatchObject({ provider: null, runtimeRef: null })
  })

  it('fails a machine whose runtime the cloud no longer lists: "machine lost"', async () => {
    const [store] = await stores(['ws_cloud_reconcile'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const lost = await createdBy(w, 'Lost')
    const kept = await createdBy(w, 'Kept')
    await w.runJob('create', lost)
    await w.runJob('create', kept)
    const lostRuntime = (await store.cloudMachines.get(lost))?.runtimeRef ?? ''
    cloud.runtimes.delete(lostRuntime)

    expect((await w.runJob('reconcile'))?.outcome).toBeDefined()

    expect(cloud.calls.filter((call) => call.startsWith('list'))).toEqual([
      `list ${store.workspaceId}`,
    ])
    expect(await store.cloudMachines.get(lost)).toMatchObject({
      powerObserved: 'failed',
      failureCode: 'platform-lost',
      failureReason: MACHINE_LOST,
    })
    expect(await store.cloudMachines.get(kept)).toMatchObject({ powerObserved: 'provisioning' })
  })

  it.each([
    ['idle: it stays asleep until its next use', false, null],
    ['with a command waiting: it wakes at once', true, null],
    ['met on its way down', false, 'sleeping'],
    ['on record as asleep already, but still wished awake', false, 'asleep'],
  ] as const)('takes a machine its provider stopped for asleep, %s', async (_name, busy, seen) => {
    const [store] = await stores(['ws_cloud_stopped'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const machineId = await createdBy(w)
    await w.runJob('create', machineId)
    vi.spyOn(store.machines, 'awaitsEnrollment').mockResolvedValue(false)
    await store.transact(async () => {
      await store.cloudMachines.observe(machineId, {
        powerObserved: 'awake',
        observedAt: AT,
        failureCode: null,
        failureReason: null,
      })
    })
    const use = async () =>
      await store.transact(
        async () =>
          await createMachineCommand(store, {
            id: 'use:ses_stopped:1',
            kind: 'session.interrupt',
            machineId,
            partition: 'session:ses_stopped',
            body: { sessionId: 'ses_stopped', waitMs: 1_000 },
          }),
      )
    if (busy) await use()
    const runtimeId = (await store.cloudMachines.get(machineId))?.runtimeRef ?? ''
    const runtime = cloud.runtimes.get(runtimeId)
    if (!runtime) throw new Error('Missing runtime')
    if (seen === 'sleeping') {
      cloud.runtimes.set(runtimeId, { ...runtime, state: 'sleeping' })
      await w.runJob('reconcile')
      expect((await store.cloudMachines.get(machineId))?.powerObserved).toBe('sleeping')
    }
    if (seen === 'asleep')
      await store.transact(async () => {
        await store.cloudMachines.observe(machineId, {
          powerObserved: 'asleep',
          observedAt: AT,
          failureCode: null,
          failureReason: null,
        })
      })
    cloud.runtimes.set(runtimeId, { ...runtime, state: 'asleep' })
    cloud.calls.length = 0

    await w.runJob('reconcile')
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      powerDesired: busy ? 'awake' : 'asleep',
      powerObserved: 'asleep',
    })
    if (!busy) await use()
    await w.runJob('wake', machineId)
    expect(cloud.calls.filter((call) => call.startsWith('wake'))).toHaveLength(1)
  })

  it('fails a sandbox that never connected, keeps it failed, and gives its runtime back', async () => {
    const [store] = await stores(['ws_cloud_unconnected'])
    const cloud = fakeControlPlane()
    let now = NOW
    const w = await workspace(store, cloud, PLAN, () => now)
    const machineId = await createdBy(w)
    await w.runJob('create', machineId)
    const reconcileDue = async () =>
      (await store.database.jobs.get(store.workspaceId, CLOUD_MACHINE_RECONCILE.kind, ''))?.dueAt
    const before = (await reconcileDue()) ?? 0
    // The control plane handed it its code: it is up, and its daemon should come next.
    const runtime = cloud.runtimes.get('rt-1')
    if (!runtime) throw new Error('Missing runtime')
    cloud.runtimes.set(runtime.id, { ...runtime, state: 'awake' })
    await store.transact(async () => {
      const row = await store.cloudMachines.get(machineId)
      if (!row) throw new Error('Missing sandbox')
      await observeCloudMachine(store, row, {
        powerObserved: 'awake',
        observedAt: new Date(now).toISOString(),
        failureCode: null,
        failureReason: null,
      })
    })
    // The look at it does not wait for the reconcile's own five minutes.
    expect(await reconcileDue()).toBeLessThan(before)

    now += CONNECT_DEADLINE_MS - 1
    await w.runJob('reconcile')
    expect(await store.cloudMachines.get(machineId)).toMatchObject({ powerObserved: 'awake' })

    // The cloud's silence does not keep a person waiting; its runtime is given back afterwards.
    now += 1
    const failed = {
      powerObserved: 'failed',
      failureCode: 'no-connection',
      failureReason: NO_CONNECTION,
    }
    const list = vi.spyOn(cloud.provider, 'listRuntimes').mockRejectedValueOnce(new TypeError('x'))
    await w.runJob('reconcile')
    list.mockRestore()
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      ...failed,
      runtimeRef: 'rt-1',
    })

    // The cloud still says "awake", and refuses the delete once: it stays failed.
    const refuse = vi
      .spyOn(cloud.provider, 'requestOperation')
      .mockRejectedValueOnce(new TypeError('fetch failed'))
    await w.runJob('reconcile')
    refuse.mockRestore()
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      ...failed,
      runtimeRef: 'rt-1',
    })

    await w.runJob('reconcile')
    expect(cloud.runtimes.size).toBe(0)
    expect(await store.cloudMachines.get(machineId)).toMatchObject({ ...failed, runtimeRef: null })
    await w.runJob('reconcile')
    expect(await store.cloudMachines.get(machineId)).toMatchObject(failed)

    applied(await w.submitAs(w.alice, 'member', 'cloud.retry', { machineId }))
    await w.runJob('create', machineId)
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      powerObserved: 'provisioning',
      runtimeRef: 'rt-2',
    })
  })

  it('leaves a sandbox alone whose daemon did connect, however late', async () => {
    const [store] = await stores(['ws_cloud_connected'])
    const cloud = fakeControlPlane()
    let now = NOW
    const w = await workspace(store, cloud, PLAN, () => now)
    const machineId = await createdBy(w)
    await w.runJob('create', machineId)
    const runtime = cloud.runtimes.get('rt-1')
    if (!runtime) throw new Error('Missing runtime')
    cloud.runtimes.set(runtime.id, { ...runtime, state: 'awake' })
    const see = async (powerObserved: 'awake' | 'failed') =>
      await store.transact(async () => {
        await store.cloudMachines.observe(machineId, {
          powerObserved,
          observedAt: new Date(now).toISOString(),
          failureCode: powerObserved === 'failed' ? 'no-connection' : null,
          failureReason: powerObserved === 'failed' ? NO_CONNECTION : null,
        })
      })
    vi.spyOn(store.machines, 'awaitsEnrollment').mockResolvedValue(false)
    await see('awake')
    now += 10 * CONNECT_DEADLINE_MS
    await w.runJob('reconcile')
    expect(await store.cloudMachines.get(machineId)).toMatchObject({ powerObserved: 'awake' })
    // It connected after it was given up, before its runtime went: it is a machine like any other.
    await see('failed')
    await w.runJob('reconcile')
    expect(cloud.runtimes.size).toBe(1)
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      powerObserved: 'awake',
      failureCode: null,
    })
  })

  it('marks nothing failed when the cloud cannot be reached', async () => {
    const [store] = await stores(['ws_cloud_unreachable'])
    const cloud = fakeControlPlane()
    const w = await workspace(store, cloud)
    const machineId = await createdBy(w)
    await w.runJob('create', machineId)
    const before = await store.cloudMachines.get(machineId)
    cloud.runtimes.clear()
    cloud.unreachable()

    await w.runJob('reconcile')

    expect(cloud.calls.at(-1)).toBe(`list ${store.workspaceId}`)
    expect(await store.cloudMachines.get(machineId)).toEqual(before)
  })
})

describe("another workspace's cloud machine", () => {
  it('is refused by every command exactly like an unknown id, and nothing moves', async () => {
    const [storeA, storeB] = await stores(['ws_cloud_iso_a', 'ws_cloud_iso_b'])
    const cloud = fakeControlPlane()
    const a = await workspace(storeA, cloud)
    const b = await workspace(storeB, cloud)
    const foreign = await createdBy(b)
    const unknown = asMachineId('cloud-unknown')

    for (const command of ['cloud.sleep', 'cloud.wake', 'cloud.delete']) {
      for (const [user, role] of [
        [a.admin, 'admin'],
        [a.alice, 'member'],
      ] as const) {
        const asForeign = await a.submitAs(user, role, command, { machineId: foreign })
        const asUnknown = await a.submitAs(user, role, command, { machineId: unknown })
        expect(asForeign, `${command} as ${role}`).toEqual(asUnknown)
        expect(asForeign).toEqual({
          outcome: 'rejected',
          refusal: { kind: 'target-not-found', message: CLOUD_MACHINE_UNKNOWN },
        })
      }
    }
    expect(await storeB.cloudMachines.get(foreign)).toMatchObject({
      powerDesired: 'awake',
      generation: 1,
    })
    expect(await storeA.cloudMachines.all()).toEqual([])
    expect(cloud.calls).toEqual([])
  })
})
