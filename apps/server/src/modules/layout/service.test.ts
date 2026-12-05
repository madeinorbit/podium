/**
 * LayoutService — principal-scoped snapshot writes (POD-1350).
 */

import { asUserId, firstAdminMemberId, type UserId } from '@podium/model'
import { fixtureCommitWriter } from '@podium/sync/testing'
import { beforeEach, describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { createBunStoreExecutor } from '../../store/executor'
import { workspaceQueries } from '../../store/executor/sync-drizzle'
import { UserLayoutRepository } from '../../store/user-layout'
import { openMigratedTestDatabase } from '../../test-support/migrated-database'
import { LayoutService } from './service'

const ALICE: UserId = firstAdminMemberId()
const BOB: UserId = asUserId('user:bob')

let service: LayoutService

beforeEach(() => {
  const db = openMigratedTestDatabase()
  const stage = createBunStoreExecutor({ database: db }).queries
  if (!stage) throw new Error('the test database is not bun-backed')
  service = new LayoutService({
    layout: new UserLayoutRepository(workspaceQueries(stage, SELF_HOSTED_WORKSPACE_ID)),
  })
})

describe('LayoutService', () => {
  it('set returns the full snapshot and does not leak across users', async () => {
    const alice = await service.set(
      fixtureCommitWriter(),
      ALICE,
      { dockTab: 'files', 'tips.firstSend': true },
      't1',
    )
    expect(alice).toEqual({ dockTab: 'files', 'tips.firstSend': true })
    expect(await service.getSnapshot(BOB)).toEqual({})

    await service.set(fixtureCommitWriter(), BOB, { dockTab: 'shell' }, 't2')
    expect(await service.getSnapshot(ALICE)).toEqual({ dockTab: 'files', 'tips.firstSend': true })
    expect(await service.getSnapshot(BOB)).toEqual({ dockTab: 'shell' })
  })

  it('clear removes keys and leaves the rest', async () => {
    await service.set(
      fixtureCommitWriter(),
      ALICE,
      { dockTab: 'files', 'tips.firstSend': true },
      't1',
    )
    expect(await service.clear(fixtureCommitWriter(), ALICE, ['tips.firstSend'])).toEqual({
      dockTab: 'files',
    })
  })
})
