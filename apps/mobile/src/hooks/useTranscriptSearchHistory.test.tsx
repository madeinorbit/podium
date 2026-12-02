import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SEARCH_HISTORY_PAUSE_MS, useTranscriptSearchHistory } from './useTranscriptSearchHistory'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const advance = () => act(() => vi.advanceTimersByTime(SEARCH_HISTORY_PAUSE_MS))
const options = () => ({
  identity: 'session-one',
  query: 'work',
  enabled: true,
  count: 80,
  moreAbove: true,
  loadingOlder: false,
  onLoadOlder: vi.fn(),
})

it('paces cached pages and waits for publication and the in-flight page to finish', () => {
  vi.useFakeTimers()
  const props = options()
  const view = renderHook(useTranscriptSearchHistory, { initialProps: props })
  expect(props.onLoadOlder).not.toHaveBeenCalled()
  advance()
  expect(props.onLoadOlder).toHaveBeenCalledTimes(1)
  view.rerender({ ...props, count: 160, loadingOlder: true })
  advance()
  expect(props.onLoadOlder).toHaveBeenCalledTimes(1)
  view.rerender({ ...props, count: 160 })
  expect(props.onLoadOlder).toHaveBeenCalledTimes(1)
  advance()
  expect(props.onLoadOlder).toHaveBeenCalledTimes(2)
  // An empty/failed page that clears loading must not retry itself forever.
  view.rerender({ ...props, count: 160, loadingOlder: true })
  view.rerender({ ...props, count: 160 })
  advance()
  expect(props.onLoadOlder).toHaveBeenCalledTimes(2)
  view.rerender({ ...props, count: 240, moreAbove: false })
  advance()
  expect(props.onLoadOlder).toHaveBeenCalledTimes(2)
})

it('cancels stale work when the query, session, Find visibility, or viewport changes', () => {
  vi.useFakeTimers()
  const props = options()
  const view = renderHook(useTranscriptSearchHistory, { initialProps: props })
  act(() => vi.advanceTimersByTime(SEARCH_HISTORY_PAUSE_MS - 1))
  view.rerender({ ...props, query: 'other' })
  act(() => vi.advanceTimersByTime(1))
  expect(props.onLoadOlder).not.toHaveBeenCalled()
  const next = vi.fn()
  view.rerender({ ...props, identity: 'session-two', onLoadOlder: next })
  advance()
  expect(props.onLoadOlder).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledTimes(1)
  view.rerender({ ...props, count: 160 })
  view.rerender({ ...props, count: 160, enabled: false })
  advance()
  expect(props.onLoadOlder).not.toHaveBeenCalled()
  view.rerender({ ...props, count: 160 })
  view.unmount()
  advance()
  expect(props.onLoadOlder).not.toHaveBeenCalled()
})

it('does no history work for an empty query or closed Find and can reopen after a failed page', () => {
  vi.useFakeTimers()
  const props = options()
  const view = renderHook(useTranscriptSearchHistory, { initialProps: { ...props, query: '  ' } })
  advance()
  expect(props.onLoadOlder).not.toHaveBeenCalled()
  view.rerender(props)
  advance()
  expect(props.onLoadOlder).toHaveBeenCalledTimes(1)
  view.rerender({ ...props, enabled: false })
  advance()
  view.rerender(props)
  advance()
  expect(props.onLoadOlder).toHaveBeenCalledTimes(2)
})
