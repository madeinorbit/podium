import { type AgentState, asSessionId, asUserId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { probeStatements, type StatementProbeHolder } from '../../store/executor/statement-probe'
import { memberFacts } from '../../store/fixtures/test-support'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { saveAgentState } from '../../test-support/agent-state-body'
import { crashBetweenEffectAndFinish, runJobNow, testRunner } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { countStatements } from '../../test-support/statement-count'
import { createJobKinds, type JobKinds } from '../jobs/kinds'
import { sessionNowOf } from '../live-readings/session-now'
import { newsPayload, SESSION_PHASE_KIND } from './agent-news'
import { ATTENTION_PUSH, scheduleAttentionPush } from './attention-push'
import { defineAttentionPushJob } from './attention-push-job'
import { tellAgentState } from './tell-agent-state'

let store: SessionStore
let kinds: JobKinds
const id = asSessionId('attention-session')
const ntfy = vi.fn(async () => {})
const at = '2026-12-01T10:00:00.000Z'
const state = (state: AgentState['state']): AgentState => ({ state, since: at })
const target = () => ({ kind: ATTENTION_PUSH.kind, key: id, workspace: store.workspaceId })

/** A live report of the state: saved, and told, in one transaction. */
async function change(next: AgentState, tell = true) {
  await store.transact(async () => {
    const row = (await store.sessions.getSession(id))!
    await seedSessionRow(store, fixtureWriteScope(), { ...row, status: 'live' })
    const prev = (await sessionNowOf(store, id))?.state
    await saveAgentState(store, id, next)
    if (!tell) return
    const news = await tellAgentState(store, { ...row, sessionId: id, status: 'live' }, prev, next)
    // As the notify service records it, in the same transaction.
    if (news)
      await store.events.appendEvent({
        ts: at,
        kind: SESSION_PHASE_KIND,
        subject: id,
        payload: newsPayload(news),
      })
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
      },
    },
    at,
  )
  ntfy.mockClear()
  kinds = createJobKinds()
  // A short hold makes the real database-clock crash test quick.
  const production = defineAttentionPushJob(createJobKinds(), {
    ntfy,
  })
  kinds.define({ ...production, holdMs: 300 })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await store.close()
})

describe('attention push jobs', () => {
  it('coalesces by session and lets only one worker send to the owner', async () => {
    await change(state('blocked'))
    await change(state('error'))
    const row = await store.database.jobs.get(store.workspaceId, ATTENTION_PUSH.kind, id)
    expect(row?.revision).toBe(2)
    const a = testRunner({ database: store.database, kinds, lane: 'worker', holder: 'a' })
    const b = testRunner({ database: store.database, kinds, lane: 'worker', holder: 'b' })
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
  })

  it('drops a state that was undone before the worker runs', async () => {
    await change(state('blocked'))
    await change(state('working'))
    await runJobNow(store.database, kinds, target())
    expect(ntfy).not.toHaveBeenCalled()
  })

  it('suppresses while visible; the next counted change sends after hiding or expiry', async () => {
    const presence = store.database.memberWindowPresence
    const owner = firstAdminMemberId()
    await presence.update(store.workspaceId, owner, 'other-edge-window', true)
    await change(state('blocked'))
    await runJobNow(store.database, kinds, target())
    expect(ntfy).not.toHaveBeenCalled()
    await presence.update(store.workspaceId, owner, 'other-edge-window', false)
    await change(state('error'))
    await runJobNow(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(1)
    await presence.update(store.workspaceId, owner, 'other-edge-window', true, -1)
    await change(state('blocked'))
    await runJobNow(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(2)
  })

  const waits = async () =>
    (await store.database.jobs.get(store.workspaceId, ATTENTION_PUSH.kind, id)) !== undefined

  it('pushes each request and each error once, however often the state is reported', async () => {
    const pushed = async (next: AgentState) => {
      await change(next)
      if (await waits()) await runJobNow(store.database, kinds, target())
      return ntfy.mock.calls.length
    }
    expect(await pushed(state('blocked'))).toBe(1)
    // Its content follows a moment later: the same request.
    const asked: AgentState = { ...state('blocked'), need: { kind: 'plan', summary: '1. Do it' } }
    expect(await pushed(asked)).toBe(1)
    // Nobody knew for a while, and it still asks the same.
    await change(state('unknown'))
    expect(await pushed(asked)).toBe(1)
    expect(await pushed({ ...asked, since: '2026-12-01T10:01:00.000Z' })).toBe(2)
    await change(state('working'))
    const failed: AgentState = {
      ...state('error'),
      since: '2026-12-01T10:02:00.000Z',
      turnFinishedAt: '2026-12-01T10:02:00.000Z',
      error: { class: 'server_error', retryable: true },
    }
    expect(await pushed(failed)).toBe(3)
    await change(state('unknown'))
    expect(await pushed(failed)).toBe(3)
  })

  it('a turn that ended pushes nothing, with a command left running or without', async () => {
    await change(state('working'))
    const ended: AgentState = { ...state('idle'), outcome: 'done', turnFinishedAt: at }
    await change({ ...ended, waitingOn: { agents: 0, commands: 1, timers: 0 } })
    await change(ended)
    expect(await waits()).toBe(false)
  })

  it('ignores a mismatched job recipient', async () => {
    await change(state('blocked'))
    await runJobNow(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(1)
    await change(state('error'), false)
    const nextOwner = asUserId('other-member')
    await memberFacts(store).create(
      {
        id: nextOwner,
        displayName: 'Other member',
        email: 'other@example.test',
        role: 'member',
        createdAt: at,
        disabledAt: null,
      },
      'unused',
    )
    const settings = await store.settings.getSettingsFor(nextOwner)
    await store.settings.setSettingsFor(
      nextOwner,
      {
        ...settings,
        notifications: { ...settings.notifications, ntfyTopic: 'other-topic' },
      },
      at,
    )
    // Ownership is immutable. A mismatched durable reason must not notify either member.
    await scheduleAttentionPush(store, id, nextOwner)
    await runJobNow(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(1)
  })

  it('rolls scheduling back with the state change', async () => {
    await expect(
      store.transact(async () => {
        await change(state('blocked'))
        throw new Error('rolled back')
      }),
    ).rejects.toThrow('rolled back')
    expect(
      await store.database.jobs.get(store.workspaceId, ATTENTION_PUSH.kind, id),
    ).toBeUndefined()
  })

  it('a crash after sending permits one duplicate; subsequent claims and a finished row send nothing', async () => {
    await change(state('blocked'))
    await crashBetweenEffectAndFinish(store.database, kinds, target())
    expect(ntfy).toHaveBeenCalledTimes(2)
    const runner = testRunner({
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
    const runner = testRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      holder: 'idle',
    })
    const statements: string[] = []
    const detach = probeStatements(store as unknown as StatementProbeHolder, ({ sql }) => {
      statements.push(sql)
    })
    try {
      const tally = await countStatements(store, async () => {
        await runner.pollOnce()
      })
      // Shared per-kind lag reporting adds one read beside the due scan.
      expect(tally.statements).toBe(2)
      for (const query of statements) {
        expect(query).toMatch(/jobs/)
        expect(query).not.toMatch(/sessions|member_window_presence|user_preferences/)
      }
    } finally {
      detach()
      await runner.close(0)
    }
  })
})
