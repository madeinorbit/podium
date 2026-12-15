import { asMachineId, asUserId, type UserId, type UserRole } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { appRouter } from '../../router'
import { SELF_HOSTED_CAPABILITIES } from '../../server-mode'
import type { SessionStore } from '../../store'
import { addMachine, addMember } from '../../test-support/member-machine-fixture'
import { openTestStore } from '../../test-support/open-test-store'
import { seedRows } from '../../test-support/seed-rows'
import { expectConstantStatements } from '../../test-support/statement-count'
import type { Context } from '../../trpc'
import { storedMachineRows } from '../machine-queries/stored-access'

const OWNER = asUserId('repo-owner')
const READER = asUserId('repo-reader')
const PRIVATE_MACHINE = asMachineId('private-machine')
const READER_MACHINE = asMachineId('reader-machine')
const PRIVATE_PATH = '/private/repository'
const READER_PATH = '/workspace/repository'
const stores: SessionStore[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

/** Real request principals and stored machine/grant facts, without a live daemon. */
function caller(store: SessionStore, member: UserId, role: UserRole = 'member') {
  const principal = userCommandPrincipal(store.workspaceId, member, role)
  return appRouter.createCaller({
    workspace: {
      id: store.workspaceId,
      store,
      services: { machines: storedMachineRows(store) } as Context['workspace']['services'],
      capabilities: SELF_HOSTED_CAPABILITIES,
      planUsage: undefined,
    },
    repos: undefined as never,
    machineQueries: () => {
      throw new Error('repository listings must not ask a daemon')
    },
    users: store.users,
    principal,
    capability: principal.capability,
  })
}

async function fixture() {
  const store = await openTestStore(':memory:')
  stores.push(store)
  await seedRows(store, async () => {
    await addMember(store, OWNER, 'member')
    await addMember(store, READER, 'member')
    await addMachine(store, PRIVATE_MACHINE, OWNER)
    await addMachine(store, READER_MACHINE, READER)
    await store.repos.addRepo(PRIVATE_PATH, PRIVATE_MACHINE, 'https://example.com/private.git')
    await store.repos.addRepo(READER_PATH, READER_MACHINE, 'https://example.com/reader.git')
  })
  return { store, owner: caller(store, OWNER), reader: caller(store, READER) }
}

async function share(store: SessionStore, verb: 'see' | 'use' | 'manage') {
  await seedRows(store, async () => {
    await store.grants.upsert({
      resourceKind: 'machine',
      resourceId: PRIVATE_MACHINE,
      grantee: READER,
      verb,
      owner: OWNER,
      visibility: 'owned-compute',
      createdAt: '2026-12-15T00:00:00.000Z',
      actorKind: 'user',
      actorId: OWNER,
      onBehalfOf: OWNER,
    })
  })
}

async function expectRoots(read: ReturnType<typeof caller>, paths: string[]) {
  expect(await read.repos.list()).toEqual(paths)
  expect((await read.repos.listDetailed()).map((row) => row.path)).toEqual(paths)
  expect(await read.repos.inferFromPath({ path: `${PRIVATE_PATH}/src` })).toEqual({
    repoPath: paths.includes(PRIVATE_PATH) ? PRIVATE_PATH : null,
  })
}

describe('repository query machine visibility', () => {
  it('list hides paths on machines the member cannot access', async () => {
    const { owner, reader } = await fixture()
    expect(await owner.repos.list()).toContain(PRIVATE_PATH)
    expect(await reader.repos.list()).toEqual([READER_PATH])
  })

  it('listDetailed hides machine ids, absolute paths and origins without machine access', async () => {
    const { owner, reader } = await fixture()
    expect(await owner.repos.listDetailed()).toContainEqual(
      expect.objectContaining({ machineId: PRIVATE_MACHINE, path: PRIVATE_PATH }),
    )
    expect(await reader.repos.listDetailed()).toEqual([
      expect.objectContaining({ machineId: READER_MACHINE, path: READER_PATH }),
    ])
  })

  it('inferFromPath does not reveal a root on an inaccessible machine', async () => {
    const { owner, reader } = await fixture()
    const input = { path: `${PRIVATE_PATH}/src` }
    expect(await owner.repos.inferFromPath(input)).toEqual({ repoPath: PRIVATE_PATH })
    expect(await reader.repos.inferFromPath(input)).toEqual({ repoPath: null })
    expect(await reader.repos.inferFromPath({ path: `${READER_PATH}/src` })).toEqual({
      repoPath: READER_PATH,
    })
  })

  it.each([
    'use',
    'manage',
  ] as const)('a %s grant allows roots until it is revoked', async (verb) => {
    const { store, reader } = await fixture()
    await share(store, verb)
    await expectRoots(reader, [PRIVATE_PATH, READER_PATH])
    await seedRows(store, async () => {
      await store.grants.remove('machine', PRIVATE_MACHINE, READER, verb)
    })
    await expectRoots(reader, [READER_PATH])
  })

  it('a see-only grant reveals no repository roots', async () => {
    const { store, reader } = await fixture()
    await share(store, 'see')
    await expectRoots(reader, [READER_PATH])
  })

  it('administrators may read root management facts without machine use', async () => {
    const { store } = await fixture()
    await expectRoots(caller(store, READER, 'admin'), [PRIVATE_PATH, READER_PATH])
  })

  it('support cannot read roots even with personal use and manage grants', async () => {
    const { store } = await fixture()
    await share(store, 'use')
    await share(store, 'manage')
    await expectRoots(caller(store, READER, 'support'), [])
  })

  it('empty access and unknown machines reveal no roots', async () => {
    const { store } = await fixture()
    const stranger = asUserId('repo-stranger')
    await seedRows(store, async () => {
      await addMember(store, stranger, 'member')
      await store.repos.addRepo('/orphan/repository', asMachineId('unknown-machine'))
    })
    await expectRoots(caller(store, stranger), [])
    expect(await caller(store, READER, 'admin').repos.list()).toEqual([PRIVATE_PATH, READER_PATH])
  })

  it('path inference chooses the longest authorized root', async () => {
    const { store, reader } = await fixture()
    const hiddenChild = `${READER_PATH}/private-child`
    await seedRows(store, async () => {
      await store.repos.addRepo(hiddenChild, PRIVATE_MACHINE)
    })
    expect(await reader.repos.inferFromPath({ path: `${hiddenChild}/src` })).toEqual({
      repoPath: READER_PATH,
    })
  })

  it.each([
    'list',
    'listDetailed',
    'inferFromPath',
  ] as const)('%s batches access reads as the machine and root counts grow', async (query) => {
    await expectConstantStatements(
      {
        name: `repos.${query}`,
        sizes: [5, 50],
        setup: async (size) => {
          const f = await fixture()
          await seedRows(f.store, async () => {
            for (let i = 0; i < size; i++) {
              const machine = asMachineId(`extra-machine-${i}`)
              await addMachine(f.store, machine, i % 2 === 0 ? READER : OWNER)
              await f.store.repos.addRepo(`/extra/repository-${i}`, machine)
            }
          })
          return f
        },
        target: (f) => f.store,
        run: async (f) =>
          query === 'inferFromPath'
            ? await f.reader.repos.inferFromPath({ path: `${READER_PATH}/src` })
            : await f.reader.repos[query](),
        check: (result, _f, size) => {
          if (query === 'inferFromPath') expect(result).toEqual({ repoPath: READER_PATH })
          else expect(result).toHaveLength(1 + Math.ceil(size / 2))
        },
      },
      4,
    )
  })
})
