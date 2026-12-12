import { asSessionId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { type OpenedAskParts, pushOpenedAsk } from './ask-attention'

const SESSION = asSessionId('concertmaster-ask-session')
const at = '2026-12-01T10:00:00.000Z'
let store: SessionStore
const ntfy = vi.fn(async () => {})
let visible = false

const parts = (): OpenedAskParts => ({
  store,
  pushers: { ntfy },
  visible: async () => visible,
  commit: async (write) => await store.transact(write),
  now: () => Date.parse(at),
})

async function ask(id: string, title = 'Ship today?') {
  return await store.concertmaster.addAsk({
    id,
    sessionId: SESSION,
    askKind: 'question',
    title,
    createdAt: at,
  })
}

beforeEach(async () => {
  store = await openTestStore(':memory:')
  await seedAgentSessions(store, [SESSION])
  const row = (await store.sessions.getSession(SESSION))!
  await seedSessionRow(store, fixtureWriteScope(), { ...row, name: 'Maestro', concertmaster: true })
  const owner = firstAdminMemberId()
  const settings = await store.settings.getSettings()
  await store.settings.setSettings({ ...settings, experimental: { concertmaster: true } })
  const own = await store.settings.getSettingsFor(owner)
  await store.settings.setSettingsFor(
    owner,
    { ...own, notifications: { ...own.notifications, ntfyTopic: 'owner-topic' } },
    at,
  )
  ntfy.mockClear()
  visible = false
})
afterEach(async () => {
  await store.close()
})

describe('an opened Concertmaster ask reaches its person (POD-8408)', () => {
  it('pushes "needs you" with the ask as its body, once per ask', async () => {
    const opened = await ask('cme_1')
    expect(await pushOpenedAsk(parts(), opened.id)).toBe(true)
    expect(ntfy).toHaveBeenCalledExactlyOnceWith('owner-topic', {
      title: 'Maestro needs you',
      body: 'Ship today?',
    })
    // A second run of the same ask (a repeated job) finds the claim.
    expect(await pushOpenedAsk(parts(), opened.id)).toBe(false)
    expect(ntfy).toHaveBeenCalledOnce()
  })

  it('pushes nothing for an entry that is not an open ask, or a session no longer marked', async () => {
    const settled = await ask('cme_2')
    await store.concertmaster.settleAsk(settled.id, {
      status: 'resolved',
      settledAt: at,
      settledBy: 'agent',
      answer: 'done',
    })
    expect(await pushOpenedAsk(parts(), settled.id)).toBe(false)

    const open = await ask('cme_3')
    const row = (await store.sessions.getSession(SESSION))!
    await seedSessionRow(store, fixtureWriteScope(), { ...row, concertmaster: false })
    expect(await pushOpenedAsk(parts(), open.id)).toBe(false)
    expect(ntfy).not.toHaveBeenCalled()
  })

  it('claims the ask but sends nothing while a window of the person is visible', async () => {
    visible = true
    const opened = await ask('cme_4')
    expect(await pushOpenedAsk(parts(), opened.id)).toBe(true)
    expect(ntfy).not.toHaveBeenCalled()
  })
})
