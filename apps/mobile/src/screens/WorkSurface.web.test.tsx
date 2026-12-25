import type { MobileWorkRef } from '@podium/client-graph/worklist/mobile'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { type EffectCallback, useEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { WorkSurfaceProps } from './WorkSurface.types'

const state = vi.hoisted(() => ({
  focus: 0,
  push: vi.fn(),
  sizeChanged: null as (() => void) | null,
}))
vi.mock('expo-router', () => ({
  // biome-ignore lint/correctness/useExhaustiveDependencies: the counter stands for a new focus.
  useFocusEffect: (effect: EffectCallback) => useEffect(effect, [effect, state.focus]),
  useRouter: () => ({ push: state.push }),
  usePathname: () => '/work',
}))
vi.mock('react-native', async (original) => {
  const real = await original<typeof import('react-native')>()
  return {
    ...real,
    SectionList: (props: Record<string, unknown>) => {
      state.sizeChanged = props.onContentSizeChange as () => void
      const sections = props.sections as { key: string }[]
      const header = props.renderSectionHeader as (at: object) => ReactNode
      return (
        <div data-testid="list" onTouchStart={props.onTouchStart as () => void}>
          <button type="button" onClick={props.onEndReached as () => void}>
            reach the end
          </button>
          {sections.length
            ? sections.map((section) => <div key={section.key}>{header({ section })}</div>)
            : (props.ListEmptyComponent as ReactNode)}
          {props.ListFooterComponent as ReactNode}
        </div>
      )
    },
  }
})
vi.mock('../client/mobile-pool', () => ({ useMobilePoolProjection: (_: unknown, v: unknown) => v }))
vi.mock('../client/workspace-refresh', () => ({ UPDATING_SUBTITLE: 'Updating…' }))
vi.mock('../components/Screen', () => ({
  Screen: ({ children, subtitle }: { children: ReactNode; subtitle: string }) => (
    <div>
      <p>{subtitle}</p>
      {children}
    </div>
  ),
  HeaderButton: () => null,
}))
vi.mock('../components/NoticeBell', () => ({ NoticeBell: () => null }))
vi.mock('../components/LaunchPlaceholders', () => ({
  WorkSkeleton: () => null,
  BootstrapCrossfade: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../components/PullToRefreshBoundary', () => ({
  PullToRefreshBoundary: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../hooks/useMinimizeTabBarOnScroll', () => ({ useMinimizeTabBarOnScroll: () => ({}) }))
vi.mock('./WorkListRow', () => ({ PoolWorkRowSlot: () => null }))
const { WorkSurface } = await import('./WorkSurface')

const noRefs: MobileWorkRef[] = []
const section = (key: string, ids: string[]) => {
  const source: Record<string, unknown> = { key, label: key, ids, repoPath: `/repo/${key}` }
  const listSection = { key, source, data: noRefs }
  source.foldedListSection = listSection
  return listSection
}
function phoneOf(patch: object = {}) {
  return {
    needle: '',
    query: '',
    lane: 'open',
    refreshing: false,
    counts: { open: 1, snoozed: 0, closed: 0 },
    otherLaneHits: { open: 0, snoozed: 0, closed: 0 },
    listSections: [section('podium', ['a'])],
    quietSections: [],
    quietExpanded: false,
    searchMore: false,
    searchResults: { pending: false },
    moreSearch: vi.fn(),
    toggleQuiet: vi.fn(),
    setQuery: vi.fn(),
    setLane: vi.fn(),
    ...patch,
  } as unknown as WorkSurfaceProps['phone']
}
const node = { scrollTop: 0 }
const scrollTo = vi.fn(({ y }: { y: number }) => {
  node.scrollTop = y
})
const listRef = {
  get current() {
    return { getScrollResponder: () => ({ scrollTo, getScrollableNode: () => node }) }
  },
  set current(_: unknown) {},
}
function props(patch: Partial<WorkSurfaceProps> = {}): WorkSurfaceProps {
  return {
    phone: phoneOf(),
    scrollOffset: { current: 0 },
    returnOffset: 0,
    collapsed: new Set(),
    onToggle: vi.fn(),
    pendingNav: null,
    onOpenIssue: vi.fn(),
    onOpenSession: vi.fn(),
    onMenu: vi.fn(),
    onAction: vi.fn(),
    onStatus: vi.fn(),
    onTuck: vi.fn(),
    refresh: { listRef, connected: true, refreshing: false } as never,
    bottomInset: 0,
    notices: null,
    loading: false,
    ...patch,
  }
}
const frame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  state.focus = 0
  node.scrollTop = 0
})

it('asks for the next page of server hits at the end of a search', () => {
  const phone = phoneOf({ needle: 'auth', query: 'auth', searchMore: true })
  render(<WorkSurface {...props({ phone })} />)
  fireEvent.click(screen.getByText('reach the end'))
  fireEvent.click(screen.getByRole('button', { name: 'Show more results' }))
  expect(phone.moreSearch).toHaveBeenCalledTimes(2)
})

it('says it is searching until the server has answered, then that nothing matched', () => {
  const search = { needle: 'auth', query: 'auth', listSections: [] }
  const view = render(
    <WorkSurface {...props({ phone: phoneOf({ ...search, searchResults: { pending: true } }) })} />,
  )
  expect(screen.getByText('Searching…')).toBeTruthy()
  expect(screen.queryByText('No matching tasks')).toBeNull()
  view.rerender(<WorkSurface {...props({ phone: phoneOf(search) })} />)
  expect(screen.getByText('No matching tasks')).toBeTruthy()
})

it('does not save a fold pressed while a search holds every group open', () => {
  const onToggle = vi.fn()
  const view = render(<WorkSurface {...props({ onToggle })} />)
  fireEvent.click(screen.getByRole('button', { name: 'podium · 1' }))
  expect(onToggle).toHaveBeenCalledExactlyOnceWith('podium')
  view.rerender(
    <WorkSurface {...props({ onToggle, phone: phoneOf({ needle: 'a', query: 'a' }) })} />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'podium · 1' }))
  expect(onToggle).toHaveBeenCalledOnce()
})

it('starts new work in the project whose header was pressed', () => {
  render(<WorkSurface {...props()} />)
  fireEvent.click(screen.getByRole('button', { name: 'New work in podium' }))
  expect(state.push).toHaveBeenCalledWith({
    pathname: '/new-issue',
    params: { backTo: '/work', repoPath: '/repo/podium' },
  })
})

it('returns to the opened row once, not again on a later focus or a live update', async () => {
  // The opened row has left the list, so its focus target never appears.
  const returned = { returnOffset: 480, returnFocus: 'gone' }
  const view = render(<WorkSurface {...props(returned)} />)
  await frame()
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 480, animated: false })
  scrollTo.mockClear()
  node.scrollTop = 0
  act(() => state.sizeChanged?.())
  state.focus++
  view.rerender(<WorkSurface {...props(returned)} />)
  await frame()
  expect(scrollTo).not.toHaveBeenCalled()
  // Opening the row again arms the next return.
  view.rerender(<WorkSurface {...props({ ...returned, pendingNav: 'gone' })} />)
  state.focus++
  view.rerender(<WorkSurface {...props(returned)} />)
  await frame()
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 480, animated: false })
})

it('gives up the return as soon as a finger is on the list', async () => {
  const view = render(
    <WorkSurface {...props({ returnOffset: 480, returnFocus: 'x', loading: true })} />,
  )
  await frame()
  scrollTo.mockClear()
  const touch = { identifier: 1, target: screen.getByTestId('list'), force: 1, pageX: 0, pageY: 0 }
  fireEvent.touchStart(touch.target, { touches: [touch], changedTouches: [touch] })
  view.rerender(<WorkSurface {...props({ returnOffset: 480, returnFocus: 'x' })} />)
  await frame()
  act(() => state.sizeChanged?.())
  expect(scrollTo).not.toHaveBeenCalled()
})
