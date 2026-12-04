import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { type EffectCallback, type RefObject, useState } from 'react'
import type { SearchBarCommands } from 'react-native-screens'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

type NativeProps = {
  ref: RefObject<SearchBarCommands | null>
  hideWhenScrolling: boolean
  onChangeText: (event: { nativeEvent: { text: string } }) => void
  onCancelButtonPress: () => void
}
const native = vi.hoisted(() => ({ focused: true, setText: vi.fn() }))

vi.mock('expo-router', async () => {
  const { useEffect, useImperativeHandle, useRef } = await import('react')
  return {
    useFocusEffect: (effect: EffectCallback) =>
      useEffect(() => (native.focused ? effect() : undefined), [effect, native.focused]),
    Stack: {
      // An uncontrolled native field: UIKit may reset its text without a JS
      // change event when the retained screen's header is recreated.
      SearchBar: ({ ref, hideWhenScrolling, onChangeText, onCancelButtonPress }: NativeProps) => {
        const input = useRef<HTMLInputElement | null>(null)
        useImperativeHandle(ref, () => ({
          setText: (text) => {
            native.setText(text)
            if (input.current) input.current.value = text
          },
          blur: () => {},
          focus: () => {},
          clearText: () => {},
          toggleCancelButton: () => {},
          cancelSearch: () => {},
        }))
        return (
          <>
            <input
              ref={input}
              type="search"
              aria-label="Search tasks or ID"
              data-hide-when-scrolling={String(hideWhenScrolling)}
              onChange={(event) => onChangeText({ nativeEvent: { text: event.target.value } })}
            />
            <button
              type="button"
              onClick={() => {
                if (input.current) input.current.value = ''
                onCancelButtonPress()
              }}
            >
              Cancel
            </button>
          </>
        )
      },
    },
  }
})

const { ListSearchBar } = await import('./list-search-bar.ios')
function Search({ initialQuery = '' }: { initialQuery?: string }) {
  const [query, setQuery] = useState(initialQuery)
  return (
    <>
      <ListSearchBar query={query} onQueryChange={setQuery} />
      <output data-testid="filter">{query}</output>
    </>
  )
}
const field = () => screen.getByRole('searchbox') as HTMLInputElement
let frames: Map<number, FrameRequestCallback>
function nextFrame() {
  act(() => {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const callback of callbacks) callback(0)
  })
}
beforeEach(() => {
  frames = new Map()
  let frameId = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback)
    return frameId
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
})
afterEach(() => {
  cleanup()
  native.focused = true
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('restores the retained query into an empty native field on return and keeps it visible', () => {
  const view = render(<Search initialQuery="POD-123" />)
  nextFrame()
  native.focused = false
  view.rerender(<Search initialQuery="POD-123" />)
  field().value = ''
  native.setText.mockClear()
  native.focused = true
  view.rerender(<Search initialQuery="POD-123" />)
  nextFrame()
  expect(field().value).toBe('POD-123')
  expect(native.setText).toHaveBeenCalledWith('POD-123')
  expect(screen.getByTestId('filter').textContent).toBe('POD-123')
  expect(field().getAttribute('data-hide-when-scrolling')).toBe('false')
})

it('accepts native typing without rewriting the field or restarting restoration on every key', () => {
  render(<Search />)
  nextFrame()
  native.setText.mockClear()
  fireEvent.change(field(), { target: { value: 'POD-123' } })
  nextFrame()
  expect(screen.getByTestId('filter').textContent).toBe('POD-123')
  expect(native.setText).not.toHaveBeenCalled()
  expect(field().getAttribute('data-hide-when-scrolling')).toBe('false')
})

for (const clear of ['clear button', 'Cancel'] as const)
  it(`clears the filter through ${clear} without a queued return restoring stale text`, () => {
    const view = render(<Search initialQuery="POD-123" />)
    nextFrame()
    native.focused = false
    view.rerender(<Search initialQuery="POD-123" />)
    native.focused = true
    view.rerender(<Search initialQuery="POD-123" />)
    // Clear before the pending native restoration frame runs.
    if (clear === 'Cancel') fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    else fireEvent.change(field(), { target: { value: '' } })
    nextFrame()
    expect(field().value).toBe('')
    expect(screen.getByTestId('filter').textContent).toBe('')
    expect(field().getAttribute('data-hide-when-scrolling')).toBe('true')
    native.focused = false
    view.rerender(<Search initialQuery="POD-123" />)
    native.focused = true
    view.rerender(<Search initialQuery="POD-123" />)
    nextFrame()
    expect(field().value).toBe('')
  })

it('applies route-driven query replacements and clears to the native field', () => {
  const onQueryChange = vi.fn()
  const view = render(<ListSearchBar query="POD-123" onQueryChange={onQueryChange} />)
  nextFrame()
  view.rerender(<ListSearchBar query="different task" onQueryChange={onQueryChange} />)
  expect(field().value).toBe('different task')
  view.rerender(<ListSearchBar query="" onQueryChange={onQueryChange} />)
  expect(field().value).toBe('')
  expect(onQueryChange).not.toHaveBeenCalled()
})

it('keeps an unfiltered native list eligible for tucked search after navigation', () => {
  const view = render(<Search />)
  nextFrame()
  native.focused = false
  view.rerender(<Search />)
  native.focused = true
  view.rerender(<Search />)
  nextFrame()
  expect(field().value).toBe('')
  expect(field().getAttribute('data-hide-when-scrolling')).toBe('true')
})
