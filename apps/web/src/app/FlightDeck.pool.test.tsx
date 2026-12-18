import { DraftStore, TranscriptLog } from '@podium/client-core/conversation'
import { clientRecoveryId } from '@podium/client-core/logging'
import { FeedSocket, SocketHub, type WebSocketLike } from '@podium/client-core/socket-transport'
import { withKeyedInputs } from '@podium/client-core/test-support/keyed-inputs'
import { isGone, LOADING } from '@podium/client-graph'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { headerView } from '@podium/client-graph/header-views'
import { omitGone } from '@podium/client-graph/lookup'
import { attachPreferenceSource } from '@podium/client-graph/preference-source'
import { addSink, type LogRecord, removeSink, type Sink } from '@podium/logger'
import type { SessionId } from '@podium/model/browser'

// @vitest-environment happy-dom

import { createKernelReplica, createSideCache, memoryStorage } from '@podium/client-core/replica'
import { type SessionView, sessionViews } from '@podium/client-core/session-values'
import type { NavigationProvider } from '@podium/client-core/ui'
import type { RoutedUiState } from '@podium/client-core/ui-state'
import { missionIndexStats, sessionOwnershipStats } from '@podium/client-core/values'
import { screenOptions } from '@podium/client-graph/host'
import { MissionScreen } from '@podium/client-graph/mission-screen'
import { missionView } from '@podium/client-graph/mission-view'
import { createPoolNavigationProvider } from '@podium/client-graph/navigation-provider'
import { MobxPool } from '@podium/client-graph/pool'
import { createPoolProjection, createRuntimeWorklistPool } from '@podium/client-graph/runtime-pool'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { spy } from 'mobx'
import { Profiler, type ProfilerOnRenderCallback, useMemo, useSyncExternalStore } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DockIssueProvider } from '@/features/issues/dock-issue'
import { ConfirmProvider } from '@/lib/hooks/use-confirm'
import { navigateReload } from '@/lib/navigate'
import { RELOAD_COMMIT_GRACE_MS, registerReloadPreparation } from '@/lib/reload-preparation'
import { followNewWorker, resetTakeoverForTests } from '@/lib/update-takeover'
import { FeedSink } from '../../../../packages/client-core/src/replica/feed/sink'
import { treeOf } from '../../../../packages/client-graph/src/collections'
import { attachMissionTestPreferences } from '../../../../packages/client-graph/src/mission-screen.test.fixture'
import {
  closedValue,
  ISSUE,
  issueValue,
  openDevice,
} from '../../../../packages/client-graph/src/test-support/device.test.fixture'
import { allIssueViewModels } from '../../../../tests/worklist/diagnostics/reference/issue-view-models'
import { dedupeSessions } from '../../../../tests/worklist/diagnostics/reference-state'
import { buildCorpus } from '../../../../tests/worklist/harness/src/fixture/corpus'
import {
  seedCacheFromCorpus,
  startScenarioEngine,
} from '../../../../tests/worklist/shared/src/scenarios'
import { FlightDeck } from './FlightDeck'
import { FoldedFlightDeckBar } from './FoldedFlightDeckBar'
import { missionLegacyCountsFor, resetMissionLegacyCounts } from './mission-pane-perf'
import { OperatorFocusProvider } from './operator-focus'
import { poolBackedScreens } from './pool-screens'

vi.mock('@/lib/navigate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigate')>()),
  navigateReload: vi.fn(),
}))

const state = vi.hoisted(() => ({
  pool: null as unknown,
  issues: [] as unknown[],
  sessions: [] as unknown[],
  repos: [],
  machines: [],
  selectedIssueId: null as string | null,
  navigation: undefined as NavigationProvider | undefined,
  paneA: null as string | null,
  paneB: null as string | null,
  split: false,
  coarseNow: 0,
  uiState: { get: (_key: string): string | null => null, set: vi.fn(), subscribe: () => () => {} },
  replica: {} as unknown,
  trpc: {} as unknown,
  issueVisitBaseline: null,
  setSelectedWorktree: vi.fn(),
  setSelectedIssueId: vi.fn(),
  openSessionTab: vi.fn(),
  openSessionAtTranscript: vi.fn(),
  focusIssueSession: vi.fn(),
  setPanelMode: vi.fn(),
  preferPanelMode: vi.fn(),
  setView: vi.fn(),
  markIssueRead: vi.fn(),
  markSessionRead: vi.fn(),
  setIssueTucked: vi.fn(),
  closeIssue: vi.fn(),
  updateIssue: vi.fn(),
  renameSession: vi.fn(),
}))
const owner = withKeyedInputs({ getSnapshot: () => state, subscribe: () => () => {} })
const handoffLogs = new Map<SessionId, TranscriptLog>()
vi.mock('./store', () => ({
  readFixture: (read: (store: typeof state) => unknown) => read(state),
  useSessionDraft: () => '',
}))
vi.mock('@podium/client-core/react', async (original) => {
  const { fixtureRuntimeHooks } = await import('@podium/client-core/test-support/command-hooks')
  return {
    ...(await original<typeof import('@podium/client-core/react')>()),
    ...fixtureRuntimeHooks(() => owner),
    ...(await import('@podium/client-core/test-support/react')).fixtureUiHooks(() => owner),
    // This fixture's transcript endpoint returns an empty page. Keep a real
    // retained log behind the conversation seam, as the handoff hook now reads
    // that log rather than fetching the endpoint itself (POD-5652).
    useConversation: (
      sessionId: SessionId | undefined,
      _factory: unknown,
      options?: { enabled?: boolean },
    ) => {
      if (sessionId === undefined || options?.enabled === false) return undefined
      let transcript = handoffLogs.get(sessionId)
      if (!transcript) {
        transcript = new TranscriptLog({
          sessionId,
          source: {
            read: async () => ({ items: [], hasMore: false }),
            follow: () => ({ refollow() {}, close() {} }),
          },
          retainHistory: () => true,
        })
        handoffLogs.set(sessionId, transcript)
        void transcript.start()
      }
      return { transcript }
    },
  }
})
vi.mock('./store-worklist-pool', () => {
  const usePool = () => state.pool as MobxPool | null
  return {
    useWorklistPool: usePool,
    useWorklistPoolProjection: (read: (pool: MobxPool) => unknown, empty: unknown) => {
      const currentPool = usePool()
      const projection = useMemo(
        () => (currentPool ? createPoolProjection(currentPool, read) : null),
        [read, currentPool],
      )
      return useSyncExternalStore(
        projection?.subscribe ?? (() => () => {}),
        projection?.getSnapshot ?? (() => empty),
      )
    },
  }
})
vi.mock('@/lib/use-harness-descriptors', () => ({
  useHarnessDescriptors: () => ({ served: undefined, status: 'unavailable' }),
}))
vi.mock('@/lib/use-feature', () => ({ useFeature: () => true }))

const corpus = buildCorpus(1, 1)
let issues: ReturnType<typeof allIssueViewModels>
let sessions: SessionView[]
let pool: MobxPool
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.setSystemTime(corpus.fixedNow)
  const replica = createKernelReplica({
    cache: seedCacheFromCorpus(corpus),
    side: createSideCache({ storage: memoryStorage(), enumerateKeys: () => [] }),
  })
  issues = allIssueViewModels(replica)
  sessions = dedupeSessions(
    sessionViews([...replica.rows('sessions')], {
      userId: 'operator',
      userStates: [...replica.rows('sessionUserStates')],
      machines: [...replica.rows('machines')],
      repos: [...replica.rows('repos')],
    }),
  )
  state.issues = issues
  state.sessions = sessions
  state.coarseNow = corpus.fixedNow
  state.paneA = null
  state.paneB = null
  state.split = false
  state.replica = replica
  state.trpc = {
    cost: { task: { query: async () => null }, tasks: { query: async () => [] } },
    issues: { events: { query: async () => [] } },
    sessions: { transcriptRead: { query: async () => ({ items: [], hasMore: false }) } },
  }
  pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: corpus.fixedNow }))
  attachPreferenceSource(pool, state.uiState as RoutedUiState)
  pool.apply({
    type: 'replace',
    rows: [
      ...replica.rows('repos').flatMap((value) =>
        value.repoPath
          ? [
              {
                kind: 'worktree' as const,
                id: value.repoPath,
                value: {
                  path: value.repoPath,
                  repoId: value.id,
                  repoPath: value.repoPath,
                  repoName: value.repoPath.split('/').at(-1) ?? '',
                  prefix: value.prefix,
                },
              },
            ]
          : [],
      ),
      ...sessions.map((value) => ({ kind: 'session' as const, id: value.sessionId, value })),
      ...issues.map((value) => ({ kind: 'issue' as const, id: value.id, value })),
    ],
  })
  state.pool = pool
  state.navigation = createPoolNavigationProvider(pool)
}, 60_000)
afterEach(() => {
  cleanup()
  for (const transcript of handoffLogs.values()) transcript.dispose()
  handoffLogs.clear()
  pool.dispose()
  state.pool = null
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

function mount(onRender?: ProfilerOnRenderCallback) {
  vi.setSystemTime(corpus.fixedNow)
  return render(
    onRender ? (
      <Profiler id="mission" onRender={onRender}>
        {deck()}
      </Profiler>
    ) : (
      deck()
    ),
  )
}
function deck() {
  return (
    <ConfirmProvider>
      <OperatorFocusProvider missionId={state.selectedIssueId}>
        <DockIssueProvider>
          <FlightDeck onCollapse={() => {}} />
        </DockIssueProvider>
      </OperatorFocusProvider>
    </ConfirmProvider>
  )
}
/** Text, labels, tag/order, CSS classes and authored layout styles. React/Base
 * UI's generated IDs and animation progress are not authored presentation. */
function renderedOutput(container: Element) {
  return [...container.querySelectorAll('*')].map((node) => ({
    tag: node.tagName,
    text: node.childElementCount === 0 ? node.textContent : null,
    label: node.getAttribute('aria-label'),
    title: node.getAttribute('title'),
    role: node.getAttribute('role'),
    class: node.getAttribute('class'),
    hidden: node.getAttribute('hidden'),
    issue: node.getAttribute('data-flight-issue'),
    session: node.getAttribute('data-flight-session'),
    style:
      (node as HTMLElement).style?.cssText.replace(
        /(?:opacity|transform|transition)[^;]*;?/g,
        '',
      ) ?? '',
  }))
}
async function settled() {
  await waitFor(() => expect(document.querySelector('[data-testid="flight-settling"]')).toBeNull())
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500)
  })
}

describe('rendered mission pane parity', () => {
  it.each([
    [1, 'i1766'],
    [4, 'i13916'],
    [4, 'i14941'],
  ] as const)(
    'paints a runtime mission at %sx (%s) on a full fixture device',
    async (scale, id) => {
      const ctx = await startScenarioEngine(scale, { seed: 4443 })
      const handle = createRuntimeWorklistPool(
        ctx.engine,
        screenOptions(poolBackedScreens, ctx.engine),
      )
      pool.dispose()
      // The scenario engine seeds every row; it has no CollectionLoader.
      // The two device tests below exercise real loading and refreshing.
      pool = fullDevice(handle.pool)
      state.pool = pool
      state.replica = ctx.engine.replica
      state.selectedIssueId = id
      state.paneA = 's0'
      const errors = vi.spyOn(console, 'error')
      try {
        const current = mount()
        await waitFor(
          () =>
            expect(
              current.container.querySelector('[data-testid="flight-deck-scroller"]'),
            ).not.toBeNull(),
          { timeout: 10_000 },
        )
        const root = missionView(pool).issue(state.selectedIssueId)
        console.info('FLIGHTDEBUG', JSON.stringify({
          selected: state.selectedIssueId,
          rootId: root && typeof root !== 'symbol' ? root.id : root,
          displayRef: root && typeof root !== 'symbol' ? root.displayRef : root,
          scroller: current.container.querySelector('[data-testid="flight-deck-scroller"]')?.className,
          header: current.container.querySelector('.deck-header')?.textContent?.slice(0, 100),
        }))
        expect(
          root && typeof root !== 'symbol'
            ? current.container.querySelector('.deck-header')?.textContent
            : '',
        ).toContain(root && typeof root !== 'symbol' ? root.displayRef : 'missing root')
        expect(
          errors.mock.calls.filter(([message]) => String(message).includes('same key')),
        ).toEqual([])
      } finally {
        cleanup()
        handle.dispose()
        ctx.dispose()
      }
    },
    60_000,
  )

  it('does not commit another roster render when the host catalog publishes equal values', async () => {
    const root = issues.find(
      (issue) =>
        !issue.archived &&
        !issue.deletedAt &&
        !issue.parentId &&
        issue.childCount >= 2 &&
        issue.childCount < 12,
    )
    if (!root) throw new Error('Missing mission fixture')
    const renamed = { ...root, title: 'Changed mission catalog check' }
    state.selectedIssueId = root.id
    const publishCatalog = (prefix: string) =>
      pool.apply({
        type: 'update',
        rows: [
          {
            kind: 'worktree',
            id: '/catalog-only',
            value: {
              path: '/catalog-only',
              repoPath: '/catalog-only',
              repoName: 'Catalog only',
              prefix,
            },
          },
        ],
      })
    publishCatalog('before')
    vi.spyOn(headerView(pool), 'machines').mockImplementation(() => {
      omitGone(pool.row('worktree', '/catalog-only'))
      return []
    })
    const committed = vi.fn()
    const current = mount(committed)
    await settled()
    const before = committed.mock.calls.length
    await act(async () => {
      publishCatalog('after')
    })
    expect(committed).toHaveBeenCalledTimes(before)
    await act(async () => {
      pool.apply({ type: 'update', rows: [{ kind: 'issue', id: root.id, value: renamed }] })
    })
    await waitFor(() =>
      expect(current.container.querySelector('.deck-header')?.textContent).toContain(renamed.title),
    )
  }, 120_000)

  it('derives a mission once and retains its rows when only the selected session changes', async () => {
    const root = issues.find(
      (issue) =>
        !issue.archived &&
        !issue.deletedAt &&
        !issue.parentId &&
        issue.childCount >= 2 &&
        issue.childCount < 12 &&
        sessions.some(
          (session) =>
            session.issueId === issue.id && !session.archived && session.agentKind !== 'shell',
        ),
    )
    if (!root) throw new Error('Missing mission fixture')
    state.selectedIssueId = root.id
    const closed = vi.spyOn(MissionScreen.prototype, 'close')
    const current = mount()
    await settled()
    const before = renderedOutput(current.container)
    const selected = sessions.find((session) => session.issueId === root.id)
    if (!selected) throw new Error('Missing mission session fixture')
    state.paneA = selected.sessionId
    current.rerender(deck())
    await settled()
    expect(closed).not.toHaveBeenCalled()
    expect(current.container.querySelectorAll('[data-flight-issue]').length).toBeGreaterThan(1)
    expect(renderedOutput(current.container).map(({ class: _class, ...node }) => node)).toEqual(
      before.map(({ class: _class, ...node }) => node),
    )
  }, 120_000)

  it('selecting another row of the same mission reuses the mission derived for its root', async () => {
    const child = issues.find(
      (issue) =>
        !issue.archived &&
        !issue.deletedAt &&
        issue.parentId &&
        issues.some(
          (parent) =>
            parent.id === issue.parentId &&
            !parent.archived &&
            !parent.deletedAt &&
            !parent.parentId,
        ),
    )
    if (!child?.parentId) throw new Error('Missing mission child fixture')
    state.selectedIssueId = child.parentId
    const closed = vi.spyOn(MissionScreen.prototype, 'close')
    const current = mount()
    await settled()
    const rows = () =>
      [...current.container.querySelectorAll('[data-flight-issue]')].map((node) =>
        node.getAttribute('data-flight-issue'),
      )
    const before = rows()
    // A large mission now mounts a viewport, so select a row in that viewport
    // while holding the existing per-root derivation contract.
    const mountedChild = before[0]
    expect(mountedChild).toBeTruthy()
    state.selectedIssueId = mountedChild!
    current.rerender(deck())
    await settled()
    // Review finding 2: one opening per mission root, not per selection.
    expect(closed).not.toHaveBeenCalled()
    expect(rows()).toEqual(before)
  }, 120_000)

  it('renders the selected mission and its tasks without legacy derivations', async () => {
    const root = issues.find(
      (issue) =>
        !issue.archived &&
        !issue.deletedAt &&
        !issue.parentId &&
        issue.childCount >= 2 &&
        issue.childCount < 12,
    )!
    state.selectedIssueId = root.id
    resetMissionLegacyCounts(owner)
    const baseline = missionIndexStats(),
      ownership = sessionOwnershipStats()
    const current = mount()
    await settled()
    expect(current.container.textContent).toContain(root.title)
    const renderedIds = [...current.container.querySelectorAll('[data-flight-issue]')].map((node) =>
      node.getAttribute('data-flight-issue'),
    )
    expect(renderedIds.length).toBeGreaterThan(0)
    for (const id of renderedIds) {
      const issue = issues.find((row) => row.id === id)
      expect(issue, `rendered task ${id}`).toBeDefined()
      expect(current.container.textContent).toContain(issue!.title)
    }
    expect(missionIndexStats()).toEqual(baseline)
    expect(sessionOwnershipStats()).toEqual(ownership)
    expect(missionLegacyCountsFor(owner)).toEqual({})
  }, 120_000)

  it('keeps archived-session reveal names/order and opens the same session', async () => {
    const root = issues.find(
      (issue) =>
        !issue.archived &&
        !issue.deletedAt &&
        !issue.parentId &&
        sessions.some(
          (session) =>
            session.issueId === issue.id && session.archived && session.agentKind !== 'shell',
        ),
    )!
    state.selectedIssueId = root.id
    const archivedId = sessions.find(
      (session) => session.issueId === root.id && session.archived && session.agentKind !== 'shell',
    )!.sessionId
    const selector = `[data-flight-session="${archivedId}"] button.deck-agent`
    const current = mount()
    await settled()
    fireEvent.click(screen.getByRole('button', { name: /archived session/i }))
    await settled()
    expect(current.container.querySelector(selector)).not.toBeNull()
    fireEvent.keyDown(current.container.querySelector(selector)!, { key: 'Enter' })
    await settled()
    expect(state.openSessionTab.mock.calls.at(-1)).toEqual([archivedId, { permanent: true }])
  }, 120_000)

  for (const menu of ['issue', 'session'] as const)
    it(`renames the addressed ${menu} through its command module`, async () => {
      state.selectedIssueId = issues.find(
        (issue) =>
          !issue.archived &&
          !issue.deletedAt &&
          !issue.parentId &&
          issue.childCount > 1 &&
          issue.childCount < 12 &&
          sessions.some(
            (session) =>
              session.issueId === issue.id && !session.archived && session.agentKind !== 'shell',
          ),
      )!.id
      const target = menu === 'issue' ? '[data-flight-task-row]' : 'button.deck-agent'
      resetMissionLegacyCounts(owner)
      const baseline = missionIndexStats(),
        ownership = sessionOwnershipStats()
      const current = mount()
      await settled()
      const trigger = current.container.querySelector(target)!
      const address =
        menu === 'issue'
          ? trigger.getAttribute('data-flight-task-row')
          : trigger.closest('[data-flight-session]')?.getAttribute('data-flight-session')
      expect(address).toBeTruthy()
      // The stored row carries a revision; the rename names it (POD-7556).
      if (menu === 'issue') {
        const row = issues.find((issue) => issue.id === address)!
        act(() => {
          pool.apply({
            type: 'update',
            rows: [{ kind: 'issue', id: row.id, value: { ...row, revision: 41 } }],
          })
        })
        await settled()
      }
      fireEvent.contextMenu(trigger, { clientX: 10, clientY: 20 })
      await settled()
      fireEvent.click(await screen.findByRole('menuitem', { name: /^Rename/ }))
      const editorOwner =
        menu === 'issue'
          ? `[data-flight-task-row="${address}"]`
          : `[data-flight-session="${address}"]`
      await waitFor(() =>
        expect(current.container.querySelector(`${editorOwner} input`)).not.toBeNull(),
      )
      const editor = current.container.querySelector(`${editorOwner} input`)!
      fireEvent.change(editor, { target: { value: 'Renamed through the menu' } })
      fireEvent.keyDown(editor, { key: 'Enter' })
      if (menu === 'issue')
        expect(state.updateIssue).toHaveBeenCalledWith(
          address,
          { title: 'Renamed through the menu' },
          { expectedRevision: 41 },
        )
      else expect(state.renameSession).toHaveBeenCalledWith(address, 'Renamed through the menu')
      expect(missionIndexStats()).toEqual(baseline)
      expect(sessionOwnershipStats()).toEqual(ownership)
      expect(missionLegacyCountsFor(owner)).toEqual({})
    }, 120_000)

  it('opens the folded mission from its control and progress count', async () => {
    state.selectedIssueId = 'i1884'
    const baseline = missionIndexStats(),
      ownership = sessionOwnershipStats()
    const expand = vi.fn()
    const current = render(<FoldedFlightDeckBar onExpand={expand} />)
    await waitFor(() =>
      expect(current.container.querySelector('[data-testid="flight-deck-gauge"]')).not.toBeNull(),
    )
    const gauge = screen.getByTestId('flight-deck-gauge')
    expect(gauge.textContent).toMatch(/^\d+\/\d+$/)
    expect(gauge.getAttribute('aria-label')).toContain('Open flight deck')
    fireEvent.click(screen.getByRole('button', { name: 'Open flight deck' }))
    fireEvent.click(gauge)
    expect(expand).toHaveBeenCalledTimes(2)
    expect(missionIndexStats()).toEqual(baseline)
    expect(sessionOwnershipStats()).toEqual(ownership)
  }, 120_000)
})

describe('mission sections read their own fields', () => {
  /** Observer reactions by component, while `change` runs. */
  async function reactionsDuring(change: () => void) {
    const counts = new Map<string, number>()
    const stop = spy((event) => {
      if (event.type === 'reaction' && event.name.startsWith('observer'))
        counts.set(event.name, (counts.get(event.name) ?? 0) + 1)
    })
    try {
      await act(async () => change())
      await settled()
    } finally {
      stop()
    }
    return counts
  }
  const LABEL_PARTS = new Set([
    'observerFlightDeckV6TaskTitle',
    'observerTaskFold',
    'observerTaskBody',
    'observerTaskActions',
  ])

  it("a title-only change redraws only that task's label, and the root's only the header title", async () => {
    const root = issues.find(
      (issue) =>
        !issue.archived &&
        !issue.deletedAt &&
        !issue.parentId &&
        issue.childCount >= 2 &&
        issue.childCount < 12,
    )
    if (!root) throw new Error('Missing mission fixture')
    state.selectedIssueId = root.id
    const current = mount()
    await settled()
    const drawn = [...current.container.querySelectorAll('[data-flight-issue]')]
      .map((node) => node.getAttribute('data-flight-issue'))
      .filter((id): id is string => Boolean(id) && id !== root.id)
    const childId = drawn[0]
    if (!childId) throw new Error('Missing drawn task fixture')
    const child = issues.find((issue) => issue.id === childId)!
    const strips = current.container.querySelectorAll('[data-flight-issue]').length
    const renamed = await reactionsDuring(() =>
      pool.apply({
        type: 'update',
        rows: [{ kind: 'issue', id: child.id, value: { ...child, title: 'Renamed task only' } }],
      }),
    )
    expect(
      current.container.querySelector(`[data-flight-issue="${child.id}"]`)?.textContent,
    ).toContain('Renamed task only')
    expect(current.container.querySelectorAll('[data-flight-issue]').length).toBe(strips)
    expect(renamed.get('observerFlightDeckV6TaskTitle')).toBe(1)
    expect([...renamed.keys()].filter((name) => !LABEL_PARTS.has(name))).toEqual([])
    const header = await reactionsDuring(() =>
      pool.apply({
        type: 'update',
        rows: [{ kind: 'issue', id: root.id, value: { ...root, title: 'Renamed mission only' } }],
      }),
    )
    expect(current.container.querySelector('.deck-header')?.textContent).toContain(
      'Renamed mission only',
    )
    expect([...header.keys()]).toEqual(['observerDeckTitle'])
  }, 120_000)

  it('keeps expanded human details live while title updates redraw only the header title', async () => {
    const root = issues.find(
      (issue) =>
        !issue.archived &&
        !issue.deletedAt &&
        !issue.parentId &&
        issue.childCount >= 2 &&
        issue.childCount < 12,
    )
    if (!root) throw new Error('Missing mission fixture')
    const authored = {
      ...root,
      description: 'Original human description.',
      acceptance: 'Original acceptance.',
    }
    state.selectedIssueId = root.id
    pool.apply({ type: 'update', rows: [{ kind: 'issue', id: root.id, value: authored }] })
    mount()
    await settled()
    fireEvent.click(screen.getByRole('button', { name: 'Read more' }))
    const description = screen.getByTestId('full-mission-description')
    expect(description.textContent).toContain('Original human description.')
    expect(screen.getByRole('region', { name: 'Acceptance' }).textContent).toContain(
      'Original acceptance.',
    )

    const renamed = { ...authored, title: 'Only the mission title changed' }
    const titleReactions = await reactionsDuring(() =>
      pool.apply({ type: 'update', rows: [{ kind: 'issue', id: root.id, value: renamed }] }),
    )
    expect([...titleReactions.keys()]).toEqual(['observerDeckTitle'])
    expect(screen.getByRole('button', { name: 'Collapse' }).getAttribute('aria-expanded')).toBe(
      'true',
    )

    const revised = { ...renamed, description: 'Revised human description.' }
    const descriptionReactions = await reactionsDuring(() =>
      pool.apply({ type: 'update', rows: [{ kind: 'issue', id: root.id, value: revised }] }),
    )
    expect(description.textContent).toContain('Revised human description.')
    expect([...descriptionReactions.keys()]).toEqual(['observerFullDeckBrief'])

    const acceptanceReactions = await reactionsDuring(() =>
      pool.apply({
        type: 'update',
        rows: [
          { kind: 'issue', id: root.id, value: { ...revised, acceptance: 'Revised acceptance.' } },
        ],
      }),
    )
    expect(screen.getByRole('region', { name: 'Acceptance' }).textContent).toContain(
      'Revised acceptance.',
    )
    expect([...acceptanceReactions.keys()]).toEqual(['observerFullDeckBrief'])
  }, 120_000)
})

/**
 * POD-7538 (found in POD-7531): a reconnect whose resume is refused makes the
 * device load again. Until that load and the deck's own reload are in, the
 * loaded deck stays on screen, refreshing: the same scroller at the same
 * scroll position, its task rows, and what the operator opened. Never the
 * loading skeleton.
 */
it('keeps a loaded deck on screen, refreshing, while a refused resume loads again', async () => {
  const diagnostics: LogRecord[] = []
  const capture: Sink = {
    name: 'screen-recovery-test',
    minLevel: 'trace',
    write: (record) => {
      if (record.ns === 'client-core:screen-recovery') diagnostics.push(record)
    },
  }
  const root = 'root'
  const task = 'closed-child'
  const finished = closedValue(task, { parentId: root, title: 'Finished fixture task' })
  const device = await openDevice({
    world(server) {
      server.put(
        ISSUE,
        root,
        issueValue(root, {
          title: 'Fixture mission',
          description: 'What the mission is for.',
          acceptance: 'What done means.',
        }),
      )
      server.put(
        ISSUE,
        'open-child',
        issueValue('open-child', { parentId: root, title: 'Open fixture task' }),
      )
      server.put(
        ISSUE,
        'leaving-child',
        issueValue('leaving-child', { parentId: root, title: 'Leaving fixture task' }),
      )
      server.put(ISSUE, task, finished)
    },
  })
  pool.dispose()
  pool = device.pool
  state.pool = pool
  state.navigation = createPoolNavigationProvider(pool)
  state.selectedIssueId = root
  attachMissionTestPreferences(pool)

  // The feed socket is the link under test (POD-7768); the hub's own never opens.
  let socket: WebSocketLike
  const makeSocket = (url: string): WebSocketLike => {
    const made: WebSocketLike = {
      onopen: null,
      onclose: null,
      onmessage: null,
      send: () => {},
      close: () => made.onclose?.({ code: 1006, wasClean: false }),
    }
    if (new URL(url).pathname === '/feed') socket = made
    return made
  }
  const hub = new SocketHub({
    url: 'ws://fixture.invalid/client',
    makeSocket,
    companion: () =>
      new FeedSocket({
        url: 'ws://fixture.invalid/feed',
        makeSocket,
        sink: new FeedSink({ replica: device.replica }),
      }),
  })
  const open = () => {
    hub.connectNow()
    socket.onopen?.({})
  }
  open()
  addSink(capture)
  const current = mount()
  const pump = () =>
    act(async () => {
      await device.settle()
      await vi.advanceTimersByTimeAsync(50)
    })
  const scroller = () => current.queryByTestId('flight-deck-scroller')
  const rowsText = () => current.queryByTestId('flight-deck-rows')?.textContent ?? null
  const refresh = () =>
    scroller()?.querySelector('[data-screen-refresh]')?.getAttribute('data-screen-refresh')
  const taskTitle = () => {
    const row = pool.row('issue', task)
    return row === LOADING || isGone(row) ? row : (row as { title?: string }).title
  }
  let release: (() => void) | undefined
  try {
    await pump()
    await waitFor(() => expect(scroller()).not.toBeNull())
    await pump()
    // The operator opens the brief and scrolls the deck.
    fireEvent.click(current.getByRole('button', { name: 'Read more' }))
    const loaded = scroller() as HTMLElement
    loaded.scrollTop = 120
    const rows = rowsText()
    expect(rows).toContain('Open fixture task')
    expect(rows).toContain('Leaving fixture task')
    expect(refresh()).toBe('here')
    expect(taskTitle()).toBe('Finished fixture task')

    // The link drops; while it is down the server moves past what it retains.
    const server = device.server
    await act(async () => {
      socket.close()
      server.put(ISSUE, task, { ...finished, title: 'Finished fixture task, renamed' })
      server.put(
        ISSUE,
        'open-child',
        issueValue('open-child', { parentId: root, title: 'Open fixture task, renamed' }),
      )
      server.drop(ISSUE, 'leaving-child')
      server.minAvailableSeq = server.head
      server.gate = new Promise<void>((resolve) => {
        release = resolve
      })
      open()
    })
    await pump()
    // The resume is refused and the replacement held back: the device loads again.
    expect(device.replica.posture).toBe('bootstrapping')
    expect(server.bootstraps).toBe(2)
    expect(current.queryByTestId('flight-settling')).toBeNull()
    expect(scroller()).toBe(loaded)
    expect(loaded.scrollTop).toBe(120)
    expect(rowsText()).toBe(rows)
    expect(current.getByRole('button', { name: 'Collapse' }).getAttribute('aria-expanded')).toBe(
      'true',
    )
    expect(device.replica.isComplete(treeOf(root, 'main'))).toBeDefined()
    expect(device.replica.instanceStale(treeOf(root, 'main'))).toBe(true)
    expect(taskTitle()).toBe('Finished fixture task')
    expect(refresh()).toBe('refreshing')
    expect(
      diagnostics.some((record) => record.wasLoaded === true && record.refreshing === true),
    ).toBe(true)
    expect(
      diagnostics.every(
        (record) =>
          record.clientRecoveryId === clientRecoveryId && record.loadedToLoading === false,
      ),
    ).toBe(true)

    // The replacement arrives: the same deck, current again, never a skeleton between.
    release?.()
    server.gate = undefined
    await pump()
    await pump()
    expect(device.replica.posture).toBe('live')
    expect(device.replica.instanceStale(treeOf(root, 'main'))).toBe(false)
    expect(taskTitle()).toBe('Finished fixture task, renamed')
    expect(scroller()).toBe(loaded)
    expect(loaded.scrollTop).toBe(120)
    expect(current.getByRole('button', { name: 'Collapse' }).getAttribute('aria-expanded')).toBe(
      'true',
    )
    // The rows on screen are the replacement's: renamed, and the deleted task gone.
    expect(rowsText()).toContain('Open fixture task, renamed')
    expect(rowsText()).not.toContain('Leaving fixture task')
    await waitFor(() => expect(refresh()).toBe('here'))
  } finally {
    release?.()
    hub.dispose()
    current.unmount()
    device.dispose()
    removeSink(capture)
  }
}, 15_000)

/**
 * THE UPDATE HANDOVER (POD-7539, fix 2 of POD-7531). During the dev.54 update
 * the new worker took control of a desktop window with a loaded deck and the
 * page reloaded on the spot, cold-starting into the skeleton. The old server
 * goes away, its successor is slow to listen, and the new worker takes control
 * meanwhile: the deck stays on screen, and the reload waits for the page to be
 * hidden, after the composer's unsent text is saved.
 */
it('keeps a loaded deck through an update handover with a slow successor, and its unsent text', async () => {
  const root = 'root'
  const device = await openDevice({
    world(server) {
      server.put(ISSUE, root, issueValue(root, { title: 'Fixture mission' }))
      server.put(
        ISSUE,
        'open-child',
        issueValue('open-child', { parentId: root, title: 'Open fixture task' }),
      )
    },
  })
  pool.dispose()
  pool = device.pool
  state.pool = pool
  state.navigation = createPoolNavigationProvider(pool)
  state.selectedIssueId = root
  attachMissionTestPreferences(pool)

  // The feed socket is the link under test (POD-7768); the hub's own never opens.
  let socket: WebSocketLike
  let sockets = 0
  const makeSocket = (url: string): WebSocketLike => {
    const made: WebSocketLike = {
      onopen: null,
      onclose: null,
      onmessage: null,
      send: () => {},
      close: () => made.onclose?.({ code: 1006, wasClean: false }),
    }
    if (new URL(url).pathname === '/feed') {
      sockets += 1
      socket = made
    }
    return made
  }
  const hub = new SocketHub({
    url: 'ws://fixture.invalid/client',
    makeSocket,
    companion: () =>
      new FeedSocket({
        url: 'ws://fixture.invalid/feed',
        makeSocket,
        sink: new FeedSink({ replica: device.replica }),
      }),
  })
  const open = () => {
    hub.connectNow()
    socket.onopen?.({})
  }
  // The composer's drafts, persisted the way the runtime's reload preparation does.
  const stored = new Map<string, string>()
  const drafts = new DraftStore({
    storage: {
      get: (key) => stored.get(key) ?? null,
      set: (key, value) => {
        if (value === null) stored.delete(key)
        else stored.set(key, value)
      },
    },
    hub,
  })
  const detachPreparation = registerReloadPreparation(async () => drafts.persist(true))
  let visibility: DocumentVisibilityState = 'visible'
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  })
  vi.mocked(navigateReload).mockClear()
  open()
  const current = mount()
  const pump = () =>
    act(async () => {
      await device.settle()
      await vi.advanceTimersByTimeAsync(50)
    })
  const scroller = () => current.queryByTestId('flight-deck-scroller')
  const rowsText = () => current.queryByTestId('flight-deck-rows')?.textContent ?? null
  try {
    await pump()
    await waitFor(() => expect(scroller()).not.toBeNull())
    await pump()
    const loaded = scroller() as HTMLElement
    loaded.scrollTop = 80
    const rows = rowsText()
    expect(rows).toContain('Open fixture task')

    // The old server stops; the successor takes its time to listen.
    await act(async () => {
      socket.close()
    })
    const attempts = sockets
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(sockets).toBeGreaterThan(attempts)

    // The new worker takes control while the deck is in use.
    let outcome: ReturnType<typeof followNewWorker> | undefined
    act(() => {
      outcome = followNewWorker('workbox-controlling')
    })
    expect(outcome).toBe('deferred')
    drafts.set('session-1' as SessionId, 'a reply not sent yet')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(navigateReload).not.toHaveBeenCalled()
    expect(current.queryByTestId('flight-settling')).toBeNull()
    expect(scroller()).toBe(loaded)
    expect(loaded.scrollTop).toBe(80)
    expect(rowsText()).toBe(rows)

    // The successor answers: the same deck resumes in place.
    act(() => open())
    await pump()
    await pump()
    expect(device.replica.posture).toBe('live')
    expect(scroller()).toBe(loaded)
    expect(rowsText()).toBe(rows)
    expect(navigateReload).not.toHaveBeenCalled()

    // The last keystroke, inside the persist debounce, then the window is hidden.
    drafts.set('session-1' as SessionId, 'a reply not sent yet, finished')
    stored.clear()
    await act(async () => {
      visibility = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.waitFor(() => expect(navigateReload).toHaveBeenCalledOnce())
    })
    expect(vi.mocked(navigateReload).mock.calls[0]?.[0]).toBe('workbox-controlling')
    expect([...stored.values()].join('')).toContain('a reply not sent yet, finished')
  } finally {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RELOAD_COMMIT_GRACE_MS)
    })
    resetTakeoverForTests()
    detachPreparation()
    drafts.dispose()
    Reflect.deleteProperty(document, 'visibilityState')
    hub.dispose()
    current.unmount()
    device.dispose()
  }
}, 15_000)
