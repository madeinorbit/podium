/**
 * UNINSTALLING PODIUM FROM A MACHINE IS THE MACHINE COMMAND `machine.uninstall` (POD-8116).
 *
 * Four settings:
 *  - a store with its ledger composed and nothing else (what an api process and the background
 *    worker hold): the creation, every end of the kind, and the worker's revoke job;
 *  - a real registry: a person's ask through `effects.create`, its refusals, a hand revoke;
 *  - a machine command service over the composed store, the daemon played by the test: the
 *    hand-over's `manage` recheck, a cancel while the machine is offline;
 *  - two and three stores on one database: the api side creates, a registry on another handle
 *    (the machine process) applies the machine's report, a third (the worker) revokes.
 * The daemon's own work is `apps/daemon/src/machine-commands/uninstall.test.ts`.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asMachineId,
  asMutationId,
  firstAdminMemberId,
  type MachineId,
  mintDeviceId,
  type UserId,
} from '@podium/model'
import { commandStatusText, machineUninstallStatus } from '@podium/protocol/command-status'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import { grantMachineUse } from '../../test-support/host-daemon'
import { runJobNow, runJobTwice } from '../../test-support/jobs'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { reportBatchToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { commandRecordInput } from '../effects/published-input'
import { jobKinds } from '../jobs/kinds'
import {
  announceEnded,
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  effectIdOfCommand,
  expireDueCommands,
  getMachineCommand,
  MachineCommandService,
  machineCommandKinds,
} from '../machine-commands'
import { MachineNudges } from '../machine-nudges'
import {
  MACHINE_REVOKE_AFTER_UNINSTALL,
  REVOKE_AFTER_UNINSTALL_JOB,
  revokeAfterUninstall,
} from './revoke-after-uninstall-job'
import {
  buildUninstallCommand,
  MACHINE_UNINSTALL_KIND,
  scheduleRevokeOnSuccess,
  uninstallPartition,
} from './uninstall-command'

const BOX = asMachineId('m-8116-box')
const COLLEAGUE = 'usr_8116_colleague' as UserId
const OUTCOMES = [{ harness: 'claude', file: '/home/u/.claude.json', status: 'restored' }]

const stores: SessionStore[] = []
const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
  for (const store of stores.splice(0).reverse()) await store.close()
})

async function addBox(store: SessionStore, owner: UserId | null): Promise<void> {
  await store.machines.upsertMachine({
    id: BOX,
    name: 'build-box',
    hostname: 'build-box',
    tokenHash: 'build-box',
    ownerUserId: owner,
    assignment: { server: false, agentExecution: true },
  })
}

/** As an api process or the background worker composes a store: a ledger; no registry, no link. */
async function composed(path = ':memory:'): Promise<SessionStore> {
  const store = await openTestStore(path)
  stores.push(store)
  await testRecordWritingStores(store.database, {
    now: Date.now,
    effectExecutors: { get: () => undefined },
  }).store(store.workspaceId)
  return store
}

async function createUninstall(
  store: SessionStore,
  opts: { onBehalfOf?: UserId; startBy?: number; force?: boolean } = {},
) {
  const { command, created } = await createMachineCommand(store, {
    kind: MACHINE_UNINSTALL_KIND,
    machineId: BOX,
    partition: uninstallPartition(BOX),
    body: opts.force ? { force: true } : {},
    onBehalfOf: opts.onBehalfOf ?? (await firstAdminMemberId(store)),
    ...(opts.startBy === undefined ? {} : { startBy: opts.startBy }),
  })
  expect(created).toBe(true)
  return command
}

const recordOf = async (store: SessionStore, commandId: string) =>
  await store.effects.get(effectIdOfCommand(commandId) as string)

const revokeJob = async (store: SessionStore) =>
  await store.database.jobs.get(store.workspaceId, MACHINE_REVOKE_AFTER_UNINSTALL.kind, BOX)

const runRevokeJob = async (store: SessionStore) =>
  await runJobNow(store.database, jobKinds, {
    kind: MACHINE_REVOKE_AFTER_UNINSTALL.kind,
    workspace: store.workspaceId,
    key: BOX,
  })

const revokeAudits = async (store: SessionStore) =>
  (await store.settingsAudit.list()).filter(
    (row) =>
      row.command === 'machines.revoke' &&
      (row.detail as { machineId?: string })?.machineId === BOX,
  )

const succeeded = { state: 'succeeded' as const, result: { scheduled: true, outcomes: OUTCOMES } }

describe('the kind', () => {
  it('is defined with its status, its request, a manage recheck and its end; the job is defined', () => {
    const kind = machineCommandKinds.get(MACHINE_UNINSTALL_KIND)
    expect(kind?.recheck).toBe('manage')
    expect(kind?.status?.view).toBe(machineUninstallStatus)
    expect(kind?.status?.request).toBeDefined()
    expect(kind?.scrubOnEnd).toBeUndefined()
    expect(machineCommandKinds.endedHandlers(MACHINE_UNINSTALL_KIND)).toContain(
      scheduleRevokeOnSuccess,
    )
    expect(jobKinds.get(MACHINE_REVOKE_AFTER_UNINSTALL.kind)).toBe(REVOKE_AFTER_UNINSTALL_JOB)
    expect(REVOKE_AFTER_UNINSTALL_JOB.lane).toBe('worker')
  })

  it('publishes its body whole: it holds no person’s text', () => {
    expect(commandRecordInput(MACHINE_UNINSTALL_KIND, { force: true })).toEqual({ force: true })
  })

  it('4: says what it waits for, and that a sent uninstall has not confirmed', () => {
    const text = (status: string, machineOnline?: boolean) =>
      commandStatusText(machineUninstallStatus, {
        kind: MACHINE_UNINSTALL_KIND,
        status,
        cancelRequested: false,
        machineOnline,
        machineName: 'build-box',
      }).line
    expect(text('pending', false)).toBe('Waiting for build-box (offline)')
    expect(text('running')).toBe(
      'Sent to build-box. It has not confirmed. If the machine is gone, remove it from the list',
    )
  })
})

describe('with the ledger composed and no registry (an api process, the background worker)', () => {
  it('3, C: waits for its machine with no latest start; the expiry job never ends it', async () => {
    const store = await composed()
    await addBox(store, await firstAdminMemberId(store))
    const command = await createUninstall(store)
    expect(command).toMatchObject({ state: 'waiting', partition: `machine:${BOX}`, body: {} })
    const record = await recordOf(store, command.id)
    expect(record).toMatchObject({ status: 'pending', target: { kind: 'machine', id: BOX } })
    expect(record?.deadlineAt).toBeUndefined()
    await store.transact(
      async () => await expireDueCommands(store, 100, { now: () => Date.now() + 365 * 86_400_000 }),
    )
    expect((await getMachineCommand(store, command.id))?.state).toBe('waiting')
  })

  it('refuses the server’s own machine (hosts-server) and a gone or revoked one (not-found), from rows', async () => {
    const store = await composed()
    const owner = await firstAdminMemberId(store)
    await addBox(store, owner)
    const host = store.hostMachine?.id as MachineId
    await store.machines.upsertMachine({
      id: host,
      name: 'test-host',
      hostname: 'test-host',
      tokenHash: 'test',
      ownerUserId: owner,
      assignment: { server: true, agentExecution: true },
    })
    expect(await buildUninstallCommand({}, { kind: 'machine', id: host }, { store })).toMatchObject(
      { kind: 'conflict', message: expect.stringMatching(/^hosts-server: /) },
    )
    expect(
      await buildUninstallCommand({}, { kind: 'machine', id: 'm-nowhere' }, { store }),
    ).toMatchObject({ kind: 'target-not-found' })
    expect(
      await buildUninstallCommand({ force: true }, { kind: 'machine', id: BOX }, { store }),
    ).toEqual({ machineId: BOX, partition: `machine:${BOX}`, body: { force: true } })
    await store.machines.revokeMachine(BOX)
    expect(await buildUninstallCommand({}, { kind: 'machine', id: BOX }, { store })).toMatchObject({
      kind: 'target-not-found',
    })
  })

  it('1, 2: a succeeded end schedules ONE revoke job and revokes nothing itself; applied twice, still one row', async () => {
    const store = await composed()
    const owner = await firstAdminMemberId(store)
    await addBox(store, owner)
    const command = await createUninstall(store)
    await endCommandAsMachine(store, command.id, succeeded)
    expect(await recordOf(store, command.id)).toMatchObject({
      status: 'succeeded',
      result: { scheduled: true, outcomes: OUTCOMES },
    })
    // Not revoked in the report's transaction: the worker's job does it.
    expect((await store.machines.getMachine(BOX))?.revokedAt).toBeNull()
    const job = await revokeJob(store)
    expect(job?.payloadJson && JSON.parse(job.payloadJson)).toEqual({
      machineId: BOX,
      commandId: command.id,
    })
    // B: the same end again (a second announce of the ended row): one row, nothing thrown.
    const row = await store.machineCommands.get(command.id)
    await store.transact(async () => await announceEnded(commandEndedContext(store), [row!]))
    expect(
      await store.database.jobs.ofKind(store.workspaceId, MACHINE_REVOKE_AFTER_UNINSTALL.kind),
    ).toMatchObject([{ key: BOX }])
  })

  it('B: every other end leaves the machine and schedules nothing, without throwing', async () => {
    const store = await composed()
    await addBox(store, await firstAdminMemberId(store))
    for (const [state, reason] of [
      ['failed', 'desktop-supervised'],
      ['failed', 'server-mode'],
      ['failed', 'launch-failed'],
      ['unknown', 'interrupted'],
    ] as const) {
      const command = await createUninstall(store)
      await endCommandAsMachine(store, command.id, { state, reason })
      expect(await recordOf(store, command.id)).toMatchObject({ error: { code: reason } })
    }
    // A cancel while it waits.
    const waiting = await createUninstall(store)
    await cancelMachineCommand(store, waiting.id)
    expect((await recordOf(store, waiting.id))?.status).toBe('cancelled')
    expect(await revokeJob(store)).toBeUndefined()
    expect((await store.machines.getMachine(BOX))?.revokedAt).toBeNull()
  })

  it("B: the worker's expiry job ends one with a start-by in a worker composition: no job, no throw", async () => {
    const worker = await composed()
    await addBox(worker, await firstAdminMemberId(worker))
    const T = Date.now()
    const command = await createUninstall(worker, { startBy: T + 1_000 })
    await worker.transact(async () => await expireDueCommands(worker, 10, { now: () => T + 2_000 }))
    expect(await recordOf(worker, command.id)).toMatchObject({
      status: 'expired',
      error: { code: 'start-by-passed' },
    })
    expect(await revokeJob(worker)).toBeUndefined()
  })

  it('1, 2: the job revokes the machine once, with the asker as the audit’s actor; twice is one revoke', async () => {
    const store = await composed()
    const owner = await firstAdminMemberId(store)
    await addBox(store, owner)
    await grantMachineUse(store, BOX, owner, owner)
    const other = await createUninstall(store)
    const command = await createUninstall(store)
    await endCommandAsMachine(store, command.id, succeeded)
    const [first, second] = await runJobTwice(store.database, jobKinds, {
      kind: MACHINE_REVOKE_AFTER_UNINSTALL.kind,
      workspace: store.workspaceId,
      key: BOX,
    })
    expect(first?.outcome).toBe('done')
    expect(second?.outcome).toBe('done')
    expect((await store.machines.getMachine(BOX))?.revokedAt).not.toBeNull()
    // Every shared edge goes; the custody edge stays, as with every revoke (a re-pair keeps it).
    expect(
      (await store.grants.listForResource('machine', BOX)).filter((edge) => !edge.custody),
    ).toEqual([])
    const audits = await revokeAudits(store)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ actorKind: 'user', actorId: owner, onBehalfOf: owner })
    // The machine's other open command ends with the machine.
    expect(await getMachineCommand(store, other.id)).toMatchObject({
      state: 'failed',
      reason: 'machine-deleted',
    })
    expect(await revokeJob(store)).toBeUndefined()
  })

  it('B: the machine row gone, or a command that is not a succeeded uninstall: the job answers, never throws', async () => {
    const store = await composed()
    await addBox(store, await firstAdminMemberId(store))
    const failed = await createUninstall(store)
    await endCommandAsMachine(store, failed.id, { state: 'failed', reason: 'server-mode' })
    expect(
      await store.transact(
        async () => await revokeAfterUninstall(store, { machineId: BOX, commandId: failed.id }),
      ),
    ).toBe('not-an-uninstall')
    expect((await store.machines.getMachine(BOX))?.revokedAt).toBeNull()
    expect(
      await store.transact(
        async () =>
          await revokeAfterUninstall(store, {
            machineId: 'm-8116-gone',
            commandId: 'effect:eff_gone',
          }),
      ),
    ).toBe('absent')
  })
})

describe('in a registry (a person’s ask, a hand revoke)', () => {
  async function makeRegistry() {
    const store = await openTestStore(':memory:')
    stores.push(store)
    const owner = await firstAdminMemberId(store)
    await store.machines.upsertMachine({
      id: store.hostMachine!.id,
      name: 'test-host',
      hostname: 'test-host',
      tokenHash: 'test',
      ownerUserId: owner,
      assignment: { server: true, agentExecution: true },
    })
    await addBox(store, owner)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reg)
    return { reg, store, owner }
  }
  type Reg = Awaited<ReturnType<typeof makeRegistry>>

  const ask = async (
    r: Reg,
    machineId: string,
    input: Record<string, unknown> = {},
    as: { user: UserId; role: 'admin' | 'member' } = { user: r.owner, role: 'admin' },
  ) => {
    const id = mintDeviceId('eff_')
    const reply = await r.reg.services.syncWrite.submit(
      {
        mutationId: asMutationId(mintDeviceId('mut_')),
        command: 'effects.create',
        version: 1,
        input: {
          id,
          kind: MACHINE_UNINSTALL_KIND,
          target: { kind: 'machine', id: machineId },
          input,
        },
      },
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, as.user, as.role),
      'trpc',
    )
    return { id, commandId: `effect:${id}`, reply }
  }

  it('stores the record and its command in one unit of work, on behalf of the member who asked', async () => {
    const r = await makeRegistry()
    const { id, commandId, reply } = await ask(r, BOX, { force: true })
    expect(reply.outcome).toBe('applied')
    expect(await r.store.effects.get(id)).toMatchObject({
      kind: MACHINE_UNINSTALL_KIND,
      status: 'pending',
      machineId: BOX,
      createdBy: r.owner,
    })
    expect(await getMachineCommand(r.store, commandId)).toMatchObject({
      state: 'waiting',
      partition: `machine:${BOX}`,
      onBehalfOf: r.owner,
      body: { force: true },
    })
  })

  it('5: refuses the server’s machine with hosts-server and a member without manage; writes nothing', async () => {
    const r = await makeRegistry()
    const host = await ask(r, r.store.hostMachine!.id)
    expect(host.reply).toMatchObject({
      outcome: 'rejected',
      refusal: { message: expect.stringMatching(/^hosts-server: /) },
    })
    expect(await r.store.effects.get(host.id)).toBeUndefined()
    await memberFacts(r.store).create({
      id: COLLEAGUE,
      displayName: 'Colleague',
      role: 'member',
      createdAt: '2026-01-01T00:00:00.000Z',
      disabledAt: null,
    })
    await grantMachineUse(r.store, BOX, COLLEAGUE, r.owner)
    const user = await ask(r, BOX, {}, { user: COLLEAGUE, role: 'member' })
    expect(user.reply.outcome).toBe('rejected')
    expect(await r.store.effects.get(user.id)).toBeUndefined()
  })

  it('4: removing the machine by hand ends a sent, unconfirmed uninstall machine-deleted; the delete succeeds', async () => {
    const r = await makeRegistry()
    const { id, commandId } = await ask(r, BOX)
    const row = await r.store.machineCommands.get(commandId)
    const { epoch } = await r.store.machineCommands.heads(BOX, Date.now())
    await r.store.machineCommands.handOver({
      id: commandId,
      afterSeq: row!.seq - 1,
      epoch,
      bodyJson: row!.bodyJson,
      now: Date.now(),
    })
    // C, after hand-over: no server timer ends it; it waits for the machine's report.
    await r.store.transact(
      async () =>
        await expireDueCommands(r.store, 100, { now: () => Date.now() + 365 * 86_400_000 }),
    )
    expect(await getMachineCommand(r.store, commandId)).toMatchObject({
      state: 'waiting',
      handedOver: true,
    })
    await r.reg.live.machines.revokeMachine(BOX, { by: r.owner })
    expect((await r.store.machines.getMachine(BOX))?.revokedAt).not.toBeNull()
    expect(await getMachineCommand(r.store, commandId)).toMatchObject({
      state: 'unknown',
      reason: 'machine-deleted',
    })
    expect((await r.store.effects.get(id))?.error?.code).toBe('machine-deleted')
    expect(await revokeJob(r.store)).toBeUndefined()
  })
})

describe('the hand-over (the machine process’s command service; the daemon played by the test)', () => {
  async function service(store: SessionStore, manage: boolean) {
    const frames: ControlMessage[] = []
    const nudges = new MachineNudges({ store, connectedHere: () => [BOX], poll: false })
    nudges.start()
    const svc = new MachineCommandService({
      store,
      nudges,
      send: (_machineId, message) => {
        frames.push(message)
        return true
      },
      linkSupports: () => true,
      mayUseMachine: async () => true,
      mayManageMachine: async () => manage,
      now: Date.now,
    })
    svc.start()
    const mark = async () => {
      await svc.onCommandsReceived(BOX, {
        type: 'machineCommandsReceived',
        databaseId: 'db-8116',
        epoch: 0,
        mark: 0,
      })
      for (let round = 0; round < 3; round++) {
        await store.database.wakeUps.settled()
        await new Promise<void>((resolve) => setImmediate(resolve))
        await nudges.settled()
        await svc.settled()
      }
    }
    const sent = () => frames.filter((m): m is MachineCommandMessage => m.type === 'machineCommand')
    const close = async () => {
      await svc.close()
      await nudges.close()
    }
    return { mark, sent, close }
  }

  it('5: a member who lost manage but kept use before the hand-over ends it access-ended, unsent', async () => {
    const store = await composed()
    await addBox(store, await firstAdminMemberId(store))
    const command = await createUninstall(store, { onBehalfOf: COLLEAGUE })
    const s = await service(store, false)
    try {
      await s.mark()
      expect(s.sent()).toEqual([])
      expect(await getMachineCommand(store, command.id)).toMatchObject({
        state: 'failed',
        reason: 'access-ended',
      })
      expect((await recordOf(store, command.id))?.error?.code).toBe('access-ended')
      expect(await revokeJob(store)).toBeUndefined()
    } finally {
      await s.close()
    }
  })

  it('3: cancelled while the machine was offline, nothing reaches the machine when it connects', async () => {
    const store = await composed()
    await addBox(store, await firstAdminMemberId(store))
    const command = await createUninstall(store)
    await cancelMachineCommand(store, command.id)
    const s = await service(store, true)
    try {
      await s.mark()
      expect(s.sent()).toEqual([])
      expect((await recordOf(store, command.id))?.status).toBe('cancelled')
    } finally {
      await s.close()
    }
  })

  it('a member who still may manage: the machine gets it', async () => {
    const store = await composed()
    await addBox(store, await firstAdminMemberId(store))
    const command = await createUninstall(store)
    const s = await service(store, true)
    try {
      await s.mark()
      expect(s.sent().map((m) => m.id)).toEqual([command.id])
    } finally {
      await s.close()
    }
  })
})

describe('6 (A): asked in an api process, reported to the machine process, revoked by the worker', () => {
  it('the report ends the command in the machine process; the revoke runs in the worker; nothing parked', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'machine-uninstall-processes-')), 'podium.db')
    // THE API PROCESS: the data composition only (a ledger; no registry, no link, no runner).
    const api = await composed(file)
    const owner = await firstAdminMemberId(api)
    await addBox(api, owner)
    const command = await createUninstall(api, { onBehalfOf: owner })

    // THE MACHINE PROCESS: its own store handle and its live composition.
    const machineStore = await openTestStore(file)
    stores.push(machineStore)
    const machine = await SessionRegistry.create(machineStore, undefined, { instanceId: 'default' })
    registries.push(machine)
    const { epoch } = await machineStore.machineCommands.heads(BOX, Date.now())
    await machineStore.transact(async () => {
      const row = await machineStore.machineCommands.get(command.id)
      await machineStore.machineCommands.handOver({
        id: command.id,
        afterSeq: (row?.seq ?? 1) - 1,
        epoch,
        bodyJson: row?.bodyJson ?? '{}',
        now: Date.now(),
      })
    })
    await reportBatchToServer(machine, BOX, [
      { kind: 'machineCommandStarted', body: { epoch, id: command.id } },
      { kind: 'machineCommandResult', body: { epoch, id: command.id, ...succeeded } },
    ])
    // The same result again (a resent report): applied once.
    await reportBatchToServer(machine, BOX, [
      { kind: 'machineCommandResult', body: { epoch, id: command.id, ...succeeded } },
    ])
    expect(await machine.machineReports.parked()).toEqual([])
    expect(await recordOf(api, command.id)).toMatchObject({ status: 'succeeded' })
    // The report's transaction scheduled the revoke and did not revoke.
    expect((await api.machines.getMachine(BOX))?.revokedAt).toBeNull()
    expect(await revokeJob(api)).toBeDefined()

    // THE BACKGROUND WORKER: a third handle, its stores composed as the worker composes them.
    const workerStore = await composed(file)
    expect((await runRevokeJob(workerStore))?.outcome).toBe('done')
    expect((await api.machines.getMachine(BOX))?.revokedAt).not.toBeNull()
    expect(await revokeAudits(api)).toHaveLength(1)
  })

  it('1: the machine process closes the daemon’s link from the revoke rows the worker wrote', async () => {
    // One store shared by the machine process's registry and the job runner: the local refresh
    // hears a commit through the change log of the store that made it (credential-races.test.ts).
    const store = await composed()
    const owner = await firstAdminMemberId(store)
    await store.machines.upsertMachine({
      id: store.hostMachine!.id,
      name: 'test-host',
      hostname: 'test-host',
      tokenHash: 'test',
      ownerUserId: owner,
      assignment: { server: true, agentExecution: true },
    })
    await addBox(store, owner)
    const machine = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(machine)
    let closed = 0
    machine.live.machines.registerCredentialConnection(BOX, () => closed++)
    const command = await createUninstall(store)
    await endCommandAsMachine(store, command.id, succeeded)
    expect(closed).toBe(0)
    // The job runs with no registry of its own: it writes rows and emits on no bus.
    expect((await runRevokeJob(store))?.outcome).toBe('done')
    await vi.waitFor(() => expect(closed).toBe(1), { timeout: 5_000, interval: 10 })
  })
})
