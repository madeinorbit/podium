/**
 * ONE USER'S PREFERENCES ARE NEVER ANOTHER USER'S (POD-1213; POD-352 AC3's "one
 * user's preference row is never visible to another").
 *
 * This is the file that would have caught the defect the issue exists to fix. It
 * is written against the REAL repository over a REAL migrated database, on both
 * engines — not a
 * fake — because the property under test is a WHERE clause and a fake would have
 * to re-implement it, then agree with itself.
 *
 * ---------------------------------------------------------------------------
 * WHAT MAKES THESE ASSERTIONS ABLE TO SAY NO
 * ---------------------------------------------------------------------------
 *
 * A cross-user test passes trivially if the second user simply has nothing. So
 * every isolation case below seeds BOTH users with DIFFERENT non-default values
 * at the SAME path and asserts each one gets their OWN — an assertion that fails
 * on a dropped `user_id` filter (both would read the same row) and also on a
 * resolver that ignored per-user rows entirely (both would read the blob).
 *
 * The suite also pins the FALLBACK direction, because a per-user store that
 * shadowed the deployment's instance settings would be a different bug with the
 * same shape: a leaf nobody has set must still resolve, and an instance-tier leaf
 * must resolve identically for everybody.
 */

import { asUserId, type UserId } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { drainedRepository, seedSliceRow } from '../test-support/drained-repository'
import { openSliceStore, type SliceStore } from '../test-support/pg-slice-tables'
import { SettingsRepository } from './settings'

/** The second person. POD-315 mints real accounts; the storage is keyed for them
 *  NOW, which is exactly why a second id can be written today and must not be
 *  visible to the first. */
// A person's id; these tables name no member row, and a Postgres clone seeds none.
const ALICE: UserId = asUserId('user:alice')
const BOB: UserId = asUserId('user:bob')

const AT = '2026-07-31T04:00:00.000Z'

let settings: SettingsRepository
let prefs: SettingsRepository['userPreferences']
let slice: SliceStore

// On the run's engine: SQLite on the store shard, Postgres on `server-store-pg` (POD-6983).
beforeEach(async () => {
  slice = await openSliceStore()
  settings = drainedRepository(slice, new SettingsRepository(slice.queries))
  prefs = drainedRepository(slice, settings.userPreferences)
})

afterEach(async () => {
  await slice.close()
})

/** A `user_preferences` row written as an older build or a hand edit left it. */
async function seedPreference(userId: UserId, key: string, value: string): Promise<void> {
  await seedSliceRow(slice, (db, t) =>
    db
      .insert(t.userPreferences)
      .values({ workspaceId: SELF_HOSTED_WORKSPACE_ID, userId, key, value, updatedAt: AT })
      .prepare(),
  )
}

describe('a preference row belongs to one person', () => {
  it('two people hold DIFFERENT values at the same path, and each reads their own', async () => {
    await prefs.set(ALICE, 'roles.coding.model', 'alice-model', AT)
    await prefs.set(BOB, 'roles.coding.model', 'bob-model', AT)

    // The load-bearing pair. Removing the `user_id` filter from either read
    // makes these two assertions read one row and disagree with one of them.
    expect((await settings.getSettingsFor(ALICE)).roles.coding.model).toBe('alice-model')
    expect((await settings.getSettingsFor(BOB)).roles.coding.model).toBe('bob-model')
  })

  it("a person who has set NOTHING does not inherit the other person's choice", async () => {
    // The leak, stated directly: Alice configures her notification routing, and Bob —
    // who has never opened the settings screen — must not be served it.
    await prefs.set(ALICE, 'notifications.ntfyTopic', 'alice-secret-topic', AT)
    await prefs.set(ALICE, 'notifications.telegramChatId', '-100alice', AT)

    const bob = await settings.getSettingsFor(BOB)
    expect(bob.notifications.ntfyTopic).toBe('')
    expect(bob.notifications.telegramChatId).toBe('')
    // …and Alice still has hers, so this is not passing because nothing was
    // stored at all.
    expect((await settings.getSettingsFor(ALICE)).notifications.ntfyTopic).toBe(
      'alice-secret-topic',
    )
  })

  it('the SINGLE-KEY read is scoped too, not just the bulk one', async () => {
    // Found by mutation: dropping `user_id` from `get(userId, key)` alone left
    // every other case in this file green, because they all resolve through the
    // bulk read. `preferenceFor` goes through THIS method, so an unscoped
    // single-key read is the same leak reached by a different door.
    await prefs.set(ALICE, 'notifications.telegramChatId', '-100alice', AT)
    await prefs.set(BOB, 'notifications.telegramChatId', '-100bob', AT)
    expect(await prefs.get(ALICE, 'notifications.telegramChatId')).toBe('-100alice')
    expect(await prefs.get(BOB, 'notifications.telegramChatId')).toBe('-100bob')

    // …and a person with NO row reads absent even while someone else has one —
    // the direction that fails when the filter is gone and the other person's
    // row is the only one in the table.
    await prefs.set(ALICE, 'roles.background.model', 'alice-background', AT)
    expect(await prefs.get(BOB, 'roles.background.model')).toBeUndefined()
    expect(await settings.preferenceFor(BOB, 'roles.background.model')).toBe(
      'google/gemini-2.5-flash',
    )
    expect(await settings.preferenceFor(ALICE, 'roles.background.model')).toBe('alice-background')
  })

  it('a write for one person creates no row for the other', async () => {
    await prefs.set(ALICE, 'sidebar.repoSort', 'alphabetical', AT)
    expect(await prefs.keysFor(ALICE)).toEqual(['sidebar.repoSort'])
    expect(await prefs.keysFor(BOB)).toEqual([])
  })

  it('a whole-blob save by one person does not write the other person’s view', async () => {
    // `settings.set` is the legacy write every shipped client still uses: it
    // posts the WHOLE object back. Before this issue that object landed on the
    // shared row, which is how one person's save became everybody's settings.
    const alice = await settings.getSettingsFor(ALICE)
    await settings.setSettingsFor(
      ALICE,
      normalizeSettings({
        ...alice,
        sidebar: { ...alice.sidebar, repoSort: 'alphabetical' },
        autoContinue: { ...alice.autoContinue, enabled: true },
      }),
      AT,
    )

    const bob = await settings.getSettingsFor(BOB)
    expect(bob.sidebar.repoSort).toBe('lastUsed')
    expect(bob.autoContinue.enabled).toBe(false)
    expect((await settings.getSettingsFor(ALICE)).sidebar.repoSort).toBe('alphabetical')
  })
})

describe('the instance tier stays shared — this moved 24 leaves, not the blob', () => {
  it("one person's instance-tier write IS the deployment's answer for everybody", async () => {
    const alice = await settings.getSettingsFor(ALICE)
    await settings.setSettingsFor(
      ALICE,
      normalizeSettings({
        ...alice,
        gitWorkflow: { ...alice.gitWorkflow, defaultParentBranch: 'release' },
        hibernation: { ...alice.hibernation, memoryPct: 61 },
      }),
      AT,
    )

    // The counter-property to every isolation case above. A storage move that
    // made ALL settings per-user would pass this file's first describe block and
    // give one repo two merge styles, which is the thing `preferences-instance`
    // exists to prevent.
    expect((await settings.getSettingsFor(BOB)).gitWorkflow.defaultParentBranch).toBe('release')
    expect((await settings.getSettingsFor(BOB)).hibernation.memoryPct).toBe(61)
    expect((await settings.getSettings()).gitWorkflow.defaultParentBranch).toBe('release')
  })

  it('an instance-tier leaf never becomes a per-user row', async () => {
    await settings.applyPreferencePatch(ALICE, { 'gitWorkflow.defaultParentBranch': 'next' }, AT)
    expect(await prefs.keysFor(ALICE)).toEqual([])
    expect((await settings.getSettings()).gitWorkflow.defaultParentBranch).toBe('next')
  })

  it('the repository REFUSES a per-user row for a key that is not personal', async () => {
    // The refusal that keeps the two homes from both holding one key. A silent
    // ignore would make a mis-tiered write look identical to a successful one.
    await expect(prefs.set(ALICE, 'gitWorkflow.defaultParentBranch', 'pr', AT)).rejects.toThrow(
      /not a personal preference/,
    )
    await expect(prefs.set(ALICE, 'apiKeys.openai', 'sk-x', AT)).rejects.toThrow(
      /not a personal preference/,
    )
    // …and it ACCEPTS a personal one, or the refusal above would be satisfied by
    // a method that refuses everything.
    await prefs.set(ALICE, 'sidebar.repoSort', 'custom', AT)
    expect((await settings.getSettingsFor(ALICE)).sidebar.repoSort).toBe('custom')
  })
})

describe('absence is the row being absent', () => {
  it('writing undefined removes an optional preference instead of storing null', async () => {
    await prefs.set(ALICE, 'roles.background.harness', 'codex', AT)
    await prefs.set(BOB, 'roles.background.harness', 'grok', AT)
    await prefs.set(ALICE, 'roles.background.harness', undefined, AT)
    expect(await prefs.keysFor(ALICE)).not.toContain('roles.background.harness')
    expect(await prefs.get(ALICE, 'roles.background.harness')).toBeUndefined()
    expect((await settings.getSettingsFor(ALICE)).roles.background).not.toHaveProperty('harness')
    expect((await settings.getSettingsFor(BOB)).roles.background.harness).toBe('grok')
  })

  it('a stored harness null reads as absent while other preferences still load', async () => {
    await seedPreference(ALICE, 'roles.background.harness', 'null')
    await prefs.set(ALICE, 'roles.background.model', 'saved-model', AT)
    await prefs.set(ALICE, 'sidebar.repoSort', 'alphabetical', AT)

    const loaded = await settings.getSettingsFor(ALICE)
    expect(loaded.roles.background).not.toHaveProperty('harness')
    expect(loaded.roles.background.model).toBe('saved-model')
    expect(loaded.sidebar.repoSort).toBe('alphabetical')
  })

  it('ignores old rows for a removed role without hiding current preferences', async () => {
    await seedPreference(ALICE, 'roles.retired.harness', '"codex"')
    await prefs.set(ALICE, 'roles.background.model', 'saved-model', AT)
    expect(await prefs.get(ALICE, 'roles.retired.harness')).toBeUndefined()
    expect((await prefs.getFor(ALICE)).has('roles.retired.harness')).toBe(false)
    expect(await prefs.recordFor(ALICE)).toEqual({
      userId: ALICE,
      'roles.background.model': 'saved-model',
    })
    expect((await settings.getSettingsFor(ALICE)).roles.background.model).toBe('saved-model')
  })

  it('a legacy blob harness null does not discard the rest of the stored settings', async () => {
    await seedSliceRow(slice, (db, t) =>
      db
        .insert(t.workspaceMeta)
        .values({
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          key: 'settings',
          value: JSON.stringify({
            roles: { background: { harness: null, model: 'saved-model' } },
            gitWorkflow: { defaultParentBranch: 'release' },
          }),
        })
        .prepare(),
    )
    const loaded = await settings.getSettingsFor(ALICE)
    expect(loaded.roles.background).not.toHaveProperty('harness')
    expect(loaded.roles.background.model).toBe('saved-model')
    expect(loaded.gitWorkflow.defaultParentBranch).toBe('release')
  })

  it('an unset preference resolves to the blob’s value, and a set one overrides it', async () => {
    // The fallback direction. `getSettingsFor` must not zero out what nobody has
    // chosen — that would be a different way to lose every preference.
    expect((await settings.getSettingsFor(ALICE)).sidebar.repoSort).toBe('lastUsed')
    await prefs.set(ALICE, 'sidebar.repoSort', 'custom', AT)
    expect((await settings.getSettingsFor(ALICE)).sidebar.repoSort).toBe('custom')
  })

  it('clearing a preference restores the fallback rather than storing a default', async () => {
    await prefs.set(ALICE, 'sidebar.repoSort', 'custom', AT)
    await prefs.clear(ALICE, 'sidebar.repoSort')
    expect(await prefs.keysFor(ALICE)).toEqual([])
    expect((await settings.getSettingsFor(ALICE)).sidebar.repoSort).toBe('lastUsed')
  })

  it('a value JSON cannot parse reads as absent, not as a crash', async () => {
    // A corrupt row must not make one person's whole settings screen fail to
    // load — the posture `getSettings` already takes for a corrupt blob. Written
    // through the raw database because the repository cannot produce one, which
    // is the point: the row can only arrive from an older build or a hand edit.
    await seedPreference(ALICE, 'sidebar.repoSort', 'not json')
    await prefs.set(ALICE, 'notifications.ntfyTopic', 'still-mine', AT)

    // The unparseable leaf falls back; the person's OTHER preferences still
    // resolve, so one bad row does not cost them the rest.
    expect((await settings.getSettingsFor(ALICE)).sidebar.repoSort).toBe('lastUsed')
    expect((await settings.getSettingsFor(ALICE)).notifications.ntfyTopic).toBe('still-mine')
    expect(await prefs.get(ALICE, 'sidebar.repoSort')).toBeUndefined()
  })

  it('JSON types survive the round trip — a boolean is not a 1', async () => {
    await prefs.set(ALICE, 'autoContinue.enabled', true, AT)
    await prefs.set(ALICE, 'sidebar.repoOrder', ['/a', '/b'], AT)
    expect(await prefs.get(ALICE, 'autoContinue.enabled')).toBe(true)
    expect((await settings.getSettingsFor(ALICE)).sidebar.repoOrder).toEqual(['/a', '/b'])
  })
})
