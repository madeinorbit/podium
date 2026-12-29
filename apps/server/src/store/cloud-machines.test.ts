/**
 * THE CLOUD MACHINE ROWS, AT THE STORE (POD-8516; design record docs/design/cloud-machines.md 4.2
 * and 4.3), on both engines through the group's two-engine slice: the migration (the `pending`
 * credential arm of the machines CHECK, the `cloud_machines` table and its key to `machines`), the
 * generation guards a job and a command rely on, the pending row no credential proves, and the
 * grant fence that keeps a cloud machine its custodian's alone.
 *
 * Every refusal is paired with an admission in the same fixture, so a store that answered nothing
 * would fail.
 */

import { createHash } from 'node:crypto'
import { asMachineId, asUserId, type MachineId, type UserId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import {
  openPeopleStoreSlice,
  openPeopleStoreSlices,
  type PeopleStoreSlice,
} from '../test-support/people-store-slice'
import { cloudMachineWireOf } from './cloud-machine-row'

const ALICE = asUserId('mem_1AAAAAAAAAAAAAAAAAAAAAAAAAA')
const BOB = asUserId('mem_1BBBBBBBBBBBBBBBBBBBBBBBBBB')
const AT = '2026-12-14T10:00:00.000Z'

const open: PeopleStoreSlice[] = []
afterEach(async () => {
  for (const store of open.splice(0)) await store.close()
})

async function slice(): Promise<PeopleStoreSlice> {
  const store = await openPeopleStoreSlice()
  open.push(store)
  return store
}

/** A cloud machine as `cloud.createMachine` writes it: the pending machine row and its cloud row. */
async function createCloudMachine(store: PeopleStoreSlice, id: string, owner: UserId = ALICE) {
  const machineId = asMachineId(id)
  expect(
    await store.machines.enrollMachine({
      id: machineId,
      name: id,
      hostname: '',
      tokenHash: '',
      credentialKind: 'pending',
      ownerUserId: owner,
      podiumManaged: true,
      assignment: { server: false, agentExecution: true },
      assignmentEvidence: { version: 1, source: 'cloud-create', requestId: id },
    }),
  ).toBe(true)
  await store.cloudMachines.insert({
    machineId,
    madeForIssueId: null,
    purpose: 'machine',
    provider: null,
    size: 'small',
    createdByUserId: owner,
    createdAt: AT,
  })
  return machineId
}

/** The stored hash of the bearer token `id` (the token is the machine's id here). */
const tokenHashOf = (token: string) => createHash('sha256').update(token).digest('hex')

/** A paired machine with a bearer token, as a daemon's enrollment writes it. */
async function pairMachine(store: PeopleStoreSlice, id: string, owner: UserId = ALICE) {
  await store.machines.upsertMachine({
    id: asMachineId(id),
    name: id,
    hostname: `${id}.local`,
    tokenHash: tokenHashOf(id),
    ownerUserId: owner,
  })
  return asMachineId(id)
}

/** `verb` on `machineId` for `grantee`, as an owner's share writes it. */
async function share(store: PeopleStoreSlice, machineId: MachineId, grantee: UserId) {
  await store.grants.upsert({
    resourceKind: 'machine',
    resourceId: machineId,
    grantee,
    verb: 'use',
    owner: ALICE,
    visibility: 'owned-compute',
    createdAt: AT,
    actorKind: 'user',
    actorId: ALICE,
    onBehalfOf: ALICE,
  })
}

describe('a cloud machine row', () => {
  it('distinguishes a saved deletion, an older save, and a completed restore from a wake', async () => {
    const store = await slice()
    const id = await createCloudMachine(store, 'sandbox')
    const row = (await store.cloudMachines.get(id))!
    const deleted = {
      ...row,
      purpose: 'sandbox',
      powerDesired: 'deleted',
      powerObserved: 'deleted',
      workSaved: true,
      savedAt: AT,
    } as const
    expect(cloudMachineWireOf(deleted).savedWork).toBe('held')
    expect(cloudMachineWireOf({ ...deleted, deleteUnsaved: true }).savedWork).toBe('previous')
    expect(cloudMachineWireOf({ ...deleted, workSaved: false }).savedWork).toBe('previous')
    expect(cloudMachineWireOf({ ...deleted, savedAt: null }).savedWork).toBeUndefined()
    const awake = {
      ...deleted,
      powerDesired: 'awake',
      powerObserved: 'awake',
      operationKind: 'create',
      workSaved: false,
    } as const
    expect(cloudMachineWireOf({ ...awake, returnJson: '{}' }).savedWork).toBeUndefined()
    expect(cloudMachineWireOf(awake).savedWork).toBe('restored')
    expect(cloudMachineWireOf({ ...awake, operationKind: 'wake' }).savedWork).toBeUndefined()
  })

  it('starts awake-wanted, provisioning, at generation 1, with no runtime and no operation', async () => {
    const store = await slice()
    const id = await createCloudMachine(store, 'cloud-1')
    expect(await store.cloudMachines.get(id)).toEqual({
      machineId: id,
      madeForIssueId: null,
      purpose: 'machine',
      provider: null,
      requestedProvider: null,
      startOrder: null,
      capacityWait: null,
      runtimeRef: null,
      size: 'small',
      powerDesired: 'awake',
      powerObserved: 'provisioning',
      generation: 1,
      operationRef: null,
      operationKind: null,
      observedAt: AT,
      failureCode: null,
      failureReason: null,
      sleepAfterMinutes: 10,
      workSaved: false,
      savedAt: null,
      saveProblem: null,
      unusedSince: null,
      deleteAt: null,
      deleteUnsaved: false,
      returnJson: null,
      createdByUserId: ALICE,
      createdAt: AT,
    })
    expect((await store.cloudMachines.all()).map((row) => row.machineId)).toEqual([id])
    expect(await store.cloudMachines.get(asMachineId('cloud-absent'))).toBeUndefined()
  })

  // The slice's SQLite connection runs with foreign keys off (`openMigratedTestDatabase`); a
  // store turns them on, and Postgres always enforces them.
  it('needs its machine: a cloud row for a machine that does not exist is refused', async () => {
    const store = await slice()
    if (store.engine !== 'pg') return
    await expect(
      store.cloudMachines.insert({
        machineId: asMachineId('no-such-machine'),
        madeForIssueId: null,
        purpose: 'machine',
        provider: null,
        size: 'small',
        createdByUserId: ALICE,
        createdAt: AT,
      }),
    ).rejects.toThrow()
    expect(await store.cloudMachines.all()).toEqual([])
  })

  it('a wish starts a new generation and clears the operation; a stale generation changes nothing', async () => {
    const store = await slice()
    const id = await createCloudMachine(store, 'cloud-1')
    expect(await store.cloudMachines.setOperation(id, 1, { ref: 'op-1', kind: 'create' })).toBe(
      true,
    )

    const wait = { kind: 'create', reason: 'limit', awake: 2, limit: 2 } as const
    await store.cloudMachines.setCapacity(id, 1, wait)
    expect(await store.cloudMachines.places()).toMatchObject([
      { startOrder: 1, capacityWait: wait },
    ])
    expect(await store.cloudMachines.setDesired(id, 'asleep', 1)).toBe(2)
    await store.cloudMachines.setCapacity(id, 1, wait)
    expect(await store.cloudMachines.get(id)).toMatchObject({
      powerDesired: 'asleep',
      capacityWait: null,
      generation: 2,
      operationRef: null,
      operationKind: null,
    })

    // A command that read generation 1 lost: nothing moves.
    expect(await store.cloudMachines.setDesired(id, 'awake', 1)).toBeUndefined()
    // A job of generation 1 cannot store its operation over generation 2's.
    expect(await store.cloudMachines.setOperation(id, 1, { ref: 'op-old', kind: 'create' })).toBe(
      false,
    )
    expect(await store.cloudMachines.get(id)).toMatchObject({
      powerDesired: 'asleep',
      generation: 2,
      operationRef: null,
    })
    expect(await store.cloudMachines.setOperation(id, 2, { ref: 'op-2', kind: 'sleep' })).toBe(true)
    expect(await store.cloudMachines.get(id)).toMatchObject({
      operationRef: 'op-2',
      operationKind: 'sleep',
    })
  })

  it('takes its runtime id once, and is found by it', async () => {
    const store = await slice()
    const id = await createCloudMachine(store, 'cloud-1')
    expect(await store.cloudMachines.byRuntimeRef('rt-1')).toBeUndefined()
    expect(await store.cloudMachines.setRuntimeRef(id, 'rt-1')).toBe(true)
    expect(await store.cloudMachines.setRuntimeRef(id, 'rt-2')).toBe(false)
    expect((await store.cloudMachines.byRuntimeRef('rt-1'))?.machineId).toBe(id)
    expect(await store.cloudMachines.byRuntimeRef('rt-2')).toBeUndefined()
  })

  it('records an observation, failure fields included', async () => {
    const store = await slice()
    const id = await createCloudMachine(store, 'cloud-1')
    const later = '2026-12-14T10:05:00.000Z'
    expect(
      await store.cloudMachines.observe(id, {
        powerObserved: 'failed',
        observedAt: later,
        failureCode: 'platform-lost',
        failureReason: 'The machine was lost.',
      }),
    ).toBe(true)
    expect(await store.cloudMachines.get(id)).toMatchObject({
      powerObserved: 'failed',
      observedAt: later,
      failureCode: 'platform-lost',
      failureReason: 'The machine was lost.',
    })
    expect(
      await store.cloudMachines.observe(asMachineId('cloud-absent'), {
        powerObserved: 'awake',
        observedAt: later,
        failureCode: null,
        failureReason: null,
      }),
    ).toBe(false)
  })

  it('reads several machines at once, and only cloud machines', async () => {
    const store = await slice()
    const one = await createCloudMachine(store, 'cloud-1')
    const two = await createCloudMachine(store, 'cloud-2')
    const plain = await pairMachine(store, 'laptop')
    const rows = await store.cloudMachines.ofMachines([one, two, plain, asMachineId('absent')])
    expect(rows.map((row) => row.machineId).sort()).toEqual([one, two])
  })

  it("is its workspace's: another workspace neither reads it nor keys a row to its machine", async () => {
    const [a, b] = await openPeopleStoreSlices(['ws_cloud_store_a', 'ws_cloud_store_b'])
    open.push(a)
    const id = await createCloudMachine(a, 'cloud-a')
    expect(await b.cloudMachines.get(id)).toBeUndefined()
    expect(await b.cloudMachines.all()).toEqual([])
    expect(await b.cloudMachines.places()).toEqual([])
    await b.cloudMachines.setCapacity(id, 1, { kind: 'create', reason: 'turn' })
    expect((await a.cloudMachines.get(id))?.capacityWait).toBeNull()
    expect(await b.cloudMachines.ofMachines([id])).toEqual([])
    // B has no machine of that id: the key to `machines` is the workspace's (enforced where
    // foreign keys are: Postgres here, and every store).
    if (b.engine === 'pg') {
      await expect(
        b.cloudMachines.insert({
          machineId: id,
          madeForIssueId: null,
          purpose: 'machine',
          provider: null,
          size: 'small',
          createdByUserId: ALICE,
          createdAt: AT,
        }),
      ).rejects.toThrow()
    }
    expect(await b.cloudMachines.setDesired(id, 'asleep', 1)).toBeUndefined()
    expect(await a.cloudMachines.get(id)).toMatchObject({ powerDesired: 'awake', generation: 1 })
  })
})

describe('the pending machine row of a cloud machine', () => {
  it('is refused by every credential: hello, signature, rotation and a replacement code', async () => {
    const store = await slice()
    const id = await createCloudMachine(store, 'cloud-1')
    const plain = await pairMachine(store, 'laptop')

    // The admission beside each refusal: the paired machine's token proves its hello.
    expect(await store.machines.getMachineByToken(plain, 'laptop')).toBe(true)
    expect(await store.machines.credentialIncarnation(plain)).toBe(tokenHashOf('laptop'))

    for (const token of ['', 'hash-', 'anything']) {
      expect(await store.machines.getMachineByToken(id, token)).toBe(false)
    }
    expect(await store.machines.verifyMachineSignature(id, 'transcript', 'signature')).toBe(false)
    // No incarnation: no replacement code can be scoped to it.
    expect(await store.machines.credentialIncarnation(id)).toBeUndefined()
  })

  it('cannot be taken by a pairing: an enrollment of its id changes nothing', async () => {
    const store = await slice()
    const id = await createCloudMachine(store, 'cloud-1')
    expect(
      await store.machines.enrollMachine({
        id,
        name: 'intruder',
        hostname: 'intruder.local',
        tokenHash: 'hash-intruder',
        ownerUserId: BOB,
        podiumManaged: false,
        assignment: { server: true, agentExecution: true },
        assignmentEvidence: { version: 1, source: 'pair', requestId: 'intruder' },
      }),
    ).toBe(false)
    // A daemon's boot-time upsert of the same id does not overwrite it either.
    await store.machines.upsertMachine({
      id,
      name: 'intruder',
      hostname: 'intruder.local',
      tokenHash: 'hash-intruder',
      ownerUserId: BOB,
    })
    const row = (await store.machines.listMachines()).find((machine) => machine.id === id)
    expect(row).toMatchObject({ name: 'cloud-1', hostname: '' })
    expect(await store.machines.custodian(id)).toBe(ALICE)
    expect(await store.machines.getMachineByToken(id, 'hash-intruder')).toBe(false)
  })

  it('holds no credential: a pending row with a token hash or a key is refused by the table', async () => {
    const store = await slice()
    const pending = {
      name: 'bad',
      hostname: '',
      credentialKind: 'pending' as const,
      ownerUserId: ALICE,
      podiumManaged: true,
      assignment: { server: false, agentExecution: true },
      assignmentEvidence: { version: 1 as const, source: 'cloud-create', requestId: 'bad' },
    }
    await expect(
      store.machines.enrollMachine({ ...pending, id: asMachineId('bad-1'), tokenHash: 'hash' }),
    ).rejects.toThrow()
    await expect(
      store.machines.enrollMachine({
        ...pending,
        id: asMachineId('bad-2'),
        tokenHash: '',
        publicKey: 'key',
      }),
    ).rejects.toThrow()
    expect(
      await store.machines.enrollMachine({ ...pending, id: asMachineId('good'), tokenHash: '' }),
    ).toBe(true)
  })
})

describe('the grant fence of a cloud machine (design 5.3)', () => {
  it("gives a share on a cloud machine to nobody, and keeps the custodian's own edges", async () => {
    const store = await slice()
    const cloud = await createCloudMachine(store, 'cloud-1')
    const plain = await pairMachine(store, 'laptop')
    await share(store, cloud, BOB)
    await share(store, plain, BOB)

    const edges = async (id: MachineId) =>
      (await store.grants.listForResource('machine', id))
        .map((edge) => `${edge.grantee} ${edge.verb}${edge.custody ? ' custody' : ''}`)
        .sort()
    // The admission: the same share on a paired machine is BOB's.
    expect(await edges(plain)).toEqual([`${ALICE} manage custody`, `${ALICE} use`, `${BOB} use`])
    expect(await edges(cloud)).toEqual([`${ALICE} manage custody`, `${ALICE} use`])

    const many = await store.grants.listForResources('machine', [cloud, plain])
    expect(
      many
        .get(cloud)
        ?.map((edge) => edge.grantee)
        .sort(),
    ).toEqual([ALICE, ALICE])
    expect(many.get(plain)?.map((edge) => edge.grantee)).toContain(BOB)
    const acting = await store.grants.listForResourcesOfActingGrantees('machine', [cloud])
    expect(acting.get(cloud)?.map((edge) => edge.grantee)).not.toContain(BOB)

    expect(await store.grants.machineIdsForGrantee(BOB)).toEqual([plain])
    expect((await store.grants.machineIdsForGrantee(ALICE)).sort()).toEqual(
      [cloud, cloud, plain, plain].sort(),
    )
    const bobs = await store.grants.listForGrantees('machine', [BOB])
    expect(bobs.map((edge) => edge.resourceId)).toEqual([plain])
  })
})
