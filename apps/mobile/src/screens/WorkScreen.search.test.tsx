import { MobxPool } from '@podium/client-graph/pool'
import type { CollectionLoaderPort } from '@podium/client-graph/shared/source'
import { openEmptyDevice } from '@podium/client-graph/test-support/empty-device.test.fixture'
import { worklistView } from '@podium/client-graph/worklist/view-model'
import { act, cleanup, render } from '@testing-library/react'
import { type EffectCallback, useEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { WorkRouteParams } from './work-navigation'

const state = vi.hoisted(() => ({
  pool: null as MobxPool | null,
  params: {} as WorkRouteParams,
  focus: 0,
  legacyBooting: false,
  surface: null as { loading: boolean; startupReady?: boolean } | null,
  dispose: null as (() => void) | null,
  router: {
    setParams: vi.fn((params: WorkRouteParams) => {
      state.params = { ...state.params, ...params }
    }),
  },
}))
vi.mock('react-native', async (original) => {
  const real = await original<typeof import('react-native')>()
  return { ...real, Platform: { ...real.Platform, OS: 'ios' } }
})
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => state.params,
  useRouter: () => state.router,
  // biome-ignore lint/correctness/useExhaustiveDependencies: the counter simulates a native refocus.
  useFocusEffect: (effect: EffectCallback) => useEffect(effect, [effect, state.focus]),
}))
vi.mock('../client/mobile-pool', () => ({
  useMobilePool: () => state.pool,
  useMobilePoolProjection: (_read: unknown, fallback: unknown) => fallback,
}))
vi.mock('@podium/client-core/react', async (original) => ({
  ...(await original<typeof import('@podium/client-core/react')>()),
  useCommands: () => ({ issues: {}, sessions: {}, preferences: {} }),
}))
vi.mock('../client/use-issue-close', () => ({ useIssueCloseGuard: () => () => false }))
vi.mock('../client/use-session-context', () => ({
  useSessionContextBooting: () => state.legacyBooting,
}))
vi.mock('../hooks/useCollapsedSet', () => ({
  useCollapsedSet: () => ({ collapsed: new Set(), toggle: () => {} }),
}))
vi.mock('../hooks/useContentBottomInset', () => ({ useContentBottomInset: () => 0 }))
vi.mock('../hooks/useRefreshableTab', () => ({ useRefreshableTab: () => ({}) }))
vi.mock('../components/LaunchPlaceholders', () => ({ WorkSkeleton: () => null }))
vi.mock('../components/Screen', () => ({ Screen: () => null }))
vi.mock('../components/RefreshOffer', () => ({ RefreshOffer: () => null }))
vi.mock('../components/StorageNoticeAlert', () => ({ StorageNoticeAlert: () => null }))
vi.mock('../components/WorkspaceContinuityNotice', () => ({
  WorkspaceContinuityNotice: () => null,
}))
vi.mock('../components/WorkIssueMenu', () => ({ WorkIssueMenu: () => null }))
vi.mock('./WorkSurface', () => ({
  WorkSurface: (props: { loading: boolean; startupReady?: boolean }) => {
    state.surface = props
    return null
  },
}))
const { WorkScreen } = await import('./WorkScreen')
afterEach(() => {
  cleanup()
  if (state.dispose) state.dispose()
  else state.pool?.dispose()
  state.pool = null
  state.params = {}
  state.focus = 0
  state.legacyBooting = false
  state.surface = null
  state.dispose = null
  vi.clearAllMocks()
})

it('shows valid empty cached Work offline while the deferred session reader is still absent', async () => {
  const device = await openEmptyDevice()
  state.dispose = () => device.dispose()
  device.offline()
  state.pool = device.pool
  state.legacyBooting = true
  render(<WorkScreen />)
  expect(worklistView(device.pool).desktop.loading).toBe(false)
  expect(state.surface).toMatchObject({ loading: false, startupReady: true })
})

it('holds initial Work loading until its own sidebar collection completes, even with a ready session reader', async () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  state.pool = pool
  let complete = false
  const listeners = new Set<Parameters<CollectionLoaderPort['subscribe']>[0]>()
  const loader: CollectionLoaderPort = {
    online: true,
    firstDownload: true,
    isComplete: (spec) =>
      spec.collection === 'issueProjection.sidebar' && complete ? {} : undefined,
    wasRefused: () => false,
    subscribe: (run) => {
      listeners.add(run)
      return () => listeners.delete(run)
    },
    request() {},
    show: () => () => {},
    status: () => 'loading',
    stubOf: () => undefined,
    stubsByParent: () => [],
    stubRows: () => [],
  }
  pool.collections.attach(() => loader)
  render(<WorkScreen />)
  expect(state.surface).toMatchObject({ loading: true, startupReady: false })
  await act(async () => {
    complete = true
    for (const listener of listeners) listener('markers')
    await Promise.resolve()
  })
  expect(state.surface).toMatchObject({ loading: false, startupReady: true })
})

it('keeps the existing Work route query on iOS mount and refocus, and saves changes to that route', () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  state.pool = pool
  state.params = { workQuery: 'POD-123', workLane: 'snoozed' }
  const view = render(<WorkScreen />)
  const phone = worklistView(pool).phone
  expect(phone.query).toBe('POD-123')
  expect(phone.lane).toBe('snoozed')
  expect(state.router.setParams).not.toHaveBeenCalled()
  act(() => phone.setQuery('child title'))
  expect(state.router.setParams).toHaveBeenLastCalledWith(
    expect.objectContaining({ workQuery: 'child title', workLane: 'snoozed' }),
  )
  state.focus++
  view.rerender(<WorkScreen />)
  expect(phone.query).toBe('child title')
  act(() => phone.setQuery(''))
  expect(state.router.setParams).toHaveBeenLastCalledWith(
    expect.objectContaining({ workQuery: undefined, workLane: 'snoozed' }),
  )
  state.focus++
  view.rerender(<WorkScreen />)
  expect(phone.query).toBe('')
  expect(phone.lane).toBe('snoozed')
  view.unmount()
  render(<WorkScreen />)
  expect(phone.query).toBe('')
  expect(phone.lane).toBe('snoozed')
})
