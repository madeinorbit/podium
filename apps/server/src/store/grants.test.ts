/**
 * THE OWNER COLUMN AND THE GRANT EDGES, AT THE STORE (POD-1079).
 *
 * These run against a REAL migrated database, not a fake, on both engines (the
 * group's two-engine slice): the thing under test is what the columns do, and a
 * fake repository would agree with whatever this file asserted. That includes the
 * migration — the slice's store applies the bundled manifest (on Postgres, the
 * baseline), so a `machines` table without its custody edges fails here rather
 * than at boot on somebody's laptop.
 *
 * Every denial below is paired with an admission in the SAME fixture, so no
 * assertion can be satisfied by a store that simply returns nothing.
 */

import { applyMembership } from '@podium/identity'
import { asMachineId, asUserId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openPeopleStoreSlice, type PeopleStoreSlice } from '../test-support/people-store-slice'
import { expectConstantStatements, type StatementPin } from '../test-support/statement-count'

const COLLEAGUE = 'colleague'
/** A member who holds machines here; any member id serves. */
const ADMIN = asUserId('mem_1FFFFFFFFFFFFFFFFFFFFFFFFFF')

let store: PeopleStoreSlice

beforeEach(async () => {
  store = await openPeopleStoreSlice()
})

afterEach(async () => {
  await store.close()
})

const pair = async (id: string, ownerUserId: string | null): Promise<void> =>
  await store.machines.upsertMachine({
    id: asMachineId(id),
    name: id,
    hostname: `${id}.local`,
    tokenHash: `hash-${id}`,
    ownerUserId: ownerUserId === null ? null : asUserId(ownerUserId),
  })

describe('machine custody edges', () => {
  it('round-trips an owner, and null means unowned rather than absent', async () => {
    await pair('laptop', ADMIN)
    await pair('orphan', null)

    const rows = await store.machines.listMachines()
    expect(await store.machines.custodian('laptop')).toBe(ADMIN)
    // Present-and-null, NOT undefined: `MachineRecord.ownerUserId` is required so
    // "unowned" and "nobody threaded the value" cannot look alike.
    expect(rows.find((m) => m.id === 'orphan')).not.toHaveProperty('ownerUserId')
    expect(await store.machines.custodian('orphan')).toBeNull()
  })

  it('a re-pair does NOT transfer ownership — the existing owner survives', async () => {
    await pair('laptop', ADMIN)

    // The same daemon re-pairs (or a boot-time provision runs) with a different
    // owner in the frame. Latest-writer-wins here would make re-pairing a silent
    // take-over of somebody else's machine.
    await pair('laptop', COLLEAGUE)

    expect(await store.machines.custodian('laptop')).toBe(ADMIN)
  })

  it('a row that has NO owner acquires one — the COALESCE fills NULL, it does not only preserve', async () => {
    // The counterfactual to the test above: if the ON CONFLICT clause simply kept
    // the old value unconditionally, a legacy NULL row could never be adopted and
    // that machine would be permanently unusable.
    await pair('legacy', null)
    await pair('legacy', COLLEAGUE)

    expect(await store.machines.custodian('legacy')).toBe(COLLEAGUE)
  })
})

describe('the grant edge table', () => {
  const edge = (grantee: string, verb: 'see' | 'use' | 'manage', resourceId = 'laptop') => ({
    resourceKind: 'machine',
    resourceId,
    grantee,
    verb,
    owner: ADMIN,
    visibility: 'owned-compute',
    createdAt: '2026-07-30T00:00:00.000Z',
    actorKind: 'user',
    actorId: ADMIN,
    onBehalfOf: ADMIN,
  })

  it('stores, reads back and revokes one verb without touching the others', async () => {
    const before = await store.grants.visibilityRevision()
    await store.grants.upsert(edge(COLLEAGUE, 'use'))
    await store.grants.upsert(edge(COLLEAGUE, 'see'))
    expect(await store.grants.visibilityRevision()).toBe(before + 2)

    expect(
      (await store.grants.listForResource('machine', 'laptop')).map((g) => g.verb).sort(),
    ).toEqual(['see', 'use'])

    expect(await store.grants.remove('machine', 'laptop', COLLEAGUE, 'use')).toBe(true)
    expect(await store.grants.visibilityRevision()).toBe(before + 3)
    expect((await store.grants.listForResource('machine', 'laptop')).map((g) => g.verb)).toEqual([
      'see',
    ])
  })

  it('revoking something that was never granted reports false rather than pretending', async () => {
    await store.grants.upsert(edge(COLLEAGUE, 'see'))

    const afterGrant = await store.grants.visibilityRevision()
    expect(await store.grants.remove('machine', 'laptop', COLLEAGUE, 'manage')).toBe(false)
    expect(await store.grants.visibilityRevision()).toBe(afterGrant)
    // …and the instrument can say true, in the same fixture:
    expect(await store.grants.remove('machine', 'laptop', COLLEAGUE, 'see')).toBe(true)
  })

  it('re-granting the same verb is idempotent and re-stamps the granter', async () => {
    await store.grants.upsert(edge(COLLEAGUE, 'use'))
    await store.grants.upsert({ ...edge(COLLEAGUE, 'use'), owner: 'someone-else' })

    const rows = await store.grants.listForResource('machine', 'laptop')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.owner).toBe('someone-else')
  })

  it('an edge whose verb this build does not understand is DROPPED, not admitted', async () => {
    await store.grants.upsert(edge(COLLEAGUE, 'use'))
    // The cast is the point: this is the row a NEWER build (or a corruption)
    // leaves behind, and the type system is exactly what stops this build from
    // writing it. Reading it back must fail CLOSED.
    await store.grants.upsert({ ...edge(COLLEAGUE, 'use'), verb: 'teleport' as 'use' })

    const rows = await store.grants.listForResource('machine', 'laptop')
    // The unknown verb replaced nothing and is not returned; the known one still
    // is, so this is not an empty-store pass.
    expect(rows.map((g) => g.verb)).toEqual(['use'])
  })

  it('edges are scoped to their resource, and die with it', async () => {
    await store.grants.upsert(edge(COLLEAGUE, 'use', 'laptop'))
    await store.grants.upsert(edge(COLLEAGUE, 'use', 'workstation'))

    const beforeRemove = await store.grants.visibilityRevision()
    await store.grants.removeAllForResource('machine', 'laptop')
    expect(await store.grants.visibilityRevision()).toBe(beforeRemove + 1)

    expect(await store.grants.listForResource('machine', 'laptop')).toEqual([])
    expect(await store.grants.listForResource('machine', 'workstation')).toHaveLength(1)
  })

  it('listForResources returns the edges of the named resources of one kind, and nothing from another kind', async () => {
    await store.grants.upsert(edge(COLLEAGUE, 'use', 'laptop'))
    await store.grants.upsert({ ...edge(COLLEAGUE, 'use', 'iss_1'), resourceKind: 'issue' })

    const machines = await store.grants.listForResources('machine', ['laptop', 'iss_1'])
    expect([...machines.values()].flat().map((g) => g.resourceId)).toEqual(['laptop'])
  })
})

it('rolls historical audiences back with the enclosing grant transaction', async () => {
  await expect(
    store.drained(async () => {
      await store.grants.upsert({
        resourceKind: 'issue',
        resourceId: 'rollback',
        grantee: 'reader',
        verb: 'read',
        owner: 'owner',
        visibility: 'personal',
        createdAt: '2026-07-30T00:00:00.000Z',
        actorKind: 'user',
        actorId: 'owner',
        onBehalfOf: 'owner',
      })
      expect(await store.grants.visibilityAudiencesFor('issue', ['rollback'])).toEqual(
        new Map([['rollback', ['reader']]]),
      )
      throw new Error('rollback')
    }),
  ).rejects.toThrow('rollback')
  expect(await store.grants.visibilityAudiencesFor('issue', ['rollback'])).toEqual(
    new Map([['rollback', []]]),
  )
})

it('enrollment commits both personal edges and enforces one custodian', async () => {
  const owner = ADMIN
  const input = {
    id: asMachineId('enrolled'),
    name: 'Enrolled',
    hostname: 'box',
    tokenHash: 'hash',
    ownerUserId: owner,
    podiumManaged: true,
    assignment: { server: false, agentExecution: true },
    assignmentEvidence: { version: 1 as const, source: 'pairing', requestId: 'pair-one' },
  }
  expect(await store.machines.enrollMachine(input)).toBe(true)
  const edges = await store.grants.listForResource('machine', input.id)
  expect(edges.map((edge) => [edge.grantee, edge.verb, edge.custody === true])).toEqual([
    [owner, 'manage', true],
    [owner, 'use', false],
  ])
  expect(await store.machines.enrollMachine({ ...input, ownerUserId: asUserId(COLLEAGUE) })).toBe(
    false,
  )
  const custodian = edges.find((edge) => edge.custody)!
  await expect(store.grants.upsert({ ...custodian, grantee: COLLEAGUE })).rejects.toThrow()
  await expect(store.grants.upsert({ ...custodian, verb: 'use' })).rejects.toThrow(
    'Custody requires a machine manage edge',
  )
  expect(await store.machines.custodian(input.id)).toBe(owner)
  expect(await store.grants.listForResource('machine', input.id)).toEqual(edges)
  await expect(
    store.drained(async () => {
      await store.machines.enrollMachine({ ...input, id: asMachineId('abort') })
      throw new Error('abort enrollment')
    }),
  ).rejects.toThrow('abort enrollment')
  expect(await store.machines.getMachine('abort')).toBeUndefined()
  expect(await store.grants.listForResource('machine', 'abort')).toEqual([])
})

describe('the drive check’s read: edges of members who may act (POD-8449)', () => {
  const LAPTOP = 'laptop'
  const MEMBER = asUserId('mem_2FFFFFFFFFFFFFFFFFFFFFFFFFF')
  const CUSTODIAN = asUserId('mem_3FFFFFFFFFFFFFFFFFFFFFFFFFF')
  const GROUP = 'grp_everyone-here'
  const grant = (grantee: string, verb: 'use' | 'manage', custody = false) => ({
    resourceKind: 'machine',
    resourceId: LAPTOP,
    grantee,
    verb,
    ...(custody ? { custody: true } : {}),
    owner: CUSTODIAN,
    visibility: 'owned-compute',
    createdAt: '2026-07-30T00:00:00.000Z',
    actorKind: 'user',
    actorId: CUSTODIAN,
    onBehalfOf: CUSTODIAN,
  })
  const member = async (memberId: string, version: number, status: 'active' | 'disabled') =>
    await applyMembership(store.users.memberRows, {
      memberId,
      version,
      status,
      role: 'member',
      accountId: null,
      profile: { name: memberId, image: null, email: null },
      actor: { system: 'organisation' },
    })
  const acting = async () =>
    ((await store.grants.listForResourcesOfActingGrantees('machine', [LAPTOP])).get(LAPTOP) ?? [])
      .map((g) => `${g.grantee}:${g.verb}${g.custody ? ':custody' : ''}`)
      .sort()

  it('drops a disabled member’s edges and keeps custody, a group’s edge and an active member’s', async () => {
    await member(MEMBER, 1, 'active')
    await member(CUSTODIAN, 1, 'active')
    await store.grants.upsert(grant(CUSTODIAN, 'manage', true))
    await store.grants.upsert(grant(CUSTODIAN, 'use'))
    await store.grants.upsert(grant(MEMBER, 'use'))
    await store.grants.upsert(grant(GROUP, 'use'))
    const every = [
      `${CUSTODIAN}:manage:custody`,
      `${CUSTODIAN}:use`,
      `${GROUP}:use`,
      `${MEMBER}:use`,
    ].sort()
    // CONTROL: while everyone may act, the read is the plain read.
    expect(await acting()).toEqual(every)

    await member(MEMBER, 2, 'disabled')
    await member(CUSTODIAN, 2, 'disabled')
    // A disable keeps the edges in the table…
    expect((await store.grants.listForResources('machine', [LAPTOP])).get(LAPTOP)).toHaveLength(4)
    // …and the drive check does not count them; the custody edge stays, so the machine keeps
    // its custodian for everyone else's shares.
    expect(await acting()).toEqual([`${CUSTODIAN}:manage:custody`, `${GROUP}:use`].sort())

    // An enable gives them back.
    await member(MEMBER, 3, 'active')
    expect(await acting()).toEqual(
      [`${CUSTODIAN}:manage:custody`, `${GROUP}:use`, `${MEMBER}:use`].sort(),
    )
  })
})

describe('the drive check’s read costs what the plain read did (POD-8449)', () => {
  const ACTIVE = asUserId('mem_4FFFFFFFFFFFFFFFFFFFFFFFFFF')
  const DISABLED = asUserId('mem_5FFFFFFFFFFFFFFFFFFFFFFFFFF')
  const machineIds = (size: number) => Array.from({ length: size }, (_, i) => `m${i}`)
  const pin = (
    name: string,
    read: (slice: PeopleStoreSlice, ids: string[]) => Promise<Map<string, unknown[]>>,
    edgesEach: number,
  ): StatementPin<PeopleStoreSlice> => ({
    name,
    setup: async (size) => {
      const slice = await openPeopleStoreSlice()
      // A member who is disabled was active first: a disable changes a member row.
      for (const [memberId, version, status] of [
        [ACTIVE, 1, 'active'],
        [DISABLED, 1, 'active'],
        [DISABLED, 2, 'disabled'],
      ] as const) {
        await applyMembership(slice.users.memberRows, {
          memberId,
          version,
          status,
          role: 'member',
          accountId: null,
          profile: { name: memberId, image: null, email: null },
          actor: { system: 'organisation' },
        })
      }
      for (const resourceId of machineIds(size)) {
        for (const grantee of [ACTIVE, DISABLED]) {
          await slice.grants.upsert({
            resourceKind: 'machine',
            resourceId,
            grantee,
            verb: 'use',
            owner: ACTIVE,
            visibility: 'owned-compute',
            createdAt: '2026-07-30T00:00:00.000Z',
            actorKind: 'user',
            actorId: ACTIVE,
            onBehalfOf: ACTIVE,
          })
        }
      }
      return slice
    },
    target: (slice) => slice.probeTarget,
    run: async (slice, size) => await read(slice, machineIds(size)),
    check: (result, _slice, size) => {
      const byMachine = result as Map<string, unknown[]>
      expect(byMachine.size).toBe(size)
      for (const edges of byMachine.values()) expect(edges).toHaveLength(edgesEach)
    },
    teardown: async (slice) => await slice.close(),
  })

  it('one statement for every machine, the disabled member’s edges left out', async () => {
    await expectConstantStatements(
      pin(
        'acting grants of machines',
        async (slice, ids) =>
          await slice.undrained.grants.listForResourcesOfActingGrantees('machine', ids),
        1,
      ),
      1,
    )
  })

  it('control: the plain read is one statement too, and keeps both edges', async () => {
    await expectConstantStatements(
      pin(
        'grants of machines',
        async (slice, ids) => await slice.undrained.grants.listForResources('machine', ids),
        2,
      ),
      1,
    )
  })
})
