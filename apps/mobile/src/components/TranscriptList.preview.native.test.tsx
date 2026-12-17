/**
 * THE READING PLACE WHILE AN ANSWER IS WRITTEN, NATIVE VIEWPORT (POD-9050).
 *
 * The answer being written grows the list's footer, so the native list reports
 * a larger content size on every redraw. UIKit and Android are the boundary
 * here: this lane can only assert the calls the viewport makes. At the end it
 * asks for the new end after each growth; scrolled up it asks for nothing, and
 * `maintainVisibleContentPosition` keeps the rows above in place.
 */
import { act, cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { FlatListProps, LayoutChangeEvent, NativeScrollEvent } from 'react-native'
import { afterEach, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({
  props: {} as FlatListProps<unknown>,
  scrollToOffset: vi.fn(),
  scrollToIndex: vi.fn(),
}))
vi.mock('react-native', async (original) => {
  const rn = await original<typeof import('react-native')>()
  const { forwardRef, useImperativeHandle } = await import('react')
  return {
    ...rn,
    Platform: { ...rn.Platform, OS: 'ios' },
    View: forwardRef(({ children }: { children?: ReactNode }, ref) => {
      useImperativeHandle(ref, () => ({ measureLayout: vi.fn(), measureInWindow: vi.fn() }))
      return <div>{children}</div>
    }),
    FlatList: forwardRef((props: FlatListProps<unknown>, ref) => {
      native.props = props
      useImperativeHandle(ref, () => ({
        getNativeScrollRef: () => undefined,
        scrollToIndex: native.scrollToIndex,
        scrollToOffset: native.scrollToOffset,
      }))
      return <div data-testid="native-transcript-scroll-view" />
    }),
  }
})
vi.mock('react-native-screens/experimental', () => ({
  ScrollViewMarker: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

const { TranscriptViewport } = await import('./TranscriptViewport.native')

afterEach(() => {
  cleanup()
  native.scrollToOffset.mockReset()
  native.scrollToIndex.mockReset()
})

const VIEWPORT = 400

function mount() {
  render(
    <TranscriptViewport
      identity="chat"
      data={['question', 'answer']}
      keyExtractor={(key) => key}
      positionOfKey={(key) => (key === 'question' ? 0 : key === 'answer' ? 1 : undefined)}
      renderItem={() => null}
      ListFooterComponent={<div>answer being written</div>}
    />,
  )
  act(() => {
    native.props.onLayout?.({ nativeEvent: { layout: { height: VIEWPORT } } } as LayoutChangeEvent)
    native.props.onContentSizeChange?.(300, 1_000)
  })
}

const scrollEvent = (y: number, height: number) =>
  ({
    nativeEvent: {
      contentOffset: { x: 0, y },
      contentSize: { width: 300, height },
      layoutMeasurement: { width: 300, height: VIEWPORT },
    } as NativeScrollEvent,
  }) as never

/** The footer grew by one redraw of the streamed text. */
function grow(height: number) {
  act(() => native.props.onContentSizeChange?.(300, height))
}

it('keeps the rows above in place by the native content position', () => {
  mount()
  expect(native.props.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 })
})

it('asks for the end after each growth while the reader is at the end', () => {
  mount()
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 600, animated: false })
  native.scrollToOffset.mockClear()
  for (let frame = 1; frame <= 20; frame++) {
    const height = 1_000 + frame * 24
    grow(height)
    expect(native.scrollToOffset).toHaveBeenCalledTimes(frame)
    expect(native.scrollToOffset).toHaveBeenLastCalledWith({
      offset: height - VIEWPORT,
      animated: false,
    })
  }
})

it('makes no scroll call while the reader is scrolled up', () => {
  mount()
  act(() => {
    native.props.onScroll?.(scrollEvent(600, 1_000))
    native.props.onScrollBeginDrag?.(scrollEvent(600, 1_000))
    native.props.onScroll?.(scrollEvent(420, 1_000))
    native.props.onScroll?.(scrollEvent(250, 1_000))
    native.props.onScrollEndDrag?.(scrollEvent(250, 1_000))
  })
  native.scrollToOffset.mockClear()
  native.scrollToIndex.mockClear()
  for (let frame = 1; frame <= 20; frame++) grow(1_000 + frame * 24)
  expect(native.scrollToOffset).not.toHaveBeenCalled()
  expect(native.scrollToIndex).not.toHaveBeenCalled()
})
