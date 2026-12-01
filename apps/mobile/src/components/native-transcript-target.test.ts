import { afterEach, expect, it, vi } from 'vitest'
import { type MeasureTranscriptCell, NativeTranscriptTarget } from './native-transcript-target'

afterEach(() => vi.useRealTimers())

function fixture() {
  let index: number | undefined = 75
  const scrollToIndex = vi.fn()
  const scrollToOffset = vi.fn()
  const target = new NativeTranscriptTarget({
    positionOfKey: () => index,
    readBounds: (receive) => receive({ x: 0, y: 210, width: 402, height: 530 }),
    readOffset: () => 100,
    scrollToIndex,
    scrollToOffset,
  })
  return {
    target,
    scrollToIndex,
    scrollToOffset,
    move: (next: number | undefined) => {
      index = next
    },
  }
}

it('corrects a silent FlatList estimate below the highest measured index from the actual child bounds', () => {
  vi.useFakeTimers()
  const { target, scrollToIndex, scrollToOffset } = fixture()
  // FlatList returns normally for an unmeasured hole below its high-water
  // mark: there is no onScrollToIndexFailed callback to trigger a correction.
  target.request('selected', { index: 75, animated: true, viewPosition: 0.35 })
  expect(scrollToIndex).toHaveBeenCalledWith({ index: 75, animated: false, viewPosition: 0.35 })
  expect(scrollToOffset).not.toHaveBeenCalled()
  target.register('selected', (receive) => receive({ x: 28, y: 4000, width: 346, height: 32 }))
  expect(scrollToOffset).toHaveBeenCalledWith({ offset: 3715.7, animated: true })
  vi.advanceTimersByTime(2000)
  expect(scrollToIndex).toHaveBeenCalledTimes(1)
  expect(scrollToOffset).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('uses the current key position after a prepend and completes even when the cell mounts after polling ends', () => {
  vi.useFakeTimers()
  const { target, scrollToIndex, scrollToOffset, move } = fixture()
  target.request('selected', { index: 75, animated: false })
  move(76)
  vi.advanceTimersByTime(2000)
  expect(scrollToIndex).toHaveBeenCalledTimes(8)
  expect(scrollToIndex).toHaveBeenLastCalledWith({ index: 76, animated: false })
  expect(vi.getTimerCount()).toBe(0)
  target.register('selected', (receive) => receive({ x: 28, y: 600, width: 346, height: 32 }))
  expect(scrollToOffset).toHaveBeenCalledWith({ offset: 490, animated: false })
  expect(scrollToIndex).toHaveBeenCalledTimes(8)
})

it.each([
  'cancel',
  'new target',
  'unmount',
] as const)('rejects stale asynchronous measurements after %s', (action) => {
  vi.useFakeTimers()
  const { target, scrollToOffset } = fixture()
  let finish: Parameters<MeasureTranscriptCell>[0] | undefined
  const remove = target.register('selected', (receive) => {
    finish = receive
  })
  target.request('selected', { index: 75, animated: false })
  if (action === 'cancel') target.cancel()
  if (action === 'new target') target.request('other', { index: 10, animated: false })
  if (action === 'unmount') remove()
  finish?.({ x: 28, y: 600, width: 346, height: 32 })
  expect(scrollToOffset).not.toHaveBeenCalled()
  target.cancel()
  vi.advanceTimersByTime(2000)
  expect(scrollToOffset).not.toHaveBeenCalled()
})

it('waits for nonzero cell layout and keeps a tall child header below overlay chrome', () => {
  vi.useFakeTimers()
  const { target, scrollToOffset } = fixture()
  let height = 0
  target.register('selected', (receive) => receive({ x: 28, y: 600, width: 346, height }))
  target.request('selected', { index: 75, animated: false, viewPosition: 0.35 })
  expect(scrollToOffset).not.toHaveBeenCalled()
  height = 1000
  target.cellLayout('selected')
  expect(scrollToOffset).toHaveBeenCalledWith({ offset: 490, animated: false })
  expect(vi.getTimerCount()).toBe(0)
})

it('drops an absent target and never measures unrelated mounted cells', () => {
  vi.useFakeTimers()
  const { target, scrollToOffset, move } = fixture()
  const unrelated = vi.fn()
  const remove = target.register('other', unrelated)
  target.request('selected', { index: 75, animated: false })
  move(undefined)
  vi.advanceTimersByTime(100)
  target.register('selected', (receive) => receive({ x: 28, y: 600, width: 346, height: 32 }))
  expect(scrollToOffset).not.toHaveBeenCalled()
  expect(unrelated).not.toHaveBeenCalled()
  remove()
})
