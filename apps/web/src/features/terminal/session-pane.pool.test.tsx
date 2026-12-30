import '@podium/client-graph/synced-models'
import {
  ConversationCache,
  type ConversationCacheOptions,
  DraftStore,
} from '@podium/client-core/conversation'
import { MachineQueryError } from '@podium/client-core/machine-queries'
import { withKeyedInputs } from '@podium/client-core/test-support/keyed-inputs'
import { headerEntities } from '@podium/client-graph/header-entities'
import { liveFixture, reportAgents, seedFixtureMachines } from '@podium/client-graph/live-fixture'
import { omitGone } from '@podium/client-graph/lookup'
import { observer } from '@podium/client-graph/react'
import { createPoolTransactions } from '@podium/client-graph/write/transactions'
import { modelCatalogFixture } from '@/test-support/model-catalog-mock'
import type { ReferenceState } from '../../../../../tests/worklist/diagnostics/reference-state'
import { setFixtureSpawnPrompt } from '../../../../../tests/worklist/diagnostics/session-pane-fixture'

type Store = ReferenceState<import('@/app/trpc').Trpc>

import {
  bindStoreStatsOwner,
  readRuntimeStoreStats,
  recordStoreSelector,
  storeStats,
} from '@podium/client-core/perf'
import type { SessionView } from '@podium/client-core/session-values'
import type { IssueReferenceSource } from '@podium/client-core/values'
import { MobxPool } from '@podium/client-graph'
import { createPoolProjection } from '@podium/client-graph/runtime-pool'
import { SESSION_PANE_ENTITIES } from '@podium/client-graph/session-pane-schema'
import { SessionPaneSource } from '@podium/client-graph/session-pane-source'
import { sessionPaneView } from '@podium/client-graph/session-pane-view'
import { asIssueId, asRepoId } from '@podium/model/browser'
import type { RefLinkConfig } from '@podium/terminal-client'
import type { MountedSession } from '@podium/terminal-client/session-mount'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
// @vitest-environment happy-dom
import { useMemo, useSyncExternalStore } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  SESSION_PANE_NOW,
  sessionPaneFixture,
} from '../../../../../tests/worklist/diagnostics/session-pane-fixture'
import { expectPoolOutput } from '../../../../../tests/worklist/harness/src/oracle/pool-output'

const f = vi.hoisted(() => ({
  state: {} as Store,
  pool: null as MobxPool | null,
  owner: {},
  issues: [] as IssueReferenceSource[],
  mounted: { current: null as MountedSession | null },
  end: vi.fn(async () => ({ ok: true })),
  resurrect: vi.fn(async () => {}),
  kill: vi.fn(async () => {}),
  hibernate: vi.fn(async () => {}),
  configure: vi.fn(async () => ({ ok: true })),
  resolveShell: vi.fn(async () => ({ sessionId: 'pane-19' })),
  transcriptRead: vi.fn(async (_input: unknown) => ({ items: [], hasMore: false })),
  transcript: vi.fn((_session: unknown, _fromRev?: unknown, _listener?: unknown) => ({
    refollow() {},
    close() {},
  })),
  confirm: vi.fn(async () => true),
}))
const paneDrafts = new DraftStore({
  storage: { get: () => null, set: () => {} },
  hub: {
    on: () => () => {},
    sendDraftEdit: () => {},
    connectionHealth: () => ({ status: 'ok' }),
  } as never,
})
let paneConversations: ConversationCache | undefined
let paneUiSnapshot: Store
const paneStoreHandle = withKeyedInputs({
  ownConversations: (options: ConversationCacheOptions) =>
    (paneConversations ??= new ConversationCache(options)),
  drafts: paneDrafts,
  getSnapshot: () => paneUiSnapshot,
  subscribe: (_listener: () => void) => () => {},
})
vi.mock('@/app/store', () => ({
  readFixture: (select: (s: Store) => unknown) => {
    recordStoreSelector(f.owner)
    return select(
      new Proxy(f.state, {
        get(target, key) {
          if (key === 'pendingSpawnPrompts' || key === 'drafts')
            throw new Error(`Legacy pane local read: ${String(key)}`)
          return Reflect.get(target, key)
        },
      }),
    )
  },
  useSessionDraft: () => '',
  useSessionExitKind: () => undefined,
}))
vi.mock('@/app/store-worklist-pool', () => ({
  useWorklistPool: () => f.pool,
  useWorklistPoolProjection: <T,>(read: (pool: MobxPool) => T, empty: T) => {
    const view = useMemo(() => (f.pool ? createPoolProjection(f.pool, read) : null), [read])
    return useSyncExternalStore(
      view?.subscribe ?? (() => () => {}),
      view?.getSnapshot ?? (() => empty),
    )
  },
}))
vi.mock('../../../../../packages/client-core/src/react/provider', async (original) => {
  const { fixtureRuntimeHooks } = await import('@podium/client-core/test-support/command-hooks')
  return {
    ...(await original<typeof import('../../../../../packages/client-core/src/react/provider')>()),
    ...fixtureRuntimeHooks(() => paneStoreHandle),
    ...(await import('@podium/client-core/test-support/react')).fixtureUiHooks(
      () => paneStoreHandle,
    ),
  }
})
vi.mock('@podium/client-core/react', async (original) => {
  const { fixtureRuntimeHooks } = await import('@podium/client-core/test-support/command-hooks')
  return {
    ...(await original<typeof import('@podium/client-core/react')>()),
    ...fixtureRuntimeHooks(() => paneStoreHandle),
    ...(await import('@podium/client-core/test-support/react')).fixtureUiHooks(
      () => paneStoreHandle,
    ),
    usePresenceRoom: () => ({ status: 'unknown' as const }),
    useCurrentPrincipal: () => null,
    useModelCatalog: () => ({}),
    useHarnessDescriptors: () => ({ served: undefined, status: 'unavailable' as const }),
  }
})
vi.mock('@/lib/hooks/use-confirm', () => ({ useConfirm: () => f.confirm }))
vi.mock('@podium/terminal-client-react', () => ({
  useTerminalSession: () => ({
    containerRef: { current: null },
    viewportRef: { current: null },
    mountedRef: f.mounted,
    ready: true,
    outputSeen: true,
    atBottom: true,
    role: 'controller',
    echoLatency: null,
  }),
  useVoiceInput: () => ({ supported: false, listening: false, toggle: vi.fn() }),
  preloadTerminalRuntime: vi.fn(),
  ArrowSwipeKey: () => null,
}))
// Conversation rendering and transcript transport stay on their original path.
// This proof measures chrome/recovery independently from those unchanged rows.
vi.mock('@/features/chat/use-conversation', () => ({ useConversation: () => null }))
vi.mock('@/features/chat/ChatView', () => ({
  ChatView: ({
    initialPendingText,
    onInitialPendingSettled,
  }: {
    initialPendingText?: string
    onInitialPendingSettled?: () => void
  }) => (
    <div>
      Existing transcript
      {initialPendingText === undefined ? null : (
        <button type="button" data-testid="spawn-prompt" onClick={onInitialPendingSettled}>
          {initialPendingText}
        </button>
      )}
    </div>
  ),
}))
vi.mock('./SessionWatchers', () => ({ SessionWatchers: () => null }))
vi.mock('@/components/GitStamp', () => ({ GitStamp: () => null }))
const pickerFixture = vi.hoisted(() => ({ real: false }))
vi.mock('@/lib/ModelEffortPicker', async (original) => {
  const actual = await original<typeof import('@/lib/ModelEffortPicker')>()
  return {
    ModelPicker: (props: Parameters<typeof actual.ModelPicker>[0]) =>
      pickerFixture.real ? (
        <actual.ModelPicker {...props} />
      ) : (
        <button type="button" data-model={props.value}>
          {props.value}
        </button>
      ),
    EffortPicker: (props: Parameters<typeof actual.EffortPicker>[0]) =>
      pickerFixture.real ? (
        <actual.EffortPicker {...props} />
      ) : (
        <button type="button" data-effort={props.value}>
          {props.value}
        </button>
      ),
  }
})
vi.mock('@/lib/SnoozeControl', () => ({
  SnoozeControl: () => <button type="button">Snooze</button>,
}))
vi.mock('./use-terminal-appearance', () => ({
  useTerminalAppearance: () => ({ settings: {}, appearance: { theme: { background: '#000' } } }),
}))
vi.mock('@/lib/clock-hooks', () => ({
  useClock: () => SESSION_PANE_NOW,
  useDeadlineNow: () => SESSION_PANE_NOW,
  useAgeNow: () => SESSION_PANE_NOW,
}))

const useFixtureIssues = () => f.issues

import { isMachineOfflineForLiveTerminal } from '@podium/model/browser'
import { usePoolMachine } from '@/app/header-data'
import { useChatSession } from '../chat/use-chat-context'
import { AgentPanel } from './AgentPanel'
import { DockShellPanel } from './DockShellPanel'
import {
  useDockPaneInputs,
  usePaneMachines,
  usePanePanelModes,
  usePaneSelectedIssueId,
  usePaneSession,
  usePaneSpawnConfirmed,
  usePaneStampIssue,
} from './use-session-pane-inputs'

let paneTransactions: ReturnType<typeof createPoolTransactions>
let sessions: SessionView[]
beforeEach(() => {
  f.issues = []
  f.mounted.current = null
  sessions = sessionPaneFixture()
  const state = {
    sessions,
    machines: [
      { id: 'machine-a', name: 'Host', online: true },
      { id: 'machine-b', name: 'Offline host', online: false },
    ],
    panelMode: Object.fromEntries(sessions.map((row) => [row.sessionId, 'chat'])),
    dockShells: { '/synthetic/w19': 'pane-19' },
    reposLoaded: true,
    pendingSpawnIds: new Set(),
    pendingSpawnPrompts: new Map(),
    drafts: {},
    coarseNow: SESSION_PANE_NOW,
    replica: f.owner,
    selectedIssueId: null,
    uiState: { get: () => null, set: vi.fn(), subscribe: () => () => {} },
    hub: { followTranscript: f.transcript },
    trpc: {
      settings: { get: { query: async () => ({ roles: { coding: { startScreen: 'chat' } } }) } },
      sessions: { configure: { mutate: f.configure }, transcriptRead: { query: f.transcriptRead } },
      shells: { forWorktree: { mutate: f.resolveShell } },
    },
    setSessionDraft: vi.fn(),
    dismissOffer: vi.fn(),
    sendChat: vi.fn(),
    openFile: vi.fn(),
    navigateToSession: vi.fn(),
    endSession: f.end,
    resurrectSession: f.resurrect,
    killSession: f.kill,
    hibernateSession: f.hibernate,
    chatSendsFor: () => [],
    getUserFocus: () => ({}),
    discardChat: vi.fn(),
    setPanelMode: vi.fn(),
    setDockShell: vi.fn(),
    setDockVisibleSession: vi.fn(),
  } as unknown as Store
  f.state = state
  // UiStore consumes the producer snapshot. Individual tests may wrap the
  // legacy consumer in a proxy without changing the current UI owner.
  paneUiSnapshot = state
  f.pool = new MobxPool({ selectedIssueId: null, coarseNow: SESSION_PANE_NOW }, undefined, {
    load: (entity, id) =>
      (entity === 'session'
        ? sessions.find((row) => row.sessionId === id)
        : f.issues.find((row) => row.id === id)) as never,
    issueIdByRef: (ref) => f.issues.find((row) => row.displayRef === ref)?.id,
    schedule: () => () => {},
  })
  paneTransactions = createPoolTransactions({
    userId: 'operator',
    outbox: {
      pending: () => [],
      awaiting: () => [],
      deadLetters: () => [],
      subscribe: () => () => {},
    },
    outcomes: () => () => {},
    addressed: () => () => {},
    enqueue: async () => {},
  })
  f.pool.attachTransactions(paneTransactions)
  reportAgents(f.pool)
  f.pool.apply({
    type: 'replace',
    rows: sessions.map((row) => ({ kind: 'session', id: row.sessionId, value: row as never })),
  })
  // Machine records with my access row, online on the LiveStore (POD-6644).
  headerEntities(f.pool).apply(seedFixtureMachines(f.pool, state.machines as never) as never)
  headerEntities(f.pool).order(
    'machine',
    state.machines.map((row) => row.id),
  )
  sessionPaneView(f.pool)
  f.pool.sources.register(
    SESSION_PANE_ENTITIES,
    new SessionPaneSource(withKeyedInputs({ getSnapshot: () => state, subscribe: () => () => {} })),
  )
  for (const row of sessions) omitGone(f.pool.row('session', row.sessionId))
  f.pool.hydrate()
  bindStoreStatsOwner(f.owner, f.owner)
  bindStoreStatsOwner(paneStoreHandle, f.owner)
  storeStats.enable()
  storeStats.reset()
})
afterEach(() => {
  cleanup()
  pickerFixture.real = false
  modelCatalogFixture.current = {}
  paneConversations?.dispose()
  paneConversations = undefined
  paneTransactions.dispose()
  f.pool?.dispose()
  f.pool = null
  storeStats.enable(false)
  vi.clearAllMocks()
})

const view = (container: HTMLElement) => ({
  text: container.textContent,
  buttons: [...container.querySelectorAll('button')].map((button) => ({
    text: button.textContent,
    disabled: button.disabled,
    title: button.title,
    label: button.getAttribute('aria-label'),
    model: button.getAttribute('data-model'),
    effort: button.getAttribute('data-effort'),
  })),
  bars: [...container.querySelectorAll('.pane-state-bar')].map((node) =>
    node.getAttribute('data-tone'),
  ),
})

it('renders the same real AgentPanel header, lifecycle text and controls for every corpus state', async () => {
  for (const row of sessions) {
    const actual = render(<AgentPanel sessionId={row.sessionId} />)
    // The logged-out fixture now uses the Codex kind (a13d968e31), so its
    // brand and native key hints differ from the original Claude fixture.
    // Draining addressed loads leaves the pane-13 paint unchanged.
    expectPoolOutput(view(actual.container), row.sessionId)
    actual.unmount()
  }
})

it('retains the keyed spawn prompt through confirmation and a parked surface until the transcript echoes it', () => {
  const row = sessions[0]!
  setFixtureSpawnPrompt(paneTransactions, row.sessionId, 'First operator prompt')
  const panel = render(<AgentPanel sessionId={row.sessionId} />)
  expect(panel.getByTestId('spawn-prompt').textContent).toBe('First operator prompt')
  act(() => setFixtureSpawnPrompt(paneTransactions, row.sessionId, undefined))
  act(() =>
    f.pool!.apply({
      type: 'update',
      rows: [
        { kind: 'session', id: row.sessionId, value: { ...row, status: 'hibernated' } as never },
      ],
    }),
  )
  panel.rerender(<AgentPanel sessionId={row.sessionId} />)
  expect(panel.getByTestId('spawn-prompt').textContent).toBe('First operator prompt')
  fireEvent.click(panel.getByTestId('spawn-prompt'))
  expect(panel.queryByTestId('spawn-prompt')).toBeNull()
  act(() => setFixtureSpawnPrompt(paneTransactions, row.sessionId, 'Later prompt'))
  panel.rerender(<AgentPanel sessionId={row.sessionId} />)
  expect(panel.getByTestId('spawn-prompt').textContent).toBe('Later prompt')
  panel.rerender(<AgentPanel sessionId={sessions[1]!.sessionId} />)
  expect(panel.queryByTestId('spawn-prompt')).toBeNull()
})

it('uses the same wake action and parked shell without resolving a replacement', () => {
  const agent = render(<AgentPanel sessionId={sessions[5]!.sessionId} />)
  fireEvent.click(
    agent.container.querySelector<HTMLButtonElement>('[data-testid="lifecycle-resume"]')!,
  )
  expect(f.resurrect).toHaveBeenCalledWith(sessions[5]!.sessionId)
  agent.unmount()
  const shell = render(<DockShellPanel cwd="/synthetic/w19" />)
  fireEvent.click(
    shell.container.querySelector<HTMLButtonElement>('[data-testid="lifecycle-resume"]')!,
  )
  expect(f.resurrect).toHaveBeenCalledWith(
    sessions.find((row) => row.agentKind === 'shell' && row.status === 'hibernated')!.sessionId,
  )
  expect(f.resolveShell).not.toHaveBeenCalled()
})

function updateDockShell(patch: Partial<SessionView> = {}): SessionView {
  const cached = sessions.find((row) => row.sessionId === 'pane-19')
  if (!cached) throw new Error('Missing dock shell fixture')
  const row = { ...cached, status: 'starting' as const, ...patch }
  act(() =>
    f.pool!.apply({
      type: 'update',
      rows: [{ kind: 'session', id: row.sessionId, value: row as never }],
    }),
  )
  return row
}

it('shows the Files offline reason and recovery guidance instead of starting forever', async () => {
  updateDockShell()
  liveFixture(f.pool!).online('machine-a', false)
  f.resolveShell.mockRejectedValueOnce(new Error('Machine is offline'))
  const shell = render(<DockShellPanel cwd="/synthetic/w19" machineId={'machine-a' as never} />)

  expect(shell.getByRole('alert').textContent).toContain(
    'Host is offline. Start Podium on it and try again.',
  )
  expect(shell.getByRole('alert').textContent).toContain('connect automatically')
  expect(shell.queryByText('Starting shell…')).toBeNull()
  await waitFor(() =>
    expect(shell.getByRole('button', { name: 'Try again' }).hasAttribute('disabled')).toBe(false),
  )
  expect(f.resolveShell).toHaveBeenCalledTimes(1)
})

it('retries a failed offline start when the pushed machine condition returns online', async () => {
  updateDockShell()
  const live = liveFixture(f.pool!)
  live.online('machine-a', false)
  f.resolveShell.mockRejectedValueOnce(new Error('Machine is offline'))
  const shell = render(<DockShellPanel cwd="/synthetic/w19" machineId={'machine-a' as never} />)
  await waitFor(() =>
    expect(shell.getByRole('button', { name: 'Try again' }).hasAttribute('disabled')).toBe(false),
  )

  act(() => live.online('machine-a', true))
  await waitFor(() => expect(f.resolveShell).toHaveBeenCalledTimes(2))
  updateDockShell({ status: 'live' })
  await waitFor(() => expect(shell.container.querySelector('.term')).not.toBeNull())
  expect(shell.queryByRole('alert')).toBeNull()
  expect(shell.queryByText('Starting shell…')).toBeNull()
  expect(f.resolveShell).toHaveBeenCalledTimes(2)
})

it('replaces a failed start with its reason and lets Try again start the shell', async () => {
  updateDockShell()
  f.resolveShell.mockRejectedValueOnce(new Error('Shell start refused'))
  const shell = render(<DockShellPanel cwd="/synthetic/w19" machineId={'machine-a' as never} />)
  await shell.findByText('Shell start refused')
  expect(shell.queryByText('Starting shell…')).toBeNull()
  // An unrelated session delta never spins on a refused start.
  act(() =>
    f.pool!.apply({
      type: 'update',
      rows: [
        {
          kind: 'session',
          id: sessions[0]!.sessionId,
          value: { ...sessions[0]!, title: 'Unrelated edit' } as never,
        },
      ],
    }),
  )
  expect(f.resolveShell).toHaveBeenCalledTimes(1)

  fireEvent.click(shell.getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(f.resolveShell).toHaveBeenCalledTimes(2))
  updateDockShell({ status: 'live' })
  await waitFor(() => expect(shell.container.querySelector('.term')).not.toBeNull())
  expect(shell.queryByRole('alert')).toBeNull()
})

it.each([
  new Error(''),
  new MachineQueryError('cancelled', ''),
])('shows a retryable failure even when a failed start has no displayed reason: %s', async (cause) => {
  updateDockShell()
  liveFixture(f.pool!).online('machine-a', undefined)
  f.resolveShell.mockRejectedValueOnce(cause)
  const shell = render(<DockShellPanel cwd="/synthetic/w19" machineId={'machine-a' as never} />)
  expect((await shell.findByRole('alert')).textContent).toContain(
    'Could not start shell. Try again.',
  )
  expect(shell.queryByText('Starting shell…')).toBeNull()
  expect(shell.getByRole('alert').textContent).not.toContain('is offline')
  expect(shell.getByRole('button', { name: 'Try again' }).hasAttribute('disabled')).toBe(false)
})

it('keeps a cached terminal visible when reconciliation fails and offers a retry', async () => {
  updateDockShell({ status: 'live' })
  f.resolveShell.mockRejectedValueOnce(new Error('Could not reconcile shell'))
  const shell = render(<DockShellPanel cwd="/synthetic/w19" machineId={'machine-a' as never} />)
  await shell.findByText('Could not reconcile shell')
  expect(shell.container.querySelector('.term')).not.toBeNull()
  expect(f.state.setDockVisibleSession).toHaveBeenCalledWith('pane-19')
  expect(shell.getByRole('button', { name: 'Try again' })).toBeTruthy()
})

it('shows a cached shell as offline and restores its terminal when the daemon returns', async () => {
  updateDockShell({ status: 'live' })
  const shell = render(<DockShellPanel cwd="/synthetic/w19" machineId={'machine-a' as never} />)
  await waitFor(() => expect(f.resolveShell).toHaveBeenCalledTimes(1))
  await act(async () => {})
  const live = liveFixture(f.pool!)
  act(() => live.online('machine-a', false))
  expect(shell.getByRole('alert').textContent).toContain('Host is offline.')
  expect(shell.container.querySelector('.term')).toBeNull()

  act(() => live.online('machine-a', true))
  await waitFor(() => expect(shell.container.querySelector('.term')).not.toBeNull())
  expect(f.resolveShell).toHaveBeenCalledTimes(1)
})

it('ignores a late shell answer after the target machine changes', async () => {
  updateDockShell()
  let finish!: (answer: { sessionId: string }) => void
  f.resolveShell.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const shell = render(<DockShellPanel cwd="/synthetic/w19" machineId={'machine-a' as never} />)
  await waitFor(() => expect(f.resolveShell).toHaveBeenCalledTimes(1))
  shell.rerender(<DockShellPanel cwd="/synthetic/w19" machineId={'machine-b' as never} />)
  await waitFor(() => expect(f.resolveShell).toHaveBeenCalledTimes(2))
  await act(async () => finish({ sessionId: 'stale-shell' }))
  expect(f.state.setDockShell).not.toHaveBeenCalled()
  expect(shell.getByRole('alert').textContent).toContain('Offline host is offline.')
})

it('has zero legacy pane derivations while mounted and after an unrelated session delta', () => {
  const mounted = render(<AgentPanel sessionId={sessions[0]!.sessionId} />)
  const shell = render(<DockShellPanel cwd="/synthetic/w19" />)
  act(() =>
    f.pool!.apply({
      type: 'update',
      rows: [
        {
          kind: 'session',
          id: sessions[1]!.sessionId,
          value: { ...sessions[1]!, title: 'Other delta' } as never,
        },
      ],
    }),
  )
  expect(
    Object.entries(readRuntimeStoreStats(f.owner)?.slices ?? {}).filter(([name]) =>
      name.startsWith('sessionPane.'),
    ),
  ).toEqual([])
  mounted.unmount()
  shell.unmount()
})

it('keeps native reference underlines equal and live without legacy issue reads on the pool path', async () => {
  f.state.panelMode[sessions[0]!.sessionId] = 'native'
  const issues = [
    { seq: 1, stage: 'in_progress' as const },
    { seq: 2, stage: 'review' as const, archived: true },
    { seq: 3, stage: 'done' as const, deletedAt: '2026-10-01' },
  ].map((patch) => ({
    id: asIssueId(`underline-${patch.seq}`),
    repoId: asRepoId('synthetic'),
    prefix: 'POD',
    displayRef: `POD-${patch.seq}`,
    title: `Reference ${patch.seq}`,
    createdAt: '2026-10-01',
    updatedAt: '2026-10-01',
    archived: false,
    repoPath: '/synthetic',
    worktreePath: null,
    deps: [],
    ...patch,
  }))
  f.issues = issues
  f.pool!.apply({
    type: 'update',
    rows: [
      {
        kind: 'worktree',
        id: '/synthetic',
        value: {
          path: '/synthetic',
          repoId: 'synthetic',
          prefix: 'POD',
          repoPath: '/synthetic',
          repoName: 'Synthetic',
        } as never,
      },
      ...issues.map((row) => ({ kind: 'issue' as const, id: row.id, value: row as never })),
    ],
  })
  const tokens = ['POD-1', ' POD-01 ', 'POD-2', 'POD-3', 'POD-99', 'POD-1-a', '#1', 'bad']
  const config = { current: null as RefLinkConfig | null }
  let stages: Array<string | null> = []
  const paint = vi.fn((next: RefLinkConfig) => {
    config.current = next
    next.beginPaint?.()
    stages = tokens.map((token) => next.resolveStatus?.(token) ?? null)
    next.endPaint?.()
  })
  f.mounted.current = {
    setAppearance: vi.fn(),
    connection: { state: () => ({ connected: true }) },
    view: { setRefLinks: paint, setFileLinks: vi.fn() },
  } as unknown as MountedSession
  const actual = render(<AgentPanel sessionId={sessions[0]!.sessionId} />)
  await waitFor(() => {
    // Demand lookup is nonblocking while cold identities/rows load locally.
    f.pool!.hydrate()
    expect(stages).toEqual(['in_progress', 'in_progress', 'review', null, null, null, null, null])
  })
  // POD-7532 replaced the provisional Auto explanation (126 bytes) with
  // actionable model readout help (151 bytes). Only its accessible label grew;
  // the native reference stages above and the live updates below stay pinned.
  expect(actual.getByTestId('session-model').getAttribute('aria-label')).toBe(
    'Auto. The agent chooses which model generates its replies. Model changes are not available yet; you can choose a model in the new-task box for a new session.',
  )
  expectPoolOutput({ ...view(actual.container), stages }, 'reference underlines')
  expect(readRuntimeStoreStats(f.owner)?.slices['sessionPane.referenceIssues'] ?? 0).toBe(0)

  paint.mockClear()
  const updated = { ...issues[0]!, stage: 'review' as const }
  act(() =>
    f.pool!.apply({
      type: 'update',
      rows: [{ kind: 'issue', id: updated.id, value: updated as never }],
    }),
  )
  expect(stages).toEqual(['review', 'review', 'review', null, null, null, null, null])
  expect(paint).toHaveBeenCalledTimes(1)
  paint.mockClear()
  act(() =>
    f.pool!.apply({
      type: 'update',
      rows: [{ kind: 'issue', id: updated.id, value: { ...updated, title: 'Renamed' } as never }],
    }),
  )
  expect(paint).not.toHaveBeenCalled()
  for (const closedReason of ['done', 'cancelled', 'duplicate', 'superseded']) {
    act(() =>
      f.pool!.apply({
        type: 'update',
        rows: [
          {
            kind: 'issue',
            id: updated.id,
            value: { ...updated, stage: 'done', closedReason } as never,
          },
        ],
      }),
    )
    expect(stages).toEqual([closedReason, closedReason, 'review', null, null, null, null, null])
    expect(paint).toHaveBeenCalledTimes(1)
    paint.mockClear()
  }
  actual.unmount()
  act(() =>
    f.pool!.apply({
      type: 'update',
      rows: [{ kind: 'issue', id: updated.id, value: { ...updated, stage: 'done' } as never }],
    }),
  )
  expect(paint).not.toHaveBeenCalled()
  expect(config.current?.resolveStatus?.('POD-1')).toBeNull()
})

it('never accesses legacy session, machine or window collections on the pool input path', () => {
  f.state = new Proxy(f.state, {
    get(target, key) {
      if (
        [
          'sessions',
          'machines',
          'panelMode',
          'pendingSpawnIds',
          'dockShells',
          'reposLoaded',
          'selectedIssueId',
          'issueProjections',
          'issueUserStates',
        ].includes(String(key))
      )
        throw new Error(`Legacy input read: ${String(key)}`)
      return Reflect.get(target, key)
    },
  })
  const Inputs = observer(function Inputs() {
    const id = sessions[0]!.sessionId
    const row = usePaneSession(id),
      machines = usePaneMachines(),
      modes = usePanePanelModes()
    const confirmed = usePaneSpawnConfirmed(id),
      dock = useDockPaneInputs('/synthetic/w19', null)
    const ownership = {
      selectedIssueId: usePaneSelectedIssueId(),
      stampIssue: usePaneStampIssue(id),
    }
    expect(ownership).toMatchObject({
      selectedIssueId: null,
      stampIssue: undefined,
    })
    return (
      <div>
        {row?.title} {machines.length} {modes[id]} {String(confirmed)} {dock.session?.sessionId}
      </div>
    )
  })
  expect(render(<Inputs />).container.textContent).toBe('Synthetic pane 0 2 chat true pane-19')
})

it('uses pool facts in the real chat header while leaving transcript reads on the original transport', async () => {
  const row = sessions.find((row) => row.machineId === 'machine-b' && row.condition === undefined)!
  // POD-5622 moved transport ownership from the header to the conversation.
  // Keep the chrome-only mocks above; mount the real lifecycle hook here.
  const { useConversation } = await vi.importActual<typeof import('../chat/use-conversation')>(
    '../chat/use-conversation',
  )
  const held = { sends: [] }
  const reader = { records: () => ({ records: [], pending: 0 }) }
  f.pool!.sources.register(['chatHeld', 'chatContextReader'], {
    read: (kind: string) => (kind === 'chatHeld' ? held : reader),
    dispose() {},
  } as never)
  function Header({ transcript = false }: { transcript?: boolean }) {
    const chatSession = useChatSession(row.sessionId)
    const chatMachine = usePoolMachine(chatSession?.machineId)
    useConversation(row.sessionId, { deferInitialTranscript: !transcript })
    return (
      <div>
        {chatSession?.title}{' '}
        {chatMachine && isMachineOfflineForLiveTerminal(chatMachine) ? chatMachine.name : null}
      </div>
    )
  }
  const mounted = render(<Header />)
  expect(mounted.container.textContent).toBe(`${row.title} Offline host`)
  expect(f.transcriptRead).not.toHaveBeenCalled()
  expect(f.transcript).not.toHaveBeenCalled()
  mounted.rerender(<Header transcript />)
  await waitFor(() => {
    expect(f.transcriptRead).toHaveBeenCalled()
    expect(f.transcript).toHaveBeenCalled()
  })
  expect(mounted.container.textContent).toBe(`${row.title} Offline host`)
  expect(f.transcriptRead.mock.calls[0]?.[0]).toMatchObject({ sessionId: row.sessionId })
  expect(f.transcript.mock.calls[0]?.[0]).toBe(row.sessionId)
  expect(
    Object.entries(readRuntimeStoreStats(f.owner)?.slices ?? {}).filter(([name]) =>
      name.startsWith('sessionPane.'),
    ),
  ).toEqual([])
})
