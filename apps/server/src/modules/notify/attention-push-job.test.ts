import { type AgentRuntimeState, asSessionId, asUserId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { crashBetweenEffectAndFinish, runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { countStatements } from '../../test-support/statement-count'
import { createJobKinds, type JobKinds } from '../jobs/kinds'
import { JobRunner } from '../jobs/runner'
import { ATTENTION_PUSH, scheduleAttentionPush } from './attention-push'
import { defineAttentionPushJob } from './attention-push-job'

let store: SessionStore
let kinds: JobKinds
const id = asSessionId('attention-session')
const ntfy = vi.fn(async () => {})
const telegram = vi.fn(
  async (_input: { ownerUserId: string; text: string; sessionId?: string }) => {},
)
const at = '2026-12-01T10:00:00.000Z'
const state = (phase: AgentRuntimeState['phase']): AgentRuntimeState => ({
  phase,
  since: at,
  nativeSubagentCount: 0,
})
const target = () => ({ kind: ATTENTION_PUSH.kind, key: id, workspace: store.workspaceId })

async function change(next: AgentRuntimeState, schedule = true) {
  await store.transact(async () => {
    const row = (await store.sessions.getSession(id))!
    await store.sessions.upsertSession(fixtureWriteScope(), {
      ...row,
      status: 'live',
      agentState: next,
      agentStateLive: true,
    })
    if (schedule) await scheduleAttentionPush(store, id, row.ownerUserId, row.agentState, next)
  })
}

beforeEach(async () => {
  store = await openTestStore(':memory:')
  await seedAgentSessions(store, [id])
  const owner = firstAdminMemberId()
  const settings = await store.settings.getSettingsFor(owner)
  await store.settings.setSettingsFor(
    owner,
    {
      ...settings,
      notifications: {
        ...settings.notifications,
        ntfyTopic: 'owner-topic',
        telegramChatId: 'legacy-chat',
      },
    },
    at,
  )
  await store.secrets.set('notifications.telegramBotToken', 'bot-token', at)
  await store.telegramBindings.upsert({
    chatId: 'owner-chat',
    userId: owner,
    boundAt: at,
    boundBy: { actor: { kind: 'user', id: owner }, onBehalfOf: owner },
  })
  ntfy.mockClear()
  telegram.mockClear()
  kinds = createJobKinds()
  // A short hold makes the real database-clock crash test quick.
  const production = defineAttentionPushJob(
    createJobKinds(),
    {
      ntfy,
      telegram: async () => {
        throw new Error('member notices never use the settings blob’s Telegram chat')
      },
    },
    async (_store, input) => {
      await telegram(input)
    },
  )
  kinds.define({ ...production, holdMs: 300 })
})
afterEach(async () => {
  await store.close()
})

describe('attention push jobs', () => {
  it('coalesces by session and lets only one worker send to the owner', async () => {
    await change(state('needs_user'))
    await change(state('errored'))
    const row = await store.database.jobs.get(store.workspaceId, ATTENTION_PUSH.kind, id)
    expect(row?.revision).toBe(2)
    const a = new JobRunner({ database: store.database, kinds, lane: 'worker', holder: 'a' })
    const b = new JobRunner({ database: store.database, kinds, lane: 'worker', holder: 'b' })
    try {
      await Promise.all([
        a.runNow(ATTENTION_PUSH.kind, store.workspaceId, id),
        b.runNow(ATTENTION_PUSH.kind, store.workspaceId, id),
      ])
    } finally {
      await a.close(0)
      await b.close(0)
    }
    expect(ntfy).toHaveBeenCalledTimes(1)
    expect(ntfy).toHaveBeenCalledWith(
      'owner-topic',
      expect.objectContaining({ title: `${id} hit an error` }),
    )
    expect(telegram).toHaveBeenCalledTimes(1)
    expect(telegram).toHaveBeenCalledWith(
      expect.objectContaining({ ownerUserId: firstAdminMemberId(), sessionId: id }),
    )
  })

  it('drops a state that was undone before the worker runs', async () => {
    await change(state('needs_user'))
    await change(state('working'))
    await runJobNow(store.database, kinds, target())
    expect(ntfy).not.toHaveBeenCalled()
    expect(telegram).not.toHaveBeenCalled()
  })

  it('suppresses while visible; the next counted change sends after hiding or expiry', async () => {
    const presence = store.database.memberWindowPresence
    const owner = firstAdminMemberId()
    await presence.update(store.workspaceId, owner, 'other-edge-window', true)
    await change(state('needs_user'))
    await runJobNow(store.database, kinds, target())
    expect(ntfy).not.toHaveBeenCalled()
    await presence.update(store.workspaceId, owner, 'other-edge-window', false)
    await change(state('errored'))
    await runJobNow(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(1)
    await presence.update(store.workspaceId, owner, 'other-edge-window', true, -1)
    await change(state('needs_user'))
    await runJobNow(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(2)
  })

  it('keeps phase and recipient rules: repeated attention, ownerless and replayed states stay quiet', async () => {
    await change(state('needs_user'))
    await runJobNow(store.database, kinds, target())
    await change({ ...state('needs_user'), need: { kind: 'question', summary: 'another echo' } })
    expect(
      await store.database.jobs.get(store.workspaceId, ATTENTION_PUSH.kind, id),
    ).toBeUndefined()
    await scheduleAttentionPush(store, id, undefined, state('working'), state('needs_user'))
    expect(
      await store.database.jobs.get(store.workspaceId, ATTENTION_PUSH.kind, id),
    ).toBeUndefined()
    await change(state('working'))
    await change(state('needs_user'))
    const row = (await store.sessions.getSession(id))!
    await store.sessions.upsertSession(fixtureWriteScope(), { ...row, agentStateLive: false })
    await runJobNow(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(1)
  })

  it('does not deliver to a changed owner or an ambiguous/unbound Telegram route', async () => {
    await change(state('needs_user'))
    await store.telegramBindings.removeForUser(firstAdminMemberId())
    await runJobNow(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(1)
    expect(telegram).not.toHaveBeenCalled()
    await change(state('errored'))
    const row = (await store.sessions.getSession(id))!
    // The payload still names the former owner; even a new owner without a route is not a fallback.
    await store.sessions.upsertSession(fixtureWriteScope(), { ...row, ownerUserId: undefined })
    await runJobNow(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(1)
  })

  it('rolls scheduling back with the state change', async () => {
    await expect(
      store.transact(async () => {
        await change(state('needs_user'))
        throw new Error('rolled back')
      }),
    ).rejects.toThrow('rolled back')
    expect(
      await store.database.jobs.get(store.workspaceId, ATTENTION_PUSH.kind, id),
    ).toBeUndefined()
  })

  it('a crash after sending permits one duplicate; subsequent claims and a finished row send nothing', async () => {
    await change(state('needs_user'))
    await crashBetweenEffectAndFinish(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(2)
    expect(telegram).toHaveBeenCalledTimes(2)
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      holder: 'after-finish',
    })
    try {
      expect(await runner.runNow(ATTENTION_PUSH.kind, store.workspaceId, id)).toBeUndefined()
    } finally {
      await runner.close(0)
    }
    expect(ntfy).toHaveBeenCalledTimes(2)
  })

  it('a workspace with no waiting push causes no workspace statement', async () => {
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      holder: 'idle',
    })
    try {
      const tally = await countStatements(store, async () => {
        await runner.pollOnce()
      })
      expect(tally.statements).toBe(1)
      for (const query of tally.byQuery.keys()) {
        expect(query).toMatch(/jobs/)
        expect(query).not.toMatch(/sessions|member_window_presence|user_preferences/)
      }
    } finally {
      await runner.close(0)
    }
  })
})
