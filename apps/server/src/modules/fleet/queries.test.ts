import { asMachineId, asUserId, type UserId, type UserRole } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { appRouter } from '../../router'
import type { SessionStore } from '../../store'
import { addMachine, addMember } from '../../test-support/member-machine-fixture'
import { openTestStore } from '../../test-support/open-test-store'
import { seedRows } from '../../test-support/seed-rows'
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
      capabilities: undefined,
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
})
