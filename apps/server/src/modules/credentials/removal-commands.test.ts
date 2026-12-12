/**
 * WHAT PODIUM LEFT ON A MACHINE IS REMOVED BY A MACHINE COMMAND (POD-8075; credential
 * management §8 "cleanup").
 *
 * The placement row is the record of its removal: the transaction that sets it
 * `removal-pending` creates `login.remove` (a copied login file) or `home.remove` (a home), and
 * the command's end, in whichever process ended it, writes the row. Nothing retries on a connect.
 *
 * Two compositions are used:
 *  - a store with its ledger composed and nothing else: what an api process and the background
 *    worker build (no SessionRegistry, no machine link);
 *  - for (A), a second handle of the same database with a SessionRegistry, the machine process,
 *    which applies the machine's report.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asCredentialId, asMachineId, asUserId, type MachineId } from '@podium/model'
import {
  commandStatusText,
  homeRemoveStatus,
  loginRemoveStatus,
} from '@podium/protocol/command-status'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeWorkspaceLedger } from '../../ledger-composition'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { reportBatchToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import {
  announceEnded,
  commandEndedContext,
  createMachineCommand,
  effectIdOfCommand,
  expireDueCommands,
  getMachineCommand,
  type MachineCommandView,
} from '../machine-commands'
import { CredentialHealth } from './health'
import { homeHarnessFor } from './home-removers'
import { listCredentials } from './list'
import { Placements } from './placements'
import {
  HOME_REMOVE_KIND,
  LOGIN_REMOVE_KIND,
  placementRemovalEffectId,
  placementRemovalEnded,
  placementRunOf,
  requestPlacementRemoval,
  requestSignInHomeRemoval,
} from './removal-commands'

const OWNER = asUserId('user:removal-owner')
const MACHINE = asMachineId('machine:removal-laptop')
const OTHER_HOME = 'cred_00000000-0000-4000-8000-0000000000e1:claude-code'
const FINGERPRINT = 'fp-FAKE-removal'

async function prepare(store: SessionStore): Promise<void> {
  await memberFacts(store).create(
    {
      id: OWNER,
      displayName: 'Owner',
      role: 'member',
      createdAt: new Date().toISOString(),
      disabledAt: null,
    },
    'not-a-real-hash',
  )
  await store.machines.upsertMachine({
    id: MACHINE,
    name: 'Laptop',
    hostname: 'laptop.invalid',
    tokenHash: 'h',
    ownerUserId: OWNER,
  })
}

async function claudeLogin(store: SessionStore, id?: string) {
  return await store.credentials.insert({
    ...(id ? { id: asCredentialId(id) } : {}),
    ownerUserId: OWNER,
    label: 'Max',
    type: 'anthropic.claude-login',
    identity: { fingerprint: FINGERPRINT },
  })
}

const openRemovals = async (store: SessionStore, kind: string, machineId: MachineId = MACHINE) =>
  await store.machineCommands.openOfKind(machineId, kind)

const recordOf = async (store: SessionStore, commandId: string) =>
  await store.effects.get(effectIdOfCommand(commandId) as string)

describe('homeHarnessFor', () => {
  it('maps a subscription login to the harness whose home holds it', () => {
    expect(homeHarnessFor('anthropic.claude-login')).toBe('claude-code')
    expect(homeHarnessFor('openai.chatgpt-login')).toBe('codex')
    expect(homeHarnessFor('anthropic.api-key')).toBeUndefined()
  })
})

describe('the command names one run of one placement (rule 3c)', () => {
  it('round-trips the placement and the run from the id, and ignores any other command', () => {
    const ref = { credentialId: asCredentialId('cred_x'), machineId: MACHINE }
    const id = `effect:${placementRemovalEffectId('propagated-file', ref, 3)}`
    expect(placementRunOf({ id, kind: LOGIN_REMOVE_KIND, machineId: MACHINE })).toEqual({
      ref: { ...ref, kind: 'propagated-file' },
      seq: 3,
    })
    // Another machine, another kind, a sign-in's own home: no placement.
    expect(placementRunOf({ id, kind: LOGIN_REMOVE_KIND, machineId: asMachineId('m') })).toBe(
      undefined,
    )
    expect(placementRunOf({ id, kind: HOME_REMOVE_KIND, machineId: MACHINE })).toBeUndefined()
    expect(
      placementRunOf({
        id: `effect:sign-in-home-remove:signin_x:${MACHINE}`,
        kind: HOME_REMOVE_KIND,
        machineId: MACHINE,
      }),
    ).toBeUndefined()
  })
})

describe('with the ledger composed and no registry (an api process, the background worker)', () => {
  let store: SessionStore
  let health: CredentialHealth

  beforeEach(async () => {
    store = await openTestStore(':memory:')
    await prepare(store)
    await store.attachChangeLog()
    composeWorkspaceLedger(store, { now: Date.now })
    health = new CredentialHealth({ store, placements: new Placements({ store }) })
  })

  afterEach(async () => {
    await store.close()
  })

  it('1: a copied login removed while its machine is offline waits as one login.remove; its end removes the row', async () => {
    const credential = await claudeLogin(store)
    const ref = {
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file' as const,
    }
    await store.credentials.recordPlacement(ref)
    await health.removeEverywhere(credential.id, OWNER)
    expect(await store.credentials.getPlacement(ref)).toMatchObject({
      state: 'removal-pending',
      removalSeq: 1,
    })
    const [command, ...more] = await openRemovals(store, LOGIN_REMOVE_KIND)
    expect(more).toEqual([])
    expect(command).toMatchObject({
      id: `effect:login-remove:${credential.id}:1:${MACHINE}`,
      partition: `harness:${MACHINE}:claude-code`,
    })
    expect(await store.machineCommands.get(command?.id as string)).toMatchObject({
      onBehalfOf: OWNER,
      startBy: null,
      sentAt: null,
    })
    expect(JSON.parse(command?.bodyJson ?? '{}')).toEqual({
      harness: 'claude-code',
      fingerprint: FINGERPRINT,
    })
    // Visibly: the removed credential still lists, with its pending machine.
    expect(await listCredentials(store, OWNER)).toEqual([
      expect.objectContaining({
        id: credential.id,
        status: 'revoked',
        homes: [{ machineId: MACHINE, homeId: 'default', state: 'removal-pending' }],
      }),
    ])
    // The expiry job never ends a removal: it has no start-by, it waits for its machine.
    await store.transact(
      async () => await expireDueCommands(store, 100, { now: () => Date.now() + 86_400_000 }),
    )
    expect((await getMachineCommand(store, command?.id as string))?.state).toBe('waiting')
    // Removing it again asks nothing more: the pending row has its command.
    await health.removeEverywhere(credential.id, OWNER)
    expect(await openRemovals(store, LOGIN_REMOVE_KIND)).toHaveLength(1)

    // The machine connects and reports.
    await endCommandAsMachine(store, command?.id as string, {
      state: 'succeeded',
      result: { outcome: 'removed' },
    })
    expect(await store.credentials.getPlacement(ref)).toMatchObject({
      state: 'removed',
      removedAt: expect.any(String),
    })
    expect(await listCredentials(store, OWNER)).toEqual([])
    const record = await recordOf(store, command?.id as string)
    expect(record?.status).toBe('succeeded')
    expect(record?.target).toEqual({ kind: 'machine', id: MACHINE })
  })

  it('1: a home placement is removed by home.remove, by the home its placement recorded', async () => {
    const credential = await claudeLogin(store)
    const ref = { credentialId: credential.id, machineId: MACHINE, kind: 'home' as const }
    await store.credentials.recordPlacement({ ...ref, homeId: OTHER_HOME })
    await health.removeEverywhere(credential.id, OWNER)
    const [command] = await openRemovals(store, HOME_REMOVE_KIND)
    expect(command).toMatchObject({
      id: `effect:home-remove:${credential.id}:1:${MACHINE}`,
      partition: `home:${MACHINE}:${OTHER_HOME}`,
    })
    expect(JSON.parse(command?.bodyJson ?? '{}')).toEqual({ homeId: OTHER_HOME })
    await endCommandAsMachine(store, command?.id as string, {
      state: 'succeeded',
      result: { outcome: 'absent' },
    })
    expect((await store.credentials.getPlacement(ref))?.state).toBe('removed')
  })

  it.each([
    'removed',
    'absent',
    'changed',
  ] as const)('2: %s ends the placement removed', async (outcome) => {
    const credential = await claudeLogin(store)
    const ref = {
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file' as const,
    }
    await store.credentials.recordPlacement(ref)
    expect(await requestPlacementRemoval(store, ref)).toBe('pending')
    const [command] = await openRemovals(store, LOGIN_REMOVE_KIND)
    await endCommandAsMachine(store, command?.id as string, {
      state: 'succeeded',
      result: { outcome },
    })
    expect((await store.credentials.getPlacement(ref))?.state).toBe('removed')
  })

  it.each([
    ['failed', 'remove-failed'],
    ['unknown', 'interrupted-by-restart'],
  ] as const)('2: %s ends it removal-failed with the sentence on the machine', async (state, reason) => {
    const credential = await claudeLogin(store)
    const ref = {
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file' as const,
    }
    await store.credentials.recordPlacement(ref)
    await requestPlacementRemoval(store, ref)
    const [command] = await openRemovals(store, LOGIN_REMOVE_KIND)
    await endCommandAsMachine(store, command?.id as string, {
      state,
      reason,
      result: { error: 'EACCES' },
    })
    expect(await store.credentials.getPlacement(ref)).toMatchObject({
      state: 'removal-failed',
      removalReason: reason,
    })
    expect(await listCredentials(store, OWNER)).toEqual([
      expect.objectContaining({
        homes: [
          { machineId: MACHINE, homeId: 'default', state: 'removal-failed', removalReason: reason },
        ],
      }),
    ])
    const record = await recordOf(store, command?.id as string)
    if (state === 'failed') {
      const shown = commandStatusText(loginRemoveStatus, {
        kind: LOGIN_REMOVE_KIND,
        status: record?.status ?? 'failed',
        ...(record?.error ? { error: record.error } : {}),
        result: record?.result,
        cancelRequested: false,
        machineName: 'Laptop',
      })
      expect(shown.line).toContain('A login file may remain on Laptop')
    }
  })

  it('2: "Try again" makes a new run and command; "Dismiss" ends the row removed', async () => {
    const credential = await claudeLogin(store)
    const ref = {
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file' as const,
    }
    await store.credentials.recordPlacement(ref)
    await requestPlacementRemoval(store, ref)
    const [first] = await openRemovals(store, LOGIN_REMOVE_KIND)
    await endCommandAsMachine(store, first?.id as string, {
      state: 'failed',
      reason: 'remove-failed',
    })
    expect(await requestPlacementRemoval(store, ref)).toBe('pending')
    const [second] = await openRemovals(store, LOGIN_REMOVE_KIND)
    expect(second?.id).toBe(`effect:login-remove:${credential.id}:2:${MACHINE}`)
    // The first run's end again changes nothing now: the row waits for run 2.
    await store.transact(
      async () =>
        await placementRemovalEnded(
          { ...(first as unknown as MachineCommandView), state: 'succeeded' } as MachineCommandView,
          store,
        ),
    )
    expect((await store.credentials.getPlacement(ref))?.state).toBe('removal-pending')
    await endCommandAsMachine(store, second?.id as string, { state: 'unknown', reason: 'x' })
    expect((await store.credentials.dismissPlacementRemoval(ref))?.state).toBe('removed')
    expect((await listCredentials(store, OWNER))[0]?.homes).toEqual([])
  })

  it('1a: a credential placed again on the machine and removed again gets a second command', async () => {
    const credential = await claudeLogin(store)
    const ref = {
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file' as const,
    }
    await store.credentials.recordPlacement(ref)
    await requestPlacementRemoval(store, ref)
    const [first] = await openRemovals(store, LOGIN_REMOVE_KIND)
    await endCommandAsMachine(store, first?.id as string, {
      state: 'succeeded',
      result: { outcome: 'removed' },
    })
    await store.credentials.recordPlacement(ref)
    await requestPlacementRemoval(store, ref)
    const [second] = await openRemovals(store, LOGIN_REMOVE_KIND)
    expect(second?.id).toBe(`effect:login-remove:${credential.id}:2:${MACHINE}`)
    expect(second?.id).not.toBe(first?.id)
  })

  it('placed again while its removal waits: the old run’s end leaves the present row', async () => {
    const credential = await claudeLogin(store)
    const ref = {
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file' as const,
    }
    await store.credentials.recordPlacement(ref)
    await requestPlacementRemoval(store, ref)
    const [command] = await openRemovals(store, LOGIN_REMOVE_KIND)
    await store.credentials.recordPlacement(ref)
    await endCommandAsMachine(store, command?.id as string, {
      state: 'succeeded',
      result: { outcome: 'removed' },
    })
    expect((await store.credentials.getPlacement(ref))?.state).toBe('present')
  })

  it('B: the machine deleted before it reported: removal-failed machine-deleted, no throw', async () => {
    const credential = await claudeLogin(store)
    const ref = {
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file' as const,
    }
    await store.credentials.recordPlacement(ref)
    await requestPlacementRemoval(store, ref)
    await store.transact(async () => {
      const ended = await store.machineCommands.endUnsentOfMachine(
        MACHINE,
        'failed',
        'machine-deleted',
        Date.now(),
      )
      await announceEnded(commandEndedContext(store), ended)
    })
    expect(await store.credentials.getPlacement(ref)).toMatchObject({
      state: 'removal-failed',
      removalReason: 'machine-deleted',
    })
  })

  it('B: the row it serves missing, and the same end twice: values, never a throw', async () => {
    const credential = await claudeLogin(store)
    const ref = {
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file' as const,
    }
    await store.credentials.recordPlacement(ref)
    await requestPlacementRemoval(store, ref)
    const [row] = await openRemovals(store, LOGIN_REMOVE_KIND)
    const command = (await getMachineCommand(store, row?.id as string)) as MachineCommandView
    const ended = { ...command, state: 'succeeded' as const }
    // Another credential's run that names no row.
    const missing = {
      ...ended,
      id: `effect:${placementRemovalEffectId('propagated-file', { credentialId: asCredentialId('cred_gone'), machineId: MACHINE }, 1)}`,
    }
    await store.transact(async () => {
      await placementRemovalEnded(missing, store)
      await placementRemovalEnded(ended, store)
      await placementRemovalEnded(ended, store)
      await placementRemovalEnded({ ...ended, state: 'failed', reason: 'late' }, store)
    })
    expect(await store.credentials.getPlacement(ref)).toMatchObject({
      state: 'removed',
      removalReason: null,
    })
  })

  it('B: a refused command (a full partition, a revoked machine) ends the row removal-failed with its name', async () => {
    const full = await claudeLogin(store)
    const ref = { credentialId: full.id, machineId: MACHINE, kind: 'propagated-file' as const }
    await store.credentials.recordPlacement(ref)
    for (let i = 0; i < 16; i += 1) {
      await createMachineCommand(store, {
        effectId: `login-remove:cred_filler${i}:1:${MACHINE}`,
        kind: LOGIN_REMOVE_KIND,
        machineId: MACHINE,
        partition: `harness:${MACHINE}:claude-code`,
        body: { harness: 'claude-code', fingerprint: `fp-${i}` },
      })
    }
    expect(await requestPlacementRemoval(store, ref)).toBe('failed')
    expect(await store.credentials.getPlacement(ref)).toMatchObject({
      state: 'removal-failed',
      removalReason: 'partition-backlog-full',
    })

    const revoked = await claudeLogin(store)
    const home = { credentialId: revoked.id, machineId: MACHINE, kind: 'home' as const }
    await store.credentials.recordPlacement(home)
    await store.machines.revokeMachine(MACHINE)
    expect(await requestPlacementRemoval(store, home)).toBe('failed')
    expect(await store.credentials.getPlacement(home)).toMatchObject({
      state: 'removal-failed',
      removalReason: 'machine-unknown',
    })
  })

  it('a credential no harness home holds cannot be removed: removal-failed not-removable', async () => {
    const credential = await store.credentials.insert({
      ownerUserId: OWNER,
      label: 'key',
      type: 'anthropic.api-key',
    })
    const ref = {
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file' as const,
    }
    await store.credentials.recordPlacement(ref)
    expect(await requestPlacementRemoval(store, ref)).toBe('failed')
    expect((await store.credentials.getPlacement(ref))?.removalReason).toBe('not-removable')
  })

  it('3: a sign-in’s own home on an offline machine: the command waits, and its end writes no row', async () => {
    const now = Date.now()
    expect(
      await requestSignInHomeRemoval(store, {
        key: 'signin_removal',
        homeId: OTHER_HOME,
        machineId: MACHINE,
        ownerUserId: OWNER,
        now,
      }),
    ).toBe(true)
    // The same removal asked again (a second end of the same attempt) joins the first.
    expect(
      await requestSignInHomeRemoval(store, {
        key: 'signin_removal',
        homeId: OTHER_HOME,
        machineId: MACHINE,
        ownerUserId: OWNER,
        now: now + 5,
      }),
    ).toBe(true)
    expect(await openRemovals(store, HOME_REMOVE_KIND)).toHaveLength(1)
    const [command] = await openRemovals(store, HOME_REMOVE_KIND)
    expect(command).toMatchObject({
      id: `effect:sign-in-home-remove:signin_removal:${MACHINE}`,
      partition: `home:${MACHINE}:${OTHER_HOME}`,
    })
    expect(await store.machineCommands.get(command?.id as string)).toMatchObject({
      onBehalfOf: OWNER,
      startBy: null,
      sentAt: null,
    })
    await endCommandAsMachine(store, command?.id as string, {
      state: 'failed',
      reason: 'remove-failed',
      result: { error: 'busy' },
    })
    const record = await recordOf(store, command?.id as string)
    expect(record?.status).toBe('failed')
    expect(record?.error?.code).toBe('remove-failed')
    const shown = commandStatusText(homeRemoveStatus, {
      kind: HOME_REMOVE_KIND,
      status: 'failed',
      ...(record?.error ? { error: record.error } : {}),
      result: record?.result,
      cancelRequested: false,
      machineName: 'Laptop',
    })
    expect(shown.line).toContain('A home folder may remain on Laptop')
    // A revoked machine: the ask is refused as a value.
    await store.machines.revokeMachine(MACHINE)
    expect(
      await requestSignInHomeRemoval(store, {
        key: 'signin_removal-replaced',
        homeId: OTHER_HOME,
        machineId: MACHINE,
        ownerUserId: OWNER,
        now: now + 1,
      }),
    ).toBe(false)
  })

  it('6: no body, result or record of a removal holds a token or a key', async () => {
    const credential = await claudeLogin(store)
    await store.credentials.recordPlacement({
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file',
    })
    await store.credentials.recordPlacement({
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'home',
    })
    await health.removeEverywhere(credential.id, OWNER)
    const commands = [
      ...(await openRemovals(store, LOGIN_REMOVE_KIND)).map((row) => ({
        ...row,
        kind: LOGIN_REMOVE_KIND,
      })),
      ...(await openRemovals(store, HOME_REMOVE_KIND)).map((row) => ({
        ...row,
        kind: HOME_REMOVE_KIND,
      })),
    ]
    expect(commands).toHaveLength(2)
    for (const command of commands) {
      await endCommandAsMachine(store, command.id, {
        state: 'succeeded',
        result: { outcome: 'removed' },
      })
      const stored = await store.machineCommands.get(command.id)
      const record = await recordOf(store, command.id)
      const text = JSON.stringify([stored, record])
      expect(text).not.toMatch(/sk-|token|secret|password|ciphertext/iu)
      const keys = Object.keys(JSON.parse(stored?.bodyJson ?? '{}')).sort()
      expect(keys).toEqual(
        command.kind === LOGIN_REMOVE_KIND ? ['fingerprint', 'harness'] : ['homeId'],
      )
    }
  })
})

describe('B: the end reached in a worker composition (no LiveComposition)', () => {
  it('a worker ends a waiting removal of a deleted machine; the row ends removal-failed', async () => {
    const worker = await openTestStore(':memory:')
    try {
      await prepare(worker)
      await testRecordWritingStores(worker.database, {
        now: Date.now,
        effectExecutors: { get: () => undefined },
      }).store(worker.workspaceId)
      const credential = await claudeLogin(worker)
      const ref = { credentialId: credential.id, machineId: MACHINE, kind: 'home' as const }
      await worker.credentials.recordPlacement(ref)
      expect(await requestPlacementRemoval(worker, ref)).toBe('pending')
      // The expiry job leaves a removal waiting: it has no start-by.
      await worker.transact(
        async () => await expireDueCommands(worker, 10, { now: () => Date.now() + 86_400_000 }),
      )
      expect((await worker.credentials.getPlacement(ref))?.state).toBe('removal-pending')
      await worker.transact(async () => {
        const ended = await worker.machineCommands.endUnsentOfMachine(
          MACHINE,
          'failed',
          'machine-deleted',
          Date.now(),
        )
        await announceEnded(commandEndedContext(worker), ended)
      })
      expect(await worker.credentials.getPlacement(ref)).toMatchObject({
        state: 'removal-failed',
        removalReason: 'machine-deleted',
      })
    } finally {
      await worker.close()
    }
  })
})

describe('A: asked in an api process, ended in the machine process after a restart', () => {
  const registries: SessionRegistry[] = []
  const stores: SessionStore[] = []
  afterEach(async () => {
    for (const reg of registries.splice(0)) await reg.dispose()
    for (const store of stores.splice(0)) await store.close()
  })

  it('the removal survives a restart, and the report is applied once with nothing parked', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'placement-removal-two-processes-')), 'podium.db')
    // THE API PROCESS: the data composition only (a ledger; no registry, no link, no runner).
    const api = await openTestStore(file)
    stores.push(api)
    await prepare(api)
    await testRecordWritingStores(api.database, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    }).store(api.workspaceId)
    const credential = await claudeLogin(api)
    const ref = {
      credentialId: credential.id,
      machineId: MACHINE,
      kind: 'propagated-file' as const,
    }
    await api.credentials.recordPlacement(ref)
    await new CredentialHealth({
      store: api,
      placements: new Placements({ store: api }),
    }).removeEverywhere(credential.id, OWNER)
    const [command] = await openRemovals(api, LOGIN_REMOVE_KIND)
    const id = command?.id as string

    // THE MACHINE PROCESS, started after the removal was stored (a server restart between).
    const machineStore = await openTestStore(file)
    stores.push(machineStore)
    const machine = await SessionRegistry.create(machineStore, undefined, { instanceId: 'default' })
    registries.push(machine)
    const { epoch } = await machineStore.machineCommands.heads(MACHINE, Date.now())
    await machineStore.transact(async () => {
      const row = await machineStore.machineCommands.get(id)
      await machineStore.machineCommands.handOver({
        id,
        afterSeq: (row?.seq ?? 1) - 1,
        epoch,
        bodyJson: row?.bodyJson ?? 'null',
        now: Date.now(),
      })
    })
    const result = { state: 'succeeded' as const, result: { outcome: 'removed' } }
    await reportBatchToServer(machine, MACHINE, [
      { kind: 'machineCommandResult', body: { epoch, id, ...result } },
    ])
    // The same report again (a resent batch): applied once.
    await reportBatchToServer(machine, MACHINE, [
      { kind: 'machineCommandResult', body: { epoch, id, ...result } },
    ])
    expect(await machine.machineReports.parked()).toEqual([])
    // The api process reads what the machine process wrote.
    expect(await api.credentials.getPlacement(ref)).toMatchObject({ state: 'removed' })
    expect(await api.effects.get(effectIdOfCommand(id) as string)).toMatchObject({
      status: 'succeeded',
    })
  })
})
