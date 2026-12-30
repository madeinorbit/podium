import { reportAgents } from '@podium/client-graph/live-fixture'
import { DraftStore } from '@podium/client-core/conversation'
import { fixtureRoot } from '@podium/client-core/test-support/command-hooks'
import { fixtureUi } from '@podium/client-core/test-support/ui'
import { TranscriptRevealActions } from '@podium/client-core/ui'
import {
  chatActivityState,
  chatSessionReference,
  composerState,
  pendingAskFromState,
  transcriptAttributionTable,
  transcriptPhase,
} from '@podium/client-core/values'
import { MobxPool } from '@podium/client-graph'
import { asSessionId, sessionDoing } from '@podium/model'
import { autorun, runInAction } from 'mobx'
import { expect, it, vi } from 'vitest'
import { ChatViewModel } from './chat-view-model'
import { createWebConversation } from './use-conversation'

function fixture() {
  vi.stubGlobal('Worker', undefined)
  const id = asSessionId('shown')
  const pool = new MobxPool({ coarseNow: 0, selectedIssueId: null })
  reportAgents(pool)
  const session = (title: string, status = 'live', details = {}) => ({
    kind: 'session' as const,
    id,
    value: {
      sessionId: id,
      title,
      agentKind: 'claude-code',
      status,
      cwd: '/repo',
      machineId: 'machine',
      issueId: 'issue',
      archived: false,
      lastActiveAt: '2026-10-01T00:00:00Z',
      ...details,
    } as never,
  })
  const issue = (title: string) => ({
    kind: 'issue' as const,
    id: 'elsewhere',
    value: {
      id: 'elsewhere',
      title,
      seq: 8,
      repoPath: '/repo',
      stage: 'planning',
      archived: false,
      deps: [],
      labels: [],
      description: '',
      createdAt: '2026-10-01',
      updatedAt: '2026-10-01',
    } as never,
  })
  pool.apply({ type: 'replace', rows: [session('Shown'), issue('Other')] })
  const held = { sends: [] }
  pool.sources.register(['chatHeld', 'chatContextReader', 'sessionExit'], {
    read: (kind: string) =>
      kind === 'chatHeld'
        ? held
        : kind === 'sessionExit'
          ? { kind: undefined }
          : {
              records: () => ({ records: [], pending: 0 }),
              interactions: () => ({ blocked: false, question: undefined, pending: 0 }),
            },
    dispose() {},
  } as never)
  const drafts = new DraftStore({
    storage: { get: () => null, set: () => {} },
    hub: {
      on: () => () => {},
      sendDraftEdit: () => {},
      connectionHealth: () => ({ status: 'ok' }),
    } as never,
  })
  const runtime = fixtureRoot({
    ui: fixtureUi(),
    transcriptReveals: new TranscriptRevealActions(),
    drafts,
    access: {
      hub: { followTranscript: () => ({ refollow() {}, close() {} }) },
      trpc: {
        sessions: { transcriptRead: { query: async () => ({ items: [], hasMore: false }) } },
      },
      getUserFocus: () => ({}),
    },
  }) as any
  const conversation = createWebConversation(runtime, pool, id, {})
  const view = new ChatViewModel(conversation, false)
  view.open()
  return {
    pool,
    id,
    session,
    issue,
    conversation,
    view,
    dispose: () => {
      view.close()
      conversation.dispose()
      drafts.dispose()
      pool.dispose()
      vi.unstubAllGlobals()
    },
  }
}

/** The display questions as the old root hook answered them, on the same data. */
function oldAnswers(f: ReturnType<typeof fixture>) {
  const session = f.conversation.session,
    p = f.view.presentation
  const reference = chatSessionReference(f.id, session ? [session] : [], () => undefined)
  const pendingIndex =
    session?.status === 'live' || session?.status === 'starting' ? p.pendingAskIndex : -1
  return {
    cwd: session?.cwd ?? '/',
    phase: transcriptPhase({
      reference,
      blockCount: p.blockCount,
      pendingCount: f.conversation.hasPending ? 1 : 0,
      initialLoaded: f.conversation.transcript.initialLoaded && p.computeReady,
    }),
    composer: composerState({
      session,
      compact: false,
    }),
    activity: chatActivityState({
      session,
      justSent: f.conversation.sends.justSent,
    }),
    pendingAsk: pendingAskFromState(
      session?.agentState?.need,
      session?.status,
      pendingIndex >= 0,
    ),
    turnActive:
      (session !== undefined && sessionDoing(session).doing === 'working') ||
      f.conversation.sends.justSent,
    attribution: transcriptAttributionTable(session),
  }
}
const newAnswers = (view: ChatViewModel) => ({
  cwd: view.cwd,
  phase: view.phase,
  composer: view.composer,
  activity: view.activity,
  pendingAsk: view.pendingAskBlock,
  turnActive: view.turnActive,
  attribution: view.attribution,
})

it('matches the old display answers for each session state and rejects a wrong visible field', () => {
  const f = fixture()
  try {
    for (const status of ['starting', 'live', 'hibernated', 'exited']) {
      f.pool.apply({ type: 'update', rows: [f.session('Shown', status)] })
      expect(newAnswers(f.view)).toEqual(oldAnswers(f))
    }
    expect(() => expect({ ...newAnswers(f.view), cwd: '/wrong' }).toEqual(oldAnswers(f))).toThrow()
  } finally {
    f.dispose()
  }
})

it('keeps Stop available when the working turn also has an open offer', () => {
  const f = fixture()
  try {
    const row = f.session('Review', 'live', {
      offer: { message: 'Review', actions: [], createdAt: '2026-10-10T10:00:00Z' },
      agentState: { state: 'working' },
    })
    f.pool.apply({ type: 'update', rows: [row] })
    expect(f.view.activity?.tone).toBe('attention')
    expect(f.view.turnActive).toBe(true)
  } finally {
    f.dispose()
  }
})

it('leaves conversation chrome asleep on unrelated issue edits and sends visible fields to their observer', () => {
  const f = fixture(),
    seen = { shell: 0, composer: 0, title: 0, error: 0 }
  const stops = [
    autorun(() => {
      f.view.phase
      f.view.rowsToRender
      seen.shell++
    }),
    autorun(() => {
      f.view.composer.placeholder
      seen.composer++
    }),
    autorun(() => {
      f.view.session?.title
      seen.title++
    }),
    autorun(() => {
      f.view.turnError
      seen.error++
    }),
  ]
  try {
    seen.shell = seen.composer = seen.title = seen.error = 0
    f.pool.apply({ type: 'update', rows: [f.issue('Unrelated edit')] })
    expect(seen).toEqual({ shell: 0, composer: 0, title: 0, error: 0 })
    f.pool.apply({ type: 'update', rows: [f.session('New visible title')] })
    expect(seen).toEqual({ shell: 0, composer: 0, title: 1, error: 0 })
    runInAction(() => f.conversation.setTurnError('Visible error'))
    expect(seen.error).toBe(1)
    expect(seen.shell).toBe(0)
  } finally {
    for (const stop of stops) stop()
    f.dispose()
  }
})

it('reads sticky prompt preference from UiStore across view reopenings without a copied option', () => {
  const f = fixture()
  try {
    expect(f.view.stickyPrompts).toBe(true)
    f.conversation.runtime.ui.setDevicePref('podium.chat.stickyPrompts', 'false')
    expect(f.view.stickyPrompts).toBe(false)
    const reopened = new ChatViewModel(f.conversation, false)
    expect(reopened.stickyPrompts).toBe(false)
    f.conversation.runtime.ui.setDevicePref('podium.chat.stickyPrompts', null)
    expect(reopened.stickyPrompts).toBe(true)
    reopened.close()
  } finally {
    f.dispose()
  }
})
