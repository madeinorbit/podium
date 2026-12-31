/**
 * A SETTINGS CHANGE IS REACTED TO AFTER ITS COMMIT, ONCE, NEVER INSIDE IT (POD-6349, POD-8187).
 *
 * `settings.updatePersonal` writes the preference row and tells nobody: the settings service
 * holds no bus, so an api process can serve it. The machine process's settings follower
 * (`live/settings-follower.ts`) reacts to the committed preference record instead: notify
 * replays to a new target (network). A change that rolls back has no record, so no reaction;
 * a committed one is reacted to exactly once, after the commit.
 */

import { firstAdminMemberId } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { composeWorkspaceLedger } from '../../ledger-composition'
import { SettingsFollower } from '../../live/settings-follower'
import type { SessionStore } from '../../store'
import { settleLocalRefresh } from '../../test-support/local-refresh'
import { openTestStore } from '../../test-support/open-test-store'
import { SettingsService } from './service'

const AT = '2026-11-04T09:00:00.000Z'
const opened: { store: SessionStore; follower: SettingsFollower }[] = []

afterEach(async () => {
  for (const { store, follower } of opened.splice(0)) {
    follower.close()
    await store.close()
  }
})

async function world() {
  const store = await openTestStore(':memory:')
  await store.attachChangeLog()
  // A preference write as the records route commits it: its change reaches the log.
  const preferences = composeWorkspaceLedger(store, {
    now: () => Date.parse(AT),
  }).ledger.writes.system(
    // Any system origin: what the test needs is the change-log commit.
    'boot.reconcile',
  )
  const changed = vi.fn(async () => {})
  const follower = new SettingsFollower({
    store,
    hibernationChanged: async () => {},
    transcriptCopiesChanged: async () => {},
    notificationsChanged: changed,
  })
  await follower.load()
  opened.push({ store, follower })
  const settings = new SettingsService(store.settings, store.secrets, {
    audit: { repo: { append: async () => {} }, now: () => AT },
    now: () => Date.parse(AT),
  })
  return { store, settings, preferences, changed, user: await firstAdminMemberId(store) }
}

const PATCH = { 'notifications.ntfyTopic': 'a-new-topic' }

describe('a settings change is reacted to after its commit (POD-6349, POD-8187)', () => {
  it('a committed change is reacted to exactly once, after the commit', async () => {
    const w = await world()
    let callsInsideTheUnitOfWork = -1
    await w.store.transact(async () => {
      await w.settings.updatePreferences(w.user, PATCH, w.preferences)
      callsInsideTheUnitOfWork = w.changed.mock.calls.length
    })
    await settleLocalRefresh(w.store)

    expect(callsInsideTheUnitOfWork).toBe(0)
    expect(w.changed).toHaveBeenCalledTimes(1)
    expect(w.changed).toHaveBeenCalledWith(
      expect.objectContaining({ ntfyTopic: '' }),
      expect.objectContaining({ ntfyTopic: 'a-new-topic' }),
      w.user,
    )
    // The same value saved again is no change.
    await w.settings.updatePreferences(w.user, PATCH, w.preferences)
    await settleLocalRefresh(w.store)
    expect(w.changed).toHaveBeenCalledTimes(1)
  })

  it('a rolled-back change is reacted to by nobody and leaves the setting as it was', async () => {
    const w = await world()
    await expect(
      w.store.transact(async () => {
        await w.settings.updatePreferences(w.user, PATCH, w.preferences)
        throw new Error('forced rollback')
      }),
    ).rejects.toThrow('forced rollback')
    await settleLocalRefresh(w.store)

    expect(w.changed).not.toHaveBeenCalled()
    expect((await w.store.settings.getSettingsFor(w.user)).notifications.ntfyTopic).not.toBe(
      'a-new-topic',
    )
  })
})
