import {
  forgetTranscriptPositions,
  setTranscriptAnchoringForTests,
} from '@podium/client-core/react/transcript-scroll'
import { asSessionId } from '@podium/model'
import { act, type ReactNode, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type UseTranscriptScrollResult, useTranscriptScroll } from './use-transcript-scroll'

let host: HTMLDivElement
let root: Root
let api: UseTranscriptScrollResult
let loadOlder = vi.fn()
let viewport = 400
let tail = 40
/** The feed's auto-margin spacer: content shorter than the pane sits at its end. */
let spacer = false
let heights = new Map<string, number>()
let observers: Array<{ notify: () => void; targets: Set<Element> }> = []
let clock = 0
const held = Array.from({ length: 12 }, (_, index) => `row-${index}`)

function rect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    left: 0,
    right: 500,
    width: 500,
    height,
    x: 0,
    y: top,
    toJSON() {},
  } as DOMRect
}

function Harness({
  keys = held,
  moreAbove = false,
  loadingOlder = false,
  active = true,
  sessionId = 'session-1',
  onFollowChange,
  aliases,
  lookupAnchorRow,
  renderStart = 0,
  prompts,
  detached,
}: {
  keys?: string[]
  moreAbove?: boolean
  loadingOlder?: boolean
  active?: boolean
  sessionId?: string
  onFollowChange?: (following: boolean) => void
  aliases?: Record<string, string[]>
  lookupAnchorRow?: (key: string) => number | undefined
  renderStart?: number
  prompts?: ReadonlySet<string>
  /** The shelf's prompt, kept out of flow at the head of the list. */
  detached?: string
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  api = useTranscriptScroll({
    sessionId: asSessionId(sessionId),
    scrollerRef,
    active,
    blockCount: keys.length,
    renderStart,
    stickyEnabled: prompts !== undefined,
    moreAbove,
    loadingOlder,
    loadOlder,
    rowsToRender: keys,
    onFollowChange,
    lookupAnchorRow,
  })
  return (
    <>
      <div
        data-scroller
        ref={api.setScrollerRef}
        onScroll={api.onScroll}
        onPointerUp={api.onPointerUp}
      >
        <div ref={api.setContentRef}>
          {keys.map((key, index) => (
            <div
              key={key}
              data-row-key={key}
              data-row-aliases={aliases?.[key] ? JSON.stringify(aliases[key]) : undefined}
              data-block={index}
              data-operator-prompt={prompts?.has(key) ? 'true' : undefined}
              data-pinnable={prompts?.has(key) ? 'true' : undefined}
              data-transcript-detached={key === detached ? '' : undefined}
            >
              {key}
            </div>
          ))}
        </div>
      </div>
      <textarea data-composer />
    </>
  )
}

const scroller = (): HTMLDivElement => host.firstElementChild as HTMLDivElement
const row = (key: string): HTMLElement => host.querySelector(`[data-row-key="${key}"]`)!
const top = (key: string): number => row(key).getBoundingClientRect().top

/** Reader input: a wheel notch and its scroll. By default the reader then stops
 *  (`scrollend`); `{ rest: false }` leaves the input in progress. */
function scrollTo(offset: number, { rest: stop = true }: { rest?: boolean } = {}): void {
  act(() => {
    scroller().dispatchEvent(
      new WheelEvent('wheel', { deltaY: offset - scroller().scrollTop, bubbles: true }),
    )
    scroller().scrollTop = offset
    scroller().dispatchEvent(new Event('scroll', { bubbles: true }))
  })
  if (stop) rest()
}

/** The reader's input and its momentum are over: the wheel's quiet period and
 *  the window for a movement still waiting for its event have passed. Tests
 *  that mock `performance.now` themselves keep their own clock. */
function rest(): void {
  clock += 1200
  act(() => scroller().dispatchEvent(new Event('scrollend')))
}

/** Browsers round scroll writes and clamp an old offset when the range shrinks. */
function useRoundedScrollOffsets(): void {
  const element = scroller()
  let offset = element.scrollTop
  const maximum = () => Math.max(0, Math.round(element.scrollHeight) - element.clientHeight)
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get() {
      offset = Math.max(0, Math.min(maximum(), offset))
      return offset
    },
    set(value: number) {
      offset = Math.max(0, Math.min(maximum(), Math.round(value)))
    },
  })
}

function deliverScroll(): void {
  act(() => scroller().dispatchEvent(new Event('scroll', { bubbles: true })))
}

function renderHarness(node: ReactNode): void {
  act(() => root.render(node))
  // The browser delivers the initial/change observation after layout.
  resize()
}

function resize(): void {
  act(() => {
    for (const observer of observers) if (observer.targets.size > 0) observer.notify()
  })
}

it('lets native Find leave the tail without restoring the old anchor or requesting history', () => {
  renderHarness(<Harness moreAbove />)
  expect(api.atBottom).toBe(true)
  act(() => scroller().dispatchEvent(new Event('podium-transcript-find-start')))
  expect(api.atBottom).toBe(false)
  act(() => {
    scroller().scrollTop = 0
    scroller().dispatchEvent(new Event('scroll', { bubbles: true }))
  })
  resize()
  expect(scroller().scrollTop).toBe(0)
  expect(loadOlder).not.toHaveBeenCalled()
})

it('takes End in the feed as Jump to bottom; a nested scroller or a field keeps its own (POD-9202)', () => {
  renderHarness(<Harness />)
  scrollTo(320)
  expect(api.atBottom).toBe(false)
  const press = (target: Element) => {
    const event = new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })
    act(() => target.dispatchEvent(event))
    return event.defaultPrevented
  }
  const nested = document.createElement('pre')
  nested.style.overflowY = 'auto'
  Object.defineProperty(nested, 'scrollHeight', { value: 500 })
  Object.defineProperty(nested, 'clientHeight', { value: 100 })
  row('row-3').appendChild(nested)
  const field = document.createElement('input')
  row('row-4').appendChild(field)
  expect(press(nested)).toBe(false)
  expect(press(field)).toBe(false)
  expect(api.atBottom).toBe(false)
  expect(scroller().scrollTop).toBe(320)
  // The feed's End: following, the tail written at once, no native scroll
  // left for an anchor hold to cancel.
  expect(press(row('row-1'))).toBe(true)
  deliverScroll()
  expect(api.atBottom).toBe(true)
  expect(scroller().scrollTop).toBe(scroller().scrollHeight - scroller().clientHeight)
  // Shift+End selects; it stays the browser's.
  scrollTo(320)
  const select = new KeyboardEvent('keydown', {
    key: 'End',
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  })
  act(() => scroller().dispatchEvent(select))
  expect(select.defaultPrevented).toBe(false)
  // A press in the feed's text focuses nothing: End then goes to the page.
  const pressIn = (target: Element) =>
    act(() => target.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  pressIn(host.querySelector('[data-composer]')!)
  expect(press(document.body)).toBe(false)
  expect(api.atBottom).toBe(false)
  pressIn(row('row-2'))
  expect(press(document.body)).toBe(true)
  deliverScroll()
  expect(api.atBottom).toBe(true)
  // The press holds while the listeners are set up again in between.
  scrollTo(320)
  pressIn(row('row-2'))
  renderHarness(<Harness active={false} />)
  renderHarness(<Harness />)
  scrollTo(320)
  expect(press(document.body)).toBe(true)
  deliverScroll()
  expect(api.atBottom).toBe(true)
})

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  clock = 0
  const realNow = performance.now.bind(performance)
  vi.spyOn(performance, 'now').mockImplementation(() => realNow() + clock)
  viewport = 400
  tail = 40
  spacer = false
  heights = new Map()
  observers = []
  loadOlder = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      targets = new Set<Element>()
      constructor(callback: ResizeObserverCallback) {
        observers.push({
          targets: this.targets,
          notify: () =>
            callback(
              [...this.targets].map(
                (target) =>
                  ({
                    target,
                    contentRect: target.getBoundingClientRect(),
                  }) as ResizeObserverEntry,
              ),
              this as unknown as ResizeObserver,
            ),
        })
      }
      observe(element: Element) {
        this.targets.add(element)
      }
      unobserve(element: Element) {
        this.targets.delete(element)
      }
      disconnect() {
        this.targets.clear()
      }
    },
  )
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute('data-scroller') ? viewport : 0
  })
  const contentHeight = (scroller: HTMLElement) =>
    [...scroller.querySelectorAll<HTMLElement>('[data-block]')].reduce(
      (sum, el) => sum + (heights.get(el.dataset.rowKey!) ?? 100),
      tail,
    )
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (!this.hasAttribute('data-scroller')) return 0
    return spacer ? Math.max(viewport, contentHeight(this)) : contentHeight(this)
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.hasAttribute('data-scroller')) return rect(0, viewport)
    const parent = this.closest<HTMLElement>('[data-scroller]')
    if (!parent) return rect(0, 0)
    let offset = -parent.scrollTop
    if (spacer) offset += Math.max(0, viewport - contentHeight(parent))
    for (const element of parent.querySelectorAll<HTMLElement>('[data-block]')) {
      const height = heights.get(element.dataset.rowKey!) ?? 100
      if (element === this) return rect(offset, height)
      offset += height
    }
    return rect(0, 0)
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  forgetTranscriptPositions()
  host.remove()
  window.getSelection()?.removeAllRanges()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('transcript scrolling', () => {
  it('keeps composer focus without scrolling for keyboard viewport resizes at the tail', () => {
    renderHarness(<Harness />)
    expect(scroller().scrollTop).toBe(840)
    const textarea = host.querySelector('textarea')!
    act(() => textarea.focus())
    const offset = vi.spyOn(scroller(), 'scrollTop', 'set')
    scroller().scrollTo = vi.fn()
    scroller().scrollIntoView = vi.fn()
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    const blur = vi.spyOn(HTMLElement.prototype, 'blur')
    viewport = 220
    resize()
    resize()
    act(() => scroller().dispatchEvent(new Event('scroll', { bubbles: true })))
    viewport = 260
    act(() => scroller().dispatchEvent(new Event('scroll', { bubbles: true })))
    resize()
    expect(document.activeElement).toBe(textarea)
    expect(scroller().scrollTop).toBe(840)
    expect(offset).not.toHaveBeenCalled()
    expect(scroller().scrollTo).not.toHaveBeenCalled()
    expect(scroller().scrollIntoView).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
    expect(blur).not.toHaveBeenCalled()
    expect(api.atBottom).toBe(true)
  })

  it('waits for a focused composer only while the visual viewport (keyboard) changes', () => {
    const visual = new EventTarget()
    vi.stubGlobal('visualViewport', visual)
    renderHarness(<Harness />)
    const textarea = host.querySelector('textarea')!
    act(() => textarea.focus())
    // A pane resize with no keyboard transition keeps the tail at once.
    viewport = 300
    resize()
    expect(scroller().scrollTop).toBe(940)
    // The keyboard opening resizes the visual viewport first: wait for a row change.
    act(() => visual.dispatchEvent(new Event('resize')))
    viewport = 220
    resize()
    expect(scroller().scrollTop).toBe(940)
    expect(document.activeElement).toBe(textarea)
  })

  it('continues following real content growth while the composer is focused', () => {
    renderHarness(<Harness />)
    const textarea = host.querySelector('textarea')!
    act(() => textarea.focus())
    viewport = 220
    resize()
    heights.set('row-0', 150)
    resize()
    expect(scroller().scrollTop).toBe(1070)
    expect(document.activeElement).toBe(textarea)
    expect(api.atBottom).toBe(true)
  })

  it('does not re-anchor for keyboard viewport and content padding changes', () => {
    renderHarness(<Harness />)
    const textarea = host.querySelector('textarea')!
    act(() => textarea.focus())
    const offset = vi.spyOn(scroller(), 'scrollTop', 'set')
    viewport = 220
    tail = 6
    act(() => scroller().dispatchEvent(new Event('scroll', { bubbles: true })))
    resize()
    resize()
    expect(document.activeElement).toBe(textarea)
    expect(scroller().scrollTop).toBe(840)
    expect(offset).not.toHaveBeenCalled()
    expect(api.atBottom).toBe(true)
  })

  it('preserves a reading anchor through net-zero row reflows while the composer is focused', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    const textarea = host.querySelector('textarea')!
    act(() => textarea.focus())
    heights.set('row-0', 150)
    heights.set('row-11', 50)
    resize()
    expect(scroller().scrollTop).toBe(370)
    expect(top('row-3')).toBe(-20)
    expect(document.activeElement).toBe(textarea)
    expect(api.atBottom).toBe(false)
  })

  it('holds the reader when a row above it goes while the composer is focused', async () => {
    renderHarness(<Harness />)
    scrollTo(320)
    expect(top('row-4')).toBe(80)
    const textarea = host.querySelector('textarea')!
    act(() => textarea.focus())
    // A history page replaces the loading row: it leaves with no resize entry
    // of its own, only a shorter content box, as keyboard chrome would.
    await act(async () => root.render(<Harness keys={held.slice(1)} />))
    resize()
    expect(top('row-4')).toBe(80)
    expect(scroller().scrollTop).toBe(220)
    expect(document.activeElement).toBe(textarea)
  })

  it('opens and reconciles new row identities without reading geometry during a commit', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
    const viewportReads = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get')
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    act(() => root.render(<Harness />))
    expect(height).not.toHaveBeenCalled()
    expect(viewportReads).not.toHaveBeenCalled()
    expect(bounds).not.toHaveBeenCalled()
    resize()
    expect(scroller().scrollTop).toBe(840)
    height.mockClear()
    viewportReads.mockClear()
    bounds.mockClear()
    act(() => root.render(<Harness keys={[...held]} />))
    expect(height).not.toHaveBeenCalled()
    expect(viewportReads).not.toHaveBeenCalled()
    expect(bounds).not.toHaveBeenCalled()
    resize()
    expect(scroller().scrollTop).toBe(840)
  })

  it('observes a streamed row as it mounts instead of every loaded row again', async () => {
    renderHarness(<Harness />)
    const observe = vi.spyOn(ResizeObserver.prototype, 'observe')
    const unobserve = vi.spyOn(ResizeObserver.prototype, 'unobserve')
    await act(async () => root.render(<Harness keys={[...held, 'row-12']} />))
    const content = scroller().firstElementChild
    expect(observe.mock.calls.map(([target]) => target)).toEqual(
      expect.arrayContaining([content, row('row-12')]),
    )
    expect(observe).toHaveBeenCalledTimes(2)
    await act(async () => root.render(<Harness keys={held.slice(1)} />))
    expect(
      unobserve.mock.calls.map(([target]) => (target as HTMLElement).dataset.rowKey).sort(),
    ).toEqual(['row-0', 'row-12'])
    expect(observe).toHaveBeenCalledTimes(3)
    resize()
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewport)
  })

  it('does not request history from a browser clamp after a page becomes short', () => {
    renderHarness(<Harness moreAbove />)
    scrollTo(820)
    expect(loadOlder).not.toHaveBeenCalled()
    act(() => {
      // Model the browser clamping the offset before ResizeObserver/event delivery.
      scroller().scrollTop = 0
      root.render(<Harness keys={held.slice(0, 2)} moreAbove />)
    })
    act(() => scroller().dispatchEvent(new Event('scroll', { bubbles: true })))
    expect(loadOlder).not.toHaveBeenCalled()
    expect(api.atBottom).toBe(false)
    act(() => scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })))
    expect(loadOlder).toHaveBeenCalledTimes(1)
  })
  it.each([
    'wheel',
    'touch',
    'keyboard',
  ])('requests history from %s input at the top even when the loaded page cannot scroll', (input) => {
    const keys = held.slice(0, 2)
    const moveUp = () => {
      if (input === 'wheel') {
        scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }))
      } else if (input === 'keyboard') {
        scroller().dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }))
      } else {
        scroller().dispatchEvent(
          Object.assign(new Event('touchstart', { bubbles: true }), {
            touches: [{ clientY: 100 }],
          }),
        )
        scroller().dispatchEvent(
          Object.assign(new Event('touchmove', { bubbles: true }), { touches: [{ clientY: 160 }] }),
        )
      }
    }
    renderHarness(<Harness keys={keys} moreAbove />)
    expect(scroller().scrollHeight).toBeLessThan(viewport)
    expect(loadOlder).not.toHaveBeenCalled()
    act(moveUp)
    expect(loadOlder).toHaveBeenCalledTimes(1)
    expect(api.atBottom).toBe(false)
    // No scroll event is dispatched: a browser cannot move this short page.
    renderHarness(<Harness keys={keys} moreAbove loadingOlder />)
    act(moveUp)
    expect(loadOlder).toHaveBeenCalledTimes(1)
  })
  it('does not accumulate small fractional reflows into a visible drift', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    for (let index = 1; index <= 30; index++) {
      heights.set('row-0', 100 + index * 0.4)
      resize()
    }
    expect(top('row-3')).toBeCloseTo(-20)
  })

  describe('browser rounding and clamping', () => {
    it('keeps the reading row when shrinking content clamps the current offset', () => {
      renderHarness(<Harness moreAbove />)
      useRoundedScrollOffsets()
      scrollTo(820)
      heights.set('row-0', 50)
      expect(scroller().scrollTop).toBe(790)
      resize()
      deliverScroll()
      resize()
      expect(scroller().scrollTop).toBe(770)
      expect(top('row-8')).toBe(-20)
      expect(api.atBottom).toBe(false)
      expect(loadOlder).not.toHaveBeenCalled()
    })

    it('preserves pending reader movement below the new boundary without inventing a clamp', () => {
      renderHarness(<Harness />)
      useRoundedScrollOffsets()
      scrollTo(820)
      scroller().scrollTop = 720
      heights.set('row-0', 50)
      expect(scroller().scrollTop).toBe(720)
      resize()
      deliverScroll()
      expect(scroller().scrollTop).toBe(670)
      expect(top('row-8')).toBe(80)
      expect(api.atBottom).toBe(false)
    })

    it('keeps a new reading position established after a clamp correction', () => {
      renderHarness(<Harness />)
      useRoundedScrollOffsets()
      scrollTo(820)
      heights.set('row-0', 50)
      resize()
      deliverScroll()
      scrollTo(600)
      resize()
      deliverScroll()
      expect(scroller().scrollTop).toBe(600)
    })

    it.each([
      0.4, -0.4,
    ])('retains fractional corrections of %s through own and duplicate events', (step) => {
      renderHarness(<Harness />)
      useRoundedScrollOffsets()
      scrollTo(320)
      for (let index = 1; index <= 30; index++) {
        heights.set('row-0', 100 + index * step)
        heights.set('row-11', 100 - index * step)
        resize()
        deliverScroll()
        deliverScroll()
        resize()
        expect(Math.abs(top('row-3') + 20)).toBeLessThanOrEqual(0.5)
      }
      expect(api.atBottom).toBe(false)
    })

    it.each([
      'wheel',
      'keyboard',
      'offset',
      'block',
    ])('adopts %s navigation after a fractional correction', (input) => {
      renderHarness(<Harness />)
      useRoundedScrollOffsets()
      scrollTo(320)
      heights.set('row-0', 100.4)
      resize()
      if (input === 'wheel') scrollTo(480)
      else if (input === 'keyboard') {
        act(() =>
          scroller().dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
          ),
        )
        scroller().scrollTop = 480
      } else if (input === 'offset') act(() => api.scrollToOffset(480))
      else {
        scroller().scrollTo = (options) => {
          scroller().scrollTop = typeof options === 'number' ? options : (options?.top ?? 0)
        }
        act(() => api.scrollToBlock(6, { instant: true }))
      }
      deliverScroll()
      const position = scroller().scrollTop
      resize()
      deliverScroll()
      expect(scroller().scrollTop).toBe(position)
      expect(api.atBottom).toBe(false)
    })

    it('adopts browser navigation without wheel intent after a fractional correction', () => {
      renderHarness(<Harness />)
      useRoundedScrollOffsets()
      scroller().scrollTo = (options) => {
        scroller().scrollTop = typeof options === 'number' ? options : (options?.top ?? 0)
      }
      act(() => api.scrollToBlock(6, { instant: true }))
      deliverScroll()
      heights.set('row-0', 100.4)
      resize()
      scroller().scrollTop = 600
      deliverScroll()
      resize()
      expect(scroller().scrollTop).toBe(600)
    })

    it('does not retain unreachable movement as debt when the tail shrinks', () => {
      renderHarness(<Harness />)
      useRoundedScrollOffsets()
      scrollTo(820)
      tail = 0
      resize()
      deliverScroll()
      expect(scroller().scrollTop).toBe(800)
      tail = 200
      resize()
      expect(scroller().scrollTop).toBe(800)
      expect(api.atBottom).toBe(false)
    })

    it('retains a fractional reading position when its row is rekeyed', () => {
      renderHarness(<Harness />)
      useRoundedScrollOffsets()
      // row-3 is on the reading line.
      scrollTo(220)
      heights.set('row-0', 100.4)
      resize()
      renderHarness(
        <Harness
          keys={[...held.slice(0, 3), 'merged', ...held.slice(4)]}
          aliases={{ merged: ['row-3'] }}
        />,
      )
      for (let index = 2; index <= 30; index++) {
        heights.set('row-0', 100 + index * 0.4)
        resize()
        deliverScroll()
      }
      expect(Math.abs(top('merged') - 80)).toBeLessThanOrEqual(0.5)
      expect(api.atBottom).toBe(false)
    })

    it('clears fractional reading corrections when jumping back to newest', () => {
      renderHarness(<Harness />)
      useRoundedScrollOffsets()
      scrollTo(320)
      heights.set('row-0', 100.4)
      resize()
      act(() => api.jumpToBottom())
      deliverScroll()
      tail += 200
      resize()
      expect(scroller().scrollTop).toBe(1040)
      expect(api.atBottom).toBe(true)
    })
  })
  it('finds the retained item when prepending merges it into a differently keyed tool row', () => {
    // The merged row is the one on the reading line.
    heights.set('row-0', 400)
    heights.set('regrouped', 400)
    renderHarness(<Harness />)
    scrollTo(80)
    renderHarness(
      <Harness
        keys={['older-a', 'older-b', 'regrouped', ...held.slice(1)]}
        aliases={{ regrouped: ['older-tool', 'row-0'] }}
      />,
    )
    expect(scroller().scrollTop).toBe(280)
    expect(top('regrouped')).toBe(-80)
    expect(api.atBottom).toBe(false)
  })

  it('resolves a rekeyed anchor through the retained model without a DOM alias list', () => {
    heights.set('row-0', 400)
    heights.set('regrouped', 400)
    renderHarness(<Harness />)
    scrollTo(80)
    const lookupAnchorRow = vi.fn((key: string) => (key === 'row-0' ? 2 : undefined))
    renderHarness(
      <Harness
        keys={['older-a', 'older-b', 'regrouped', ...held.slice(1)]}
        lookupAnchorRow={lookupAnchorRow}
      />,
    )
    expect(lookupAnchorRow).toHaveBeenCalledWith('row-0')
    expect(scroller().scrollTop).toBe(280)
    expect(top('regrouped')).toBe(-80)
    expect(api.atBottom).toBe(false)
  })

  it('keeps reading intent when a host replaces its follow callback', () => {
    const first = vi.fn()
    const latest = vi.fn()
    renderHarness(<Harness onFollowChange={first} />)
    scrollTo(320)
    renderHarness(<Harness onFollowChange={latest} />)
    tail += 200
    resize()
    expect(api.atBottom).toBe(false)
    expect(scroller().scrollTop).toBe(320)
    act(() => api.jumpToBottom())
    expect(latest).toHaveBeenLastCalledWith(true)
  })

  it('opens at the tail and follows content and viewport resizing', () => {
    renderHarness(<Harness />)
    expect(scroller().scrollTop).toBe(840)
    tail += 100
    resize()
    expect(scroller().scrollTop).toBe(940)
    viewport -= 150
    resize()
    expect(scroller().scrollTop).toBe(1090)
    expect(api.atBottom).toBe(true)
    expect(scroller().style.overflowAnchor).toBe('none')
  })

  it('releases on the first wheel input, even before its scroll event or a live resize', () => {
    renderHarness(<Harness />)
    act(() => scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })))
    expect(api.atBottom).toBe(false)
    tail += 200
    resize()
    expect(scroller().scrollTop).toBe(840)
  })

  it('releases on an upward touch drag before streaming can steal it', () => {
    renderHarness(<Harness />)
    act(() => {
      scroller().dispatchEvent(
        Object.assign(new Event('touchstart', { bubbles: true }), { touches: [{ clientY: 100 }] }),
      )
      scroller().dispatchEvent(
        Object.assign(new Event('touchmove', { bubbles: true }), { touches: [{ clientY: 160 }] }),
      )
    })
    tail += 200
    resize()
    expect(api.atBottom).toBe(false)
    expect(scroller().scrollTop).toBe(840)
  })

  describe('an older offset at the first upward touch while following', () => {
    const touch = (type: string, clientY: number) =>
      scroller().dispatchEvent(
        Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY }] }),
      )

    it('returns to the tail it wrote, keeping the finger travel', () => {
      renderHarness(<Harness />)
      expect(scroller().scrollTop).toBe(840)
      // WebKit answers the tail write with an offset clamped to an older range,
      // and its scroll event has not arrived when the finger moves.
      scroller().scrollTop = 794
      act(() => {
        touch('touchstart', 100)
        touch('touchmove', 110)
      })
      expect(api.atBottom).toBe(false)
      expect(scroller().scrollTop).toBe(840)
    })

    it('leaves an offset the finger travel explains', () => {
      renderHarness(<Harness />)
      // The browser has already applied this move.
      scroller().scrollTop = 830
      act(() => {
        touch('touchstart', 100)
        touch('touchmove', 110)
      })
      expect(api.atBottom).toBe(false)
      expect(scroller().scrollTop).toBe(830)
    })

    it('does not act on a wheel notch', () => {
      renderHarness(<Harness />)
      scroller().scrollTop = 794
      act(() => scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })))
      expect(api.atBottom).toBe(false)
      expect(scroller().scrollTop).toBe(794)
    })

    it('does not act with browser anchoring', () => {
      setTranscriptAnchoringForTests(true)
      try {
        renderHarness(<Harness />)
        scroller().scrollTop = 794
        act(() => {
          touch('touchstart', 100)
          touch('touchmove', 110)
        })
        expect(api.atBottom).toBe(false)
        expect(scroller().scrollTop).toBe(794)
      } finally {
        setTranscriptAnchoringForTests(undefined)
      }
    })
  })

  it('requests older rows within two viewports of the mounted history edge', () => {
    renderHarness(<Harness moreAbove />)
    scrollTo(viewport * 2 - 20)
    expect(loadOlder).toHaveBeenCalledTimes(1)
    expect(api.atBottom).toBe(false)
  })

  it('preserves the reading anchor in the history-window commit before resize delivery', () => {
    renderHarness(<Harness moreAbove renderStart={1000} />)
    scrollTo(80)
    tail += 250
    act(() => root.render(<Harness keys={['older-a', 'older-b', ...held]} renderStart={998} />))
    expect(scroller().scrollTop).toBe(280)
    expect(top('row-0')).toBe(-80)
  })

  it.each([
    ['the controller holds', false],
    ['the browser anchors', true],
  ])('keeps a last turn shorter than the pane in place when history enters above it: %s (POD-9605)', (_, anchors) => {
    setTranscriptAnchoringForTests(anchors)
    try {
      spacer = true
      const last = ['last-prompt', 'last-answer']
      const steps = Array.from({ length: 12 }, (_, index) => `step-${index}`)
      // The whole turn sits below the line the reader is anchored on.
      for (const key of last) heights.set(key, 50)
      renderHarness(<Harness keys={last} moreAbove renderStart={20} />)
      expect(scroller().scrollTop).toBe(0)
      const reading = top('last-prompt')
      expect(reading).toBe(260)
      act(() => scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })))
      expect(loadOlder).toHaveBeenCalledTimes(1)
      // The page is in the log. The feed puts the first turn's prompt at the head
      // for the shelf: no height, out of flow, at the last turn's top edge.
      heights.set('first-prompt', 0)
      renderHarness(
        <Harness
          keys={['first-prompt', ...last]}
          detached="first-prompt"
          moreAbove
          renderStart={13}
        />,
      )
      expect(top('last-prompt')).toBe(reading)
      // The prepared rows enter, and that prompt joins the flow.
      heights.delete('first-prompt')
      renderHarness(<Harness keys={['first-prompt', ...steps, ...last]} renderStart={0} />)
      expect(top('last-prompt')).toBe(reading)
      expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewport)
    } finally {
      setTranscriptAnchoringForTests(undefined)
    }
  })

  it('keeps its anchor through loading-only commits until the actual older rows mount', () => {
    renderHarness(<Harness moreAbove />)
    scrollTo(80)
    const retained = row('row-0')
    expect(loadOlder).toHaveBeenCalledTimes(1)
    expect(top('row-0')).toBe(-80)
    renderHarness(<Harness moreAbove loadingOlder />)
    renderHarness(<Harness moreAbove keys={[...held]} />)
    tail += 250
    renderHarness(<Harness keys={['older-a', 'older-b', ...held]} />)
    expect(row('row-0')).toBe(retained)
    expect(top('row-0')).toBe(-80)
    expect(scroller().scrollTop).toBe(280)
    expect(api.atBottom).toBe(false)
    act(() => scroller().dispatchEvent(new Event('scroll', { bubbles: true })))
    expect(loadOlder).toHaveBeenCalledTimes(1)
  })

  it('anchors to the stable window shell when its rich row is folded away', () => {
    // Tall enough to be the row on the reading line.
    heights.set('row-0', 400)
    renderHarness(<Harness />)
    const rich = row('row-0')
    const shell = document.createElement('div')
    shell.dataset.transcriptRow = 'row-0'
    rich.replaceWith(shell)
    shell.append(rich)
    const original = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this !== shell) return original.call(this)
      const box = original.call(shell.firstElementChild ?? shell)
      return rect(box.top - 24, box.height)
    })
    scrollTo(80)
    rich.remove()
    shell.dataset.block = '0'
    shell.dataset.rowKey = 'row-0'
    resize()
    expect(scroller().scrollTop).toBe(80)
  })

  it('restores a prepend before the window chooses its buffer, without waiting for ResizeObserver', () => {
    renderHarness(<Harness />)
    scrollTo(80)
    act(() => root.render(<Harness keys={['older-a', 'older-b', ...held]} />))
    act(() => scroller().dispatchEvent(new Event('podium-transcript-layout')))
    expect(scroller().scrollTop).toBe(280)
    expect(top('row-0')).toBe(-80)
  })

  it('resolves a rekeyed window anchor to its shell rather than the inset rich body', () => {
    const lookupAnchorRow = () => 0
    heights.set('row-0', 400)
    heights.set('merged', 400)
    renderHarness(<Harness lookupAnchorRow={lookupAnchorRow} />)
    row('row-0').dataset.transcriptRow = 'row-0'
    scrollTo(80)
    act(() =>
      root.render(
        <Harness keys={['merged', ...held.slice(1)]} lookupAnchorRow={lookupAnchorRow} />,
      ),
    )
    const rich = row('merged')
    const shell = document.createElement('div')
    shell.dataset.transcriptRow = 'merged'
    rich.replaceWith(shell)
    shell.append(rich)
    const original = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === shell) return original.call(rich)
      const box = original.call(this)
      return this === rich ? rect(box.top + 24, box.height - 24) : box
    })
    resize()
    expect(scroller().scrollTop).toBe(80)
  })

  it('preserves the newer reading position when the reader moves during a page request', () => {
    renderHarness(<Harness moreAbove />)
    scrollTo(80)
    renderHarness(<Harness moreAbove loadingOlder />)
    scrollTo(320, { rest: false })
    renderHarness(<Harness keys={['older-a', 'older-b', ...held]} />)
    // Without browser anchoring the controller holds at once, during input.
    expect(scroller().scrollTop).toBe(520)
    expect(top('row-3')).toBe(-20)
    expect(loadOlder).toHaveBeenCalledTimes(1)
  })

  it('also preserves movement whose compositor scroll event has not arrived yet', () => {
    renderHarness(<Harness moreAbove />)
    scrollTo(80)
    scroller().scrollTop = 320
    renderHarness(<Harness keys={['older-a', 'older-b', ...held]} />)
    expect(scroller().scrollTop).toBe(520)
    expect(top('row-3')).toBe(-20)
  })

  it('compensates only reflow above the reader, independently of tail growth', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    heights.set('row-0', 175)
    tail += 900
    resize()
    expect(scroller().scrollTop).toBe(395)
    expect(top('row-3')).toBe(-20)
    expect(api.atBottom).toBe(false)
  })

  it('holds growth above the reader that input reads before its resize delivery', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    // An image above the reader decodes; the next wheel notch reads that layout
    // before the ResizeObserver reports it.
    heights.set('row-0', 175)
    act(() => scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })))
    expect(scroller().scrollTop).toBe(395)
    expect(top('row-3')).toBe(-20)
    resize()
    expect(scroller().scrollTop).toBe(395)
    // A net-zero reflow seen first by the notch's scroll event: the reader's own
    // 50 px step stays, the growth above is held.
    heights.set('row-1', 150)
    heights.set('row-11', 50)
    scroller().scrollTop = 345
    deliverScroll()
    expect(scroller().scrollTop).toBe(395)
    expect(top('row-3')).toBe(-20 + 50)
    resize()
    expect(scroller().scrollTop).toBe(395)
  })

  it('holds the row on the reading line when a row between it and the top edge grows', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    // row-3 is cut by the top edge; row-4 is on the reading line at 40 %.
    expect(top('row-4')).toBe(80)
    heights.set('row-3', 160)
    resize()
    expect(top('row-4')).toBe(80)
    expect(scroller().scrollTop).toBe(380)
  })

  it('keeps a pressed row in place while it grows, until the reader scrolls', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    act(() => row('row-3').dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })))
    heights.set('row-3', 300)
    resize()
    expect(scroller().scrollTop).toBe(320)
    expect(top('row-3')).toBe(-20)
    // After a scroll the row being read is held again.
    scrollTo(500)
    expect(top('row-4')).toBe(100)
    heights.set('row-3', 340)
    resize()
    expect(top('row-4')).toBe(100)
    expect(scroller().scrollTop).toBe(540)
  })

  it('does not resume follow merely because shrinking content comes near the reader', () => {
    renderHarness(<Harness />)
    scrollTo(820)
    tail = 20
    resize()
    expect(api.atBottom).toBe(false)
    tail += 200
    resize()
    expect(scroller().scrollTop).toBe(820)
  })

  it('resumes only when the reader scrolls to the actual tail, not a 70px band', () => {
    renderHarness(<Harness />)
    scrollTo(400)
    scrollTo(810)
    expect(api.atBottom).toBe(false)
    scrollTo(840)
    expect(api.atBottom).toBe(true)
    tail += 100
    resize()
    expect(scroller().scrollTop).toBe(940)
  })

  it('does not consume reader movement when a resize callback precedes its scroll event', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    act(() => scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: 520, bubbles: true })))
    scroller().scrollTop = 840
    resize()
    act(() => scroller().dispatchEvent(new Event('scroll', { bubbles: true })))
    expect(api.atBottom).toBe(true)
    tail += 100
    resize()
    expect(scroller().scrollTop).toBe(940)
  })

  it('jump and send follow later growth but allow an immediate escape', () => {
    renderHarness(<Harness />)
    scrollTo(200)
    act(() => api.jumpToBottom())
    expect(scroller().scrollTop).toBe(840)
    scrollTo(700)
    tail += 100
    resize()
    expect(scroller().scrollTop).toBe(700)
    act(() => api.pinToBottom())
    tail += 100
    resize()
    expect(scroller().scrollTop).toBe(1040)
  })

  it('keeps a hidden reader in place on activation and resets on conversation switch', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    renderHarness(<Harness active={false} />)
    tail += 200
    renderHarness(<Harness />)
    expect(scroller().scrollTop).toBe(320)
    expect(api.atBottom).toBe(false)
    renderHarness(<Harness sessionId="session-2" />)
    expect(scroller().scrollTop).toBe(1040)
    expect(api.atBottom).toBe(true)
  })

  it('puts the anchor back when a revealed scroller comes back at another offset', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    renderHarness(<Harness active={false} />)
    // WebKit can restore a display:none scroller to a stale offset on reveal.
    scroller().scrollTop = 0
    renderHarness(<Harness />)
    expect(scroller().scrollTop).toBe(320)
    expect(top('row-3')).toBe(-20)
    expect(api.atBottom).toBe(false)
  })

  it('restores a revealed reader even while a composer has focus', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    renderHarness(<Harness active={false} />)
    scroller().scrollTop = 0
    act(() => host.querySelector<HTMLTextAreaElement>('[data-composer]')!.focus())
    renderHarness(<Harness />)
    expect(top('row-3')).toBe(-20)
  })

  it('keeps a scroll the browser makes after the reveal has settled', async () => {
    renderHarness(<Harness />)
    scrollTo(320)
    renderHarness(<Harness active={false} />)
    renderHarness(<Harness />)
    await act(() => new Promise((done) => setTimeout(done, 100)))
    // Native Find moves the reader with no wheel or key on the scroller.
    act(() => {
      scroller().scrollTop = 600
      scroller().dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    tail += 50
    resize()
    expect(scroller().scrollTop).toBe(600)
  })

  it('releases follow for a small shelf-forwarded step up from the tail', () => {
    renderHarness(<Harness />)
    act(() => api.scrollBy(-5))
    expect(api.atBottom).toBe(false)
    tail += 100
    resize()
    expect(scroller().scrollTop).toBe(835)
  })

  it('returns an evicted reader to its row, and opens at the tail without one', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    act(() => root.unmount())
    root = createRoot(host)
    tail += 200
    renderHarness(<Harness keys={[...held, 'row-12']} />)
    expect(top('row-3')).toBe(-20)
    expect(api.atBottom).toBe(false)
    act(() => root.unmount())
    root = createRoot(host)
    renderHarness(<Harness keys={held.slice(6)} />)
    expect(api.atBottom).toBe(true)
    expect(scroller().scrollTop).toBe(440)
  })

  it('reopens an evicted follower at the tail', () => {
    renderHarness(<Harness />)
    act(() => root.unmount())
    root = createRoot(host)
    renderHarness(<Harness keys={[...held, 'row-12']} />)
    expect(api.atBottom).toBe(true)
    expect(scroller().scrollTop).toBe(940)
  })

  it('jumps to the tail at once from a focused composer, without a row change', () => {
    renderHarness(<Harness />)
    scrollTo(200)
    act(() => host.querySelector('textarea')!.focus())
    act(() => api.jumpToBottom())
    expect(scroller().scrollTop).toBe(840)
    expect(api.atBottom).toBe(true)
    expect(document.activeElement).toBe(host.querySelector('textarea'))
  })

  it('puts the tail back when the browser moves a follower away without input', () => {
    renderHarness(<Harness />)
    act(() => host.querySelector('textarea')!.focus())
    // WebKit's scrolling thread answers a tail write with an older clamped offset.
    act(() => {
      scroller().scrollTop = 300
      scroller().dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    expect(scroller().scrollTop).toBe(840)
    expect(api.atBottom).toBe(true)
    expect(loadOlder).not.toHaveBeenCalled()
  })

  it('keeps following when the end settles back a few pixels without upward input', () => {
    renderHarness(<Harness />)
    act(() => {
      scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true }))
      scroller().scrollTop = 834
      scroller().dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    expect(api.atBottom).toBe(true)
    tail += 100
    resize()
    expect(scroller().scrollTop).toBe(940)
  })

  it('routes minimap and shelf navigation through the same reading state', () => {
    renderHarness(<Harness />)
    act(() => api.scrollToOffset(320))
    tail += 100
    resize()
    expect(scroller().scrollTop).toBe(320)
    act(() => api.scrollBy(-100))
    expect(scroller().scrollTop).toBe(220)
    expect(api.atBottom).toBe(false)
  })

  it('jumps back to the pinned prompt, its top just under the edge', () => {
    renderHarness(<Harness prompts={new Set(['row-2'])} />)
    scrollTo(500)
    expect(api.pinnedBrief?.key).toBe('row-2')
    act(() => api.scrollToPinned())
    // row-2 starts at 200; the jump leaves a 12px margin above it.
    expect(scroller().scrollTop).toBe(188)
    expect(api.pinnedBrief).toBeNull()
    expect(api.atBottom).toBe(false)
  })

  it('pauses following for a transcript selection without replacing its text', () => {
    renderHarness(<Harness />)
    const text = row('row-8').firstChild!
    const range = document.createRange()
    range.selectNodeContents(text)
    const selection = window.getSelection()!
    act(() => {
      selection.removeAllRanges()
      selection.addRange(range)
      api.onPointerUp()
    })
    expect(selection.isCollapsed).toBe(false)
    expect(selection.rangeCount).toBe(1)
    expect(scroller().contains(selection.getRangeAt(0).commonAncestorContainer)).toBe(true)
    tail += 100
    resize()
    expect(api.atBottom).toBe(false)
    expect(scroller().scrollTop).toBe(840)
    expect(row('row-8').firstChild).toBe(text)
  })
})

it('centers the selected member when two commands share a row address', () => {
  renderHarness(<Harness />)
  const first = row('row-3'),
    second = row('row-6')
  first.dataset.block = '3'
  second.dataset.block = '3'
  first.dataset.transcriptMemberKey = 'first-command'
  second.dataset.transcriptMemberKey = 'second-command'
  act(() => api.scrollToBlock(3, { instant: true, memberKey: 'second-command' }))
  expect(top('row-6') + second.getBoundingClientRect().height / 2).toBe(viewport / 2)
  act(() => api.scrollToBlock(3, { instant: true, memberKey: 'first-command' }))
  expect(top('row-3') + first.getBoundingClientRect().height / 2).toBe(viewport / 2)
})

it('keeps a scrollbar drag where the thumb puts it, right after a hold', () => {
  renderHarness(<Harness />)
  scrollTo(320)
  const edge = scroller().getBoundingClientRect().right - 2
  act(() => {
    scroller().dispatchEvent(new MouseEvent('pointerdown', { clientX: edge, bubbles: true }))
  })
  // A page lands above the reader mid-drag; the controller holds it.
  heights.set('row-0', 700)
  resize()
  expect(scroller().scrollTop).toBe(920)
  // The thumb moves the view far at once: that is the reader's drag.
  act(() => {
    scroller().scrollTop = 20
    scroller().dispatchEvent(new Event('scroll', { bubbles: true }))
  })
  expect(scroller().scrollTop).toBe(20)
})

describe('with browser scroll anchoring', () => {
  beforeEach(() => setTranscriptAnchoringForTests(true))
  afterEach(() => setTranscriptAnchoringForTests(undefined))

  /** What an anchoring engine does in layout: the row it anchors keeps its place. */
  function browserHolds(growthAbove: number): void {
    scroller().scrollTop += growthAbove
    deliverScroll()
  }

  it('keeps a touch in progress across a render that re-binds the input listeners', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    const touch = (type: string, clientY?: number) =>
      act(() => {
        scroller().dispatchEvent(
          Object.assign(new Event(type, { bubbles: true }), {
            touches: clientY === undefined ? [] : [{ clientY }],
          }),
        )
      })
    touch('touchstart', 100)
    touch('touchmove', 110)
    // A history page mounting re-renders with new callbacks mid-touch.
    act(() => root.render(<Harness lookupAnchorRow={() => undefined} />))
    heights.set('row-0', 175)
    resize()
    expect(scroller().scrollTop).toBe(320)
    touch('touchend')
    rest()
    expect(scroller().scrollTop).toBe(395)
    expect(top('row-4')).toBe(80)
  })

  it('hands layout changes to the browser while reading and takes them back on follow', () => {
    renderHarness(<Harness />)
    const content = scroller().firstElementChild as HTMLElement
    expect(scroller().style.overflowAnchor).toBe('none')
    expect(content.hasAttribute('data-transcript-anchoring')).toBe(false)
    scrollTo(320)
    expect(scroller().style.overflowAnchor).toBe('auto')
    expect(content.hasAttribute('data-transcript-anchoring')).toBe(true)
    // The row on the reading line is the only anchor candidate.
    expect(host.querySelectorAll('[data-reading-anchor]')).toHaveLength(1)
    expect(row('row-4').hasAttribute('data-reading-anchor')).toBe(true)
    act(() => api.jumpToBottom())
    expect(scroller().style.overflowAnchor).toBe('none')
    expect(content.hasAttribute('data-transcript-anchoring')).toBe(false)
  })

  it('writes nothing for a change the browser holds, during input or at rest', () => {
    renderHarness(<Harness />)
    scrollTo(320, { rest: false })
    const writes = vi.spyOn(scroller(), 'scrollTop', 'set')
    heights.set('row-0', 175)
    act(() => {
      scroller().scrollTop += 75
    })
    writes.mockClear()
    resize()
    deliverScroll()
    rest()
    expect(writes).not.toHaveBeenCalled()
    expect(scroller().scrollTop).toBe(395)
    expect(top('row-4')).toBe(80)
    // At rest, too.
    heights.set('row-1', 150)
    browserHolds(50)
    writes.mockClear()
    resize()
    expect(writes).not.toHaveBeenCalled()
    expect(top('row-4')).toBe(80)
  })

  it('repairs at rest a change the browser did not hold, never during input', () => {
    renderHarness(<Harness />)
    scrollTo(320, { rest: false })
    // A suppressed adjustment (the anchor row removed or resized): the row moves.
    heights.set('row-0', 175)
    resize()
    expect(scroller().scrollTop).toBe(320)
    rest()
    expect(scroller().scrollTop).toBe(395)
    expect(top('row-4')).toBe(80)
    // At rest the repair lands in the same frame as the change.
    heights.set('row-1', 160)
    resize()
    expect(scroller().scrollTop).toBe(455)
    expect(top('row-4')).toBe(80)
  })

  it('does not undo reader movement whose scroll event a long frame delays', () => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    renderHarness(<Harness />)
    scrollTo(320, { rest: false })
    // The reader's next movement is applied; a long frame outlasts the quiet
    // period before its scroll event, and rows below resize meanwhile.
    act(() => {
      scroller().scrollTop = 200
    })
    now += 400
    tail += 30
    resize()
    expect(scroller().scrollTop).toBe(200)
    deliverScroll()
    expect(scroller().scrollTop).toBe(200)
    now += 1000
    rest()
    expect(scroller().scrollTop).toBe(200)
  })

  it('keeps a touch scroll whose event a blocked frame never delivered before a repair', () => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    renderHarness(<Harness />)
    scrollTo(320)
    const touch = (type: string, clientY?: number) =>
      act(() => {
        scroller().dispatchEvent(
          Object.assign(new Event(type, { bubbles: true }), {
            touches: clientY === undefined ? [] : [{ clientY }],
          }),
        )
      })
    touch('touchstart', 100)
    touch('touchmove', 150)
    act(() => {
      scroller().scrollTop = 270
    })
    touch('touchend')
    // The main thread is blocked for seconds; then a page lands above that the
    // browser does not hold, before the scroll event for the reader's 50 px.
    now += 4000
    heights.set('row-0', 400)
    resize()
    expect(scroller().scrollTop).toBe(570)
    expect(top('row-4')).toBe(130)
  })

  it('keeps a touch step that cancels a held change in the offset', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    const before = top('row-4')
    const touch = (type: string, clientY?: number) =>
      act(() => {
        scroller().dispatchEvent(
          Object.assign(new Event(type, { bubbles: true }), {
            touches: clientY === undefined ? [] : [{ clientY }],
          }),
        )
      })
    touch('touchstart', 100)
    touch('touchmove', 150)
    // A long task: a row above grows 50 px and the browser holds it, while the
    // compositor applies the reader's held-back 50 px step up in the same
    // layout. The offset ends where it was, with no scroll event.
    heights.set('row-0', 150)
    resize()
    touch('touchend')
    rest()
    expect(scroller().scrollTop).toBe(320)
    expect(top('row-4')).toBe(before + 50)
  })

  it('keeps the reader scroll that arrives in the same frame as a held change', () => {
    renderHarness(<Harness />)
    scrollTo(320, { rest: false })
    // One wheel notch up while a page lands above; the browser holds the row,
    // so the scroll event carries both the input and the adjustment.
    act(() => {
      scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -50, bubbles: true }))
    })
    heights.set('row-0', 200)
    act(() => {
      scroller().scrollTop = 320 - 50 + 100
      scroller().dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    resize()
    rest()
    expect(scroller().scrollTop).toBe(370)
    expect(top('row-4')).toBe(130)
  })

  it('keeps a held change smaller than the wheel notch it came with', () => {
    renderHarness(<Harness />)
    scrollTo(320, { rest: false })
    act(() => {
      scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }))
    })
    // A row above grows by 40 px and the browser holds it: the notch's 100 px
    // and the 40 px adjustment arrive as one 60 px scroll.
    heights.set('row-0', 140)
    act(() => {
      scroller().scrollTop = 320 - 100 + 40
      scroller().dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    resize()
    rest()
    expect(scroller().scrollTop).toBe(260)
    expect(top('row-4')).toBe(180)
  })

  it('repairs at rest a change the browser missed in the frame of a wheel notch', () => {
    renderHarness(<Harness />)
    scrollTo(320, { rest: false })
    act(() => {
      scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }))
    })
    // A row above shrinks in the same frame; the scroll is the notch alone.
    heights.set('row-0', 50)
    act(() => {
      scroller().scrollTop = 220
      scroller().dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    resize()
    expect(scroller().scrollTop).toBe(220)
    rest()
    expect(scroller().scrollTop).toBe(170)
    expect(top('row-4')).toBe(180)
  })

  it('repairs a rewrap at rest that the browser scrolls for but does not hold', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    // A width change rewraps a row above. No engine anchors a rewrap; the
    // browser's own scroll is not the row's displacement, and no input
    // explains the rest.
    heights.set('row-0', 40)
    scroller().scrollTop = 280
    deliverScroll()
    resize()
    expect(scroller().scrollTop).toBe(260)
    expect(top('row-4')).toBe(80)
  })

  it('takes back a rest repair when input starts in the frame the rest timer fires', () => {
    renderHarness(<Harness />)
    scrollTo(320, { rest: false })
    heights.set('row-0', 175)
    resize()
    expect(top('row-4')).toBe(155)
    const touch = (type: string, clientY?: number) =>
      act(() => {
        scroller().dispatchEvent(
          Object.assign(new Event(type, { bubbles: true }), {
            touches: clientY === undefined ? [] : [{ clientY }],
          }),
        )
      })
    // The rest timer repairs; a touch lands before that frame is painted.
    rest()
    expect(scroller().scrollTop).toBe(395)
    touch('touchstart', 100)
    // The reader starts from what they saw, and the repair is not carried on.
    expect(scroller().scrollTop).toBe(320)
    expect(top('row-4')).toBe(155)
    touch('touchend')
    rest()
    expect(scroller().scrollTop).toBe(320)
    expect(top('row-4')).toBe(155)
  })

  it('drops a pending rest repair when new input starts before rest', () => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    renderHarness(<Harness />)
    scrollTo(320, { rest: false })
    heights.set('row-0', 175)
    resize()
    expect(scroller().scrollTop).toBe(320)
    // A key press after the wheel's quiet period, before the timer: new input.
    now += 400
    act(() => {
      scroller().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    })
    now += 1000
    rest()
    expect(scroller().scrollTop).toBe(320)
    expect(top('row-4')).toBe(155)
  })

  it('waits for rest even with a page the browser missed during input', () => {
    renderHarness(<Harness />)
    scrollTo(320, { rest: false })
    expect(top('row-4')).toBe(80)
    // A page lands above the reader and the browser does not adjust for it.
    // Only the top edge is written during input on this path.
    heights.set('row-0', 700)
    resize()
    expect(scroller().scrollTop).toBe(320)
    rest()
    expect(scroller().scrollTop).toBe(920)
    expect(top('row-4')).toBe(80)
  })

  it('holds a prepend at the top edge, where no engine anchors', () => {
    renderHarness(<Harness moreAbove />)
    scrollTo(0, { rest: false })
    expect(loadOlder).toHaveBeenCalled()
    const reading = top('row-1')
    renderHarness(<Harness keys={['older-a', 'older-b', ...held]} moreAbove />)
    expect(scroller().scrollTop).toBe(200)
    expect(top('row-1')).toBe(reading)
  })

  it('leaves a browser scroll without input where it lands (native Find, focus)', () => {
    renderHarness(<Harness />)
    scrollTo(320)
    act(() => {
      scroller().scrollTop = 600
    })
    deliverScroll()
    heights.set('row-0', 120)
    browserHolds(20)
    resize()
    expect(scroller().scrollTop).toBe(620)
  })
})
