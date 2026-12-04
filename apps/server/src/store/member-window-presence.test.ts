import { asUserId, asWorkspaceId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'

let store: SessionStore
const member = asUserId('member-visible')
const otherWorkspace = asWorkspaceId('ws_other_presence')

beforeEach(async () => {
  store = await openTestStore(':memory:')
})
afterEach(async () => {
  await store.close()
})

describe('shared window visibility', () => {
  it('uses one statement per renewal, no change-log row and no workspace write lock', async () => {
    const presence = store.database.memberWindowPresence
    const tally = await countStatements(store, async () => {
      await presence.update(store.workspaceId, member, 'phone', true)
    })
    expect(tally.statements).toBe(1)
    for (const query of tally.byQuery.keys()) {
      expect(query).not.toMatch(/sync_feed|change_log|sync_capture|\bchanges\b/)
    }
    const renewal = await countStatements(
      store,
      async () => await presence.update(store.workspaceId, member, 'phone', true),
    )
    expect(renewal.statements).toBe(1)
    expect(renewal.result).toBe(false)
    const read = await countStatements(
      store,
      async () => await presence.isVisible(store.workspaceId, member),
    )
    expect(read.statements).toBe(1)
    expect(read.result).toBe(true)
    for (let i = 0; i < 10; i++)
      expect(await presence.update(store.workspaceId, member, 'phone', true)).toBe(false)
    for (const query of renewal.byQuery.keys()) {
      expect(query).not.toMatch(/sync_feed|change_log|sync_capture|\bchanges\b/)
    }
  })

  it('hiding a window cannot clear another edge’s visible window', async () => {
    const presence = store.database.memberWindowPresence
    await Promise.all([
      presence.update(store.workspaceId, member, 'phone', true),
      presence.update(store.workspaceId, member, 'desktop', true),
    ])
    await presence.update(store.workspaceId, member, 'phone', false)
    expect(await presence.isVisible(store.workspaceId, member)).toBe(true)
    await presence.update(store.workspaceId, member, 'desktop', false)
    expect(await presence.isVisible(store.workspaceId, member)).toBe(false)
  })

  it('expires by the database clock and prunes expired windows on a renewal', async () => {
    const presence = store.database.memberWindowPresence
    await presence.update(store.workspaceId, member, 'dead-window', true, -1)
    expect(await presence.isVisible(store.workspaceId, member)).toBe(false)
    await presence.update(store.workspaceId, member, 'live-window', true)
    expect(await presence.isVisible(store.workspaceId, member)).toBe(true)
    await presence.update(store.workspaceId, member, 'live-window', false)
    expect(await presence.isVisible(store.workspaceId, member)).toBe(false)
  })

  it('isolates identical member and window ids in different workspaces', async () => {
    const presence = store.database.memberWindowPresence
    await presence.update(store.workspaceId, member, 'phone', true)
    expect(await presence.isVisible(otherWorkspace, member)).toBe(false)
    await presence.update(otherWorkspace, member, 'phone', true)
    await presence.update(store.workspaceId, member, 'phone', false)
    expect(await presence.isVisible(store.workspaceId, member)).toBe(false)
    expect(await presence.isVisible(otherWorkspace, member)).toBe(true)
    expect(await presence.isVisible(otherWorkspace, asUserId('someone-else'))).toBe(false)
  })
})
