import { memberFacts } from '../../store/fixtures/test-support'
/**
 * NOTIFICATIONS REACH ONLY THEIR MEMBER (POD-6291, design gap 10).
 *
 * Alice (the first admin) and Bob each keep their own notification routing:
 * an ntfy topic. The routing is written through the real
 * `SettingsService` into the real settings repository, and `NotifyService` is
 * wired exactly as the relay wires it (`relay.ts`: `getSettings` resolves the
 * named member), behind the settings follower that reacts to the preference records
 * (`live/settings-follower.ts`, POD-8187). What a test then pushes is what production would
 * push.
 */

import {
  type AgentRuntimeState,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeWorkspaceLedger } from '../../ledger-composition'
import { SettingsFollower } from '../../live/settings-follower'
import type { SessionStore } from '../../store'
import { settleLocalRefresh } from '../../test-support/local-refresh'
import { openTestStore } from '../../test-support/open-test-store'
import { EventBus } from '../bus'
import { type PreferenceWriter, SettingsService } from '../settings/service'
import { NotifyService, type SessionNoticeInfo } from './service'

const BOB = asUserId('mem_bob_notify')
const AT = '2026-11-04T09:00:00.000Z'

const blocked = (): AgentRuntimeState => ({
  phase: 'needs_user',
  since: AT,
  nativeSubagentCount: 0,
})
const info = (sessionId: SessionId, name: string): SessionNoticeInfo => ({
  sessionId,
  status: 'live',
  name,
  title: name,
  cwd: `/wt/${name}`,
  agentKind: 'claude-code',
})

interface Harness {
  store: SessionStore
  alice: UserId
  notify: NotifyService
  settings: SettingsService
  follower: SettingsFollower
  /** A preference write's writer, as the records route commits it: its change reaches the log. */
  preferences: PreferenceWriter
  ntfy: Array<{ topic: string; title: string }>
}

let h: Harness

/** Every session that holds a blocked state, with its owner, as the relay
 *  reads them from the database for a replay. */
let sessionStates: Array<{
  info: SessionNoticeInfo
  state: AgentRuntimeState
  ownerUserId: UserId
}> = []

beforeEach(async () => {
  const store = await openTestStore(':memory:')
  await store.attachChangeLog()
  const preferences = composeWorkspaceLedger(store, {
    now: () => Date.parse(AT),
  }).ledger.writes.system(
    // Any system origin: what the test needs is the change-log commit.
    'boot.reconcile',
  )
  const alice = await firstAdminMemberId(store)
  await memberFacts(store).create(
    {
      id: BOB,
      displayName: 'Bob',
      email: 'bob@example.test',
      role: 'member',
      createdAt: AT,
      disabledAt: null,
    },
    'hash',
  )
  const bus = new EventBus()
  const ntfy: Harness['ntfy'] = []
  // The relay's wiring (relay.ts, `new NotifyService`), with recording pushers.
  const notify = new NotifyService(
    {
      getSettings: async (ownerUserId?: UserId) =>
        await store.settings.getSettingsFor(ownerUserId ?? (await firstAdminMemberId(store))),
      appendEvent: () => {},
      now: () => Date.parse(AT),
      clients: () => [],
      sessionInfo: async (sessionId) =>
        sessionStates.find((s) => s.info.sessionId === sessionId)?.info,
      sessionStates: async () => sessionStates,
    },
    {
      ntfy: (topic, notice) => {
        ntfy.push({ topic, title: notice.title })
      },
    },
    bus,
  )
  const settings = new SettingsService(store.settings, store.secrets, {
    audit: { repo: { append: async () => {} }, now: () => AT },
    now: () => Date.parse(AT),
  })
  const follower = new SettingsFollower({
    store,
    hibernationChanged: async () => {},
    notificationsChanged: async (previous, next, member) =>
      await notify.notifyAttentionForNewExternalTargets(previous, next, member),
  })
  await follower.load()
  await settings.updatePreferences(alice, { 'notifications.ntfyTopic': 'alice-topic' }, preferences)
  await settings.updatePreferences(BOB, { 'notifications.ntfyTopic': 'bob-topic' }, preferences)
  await settleLocalRefresh(store)
  ntfy.length = 0
  h = { store, alice, notify, settings, follower, preferences, ntfy }
})

afterEach(async () => {
  sessionStates = []
  h.follower.close()
  await h.store.close()
})

describe('a notice for Bob uses Bob’s routing, never Alice’s', () => {
  it('a subscription notice for Bob goes to Bob’s ntfy topic only', async () => {
    await h.notify.notifyExternal({ title: 'Podium: done', body: 'done fired' }, BOB)
    expect(h.ntfy).toEqual([{ topic: 'bob-topic', title: 'Podium: done' }])
  })
})

describe('a new target hears only about its own member’s sessions', () => {
  it('Alice entering a new ntfy topic replays her blocked sessions there, never Bob’s', async () => {
    sessionStates = [
      {
        info: info(asSessionId('alice-blocked'), 'alice-agent'),
        state: blocked(),
        ownerUserId: h.alice,
      },
      { info: info(asSessionId('bob-blocked'), 'bob-agent'), state: blocked(), ownerUserId: BOB },
    ]
    await h.settings.updatePreferences(
      h.alice,
      { 'notifications.ntfyTopic': 'alice-new-topic' },
      h.preferences,
    )
    await settleLocalRefresh(h.store)
    expect(h.ntfy.length).toBeGreaterThan(0)
    expect(h.ntfy.every((push) => push.topic === 'alice-new-topic')).toBe(true)
    expect(h.ntfy.some((push) => push.title.includes('alice-agent'))).toBe(true)
    expect(h.ntfy.some((push) => push.title.includes('bob-agent'))).toBe(false)
  })
})
