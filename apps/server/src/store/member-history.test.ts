import { asUserId } from '@podium/model'
import { expect, it } from 'vitest'
import { workerMemberships } from '../identity/server-identity'
import type * as DerivedFamily from '../modules/derived-family'
import { USAGE_QUERIES } from '../modules/misc-queries'
import { assignHostMachine } from '../test-support/host-daemon'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements, expectConstantStatements } from '../test-support/statement-count'
import { openTestIdentity } from '../test-support/test-identity'
import { memberFacts } from './fixtures/test-support'

it('counts a moved member only after they accept their invitation', async () => {
  const store = await openTestStore(':memory:')
  try {
    const { workspace } = await openTestIdentity(store)
    const owner = (await store.users.earliestAdmin())!
    const moved = 'mem_moved'
    await memberFacts(store).create({
      id: moved,
      displayName: 'Moved',
      role: 'member',
      createdAt: '2026-01-01T00:00:00.000Z',
      disabledAt: null,
    })
    const { invitation } = await workspace.memberships.invite({
      actor: { memberId: owner.id },
      role: 'member',
      memberId: moved,
      email: 'moved@example.com',
    })
    const roster = async () => {
      const sole = await countStatements(store, () => store.users.soleActiveMember())
      const several = await countStatements(store, () => store.users.hasSeveralActiveMembers())
      expect([sole.statements, several.statements]).toEqual([1, 1])
      return { sole: sole.result?.id, several: several.result }
    }
    expect(await roster()).toEqual({ sole: owner.id, several: false })
    expect(await workerMemberships(store).firstTwoActiveMembers()).toEqual([
      { id: owner.id, role: 'admin' },
    ])
    await workspace.memberships.accept({
      token: invitation.token,
      account: { kind: 'new', name: 'Moved', email: 'moved@example.com' },
    })
    expect(await roster()).toEqual({ sole: undefined, several: true })
  } finally {
    await store.close()
  }
})

it('preserves a one-member daemon’s complete legacy usage response', async () => {
  const store = await openTestStore(':memory:')
  const usage = {
    hostname: 'sole-host',
    buckets: [
      {
        hour: '2026-11-01T00:00:00.000Z',
        model: 'native-unattributed',
        inputTokens: 20,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        messages: 1,
      },
    ],
  }
  try {
    const owner = await store.users.soleActiveMember()
    if (!owner) throw new Error('missing sole member')
    // The host machine runs agents and this process holds its link: it answers `usage.read`.
    await assignHostMachine(store)
    const asked: unknown[] = []
    const state = {
      store,
      caller: { userId: owner.id },
      privateAccess: { mayReadMachineFiles: async () => true },
      services: {
        machineQueries: {
          ask: async (_kind: unknown, machineId: unknown) => {
            asked.push(machineId)
            return usage
          },
        },
        sessionRecordLive: { linkedHere: () => true },
      },
    } as unknown as DerivedFamily.FamilyState
    expect(await USAGE_QUERIES.summary.run(state, undefined)).toEqual(usage)
    expect(asked).toEqual([store.hostMachine!.id])
  } finally {
    await store.close()
  }
})

it('keeps a sole member compatible, but retained disabled people keep usage personal', async () => {
  const store = await openTestStore(':memory:')
  try {
    expect(await store.users.hasSeveralMembers()).toBe(false)
    await memberFacts(store).create(
      {
        id: asUserId('mem_retained'),
        displayName: 'Retained',
        role: 'member',
        createdAt: '2026-11-01T00:00:00.000Z',
        disabledAt: null,
      },
      'fixture-hash',
    )
    await memberFacts(store).disable(asUserId('mem_retained'), '2026-11-02T00:00:00.000Z')
    expect(await store.users.hasSeveralActiveMembers()).toBe(false)
    expect(await store.users.hasSeveralMembers()).toBe(true)
  } finally {
    await store.close()
  }
})

it('checks retained membership in one statement at 5 and 200 people', async () => {
  await expectConstantStatements(
    {
      name: 'retained membership bounds the usage compatibility fallback',
      setup: async (size) => {
        const store = await openTestStore(':memory:')
        for (let n = 1; n < size; n += 1) {
          const id = asUserId(`mem_retained_${n}`)
          await memberFacts(store).create(
            {
              id,
              displayName: 'Retained',
              role: 'member',
              createdAt: '2026-11-01T00:00:00.000Z',
              disabledAt: null,
            },
            'fixture-hash',
          )
          await memberFacts(store).disable(id, '2026-11-02T00:00:00.000Z')
        }
        return store
      },
      target: (store) => store,
      run: (store) => store.users.hasSeveralMembers(),
      check: (result) => expect(result).toBe(true),
      teardown: async (store) => await store.close(),
    },
    1,
  )
})
