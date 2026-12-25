import { machineAndRepoRecords } from '@podium/client-core/test-support/machine-records'
import { referenceState } from '../../../../tests/worklist/diagnostics/reference-state'

/** Real mobile StoreProvider + real pool + real RN-web SectionList. Only
 * platform/navigation chrome is stubbed; rows, launch inputs and folds are real. */

import {
  createKernelReplica,
  createSideCache,
  entityForKind,
  memoryStorage,
  type ReplicaKind,
  type ReplicaRows,
  rowKey,
} from '@podium/client-core/replica'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import { LOADING } from '@podium/client-graph/loading'
import type { MobxPool } from '@podium/client-graph/pool'
import { worklistView } from '@podium/client-graph/worklist/view-model'
import { asIssueId, asSessionId, isSortKey, issueDepId, sortKeyBetween } from '@podium/model'
import type { EntityRecord } from '@podium/sync/replica'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { Profiler, type ReactNode, useEffect, useState } from 'react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCorpus } from '../../../../tests/worklist/harness/src/fixture'
import { startCensus } from '../../../../tests/worklist/harness/src/mobx-census'
import type { MobilePool } from '../client/mobile-pool'
import { renderWithMobileStore } from '../client/test-support'
import type { MobileTrpc } from '../client/trpc'
import type { MobileWorkSection } from '../lib/work-sections'

const state = vi.hoisted(() => ({
  host: null as MobilePool | null,
  pool: null as MobxPool | null,

  sections: [] as readonly MobileWorkSection[],
  runtime: null as ClientRuntime<MobileTrpc> | null,
  counts: new Map<string, number>(),
  sliceReads: 0,
  rowDerivations: 0,
  errors: [] as string[],
}))
const router = vi.hoisted(() => ({
  push: vi.fn(),
  back: vi.fn(),
  canGoBack: () => true,
  replace: vi.fn(),
  setParams: vi.fn(),
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  useSafeAreaFrame: () => ({ x: 0, y: 0, width: 430, height: 900 }),
}))
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react')
  return {
    useRouter: () => router,
    useLocalSearchParams: () => ({}),
    usePathname: () => '/work',
    Stack: { SearchBar: () => null },
    useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
  }
})
vi.mock('../client/mobile-pool', async (importOriginal) => {
  const real = await importOriginal<typeof import('../client/mobile-pool')>()
  return {
    ...real,
    useMobilePool: () => {
      const pool = state.host!.host.usePool()
      state.pool = pool
      return pool
    },
    useMobilePoolProjection: (read: never, empty: never) =>
      state.host!.host.usePoolProjection(read, empty),
  }
})

vi.mock('@podium/client-core/react', async (importOriginal) => {
  const real = await importOriginal<typeof import('@podium/client-core/react')>()
  return {
    ...real,
  }
})
vi.mock('@podium/client-core/values', async (importOriginal) => {
  const real = await importOriginal<typeof import('@podium/client-core/values')>()
  const guard = <T extends (...args: never[]) => unknown>(fn: T): T =>
    ((...args: never[]) => {
      state.rowDerivations++
      throw new Error('pool row called a legacy row derivation')
    }) as unknown as T
  return {
    ...real,
    rowMotionPhase: guard(real.rowMotionPhase),
    rowHasWorkingSession: guard(real.rowHasWorkingSession),
    rowWaitingCount: guard(real.rowWaitingCount),
    rowPendingDecision: guard(real.rowPendingDecision),
    rowUnreadEmphasized: guard(real.rowUnreadEmphasized),
    isDraftAgentVessel: guard(real.isDraftAgentVessel),
    deriveFleetPresence: guard(real.deriveFleetPresence),
  }
})
vi.mock('react-native', async (importOriginal) => {
  const real = await importOriginal<typeof import('react-native')>()
  const { createElement } = await import('react')
  return {
    ...real,
    SectionList: (props: { sections: readonly MobileWorkSection[] }) => {
      state.sections = props.sections
      return createElement(real.SectionList, props as never)
    },
  }
})
vi.mock('../components/PressableScale', () => ({
  PressableScale: ({
    children,
    accessibilityLabel,
    onPress,
    onLongPress,
    ...props
  }: {
    children: ReactNode
    accessibilityLabel?: string
    onPress?: () => void
    onLongPress?: () => void
  }) => (
    <Profiler
      id={accessibilityLabel ?? 'chrome'}
      onRender={(_, phase) => {
        if (phase === 'mount') return
        const key =
          accessibilityLabel?.match(/^([A-Z]+-\d+|#\d+) /)?.[1] ??
          (accessibilityLabel?.startsWith('Worktree ') ? accessibilityLabel : null)
        if (key) state.counts.set(key, (state.counts.get(key) ?? 0) + 1)
      }}
    >
      <button
        type="button"
        data-label={accessibilityLabel}
        aria-label={accessibilityLabel}
        onClick={onPress}
        onContextMenu={onLongPress}
        {...('aria-expanded' in props
          ? { 'aria-expanded': props['aria-expanded'] as boolean }
          : {})}
      >
        {children}
      </button>
    </Profiler>
  ),
}))
vi.mock('../components/Screen', () => ({
  Screen: ({
    title,
    subtitle,
    right,
    children,
  }: {
    title: string
    subtitle: ReactNode
    right: ReactNode
    children: ReactNode
  }) => (
    <div>
      <div>
        {title}
        {subtitle}
        {right}
      </div>
      {children}
    </div>
  ),
  HeaderButton: ({
    children,
    label,
    onPress,
  }: {
    children: ReactNode
    label: string
    onPress: () => void
  }) => (
    <button type="button" aria-label={label} onClick={onPress}>
      {children}
    </button>
  ),
}))
vi.mock('../components/LaunchPlaceholders', () => ({
  ListControlsSkeleton: () => null,
  TasksSkeleton: () => null,
  BootstrapCrossfade: ({ resolved, children }: { resolved: boolean; children: ReactNode }) => (
    <div data-resolved={resolved}>{children}</div>
  ),
  WorkSkeleton: () => null,
}))
vi.mock('../components/StorageNoticeAlert', () => ({ StorageNoticeAlert: () => null }))
vi.mock('../components/RefreshOffer', () => ({ RefreshOffer: () => null }))
vi.mock('../components/WorkspaceContinuityNotice', () => ({
  WorkspaceContinuityNotice: () => null,
}))
vi.mock('../components/PullToRefreshBoundary', () => ({
  PullToRefreshBoundary: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../components/BottomSheet', () => ({
  BottomSheet: ({
    visible,
    head,
    children,
    onClose,
  }: {
    visible: boolean
    head: ReactNode
    children: ReactNode
    onClose: () => void
  }) =>
    visible ? (
      <div>
        {head}
        {children}
        <button type="button" aria-label="Close sheet" onClick={onClose} />
      </div>
    ) : null,
}))
vi.mock('../components/WorkIssueMenu', () => ({
  WorkIssueMenu: ({
    target,
    onClose,
  }: {
    target: { issue: { id: string }; sessionCount?: number }
    onClose: () => void
  }) => {
    const row = state.pool!.worklistRow(target.issue.id)!
    return (
      <div
        data-testid="menu"
        data-issue={target.issue.id}
        data-issues={1 + row.visibleDescendantIds.length}
        data-sessions={state.pool!.graph.subsetSize(
          'issue',
          target.issue.id,
          'pageSessions',
          'unarchived',
        )}
        data-session-count={target.sessionCount}
      >
        <button type="button" aria-label="Close row menu" onClick={onClose} />
      </div>
    )
  },
}))
vi.mock('../hooks/useContentBottomInset', () => ({ useContentBottomInset: () => 0 }))
vi.mock('../hooks/useMinimizeTabBarOnScroll', () => ({ useMinimizeTabBarOnScroll: () => ({}) }))
vi.mock('../hooks/useReduceMotion', () => ({ useReduceMotion: () => true }))
vi.mock('../hooks/useRefreshableTab', async () => {
  const { useRef } = await import('react')
  return {
    useRefreshableTab: () => ({
      listRef: useRef(null),
      refreshAccessibilityProps: {},
      connected: true,
      refreshing: false,
      onRefresh: () => {},
    }),
  }
})
vi.stubEnv('EXPO_OS', 'web')
const { createMobilePool } = await import('../client/mobile-pool')
const { WorkScreen } = await import('./WorkScreen')
const { NewIssueScreen } = await import('./NewIssueScreen')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** The kernel's cache/event seam, over synthetic records. Both arms use this
 * same real facade; there is no compatibility replica or mirrored runtime. */
function kernelFixture(corpus: ReturnType<typeof buildCorpus>) {
  const records = new Map<string, EntityRecord>()
  let seq = 1
  const key = (entity: string, id: string) => `${entity}:${id}`
  const install = <K extends ReplicaKind>(kind: K, rows: ReplicaRows[K][]) => {
    const entity = entityForKind(kind)
    for (const value of rows) {
      const entityId = rowKey(kind, value)
      records.set(key(entity, entityId), { entity, entityId, value, provenance: { seq } })
    }
  }
  install('issueProjections', corpus.issueProjections)
  install('issueUserStates', corpus.issueUserStates ?? [])
  install('issueGitStates', corpus.issueGitStates ?? [])
  install('repos', corpus.repoProjections)
  install('issueDeps', corpus.issueDeps)
  install('sessions', corpus.sessions)
  // Machines (records and my access rows) and repositories (checkout records), POD-6644.
  for (const record of machineAndRepoRecords({
    userId: 'u-bench',
    machines: corpus.machines as never,
    repos: corpus.repos as never,
  }))
    records.set(key(record.entity, record.entityId), { ...record, provenance: { seq } })
  const replica = createKernelReplica({
    cache: {
      readCursor: () => ({ seq }),
      readEntities: () => [...records.values()],
      read: (entity, id) => records.get(key(entity, id)),
      durability: () => 'durable',
    },
    side: createSideCache({ storage: memoryStorage(), enumerateKeys: () => [] }),
  })
  return {
    replica,
    publish<K extends ReplicaKind>(kind: K, rows: ReplicaRows[K][]) {
      const entity = entityForKind(kind),
        keep = new Set(rows.map((row) => rowKey(kind, row)))
      replica.batch(() => {
        for (const [address, record] of records)
          if (record.entity === entity && !keep.has(record.entityId)) {
            records.delete(address)
            replica.onKernelEvent({ type: 'removed', entity, entityId: record.entityId })
          }
        for (const value of rows) {
          const entityId = rowKey(kind, value),
            address = key(entity, entityId)
          if (records.get(address)?.value === value) continue
          const record = { entity, entityId, value, provenance: { seq: ++seq } }
          records.set(address, record)
          replica.onKernelEvent({ type: 'upserted', record, readmitted: false })
        }
      })
    },
  }
}

function Capture() {
  const [compose, setCompose] = useState(false)
  const [work] = useState(() => <WorkScreen />)
  // Native navigation retains Work beneath the compose route. Keep the real
  // sheet here so both opening and closing still count its pool work.
  useEffect(() => {
    router.push.mockImplementation((href) => {
      if (href?.pathname === '/new-issue') setCompose(true)
    })
    router.back.mockImplementation(() => setCompose(false))
    return () => {
      router.push.mockReset()
      router.back.mockReset()
    }
  }, [])
  return (
    <>
      {work}
      {compose ? <NewIssueScreen /> : null}
    </>
  )
}
// Provider unmount supports a StrictMode restart via dispose(). A finished
// fixture has no successor mount, so end the permanent runtime lifetime too.
function attachFixtureRuntime(runtime: ClientRuntime<MobileTrpc>): () => void {
  state.runtime = runtime
  const detach = state.host!.host.attach(runtime, (cause) => {
    state.errors.push(cause.message)
  })
  return () => {
    try {
      detach()
    } finally {
      runtime.dispose()
    }
  }
}

async function mount(scale: 1 | 4, corpus = buildCorpus(scale)) {
  if (state.runtime?.isDisposed) releaseFixtureReferences()
  // Corpus construction also creates temporary legacy rollups. Collect those
  // after the builder returns, before attaching the real pool over its records.
  await collectRetiredFixtures()
  state.sliceReads = 0
  state.rowDerivations = 0
  state.counts.clear()
  state.errors.length = 0
  state.host = createMobilePool(false)

  const feed = kernelFixture(corpus)
  vi.spyOn(Date, 'now').mockReturnValue(corpus.fixedNow)
  const view = await renderWithMobileStore(<Capture />, {
    replica: feed.replica,
    principal: 'u-bench',
    repos: corpus.repos,
    machines: corpus.machines,
    api: { pins: { list: { query: async () => corpus.pins } } },
    attachRuntime: attachFixtureRuntime,
  })
  await waitFor(
    () => expect(view.container.querySelector('[data-resolved="true"]')).not.toBeNull(),
    { timeout: 30_000 },
  )
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  expect(state.errors).toEqual([])
  return { view, corpus, feed }
}
/** Grow the surrounding corpus, keeping the exact pressed neighbourhood.
 * The normal corpus changes its random seed with scale, so its first visible
 * row is a different issue with a different roster and children at 4x. */
function clickCorpus(scale: 1 | 4) {
  const base = buildCorpus(1)
  const larger = scale === 1 ? base : buildCorpus(scale)
  const baseIssues = new Set(base.issueProjections.map((row) => row.id))
  const baseSessions = new Set(base.sessions.map((row) => row.sessionId))
  // Folding Pinned reveals project rows in the calm list. Keep those rows and
  // their descendant graphs identical too; grow unrelated archived history.
  // A different random live project at 4x is a different addressed workload.
  const corpus =
    scale === 1
      ? base
      : {
          ...base,
          issueProjections: [
            ...base.issueProjections,
            ...larger.issueProjections
              .filter((row) => !baseIssues.has(row.id))
              .map((row) => ({ ...row, archived: true, parentId: undefined })),
          ],
          sessions: [
            ...base.sessions,
            ...larger.sessions
              .filter((row) => !baseSessions.has(row.sessionId))
              .map((row) => ({
                ...row,
                archived: true,
                issueId: undefined,
                refIssueId: undefined,
              })),
          ],
        }
  const id = asIssueId('phone-click-target'),
    origin = asIssueId('phone-click-origin')
  const firstKey = corpus.issueProjections
    .map((row) => row.sortKey)
    .filter(isSortKey)
    .sort()[0]
  const issue = {
    ...base.issueProjections[0]!,
    id,
    seq: 20_001,
    title: 'Fixed phone menu target',
    parentId: undefined,
    stage: 'in_progress' as const,
    archived: false,
    deletedAt: undefined,
    isDraftVessel: false,
    needsHuman: false,
    asked: undefined,
    deferUntil: undefined,
    audience: 'human' as const,
    createdAt: new Date(base.fixedNow).toISOString(),
    sortKey: sortKeyBetween(null, firstKey),
  }
  const neighbours = [
    issue,
    {
      ...issue,
      id: origin,
      seq: 20_002,
      title: 'Fixed phone origin',
      archived: true,
      stage: 'done' as const,
    },
    ...(['planning', 'done'] as const).map((stage, index) => ({
      ...issue,
      id: asIssueId(`phone-click-child-${index}`),
      seq: 20_003 + index,
      title: `Fixed phone child ${index}`,
      parentId: id,
      stage,
    })),
  ]
  return {
    ...corpus,
    issueProjections: [...corpus.issueProjections, ...neighbours],
    issueUserStates: [
      ...(corpus.issueUserStates ?? []),
      {
        ...base.issueUserStates![0]!,
        entityId: id,
        pinned: true,
      },
    ],
    issueDeps: [
      ...corpus.issueDeps,
      {
        ...base.issueDeps[0]!,
        id: issueDepId(id, origin, 'discovered-from'),
        fromId: id,
        toId: origin,
        type: 'discovered-from' as const,
      },
    ],
    sessions: [
      ...corpus.sessions,
      ...base.sessions.slice(0, 2).map((session, index) => ({
        ...session,
        sessionId: asSessionId(`phone-click-session-${index}`),
        issueId: id,
        refIssueId: id,
        archived: false,
        headless: index === 1,
        status: 'live' as const,
        resume: undefined,
        lastActiveAt: new Date(base.fixedNow).toISOString(),
      })),
    ],
  }
}
function output(container: HTMLElement) {
  return {
    text: container.textContent,
    labels: [...container.querySelectorAll('[data-label]')].map((el) =>
      el.getAttribute('data-label'),
    ),
    styles: [...container.querySelectorAll('[style]')].map((el) => el.getAttribute('style')),
  }
}
/** Native paint can request inputs beyond the list's placement inputs.
 * Settle the real batched loader before comparing display or publication. */
/** The notices attach after the first screen is up, and each session and row
 * then reads its own once. A busy machine let that land inside a metered click,
 * which charged the click for the rest of the app's start. */
async function startupSettled() {
  await waitFor(
    () => expect(state.pool!.row('noticeSession', 'phone-click-session-0')).not.toBe(LOADING),
    { timeout: 30_000 },
  )
  await drainNativeLoads()
}
async function drainNativeLoads() {
  for (let turn = 0; turn < 100; turn++) {
    let loaded = 0
    await act(async () => {
      loaded = state.pool!.hydrate()
    })
    if (loaded === 0) return
  }
  throw new Error('native fixture load window did not settle')
}
function releaseFixtureReferences(): void {
  state.runtime = null
  state.host = null
  state.pool = null
  state.sections = []
}
async function collectRetiredFixtures(): Promise<void> {
  // Let the previous async scope unwind before collecting its large corpus.
  // Node collects these normally; the flatblock mobile worker runs under Bun.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const bun = (globalThis as { Bun?: { gc(force: boolean): unknown } }).Bun
  bun?.gc(true)
}
beforeEach(collectRetiredFixtures)
afterEach(() => {
  cleanup()
  releaseFixtureReferences()
  // restoreAllMocks restores methods but retains recorded calls/results.
  vi.clearAllMocks()
  vi.restoreAllMocks()
  state.counts.clear()
})
afterAll(() => vi.unstubAllEnvs())

describe('mobile WorkScreen pool consumer', () => {
  it('keeps archived long-press payload reads absent and the raw delete count exact at 1x and 4x', async () => {
    const cells: {
      scale: number
      neighbours: number
      rowReads: number
      archivedReads: number
      derivations: number
    }[] = []
    for (const scale of [1, 4] as const) {
      const corpus = clickCorpus(scale)
      const member = corpus.sessions.find(
        (session) => session.sessionId === 'phone-click-session-0',
      )!
      const history = Array.from({ length: 32 * scale }, (_, at) => ({
        ...member,
        sessionId: asSessionId(`phone-menu-archived-${at}`),
        archived: true,
        status: 'exited' as const,
        stoppedAt: '2020-01-01T00:00:00Z',
        lastActiveAt: '2020-01-01T00:00:00Z',
      }))
      const { view } = await mount(scale, {
        ...corpus,
        sessions: [...corpus.sessions, ...history],
      })
      await startupSettled()
      const pool = state.pool!
      let rowReads = 0
      let archivedReads = 0
      const originalRow = pool.row
      const row = originalRow.bind(pool)
      // A counter needs no spy history or global spy-registry reference to this pool.
      pool.row = ((...args: Parameters<typeof pool.row>) => {
        rowReads++
        if (args[0] === 'session' && args[1].startsWith('phone-menu-archived-')) archivedReads++
        return row(...args)
      }) as typeof pool.row
      const census = startCensus({ sample: () => ({ rowReads }) })
      try {
        const target = view.container.querySelector('[data-label$=" Fixed phone menu target"]')!
        expect(target).not.toBeNull()
        census.enter('archive history menu')
        await act(async () => {
          fireEvent.contextMenu(target)
          await new Promise((resolve) => setTimeout(resolve, 30))
        })
        const menu = await screen.findByTestId('menu')
        await drainNativeLoads()
        census.exit()
        expect(menu.getAttribute('data-issue')).toBe('phone-click-target')
        expect(menu.getAttribute('data-issues')).toBe('2')
        expect(menu.getAttribute('data-sessions')).toBe('2')
        expect(menu.getAttribute('data-session-count')).toBe(String(history.length + 2))
        expect(state.sliceReads).toBe(0)
        expect(state.rowDerivations).toBe(0)
        const phase = census.snapshot().phases['archive history menu']!
        const neighbours =
          Number(menu.getAttribute('data-issues')) +
          Number(menu.getAttribute('data-sessions')) +
          pool.graph.size('issue', 'phone-click-target', 'treeChildren')
        expect(neighbours).toBe(6)
        cells.push({
          scale,
          neighbours,
          rowReads: phase.sampled.rowReads ?? rowReads,
          archivedReads,
          derivations: phase.computedRuns + phase.reactionRuns,
        })
      } finally {
        pool.row = originalRow
        view.unmount()
        census.stop()
      }
    }
    console.info('[archived menu open work]', JSON.stringify(cells))
    for (const metric of ['rowReads', 'derivations'] as const) {
      expect(
        cells[1]![metric],
        `archived menu: 4x/1x ${metric} exceeds visible-neighbourhood ratio`,
      ).toBeLessThanOrEqual((cells[0]![metric] * cells[1]!.neighbours) / cells[0]!.neighbours)
    }
    expect(cells.map((cell) => cell.archivedReads)).toEqual([0, 0])
  }, 240_000)
  it('bounds derivation runs and row reads per scripted click by the visible neighbourhood at 1x and 4x', async () => {
    const cells: {
      scale: number
      click: string
      neighbours: number
      rowReads: number
      derivations: number
      machines: number
      repositories: number
    }[] = []
    for (const scale of [1, 4] as const) {
      let rowReads = 0
      const corpus = clickCorpus(scale)
      const { view } = await mount(scale, corpus)
      await startupSettled()
      const pool = state.pool!
      const originalRow = pool.row
      const original = originalRow.bind(pool)
      pool.row = ((...args: Parameters<typeof pool.row>) => {
        rowReads++
        return original(...args)
      }) as typeof pool.row
      // This test meters clicks. A census retains every constructed object;
      // boot is outside those phases and must not retain the whole corpus.
      const census = startCensus({ sample: () => ({ rowReads }) })
      const click = async (name: string, gesture: () => void, observe: () => Promise<unknown>) => {
        const neighbours = Math.max(1, view.container.querySelectorAll('[data-label]').length)
        const before = rowReads
        census.enter(name)
        await act(async () => {
          gesture()
          await new Promise((resolve) => setTimeout(resolve, 30))
        })
        await observe()
        await drainNativeLoads()
        census.exit()
        const phase = census.snapshot().phases[name]!
        cells.push({
          scale,
          click: name,
          neighbours,
          rowReads: (phase.sampled.rowReads ?? before) - before,
          derivations: phase.computedRuns + phase.reactionRuns,
          machines: corpus.machines.length,
          repositories: corpus.repos.length,
        })
        expect(state.sliceReads, name).toBe(0)
        expect(state.rowDerivations, name).toBe(0)
      }
      try {
        const first = state.sections
          .flatMap((section) => section.data)
          .find((ref) => ref.id === 'phone-click-target')!
        expect(first).toBeDefined()
        const title = state
          .runtime!.replica.rows('issueProjections')
          .find((issue) => issue.id === first.id)!.title
        const row = view.container.querySelector(`[data-label$=" ${title}"]`)!
        expect(row).not.toBeNull()
        await click(
          'open selected row menu',
          () => fireEvent.contextMenu(row),
          () => screen.findByTestId('menu'),
        )
        expect(screen.getByTestId('menu').getAttribute('data-issue')).toBe(first.id)
        expect(screen.getByTestId('menu').getAttribute('data-issues')).toBe('2')
        expect(screen.getByTestId('menu').getAttribute('data-sessions')).toBe('2')
        await click(
          'close selected row menu',
          () => fireEvent.click(screen.getByLabelText('Close row menu')),
          () => waitFor(() => expect(screen.queryByTestId('menu')).toBeNull()),
        )
        const band = state.sections[0]!
        await click(
          'fold visible band',
          () => fireEvent.click(screen.getByLabelText(`${band.label} · ${band.total}`)),
          () =>
            waitFor(() =>
              expect(state.sections.find((section) => section.key === band.key)!.data).toHaveLength(
                0,
              ),
            ),
        )
        await click(
          'open launch choices',
          () => fireEvent.click(screen.getByLabelText('New work')),
          () =>
            waitFor(() =>
              expect(router.push).toHaveBeenCalledExactlyOnceWith({
                pathname: '/new-issue',
                params: { backTo: '/work' },
              }),
            ),
        )
        expect(screen.getByLabelText(/^Project, /)).toBeTruthy()
        await click(
          'close launch choices',
          () => fireEvent.click(screen.getByLabelText('Close')),
          () => waitFor(() => expect(screen.queryByTestId('compose-body')).toBeNull()),
        )
      } finally {
        pool.row = originalRow
        view.unmount()
        census.stop()
      }
    }
    console.info('[mobile click work]', JSON.stringify(cells))
    for (const base of cells.filter((cell) => cell.scale === 1)) {
      const larger = cells.find((cell) => cell.scale === 4 && cell.click === base.click)!
      const ratio = larger.neighbours / base.neighbours
      // Launch choices read each of my machines' facts and each registered
      // repository once (POD-6644: the pickers are plain React and need values;
      // repositories come from checkout records): both lists are what the
      // sheet offers, so their growth is allowed on row reads.
      const fleet =
        base.click === 'open launch choices'
          ? larger.machines - base.machines + (larger.repositories - base.repositories)
          : 0
      for (const metric of ['rowReads', 'derivations'] as const) {
        expect(
          larger[metric],
          `${base.click}: 4x/1x ${metric} exceeds visible-neighbourhood ratio ${ratio}`,
        ).toBeLessThanOrEqual(base[metric] * ratio + (metric === 'rowReads' ? fleet : 0))
      }
    }
  }, 240_000)

  for (const scale of [1, 4] as const)
    it(`calm rows and unique membership at ${scale}x with no legacy reader`, async () => {
      const pool = await mount(scale)
      await drainNativeLoads()
      expect(
        output(pool.view.container).labels.some((label) =>
          /^Needs you|^Answer |^Review /.test(label ?? ''),
        ),
      ).toBe(false)
      expect(pool.view.container.querySelector('[role=progressbar]')).toBeNull()
      expect(state.sliceReads).toBe(0)
      expect(state.rowDerivations).toBe(0)
      expect(state.sections.length).toBeGreaterThan(1)
      const keys = state.sections.flatMap((section) => section.data.map((ref) => ref.listKey))
      expect(new Set(keys).size).toBe(keys.length)
    }, 120_000)

  for (const scale of [1, 4] as const)
    it(`only commits changed paint, keeps native lane identity, and matches the accepted paint counts at ${scale}x`, async () => {
      const cells: unknown[] = []
      const { view, corpus, feed } = await mount(scale)
      const initial = output(view.container)
      // Meter an issue drawn once; a title edit commits every visible band copy.
      const labels = [...view.container.querySelectorAll('[data-label^="POD-"]')].map(
        (row) => row.getAttribute('data-label')!,
      )
      const label = labels.find((label) => labels.indexOf(label) === labels.lastIndexOf(label))!
      expect(label).toBeDefined()
      const seq = Number(label.match(/POD-(\d+)/)![1])
      const target = corpus.issueProjections.find((row) => row.seq === seq)!
      expect(target).toBeDefined()
      const measure = async (kind: string, patch: Record<string, unknown>, expected: number) => {
        const before = state.sections
        state.counts.clear()
        await act(async () => {
          feed.publish(
            'issueProjections',
            corpus.issueProjections.map((row) =>
              row.id === target.id ? { ...row, ...patch } : row,
            ),
          )
        })
        const commits = [...state.counts.values()].reduce((sum, n) => sum + n, 0)
        expect(
          [...state.counts.keys()].every((ref) => ref === `POD-${seq}`),
          kind,
        ).toBe(true)
        expect(commits, kind).toBe(expected)
        expect(state.sections, `${kind}: no section geometry changed`).toBe(before)
        cells.push({ kind, commits })
      }
      await measure('unshown description', { description: { value: 'bookkeeping only' } }, 0)
      await measure('shown title', { title: 'Native row renamed' }, 1)
      expect(view.container.textContent).toContain('Native row renamed')
      expect(initial.text).not.toContain('Native row renamed')
      expect(state.sliceReads).toBe(0)
      expect(state.rowDerivations).toBe(0)
      console.info('[mobile commits]', JSON.stringify(cells))
    }, 120_000)

  for (const scale of [1, 4] as const)
    it(`active search preserves untouched native bands at ${scale}x`, async () => {
      const { view, corpus, feed } = await mount(scale)
      fireEvent.click(screen.getByLabelText('Search work'))
      fireEvent.change(screen.getByLabelText('Search work', { selector: 'input' }), {
        target: { value: 'reconcile' },
      })
      await waitFor(() => expect(state.sections.length).toBeGreaterThan(1))
      await drainNativeLoads()
      const singleBand = (id: string) =>
        state.sections.filter((band) => band.data.some((item) => item.id === id)).length === 1
      // Search also shows ancestors of a matching sub-task. Rename a direct
      // hit so this check removes exactly that row, rather than its context.
      const directHit = (id: string) =>
        singleBand(id) &&
        worklistView(state.pool!).phone.childHit(id) === null &&
        corpus.issueProjections
          .find((issue) => issue.id === id)
          ?.title.toLowerCase()
          .includes('reconcile')
      const section = state.sections.find(
        (band) => band.kind === 'project' && band.data.some((item) => directHit(item.id)),
      )!
      expect(section).toBeDefined()
      const ref = section.data.find((item) => directHit(item.id))!
      const target = corpus.issueProjections.find((row) => row.id === ref.id)!
      expect(target.title.toLowerCase()).toContain('reconcile')
      const before = state.sections
      await act(async () => {
        feed.publish(
          'issueProjections',
          corpus.issueProjections.map((row) =>
            row.id === target.id ? { ...row, description: { value: 'search bookkeeping' } } : row,
          ),
        )
      })
      expect(state.sections).toBe(before)
      await act(async () => {
        feed.publish(
          'issueProjections',
          corpus.issueProjections.map((row) =>
            row.id === target.id ? { ...row, title: 'ZZZ' } : row,
          ),
        )
      })
      await waitFor(() =>
        expect(state.sections.some((band) => band.data.some((item) => item.id === target.id))).toBe(
          false,
        ),
      )
      for (const old of before)
        if (old.key !== section.key) {
          expect(
            state.sections.find((band) => band.key === old.key),
            `untouched search band ${old.key}`,
          ).toBe(old)
        }
      expect(view.container.textContent).not.toContain('ZZZ')
    }, 120_000)

  it('search overrides folds, uses native match counts, and the pool menu resolves on long press', async () => {
    const { view, corpus } = await mount(1)
    // The initial native window contains Pinned; later project headers are
    // intentionally not mounted until that window reaches them.
    const project = state.sections[0]!
    expect(project).toBeDefined()
    const before = state.sections
    fireEvent.click(screen.getByLabelText(`${project.label} · ${project.total}`))
    await waitFor(() =>
      expect(state.sections.find((section) => section.key === project.key)!.data).toHaveLength(0),
    )
    for (const section of state.sections)
      if (section.key !== project.key)
        expect(section).toBe(before.find((old) => old.key === section.key))
    fireEvent.click(screen.getByLabelText('Search work'))
    const ref = before[0]!.data[0]!
    const issue = referenceState(state.runtime!)
      .replica.rows('issueProjections')
      .find((row) => row.id === ref.id)!
    fireEvent.change(screen.getByLabelText('Search work', { selector: 'input' }), {
      target: { value: issue.title },
    })
    await waitFor(() =>
      expect(state.sections.some((section) => section.data.some((row) => row.id === ref.id))).toBe(
        true,
      ),
    )
    expect(state.sections.every((section) => section.total === section.data.length)).toBe(true)
    expect(
      state.sections
        .flatMap((section) => section.data)
        .every((row) => {
          const title = corpus.issueProjections.find((issue) => issue.id === row.id)?.title
          if (title?.toLowerCase().includes(issue.title.toLowerCase())) return true
          const childId = worklistView(state.pool!).phone.childHit(row.id)
          const child = corpus.issueProjections.find((issue) => issue.id === childId)
          return child?.title.toLowerCase().includes(issue.title.toLowerCase())
        }),
    ).toBe(true)
    const row = view.container.querySelector(`[data-label$=" ${issue.title}"]`)!
    fireEvent.contextMenu(row)
    await screen.findByTestId('menu')
    expect(screen.getByTestId('menu').getAttribute('data-issue')).toBe(ref.id)
    expect(state.sliceReads).toBe(0)
  }, 120_000)

  it('launch choices come from the existing pool without worklistSlice', async () => {
    await mount(1)
    fireEvent.click(screen.getByLabelText('New work'))
    await waitFor(() => expect(screen.getAllByLabelText(/^Project, /).length).toBe(1))
    expect(router.push).toHaveBeenCalledExactlyOnceWith({
      pathname: '/new-issue',
      params: { backTo: '/work' },
    })
    expect(state.sliceReads).toBe(0)
  }, 120_000)
})
