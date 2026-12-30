import { DraftStore } from '@podium/client-core/conversation'
import { phoneChatActivity } from '@podium/client-core/values'
import { MobxPool } from '@podium/client-graph'
import { reportAgents } from '@podium/client-graph/live-fixture'
import { here } from '@podium/client-graph/lookup'
import { asSessionId } from '@podium/model'
import { autorun } from 'mobx'
import { expect, it, vi } from 'vitest'
import { MobileChatViewModel } from './chat-view-model'
import { MobileConversation } from './mobile-conversation'

it('keeps each phone reader independent while sharing its session draft and stream', async () => {
  const sid = asSessionId('phone-view')
  const drafts = new DraftStore({
    storage: { get: () => null, set() {} },
    hub: {
      on: () => () => {},
      sendDraftEdit() {
        return true
      },
    },
  })
  const pool = new MobxPool({ selectedIssueId: null })
  pool.bindSessionDrafts(drafts)
  const agents = reportAgents(pool)
  agents.online('host', true)
  const row = {
    sessionId: sid,
    status: 'live',
    cwd: '/repo',
    title: 'Chat',
    machineId: 'host',
    agentState: { state: 'idle' },
    offer: { createdAt: '2026-10-10T10:00:00Z', message: 'Ready', actions: [] },
    activityAt: '2026-10-10T10:00:00Z',
  }
  pool.apply({ type: 'update', rows: [{ kind: 'session', id: sid, value: row as never }] })
  const service = new MobileConversation({
    sessionId: sid,
    drafts,
    readSession: () => here(pool.model('session', sid)),
    transcript: {
      source: {
        read: async () => ({ items: [], hasMore: false }),
        follow: () => ({ refollow() {}, close() {} }),
      },
    },
    sends: { createDeliveryId: () => 'send', deliver: async () => {} },
  })
  const first = new MobileChatViewModel(service, pool),
    second = new MobileChatViewModel(service, pool)
  const closeFirst = first.open(),
    closeSecond = second.open()
  const stops: (() => void)[] = []
  try {
    await service.start()
    first.setFollowing(false)
    first.setSearching(true)
    first.find.setQuery('first reader')
    first.find.setCursor(2)
    expect(second.following).toBe(true)
    expect(second.searching).toBe(false)
    expect(second.find.query).toBe('')
    expect(second.find.cursor).toBe(0)
    expect(first.activity).toEqual(phoneChatActivity(row as never, false, undefined))
    const running = { ...row, agentState: { state: 'working' } }
    pool.apply({ type: 'update', rows: [{ kind: 'session', id: sid, value: running as never }] })
    expect(first.activity?.tone).toBe('attention')
    expect(first.turnActive).toBe(true)
    pool.apply({ type: 'update', rows: [{ kind: 'session', id: sid, value: row as never }] })
    expect(first.turnActive).toBe(false)
    await service.sends.sendOffer('continue', row.offer.createdAt)
    const { offer: _offer, ...answered } = row // The original phone answer on a plain fixture.
    expect(first.activity).toEqual(phoneChatActivity(answered as never, true, undefined))
    expect(() =>
      expect({ ...first.activity, label: 'wrong' }).toEqual(
        phoneChatActivity(answered as never, true, undefined),
      ),
    ).toThrow()
    first.setDraft('shared draft')
    expect(second.draft).toBe('shared draft')
    expect(here(pool.model('session', sid))?.messageDraft).toBe('shared draft')
    const chrome = vi.fn(() => [
      first.session?.title,
      first.session?.status,
      first.activity,
      first.composer,
    ])
    stops.push(autorun(chrome))
    chrome.mockClear()
    pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'session',
          id: sid,
          value: {
            ...row,
            activityAt: '2026-10-10T10:01:00Z',
            agentState: { ...row.agentState, workingMsTotal: 1000 },
          } as never,
        },
      ],
    })
    expect(chrome).not.toHaveBeenCalled()
  } finally {
    for (const stop of stops) stop()
    closeFirst()
    closeSecond()
    service.dispose()
    pool.dispose()
    drafts.dispose()
  }
})

function phoneReader() {
  const sid = asSessionId('phone-chat')
  const drafts = new DraftStore({
    storage: { get: () => null, set() {} },
    hub: {
      on: () => () => {},
      sendDraftEdit() {
        return true
      },
    },
  })
  const pool = new MobxPool({ selectedIssueId: null })
  pool.bindSessionDrafts(drafts)
  const agents = reportAgents(pool)
  agents.online('host', true)
  const row = {
    sessionId: sid,
    status: 'live',
    cwd: '/repo',
    title: 'Chat',
    machineId: 'host',
    agentState: { state: 'idle' },
    activityAt: '2026-10-10T10:00:00Z',
  }
  pool.apply({ type: 'update', rows: [{ kind: 'session', id: sid, value: row as never }] })
  const service = new MobileConversation({
    sessionId: sid,
    drafts,
    readSession: () => here(pool.model('session', sid)),
    transcript: {
      source: {
        read: async () => ({ items: [], hasMore: false }),
        follow: () => ({ refollow() {}, close() {} }),
      },
    },
    sends: { createDeliveryId: () => 'send', deliver: async () => {} },
  })
  const replyApi = { show: vi.fn(async () => ({})), reply: vi.fn(async () => ({})) }
  const view = new MobileChatViewModel(service, pool, replyApi)
  return { sid, drafts, pool, service, view, row, agents }
}

it('writes a reply to the asker into its own draft and leaves the prompt draft alone (POD-2380)', async () => {
  const { sid, drafts, pool, service, view } = phoneReader()
  const close = view.open()
  try {
    view.setDraft('prompt words')
    view.reply.start({ id: 'msg_q', from: 'issue:POD-1906' } as never)
    expect(view.draft).toBe('')
    view.setDraft('move it to the report')
    expect(view.reply.draft).toBe('move it to the report')
    expect(here(pool.model('session', sid))?.messageDraft).toBe('prompt words')
    view.reply.cancel()
    expect(view.draft).toBe('prompt words')
    view.reply.start({ id: 'msg_q', from: 'issue:POD-1906' } as never)
    close()
    // Leaving the chat closes the reply, so the next visit writes a prompt.
    expect(view.reply.active).toBe(false)
  } finally {
    service.dispose()
    pool.dispose()
    drafts.dispose()
  }
})

it('gives work on a lost machine one age, the one in its words', () => {
  const { sid, drafts, pool, service, view, row, agents } = phoneReader()
  try {
    const agentState = { state: 'working', since: '2026-10-10T10:00:00.000Z' }
    pool.apply({
      type: 'update',
      rows: [{ kind: 'session', id: sid, value: { ...row, agentState } as never }],
    })
    expect(view.tailSince).toBe('2026-10-10T10:00:00.000Z')
    agents.online('host', false)
    expect(here(pool.model('session', sid))?.standingLabel).toMatch(/^was working/)
    expect(view.tailSince).toBeUndefined()
  } finally {
    service.dispose()
    pool.dispose()
    drafts.dispose()
  }
})

it('keeps the short phone line specific to the request or stop', () => {
  const { sid, drafts, pool, service, view, row } = phoneReader()
  const show = (agentState: object) => {
    const value = {
      ...row,
      agentState: { since: row.activityAt, ...agentState },
    }
    pool.apply({ type: 'update', rows: [{ kind: 'session', id: sid, value: value as never }] })
    return view.tailLabel
  }
  try {
    expect(show({ state: 'blocked', need: { kind: 'question' } })).toBe('needs answer')
    expect(show({ state: 'blocked', need: { kind: 'permission' } })).toBe('needs permission')
    expect(
      show({
        state: 'blocked',
        need: { kind: 'plan' },
      }),
    ).toBe('plan ready')
    expect(show({ state: 'idle', outcome: 'done' })).toBeUndefined()
    expect(show({ state: 'idle', outcome: 'interrupted' })).toBe('interrupted')
    expect(view.tailSince).toBeUndefined()
    expect(
      show({
        state: 'error',
        error: { class: 'rate_limit', retryable: true, detail: 'Retry later' },
      }),
    ).toBe('rate limited: Retry later')
  } finally {
    service.dispose()
    pool.dispose()
    drafts.dispose()
  }
})
