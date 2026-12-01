import { act, cleanup, render, screen } from '@testing-library/react'
import { createRef, type ReactNode } from 'react'
import type { FlatListProps } from 'react-native'
import { afterEach, expect, it, vi } from 'vitest'

import type { TranscriptViewportHandle } from './TranscriptViewport.types'

const native = vi.hoisted(() => ({
  os: 'ios',
  edge: undefined as unknown,
  props: {} as FlatListProps<unknown>,
  scrollToIndex: vi.fn(),
  scrollToOffset: vi.fn(),
  cellIndex: undefined as number | undefined,
  cellLayout: vi.fn(),
  cellWindow: vi.fn(),
  scrollHost: { measureInWindow: vi.fn() },
}))
vi.mock('react-native', async (original) => {
  const rn = await original<typeof import('react-native')>()
  const { createElement, forwardRef, useImperativeHandle } = await import('react')
  return {
    ...rn,
    Platform: {
      ...rn.Platform,
      get OS() {
        return native.os
      },
    },
    View: forwardRef(({ children }: { children?: ReactNode }, ref) => {
      useImperativeHandle(ref, () => ({
        measureLayout: native.cellLayout,
        measureInWindow: native.cellWindow,
      }))
      return <div>{children}</div>
    }),
    // UIKit/FlatList is the boundary here. Keep it a single native scroll node
    // so the marker's direct-child requirement is observable in this lane.
    FlatList: forwardRef((props: FlatListProps<unknown>, ref) => {
      native.props = props
      useImperativeHandle(ref, () => ({
        getNativeScrollRef: () => (native.cellIndex === undefined ? undefined : native.scrollHost),
        scrollToIndex: native.scrollToIndex,
        scrollToOffset: native.scrollToOffset,
      }))
      const Cell = props.CellRendererComponent
      const index = native.cellIndex
      const item = index === undefined ? undefined : props.data?.[index]
      return (
        <div data-testid="native-transcript-scroll-view" data-native-id={props.testID}>
          {Cell && index !== undefined && item !== undefined
            ? createElement(Cell, {
                cellKey: props.keyExtractor?.(item, index) ?? String(index),
                index,
                item,
                style: undefined,
                children: null,
              })
            : null}
        </div>
      )
    }),
  }
})
vi.mock('react-native-screens/experimental', () => ({
  ScrollViewMarker: ({
    children,
    scrollEdgeEffects,
  }: {
    children: ReactNode
    scrollEdgeEffects: unknown
  }) => {
    native.edge = scrollEdgeEffects
    return <div data-testid="native-scroll-marker">{children}</div>
  },
}))

const { TranscriptViewport } = await import('./TranscriptViewport.native')
afterEach(() => {
  cleanup()
  native.os = 'ios'
  native.edge = undefined
  native.scrollToIndex.mockReset()
  native.scrollToOffset.mockReset()
  native.cellIndex = undefined
  native.cellLayout.mockReset()
  native.cellWindow.mockReset()
  native.scrollHost.measureInWindow.mockReset()
  vi.useRealTimers()
})

const viewport = () => (
  <TranscriptViewport
    identity="chat"
    data={['message']}
    keyExtractor={(key) => key}
    positionOfKey={() => 0}
    renderItem={() => null}
  />
)

it('applies the native soft top edge to the actual transcript scroll view after it mounts', () => {
  render(viewport())
  expect(native.edge).toEqual({ top: 'soft' })
  const marker = screen.getByTestId('native-scroll-marker')
  expect(marker.children).toHaveLength(1)
  expect(marker.firstElementChild).toBe(screen.getByTestId('native-transcript-scroll-view'))
  expect(screen.getByTestId('native-transcript-scroll-view').dataset.nativeId).toBe(
    'chat-transcript-scroll-view',
  )
})

it('leaves the Android scroll view without an iOS edge marker', () => {
  native.os = 'android'
  render(viewport())
  expect(screen.queryByTestId('native-scroll-marker')).toBeNull()
  expect(screen.getByTestId('native-transcript-scroll-view')).toBeTruthy()
})

it('retries an estimated selected child by key after a prepend until measurement or cancellation', () => {
  vi.useFakeTimers()
  const ref = createRef<TranscriptViewportHandle>()
  let data = Array.from({ length: 100 }, (_, at) => `child-${at}`)
  const content = () => (
    <TranscriptViewport
      ref={ref}
      identity="chat"
      data={data}
      keyExtractor={(id) => id}
      positionOfKey={(id) => {
        const at = data.indexOf(id)
        return at < 0 ? undefined : at
      }}
      renderItem={() => null}
    />
  )
  const view = render(content())
  native.scrollToIndex.mockImplementationOnce(({ index }) => {
    native.props.onScrollToIndexFailed?.({
      index,
      highestMeasuredFrameIndex: 10,
      averageItemLength: 40,
    })
  })
  act(() => ref.current?.scrollToIndex({ index: 75, animated: false, viewPosition: 0.35 }))
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 3000, animated: false })
  data = ['older', ...data]
  view.rerender(content())
  act(() => vi.advanceTimersByTime(100))
  expect(native.scrollToIndex).toHaveBeenLastCalledWith({
    index: 76,
    animated: false,
    viewPosition: 0.35,
  })
  act(() => ref.current?.cancelScrollToIndex?.())
  act(() => vi.advanceTimersByTime(1000))
  expect(native.scrollToIndex).toHaveBeenCalledTimes(2)
})

it.each([
  'cancel',
  'reader',
  'identity',
  'unmount',
] as const)('cancels a pending selected-child retry on %s', (action) => {
  vi.useFakeTimers()
  const ref = createRef<TranscriptViewportHandle>()
  const content = (identity = 'chat') => (
    <TranscriptViewport
      ref={ref}
      identity={identity}
      data={['one']}
      keyExtractor={(id) => id}
      positionOfKey={() => 0}
      renderItem={() => null}
    />
  )
  const view = render(content())
  native.scrollToIndex.mockImplementation(({ index }) => {
    native.props.onScrollToIndexFailed?.({
      index,
      highestMeasuredFrameIndex: 0,
      averageItemLength: 40,
    })
  })
  act(() => ref.current?.scrollToIndex({ index: 0, animated: false }))
  act(() => {
    if (action === 'cancel') ref.current?.cancelScrollToIndex?.()
    if (action === 'reader') native.props.onScrollBeginDrag?.({} as never)
    if (action === 'identity') view.rerender(content('other'))
    if (action === 'unmount') view.unmount()
  })
  act(() => vi.advanceTimersByTime(1000))
  expect(native.scrollToIndex).toHaveBeenCalledTimes(1)
})

it('bounds retries when the native list cannot measure a target', () => {
  vi.useFakeTimers()
  const ref = createRef<TranscriptViewportHandle>()
  render(
    <TranscriptViewport
      ref={ref}
      identity="chat"
      data={['one']}
      keyExtractor={(id) => id}
      positionOfKey={() => 0}
      renderItem={() => null}
    />,
  )
  native.scrollToIndex.mockImplementation(({ index }) => {
    native.props.onScrollToIndexFailed?.({
      index,
      highestMeasuredFrameIndex: 0,
      averageItemLength: 40,
    })
  })
  act(() => ref.current?.scrollToIndex({ index: 0, animated: false }))
  act(() => vi.advanceTimersByTime(2000))
  expect(native.scrollToIndex).toHaveBeenCalledTimes(8)
  expect(vi.getTimerCount()).toBe(0)
})

it('positions a child from content layout when shadow window geometry and scroll events disagree', () => {
  vi.useFakeTimers()
  native.cellIndex = 75
  native.cellLayout.mockImplementation((_host, receive) => receive(28, 4000, 346, 32))
  // Fabric can still measure a previous shadow scroll position while the
  // UIKit onScroll event already reports a later native offset. Combining
  // these snapshots produced an offscreen late Find result on the simulator.
  native.cellWindow.mockImplementation((receive) => receive(28, -797, 346, 32))
  native.scrollHost.measureInWindow.mockImplementation((receive) => receive(0, 116, 402, 696))
  const data = Array.from({ length: 100 }, (_, at) => `child-${at}`)
  const ref = createRef<TranscriptViewportHandle>()
  render(
    <TranscriptViewport
      ref={ref}
      identity="chat"
      data={data}
      keyExtractor={(id) => id}
      positionOfKey={(id) => data.indexOf(id)}
      visibleInsets={{ top: 92, bottom: 64 }}
      renderItem={() => null}
    />,
  )
  act(() => {
    native.props.onScroll?.({
      nativeEvent: {
        contentOffset: { x: 0, y: 7000 },
        contentSize: { width: 402, height: 16000 },
        layoutMeasurement: { width: 402, height: 696 },
      },
    } as never)
    ref.current?.scrollToIndex({ index: 75, animated: false, viewPosition: 0.35 })
  })
  expect(native.cellLayout).toHaveBeenCalledWith(native.scrollHost, expect.any(Function))
  expect(native.cellWindow).not.toHaveBeenCalled()
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 3730.2, animated: false })
  expect(native.scrollToIndex).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})
