import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useMemo, useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TranscriptWindowRow, transcriptGeometry, useTranscriptWindow } from './TranscriptWindow'

let host: HTMLDivElement, root: Root, top = 0
let frames: FrameRequestCallback[], rowHeight = 80, width = 600, height = 400
let observers: ResizeObserverCallback[] = []
let currentWindow: ReturnType<typeof useTranscriptWindow>
const rect = (y: number, height: number) => ({ top: y, bottom: y + height, height, width: 600, left: 0, right: 600, x: 0, y, toJSON() {} })
function Fixture({ count = 1000, operator = false, mode = '', boundary = '', boundaryAt = 600, prose = 'retained prose', open = 0, duplicate, ghost, images = false, head = false, detach = false, promptAt, from = 0 }: { count?: number; operator?: boolean; mode?: string; boundary?: string; boundaryAt?: number; prose?: string; open?: number; duplicate?: number; ghost?: number; images?: boolean; head?: boolean; detach?: boolean; promptAt?: number; from?: number }) {
  const scroll = useRef<HTMLDivElement | null>(null)
  const keys = useMemo(() => Array.from({ length: count - from }, (_, index) => `row-${from + index}`), [count, from])
  // A second row under an existing key, as the feed's preview seed is while its
  // item has already landed on the transcript (POD-9066). A ghost is a key the
  // window is given before any row registers under it.
  const ordered = useMemo(() => {
    const list = duplicate === undefined ? keys : [...keys, `row-${duplicate}`]
    const withHead = head ? ['row--1', ...list] : list
    return ghost === undefined ? withHead : [...withHead.slice(0, ghost), 'ghost', ...withHead.slice(ghost)]
  }, [keys, duplicate, ghost, head])
  const windowing = useTranscriptWindow(ordered, scroll, mode, open)
  currentWindow = windowing
  const row = (key: string, index: number, reactKey = key) => <TranscriptWindowRow key={reactKey} rowKey={key} index={index} window={windowing} geometryKey={index === boundaryAt ? boundary : undefined} detached={detach && index === 0} prompt={index === promptAt}>
    {remounted => <div data-message data-operator-prompt={operator && index === 0 ? 'true' : undefined} data-arrived={!remounted ? '' : undefined}><p>{key} {prose}</p><button aria-expanded="false">Details</button>{images && index === 1 && <img alt="" src="/sized.png" width="10" height="10" />}{images && index === 2 && <img alt="" src="/unsized.png" />}{images && index === 3 && <span data-transcript-sized=""><img alt="" src="/framed.png" /></span>}</div>}
  </TranscriptWindowRow>
  return <div ref={scroll} data-scroller>
    {/* A row that enters above every other: the pinned prompt, an older page. */}
    {head && row('row--1', -1)}
    {keys.map((key, index) => row(key, from + index))}
    {duplicate !== undefined && row(`row-${duplicate}`, count, 'duplicate')}
  </div>
}
const paint = () => act(() => { const pending = frames; frames = []; pending.forEach(callback => callback(0)) })
const scroll = (value: number) => {
  top = value
  host.querySelector('[data-scroller]')!.dispatchEvent(new Event('scroll'))
  paint()
}
/** The scroller's width changes (or the pane hides at 0) and its observers run. */
const resize = (next: number, nextHeight = height) => {
  width = next; height = nextHeight
  act(() => observers.forEach(callback => callback([], {} as ResizeObserver)))
}
const richRows = () => host.querySelectorAll('[data-message]').length
beforeEach(() => {
  top = 0; frames = []; rowHeight = 80; width = 600; height = 400; observers = []
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
    const key = this.dataset.transcriptRow
    const index = key ? Number(key.slice(4)) : undefined
    const height = this.hasAttribute('data-transcript-placeholder') ? Number.parseFloat(this.style.height) : rowHeight
    return rect(index === undefined ? 0 : index * rowHeight - top, index === undefined ? 400 : height) as DOMRect
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  const style = getComputedStyle
  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(node => node.hasAttribute('data-transcript-row')
    ? { height: node.hasAttribute('data-transcript-placeholder') ? (node as HTMLElement).style.height : `${rowHeight}px` } as CSSStyleDeclaration : style(node))
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { observers.push(callback) }
    observe() {} disconnect() {} unobserve() {}
  })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  act(() => root.render(<Fixture />))
})
afterEach(() => {
  document.getSelection()?.removeAllRanges()
  act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals()
  vi.useRealTimers()
})
it('retains exact shells and only the viewport buffer of rich message DOM, even after large jumps', () => {
  expect(host.querySelectorAll('[data-message]').length).toBeLessThan(25)
  const shell = host.querySelector('[data-transcript-row="row-0"]')
  scroll(40_000)
  expect(host.querySelector('[data-transcript-row="row-500"] [data-message]')).not.toBeNull()
  expect(host.querySelectorAll('[data-message]').length).toBeLessThan(40)
  expect(host.querySelector('[data-transcript-row="row-0"]')).toBe(shell)
  expect((shell as HTMLElement).style.height).toBe('80px')
  expect(shell?.querySelector('[hidden="until-found"]')?.textContent).toContain('row-0 retained prose')
  scroll(0)
  expect(shell?.querySelector('[data-message]')).not.toBeNull()
  expect(shell?.querySelector('[data-arrived]')).toBeNull()
})
it('preserves the complete multirow selection and copy text when it leaves the viewport', () => {
  const first = host.querySelector('[data-transcript-row="row-1"] p')!.firstChild!
  const last = host.querySelector('[data-transcript-row="row-6"] p')!.firstChild!
  const range = document.createRange(); range.setStart(first, 0); range.setEnd(last, last.textContent!.length)
  const selection = document.getSelection()!; selection.removeAllRanges(); selection.addRange(range)
  const copied = selection.toString()
  scroll(40_000)
  expect(selection.toString()).toBe(copied)
  expect(first.isConnected && last.isConnected).toBe(true)
  expect(host.querySelector('[data-transcript-row="row-3"] [data-message]')).not.toBeNull()
  selection.removeAllRanges(); scroll(40_080)
  expect(host.querySelector('[data-transcript-row="row-3"] [data-message]')).toBeNull()
})
it('keeps focused and expanded controls alive while other distant rows unmount', () => {
  const focused = host.querySelector('[data-transcript-row="row-2"] button') as HTMLButtonElement
  focused.focus()
  host.querySelector('[data-transcript-row="row-4"] button')!.setAttribute('aria-expanded', 'true')
  scroll(40_000)
  expect(document.activeElement).toBe(focused)
  expect(host.querySelector('[data-transcript-row="row-4"] [data-message]')).not.toBeNull()
  expect(host.querySelector('[data-transcript-row="row-6"] [data-message]')).toBeNull()
})
it('materialises native Find and addressed search targets without discarding their text node', async () => {
  const shell = host.querySelector('[data-transcript-row="row-800"]')!
  const text = shell.querySelector('[hidden="until-found"]')!
  const range = document.createRange(); range.setStart(text.firstChild!, 0); range.setEnd(text.firstChild!, 7)
  document.getSelection()!.addRange(range)
  act(() => text.dispatchEvent(new Event('beforematch')))
  expect(shell.querySelector('[data-message]')).not.toBeNull()
  expect(text.isConnected).toBe(true)
  const other = host.querySelector('[data-transcript-row="row-600"]')!
  act(() => other.dispatchEvent(new Event('podium-transcript-reveal', { bubbles: true })))
  expect(other.querySelector('[data-message]')).not.toBeNull()
  expect(host.querySelector('[data-transcript-row="row-599"] [data-message]')).not.toBeNull()
  expect(host.querySelector('[data-transcript-row="row-601"] [data-message]')).not.toBeNull()
  await act(async () => { await Promise.resolve() })
})
it('makes Select All include every loaded message before native selection and copy', () => {
  act(() => root.render(<Fixture key="select-all" count={100} />))
  act(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true })))
  expect(host.querySelectorAll('[data-message]')).toHaveLength(100)
  const range = document.createRange(); range.selectNodeContents(host)
  document.getSelection()!.addRange(range)
  scroll(6_000)
  expect(document.getSelection()!.toString()).toContain('row-99 retained prose')
  document.getSelection()!.removeAllRanges(); scroll(6_080)
  expect(host.querySelectorAll('[data-message]').length).toBeLessThan(40)
})

it('unmounts automatically unfolded runs while preserving deliberate user-opened state', () => {
  const automatic = host.querySelector('[data-transcript-row="row-4"] [data-message]')!
  automatic.setAttribute('data-transcript-run-view', '')
  automatic.setAttribute('data-open', 'true')
  automatic.querySelector('button')!.setAttribute('data-transcript-run-toggle', '')
  automatic.querySelector('button')!.setAttribute('aria-expanded', 'true')
  host.querySelector('[data-transcript-row="row-6"] [data-message]')!.setAttribute('data-transcript-retain', '')
  scroll(40_000)
  expect(host.querySelector('[data-transcript-row="row-4"] [data-message]')).toBeNull()
  expect(host.querySelector('[data-transcript-row="row-6"] [data-message]')).not.toBeNull()
})

it('transfers a native Find range committed in inert text to the restored message', async () => {
  const shell = host.querySelector('[data-transcript-row="row-600"]')!
  const text = shell.querySelector('[data-transcript-find-proxy]')!.firstChild!
  const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, 7)
  const selection = document.getSelection()!; selection.addRange(range)
  const matched = selection.toString()
  scroll(48_000)
  await act(async () => { await Promise.resolve() })
  expect(selection.toString()).toBe(matched)
  expect(selection.anchorNode?.parentElement?.closest('[data-message]')).not.toBeNull()
})

it('keeps the preceding prompt mounted after a jump deep into one long turn', () => {
  act(() => root.render(<Fixture key="operator" operator />))
  scroll(72_000)
  expect(host.querySelector('[data-transcript-row="row-0"] [data-message]')).not.toBeNull()
  expect(host.querySelector('[data-transcript-row="row-900"] [data-message]')).not.toBeNull()
  expect(host.querySelectorAll('[data-message]').length).toBeLessThan(40)
})
it('measures changed display geometry in the buffer and each stale shell when it mounts', () => {
  scroll(40_000)
  rowHeight = 120
  act(() => root.render(<Fixture mode="expanded" />))
  // No commit mounts the loaded transcript to measure it (POD-9017).
  expect(richRows()).toBeLessThan(40)
  paint()
  expect(richRows()).toBeLessThan(40)
  const far = host.querySelector('[data-transcript-row="row-0"]') as HTMLElement
  // A stale shell keeps its size until it enters the buffer.
  expect(far.style.height).toBe('80px')
  scroll(0)
  expect(far.querySelector('[data-message]')).not.toBeNull()
  scroll(40_000)
  expect(far.style.height).toBe('120px')
})

it('rewraps on a width change without mounting the loaded transcript', () => {
  scroll(40_000)
  rowHeight = 100
  resize(480)
  expect(richRows()).toBeLessThan(40)
  paint()
  expect(richRows()).toBeLessThan(40)
  expect((host.querySelector('[data-transcript-row="row-0"]') as HTMLElement).style.height).toBe('80px')
  // Rows that leave the buffer carry the height they had at the new width.
  scroll(30_000)
  expect((host.querySelector('[data-transcript-row="row-500"]') as HTMLElement).style.height).toBe('100px')
})

it('leaves every row alone while the pane is hidden and when it comes back', () => {
  scroll(40_000)
  const mounted = richRows()
  resize(0, 0)
  paint()
  resize(600, 400)
  expect(richRows()).toBe(mounted)
  paint()
  expect(richRows()).toBeLessThan(40)
})

it('ignores a font load that changes no mounted row', () => {
  const fonts = new EventTarget()
  Object.defineProperty(document, 'fonts', { value: fonts, configurable: true })
  try {
    act(() => root.render(<Fixture key="fonts" />))
    scroll(40_000)
    act(() => { fonts.dispatchEvent(new Event('loadingdone')) })
    expect(richRows()).toBeLessThan(40)
    rowHeight = 96
    act(() => { fonts.dispatchEvent(new Event('loadingdone')) })
    expect(richRows()).toBeLessThan(40)
    paint()
    expect(richRows()).toBeLessThan(40)
    expect((host.querySelector('[data-transcript-row="row-0"]') as HTMLElement).style.height).toBe('80px')
  } finally {
    Reflect.deleteProperty(document, 'fonts')
  }
})

it('reads a key without a row as no geometry, not as the window edge', () => {
  act(() => root.render(<Fixture key="ghost" count={100} ghost={25} />))
  scroll(1_920)
  for (const index of [24, 25, 26, 27, 28])
    expect(host.querySelector(`[data-transcript-row="row-${index}"] [data-message]`)).not.toBeNull()
})

it('measures a changed offscreen paging seam after its real content mounts', () => {
  scroll(40_000)
  rowHeight = 120
  act(() => root.render(<Fixture count={1001} boundary="new day/turn" />))
  paint()
  expect((host.querySelector('[data-transcript-row="row-600"]') as HTMLElement).style.height).toBe('120px')
  expect(host.querySelectorAll('[data-message]').length).toBeLessThan(40)
})

it('retains the resolved subpixel flow size rather than rounded deep-document rectangles', () => {
  const style = getComputedStyle
  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(node => node.hasAttribute('data-transcript-row')
    ? { height: '80.328' } as CSSStyleDeclaration : style(node))
  act(() => root.render(<Fixture key="subpixel" />))
  paint()
  expect((host.querySelector('[data-transcript-row="row-600"]') as HTMLElement).style.height).toBe('80.328125px')
})

it('preserves the matched occurrence when native Find repeats a word in one message', async () => {
  act(() => root.render(<Fixture key="repeated" prose="retained prose retained prose" />))
  const shell = host.querySelector('[data-transcript-row="row-600"]')!
  const text = shell.querySelector('[data-transcript-find-proxy]')!.firstChild!
  const start = text.textContent!.lastIndexOf('retained')
  const range = document.createRange(); range.setStart(text, start); range.setEnd(text, start + 8)
  const selection = document.getSelection()!; selection.addRange(range)
  scroll(48_000)
  await act(async () => { await Promise.resolve() })
  expect(selection.toString()).toBe('retained')
  expect(selection.anchorOffset).toBe(15)
})

it('preserves the menu Find range while excluding its proxy from search, then restores the buffer on close', () => {
  act(() => root.render(<Fixture key="menu-find" count={100} />))
  const earlier = host.querySelector('[data-transcript-row="row-60"]')!
  const text = earlier.querySelector('[data-transcript-find-proxy]')!.firstChild!
  act(() => text.parentElement!.dispatchEvent(new Event('beforematch')))
  expect(text.isConnected).toBe(true)
  expect(text.parentElement!.style.contentVisibility).toBe('hidden')
  expect(host.querySelectorAll('[data-message]')).toHaveLength(100)
  scroll(7_200)
  act(() => document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true })))
  paint()
  expect(earlier.querySelector('[data-message]')).toBeNull()
  expect(text.isConnected).toBe(false)
  expect(host.querySelectorAll('[data-message]').length).toBeLessThan(40)
})

it('preserves native Find ranges for its session, then returns to the buffer around the committed selection', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  act(() => root.render(<Fixture key="native-find" count={100} />))
  act(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true })))
  act(() => vi.runAllTimers())
  expect(host.querySelectorAll('[data-message]')).toHaveLength(100)
  scroll(4_000)
  expect(host.querySelectorAll('[data-message]')).toHaveLength(100)
  const text = host.querySelector('[data-transcript-row="row-50"] p')!.firstChild!
  const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, text.textContent!.length)
  const selection = document.getSelection()!; selection.addRange(range)
  const matched = selection.toString()
  act(() => document.dispatchEvent(new Event('selectionchange')))
  paint()
  expect(host.querySelectorAll('[data-message]').length).toBeLessThan(40)
  expect(selection.toString()).toBe(matched)
})

it('leaves app-handled Find in the buffer and releases an empty native Find on Escape', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  act(() => root.render(<Fixture key="empty-find" count={100} />))
  const handled = new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true })
  const prevent = (event: KeyboardEvent) => event.preventDefault()
  window.addEventListener('keydown', prevent)
  act(() => document.body.dispatchEvent(handled))
  window.removeEventListener('keydown', prevent)
  act(() => vi.runAllTimers())
  expect(host.querySelectorAll('[data-message]').length).toBeLessThan(25)
  act(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true })))
  act(() => vi.runAllTimers())
  expect(host.querySelectorAll('[data-message]')).toHaveLength(100)
  act(() => document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true })))
  paint()
  expect(host.querySelectorAll('[data-message]').length).toBeLessThan(25)
})

const rich = (index: number) => host.querySelector(`[data-transcript-row="row-${index}"] [data-message]`)
const shell = (index: number) => host.querySelector<HTMLElement>(`[data-transcript-row="row-${index}"]`)!

it('opens with only its newest rows rich and leaves older rows unmeasured until the reader nears them', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  top = 1000 * 80 - 400 // an open lands at the tail
  act(() => root.render(<Fixture key="open" open={16} />))
  // One small commit: the 16 newest rows; the rest deferred out of flow.
  expect(host.querySelectorAll('[data-message]').length).toBe(16)
  expect(rich(999)).not.toBeNull()
  expect(rich(984)).not.toBeNull()
  expect(rich(983)).toBeNull()
  expect(shell(983).style.height).toBe('0px')
  expect(shell(983).querySelector('button')).toBeNull()
  // Nothing grows by itself after the open: the scrollbar holds still.
  act(() => vi.runAllTimers())
  paint()
  act(() => vi.runAllTimers())
  expect(shell(983).style.height).toBe('0px')
  expect(rich(983)).toBeNull()
  // Coming near them draws, measures and folds them to exact shells.
  scroll(1000 * 80 - 400 - 1600)
  act(() => vi.runAllTimers())
  paint()
  expect(rich(975)).not.toBeNull()
  expect(rich(0)).toBeNull()
  expect(shell(0).style.height).toBe('0px')
  scroll(1000 * 80 - 400)
  act(() => vi.runAllTimers())
  paint()
  expect(shell(975).style.height).toBe('80px')
  expect(shell(975).querySelector('[hidden="until-found"]')?.textContent).toContain('row-975 retained prose')
})

it('restores the reading anchor before folding a deferred batch into shells', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  top = 18 * 80 - 400
  act(() => root.render(<Fixture key="backfill" count={18} open={16} />))
  scroll(2 * 80)
  const reader = rich(2)!
  const growing = shell(1)
  const scroller = host.querySelector('[data-scroller]')!
  // Simulate the nearest row growing above the reader by more than the
  // buffer when first measured. Rects are relative to top in this fixture.
  const style = vi.mocked(getComputedStyle).getMockImplementation()!
  let grew = false
  vi.mocked(getComputedStyle).mockImplementation(node => {
    if (node === growing && !grew) {
      grew = true
      top -= 2000
    }
    return style(node)
  })
  const waiting: boolean[] = []
  scroller.addEventListener('podium-transcript-layout', () => {
    // The controller restores the anchor. History can enter only once both
    // opening rows have heights.
    top = 2 * 80
    waiting.push(currentWindow.requestBackfill())
  })
  act(() => vi.runAllTimers())
  expect(grew).toBe(true)
  expect(waiting).toEqual([true, false])
  expect(reader.isConnected).toBe(true)
})

it('fills an offscreen gap one batch at a time when the reader pages past it', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  top = 100 * 80 - 400
  act(() => root.render(<Fixture key="head" count={100} open={16} />))
  // At the head the nearest deferred row is well outside the viewport.
  // Request the older page before the usual scroll refresh can run.
  top = 0
  expect(currentWindow.requestBackfill()).toBe(true)
  act(() => vi.runOnlyPendingTimers())
  expect(shell(83).style.height).toBe('80px')
  expect(shell(82).style.height).toBe('0px')
})

it('adds a deferred prompt to the offset table when it first draws', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  top = 100 * 80 - 400
  act(() => root.render(<Fixture key="deferred-prompt" count={100} open={16} operator />))
  const geometry = transcriptGeometry(host.querySelector('[data-scroller]'))!
  const before = geometry.read()!
  expect(before.prompts).toEqual([])
  expect(before.height(0)).toBe(0)
  scroll(0)
  act(() => vi.runAllTimers())
  paint()
  const after = geometry.read()!
  expect(after.prompts).toEqual([0])
  expect(after.height(0)).toBe(80)
  expect(after.top(1) - after.top(0)).toBe(80)
})

it('grows the open tail before the first paint until it fills the viewport', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  rowHeight = 10
  top = 1000 * 10 - 400
  await act(async () => root.render(<Fixture key="open" open={16} />))
  // 800px (2 viewports) of 10px rows: rounds of 8, 16, 32 and 64 rows.
  expect(rich(864)).not.toBeNull()
  expect(rich(863)).toBeNull()
  expect(shell(863).hasAttribute('data-transcript-placeholder')).toBe(true)
})

it('measures every row at once when the open has no viewport', () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(0)
  act(() => root.render(<Fixture key="open" open={16} />))
  expect(host.querySelectorAll('[data-transcript-placeholder]').length).toBe(0)
  expect(rich(0)).not.toBeNull()
})

it('gives Select All every row of an open, deferred ones included', () => {
  top = 1000 * 80 - 400
  act(() => root.render(<Fixture key="open" open={16} />))
  act(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true })))
  expect(rich(0)).not.toBeNull()
  expect(rich(500)).not.toBeNull()
})

it('keeps windowing a row after a duplicate of its key unmounts (POD-9066)', () => {
  act(() => root.render(<Fixture count={100} />))
  // The duplicate registers last under row-25, then unmounts again.
  act(() => root.render(<Fixture count={100} duplicate={25} />))
  act(() => root.render(<Fixture count={100} />))
  // Rows 24-28 fill the viewport. The window's bottom boundary probes row-25.
  scroll(1_920)
  for (const index of [24, 25, 26, 27, 28])
    expect(host.querySelector(`[data-transcript-row="row-${index}"] [data-message]`)).not.toBeNull()
  // Far away, row-25 is released like every other row.
  scroll(6_000)
  expect(host.querySelector('[data-transcript-row="row-25"] [data-message]')).toBeNull()
  expect(host.querySelector('[data-transcript-row="row-75"] [data-message]')).not.toBeNull()
})

it('keeps an offset table that agrees with shell and mounted heights', () => {
  act(() => root.render(<Fixture key="table" operator />))
  scroll(40_000)
  const scroller = host.querySelector<HTMLElement>('[data-scroller]')!
  const layout = transcriptGeometry(scroller)!.read()!
  expect(layout.keys).toHaveLength(1000)
  expect(layout.top(500) - layout.top(0)).toBe(40_000)
  expect(layout.rowAt(layout.top(0) + 40_010)).toBe(500)
  expect(layout.rowAt(layout.top(0) - 1)).toBe(-1)
  expect(layout.indexOf('row-700')).toBe(700)
  expect(layout.prompts).toEqual([0])
  expect(layout.block(42)).toBe(42)
  // A mounted row that grows moves every row below it in the table; shells
  // keep the height they were measured at.
  rowHeight = 100
  const after = transcriptGeometry(scroller)!.read()!
  expect(after.height(500)).toBe(100)
  // Row 0 is the preceding prompt, kept mounted; row 1 is a shell.
  expect(after.height(1)).toBe(80)
  let sum = 0
  for (let at = 0; at < 999; at++) sum += after.height(at)
  expect(after.top(999) - after.top(0)).toBe(sum)
})

it('releases a row whose unloaded image has a reserved box, and holds one whose image has none', () => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete')
  Object.defineProperty(HTMLImageElement.prototype, 'complete', { get: () => false, configurable: true })
  try {
    act(() => root.render(<Fixture key="images" images />))
    scroll(40_000)
    // Sized or framed: the row's height does not wait for the image.
    expect(host.querySelector('[data-transcript-row="row-1"] [data-message]')).toBeNull()
    expect(host.querySelector('[data-transcript-row="row-3"] [data-message]')).toBeNull()
    // Unsized: kept until it loads, so its shell gets the loaded height.
    expect(host.querySelector('[data-transcript-row="row-2"] [data-message]')).not.toBeNull()
  } finally {
    if (descriptor) Object.defineProperty(HTMLImageElement.prototype, 'complete', descriptor)
    else Reflect.deleteProperty(HTMLImageElement.prototype, 'complete')
  }
})

it('gives an unsized image that comes back with its row the size it loaded at', () => {
  let complete = true
  const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete')
  Object.defineProperty(HTMLImageElement.prototype, 'complete', { get: () => complete, configurable: true })
  try {
    act(() => root.render(<Fixture key="natural" images />))
    const image = host.querySelector<HTMLImageElement>('[data-transcript-row="row-2"] img')!
    Object.defineProperty(image, 'naturalWidth', { value: 640 })
    Object.defineProperty(image, 'naturalHeight', { value: 360 })
    act(() => { image.dispatchEvent(new Event('load')) })
    scroll(40_000)
    expect(host.querySelector('[data-transcript-row="row-2"] img')).toBeNull()
    // Back in the buffer, the new image has not decoded yet.
    complete = false
    scroll(0)
    const back = host.querySelector<HTMLImageElement>('[data-transcript-row="row-2"] img')!
    expect(back).not.toBe(image)
    expect([back.getAttribute('width'), back.getAttribute('height')]).toEqual(['640', '360'])
  } finally {
    if (descriptor) Object.defineProperty(HTMLImageElement.prototype, 'complete', descriptor)
    else Reflect.deleteProperty(HTMLImageElement.prototype, 'complete')
  }
})

it('holds the column height across a switch without browser anchoring, then lets go', () => {
  act(() => root.render(<Fixture />))
  paint()
  const scroller = host.querySelector<HTMLElement>('[data-scroller]')!
  scroller.style.overflowAnchor = 'none'
  // WebKit can lay the switched rows out short once and clamp the offset to
  // that range (POD-9097): the column keeps its height until two frames later.
  scroll(4000)
  expect(scroller.style.minHeight).toBe('400px')
  for (let i = 0; i < 10 && frames.length; i++) paint()
  expect(scroller.style.minHeight).toBe('')
})

it('holds the column only in a frame that switches rows, and lets go at the next that switches none', () => {
  act(() => root.render(<Fixture />))
  paint()
  const scroller = host.querySelector<HTMLElement>('[data-scroller]')!
  scroller.style.overflowAnchor = 'none'
  // No row switches: nothing to hold, so no read or style write either.
  scroll(0)
  expect(scroller.style.minHeight).toBe('')
  scroll(4000)
  expect(scroller.style.minHeight).toBe('400px')
  // A real shrink must not stay held below the tail: the next frame that
  // switches no row lets go at once, not two frames later.
  scroll(4000)
  expect(scroller.style.minHeight).toBe('')
})

it('leaves the column alone while the browser anchors', () => {
  act(() => root.render(<Fixture />))
  paint()
  const scroller = host.querySelector<HTMLElement>('[data-scroller]')!
  scroller.style.overflowAnchor = 'auto'
  scroll(4000)
  expect(scroller.style.minHeight).toBe('')
})

/** POD-9198: no row has a height or rich content above a row that still waits
 *  for its height. */
/** No row in flow above an unmeasured row. A detached row is out of flow. */
const gapIsHead = () => {
  const rows = [...host.querySelectorAll<HTMLElement>('[data-transcript-row]:not([data-transcript-detached])')]
  const waiting = (row: HTMLElement) => row.hasAttribute('data-transcript-placeholder') && row.style.height === '0px'
  const lowest = rows.findLastIndex(waiting)
  return rows.slice(0, Math.max(0, lowest)).every(waiting)
}

it('keeps a row that enters above unmeasured rows unmeasured, and fills the gap from its bottom (POD-9198)', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  top = 100 * 80 - 400
  act(() => root.render(<Fixture key="gap" count={100} open={16} />))
  expect(gapIsHead()).toBe(true)
  // An older page arrives: the shelf's prompt enters above the rows the open
  // left unmeasured, and the first row's seam changes with it.
  act(() => root.render(<Fixture key="gap" count={100} open={16} head boundaryAt={0} boundary="seam" />))
  paint()
  expect(host.querySelector('[data-transcript-row="row--1"] [data-message]')).toBeNull()
  expect(shell(-1).style.height).toBe('0px')
  expect(rich(0)).toBeNull()
  expect(shell(0).style.height).toBe('0px')
  expect(gapIsHead()).toBe(true)
  // The reader goes up: every batch fills from the bottom of the gap.
  const waiting = () => [...host.querySelectorAll<HTMLElement>('[data-transcript-placeholder]')].filter(row => row.style.height === '0px').length
  for (let step = 0; step < 40 && waiting() > 0; step++) {
    scroll(0)
    act(() => vi.runOnlyPendingTimers())
    paint()
    expect(gapIsHead()).toBe(true)
  }
  expect(waiting()).toBe(0)
  expect(rich(-1)).not.toBeNull()
})

it('takes the height back from rows measured before an open left the rows below them unmeasured', () => {
  top = 0
  act(() => root.render(<Fixture key="grow" count={10} open={16} />))
  expect(rich(0)).not.toBeNull()
  top = 100 * 80 - 400
  act(() => root.render(<Fixture key="grow" count={100} open={16} />))
  expect(rich(99)).not.toBeNull()
  expect(rich(0)).toBeNull()
  expect(shell(0).style.height).toBe('0px')
  expect(shell(0).querySelector('button')).toBeNull()
  expect(gapIsHead()).toBe(true)
})

it('draws a detached row with no height, its content above its top edge and out of sight', () => {
  act(() => root.render(<Fixture key="detached" count={100} detach operator />))
  const row = shell(0)
  expect(row.style.height).toBe('0px')
  expect(row.hasAttribute('data-transcript-detached')).toBe(true)
  expect(row.hasAttribute('data-transcript-operator')).toBe(false)
  const content = row.querySelector<HTMLElement>('[data-message]')!.parentElement!
  expect(content.style.visibility).toBe('hidden')
  expect(content.style.bottom).toBe('100%')
})

it('lands a jump into unmeasured rows with its true neighbours: the gap fills up through its row', () => {
  top = 100 * 80 - 400
  act(() => root.render(<Fixture key="jump" count={100} open={16} />))
  expect(rich(40)).toBeNull()
  act(() => {
    shell(40).dispatchEvent(new Event('podium-transcript-reveal', { bubbles: true }))
  })
  paint()
  expect(rich(40)).not.toBeNull()
  for (const index of [41, 60, 83]) expect(shell(index).style.height).not.toBe('0px')
  expect(gapIsHead()).toBe(true)
})

it('measures a viewport of the gap above a revealed row, so the jump centres it at once (POD-9198)', () => {
  top = 100 * 80 - 400
  act(() => root.render(<Fixture key="centre" count={100} open={16} />))
  // Rows lie one after another at their own heights: an unmeasured row takes no room.
  const own = (row: HTMLElement) => row.hasAttribute('data-transcript-placeholder') ? Number.parseFloat(row.style.height) || 0 : rowHeight
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function(this: HTMLElement) {
    if (!this.dataset.transcriptRow) return rect(0, 400) as DOMRect
    let y = 0
    for (const row of host.querySelectorAll<HTMLElement>('[data-transcript-row]')) {
      if (row === this) break
      y += own(row)
    }
    return rect(y, own(this)) as DOMRect
  })
  act(() => {
    shell(40).dispatchEvent(new Event('podium-transcript-reveal', { bubbles: true }))
  })
  const measured = Array.from({ length: 40 }, (_, index) => index).filter(index => shell(index).style.height !== '0px')
  // A viewport (400 px) is five rows: at least that many, not the whole gap.
  expect(measured.length).toBeGreaterThanOrEqual(5)
  expect(measured.length).toBeLessThan(40)
  expect(gapIsHead()).toBe(true)
})

it('lets the rows a far jump brings above the window enter unmeasured, then measures them a step at a time up to its row (POD-9198)', () => {
  top = 100 * 80 - 400
  act(() => root.render(<Fixture key="far" count={100} from={80} />))
  expect(rich(99)).not.toBeNull()
  const scroller = host.querySelector('[data-scroller]')!
  act(() => {
    scroller.dispatchEvent(new Event('podium-transcript-jump-enter'))
  })
  act(() => root.render(<Fixture key="far" count={100} from={0} />))
  paint()
  // One commit brought 80 rows: none of them rendered rich or measured.
  for (const index of [0, 10, 40, 79]) {
    expect(rich(index)).toBeNull()
    expect(shell(index).style.height).toBe('0px')
  }
  expect(gapIsHead()).toBe(true)
  const step = () => {
    let more = false
    act(() => {
      more = !shell(10).dispatchEvent(new Event('podium-transcript-fill', { bubbles: true, cancelable: true }))
    })
    paint()
    return more
  }
  let steps = 0
  while (step() && steps < 100) {
    steps += 1
    expect(gapIsHead()).toBe(true)
  }
  // More than one step: the jump spread the work over frames.
  expect(steps).toBeGreaterThan(1)
  expect(shell(10).style.height).not.toBe('0px')
  for (const index of [11, 40, 79]) expect(shell(index).style.height).not.toBe('0px')
  expect(gapIsHead()).toBe(true)
  // The next rows to enter are not part of the jump: they enter as before.
  act(() => root.render(<Fixture key="far" count={101} from={0} />))
  expect(rich(100)).not.toBeNull()
})

it('fills the gap above a reader the wheel moves in one batch, not row by row', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  top = 100 * 80 - 400
  act(() => root.render(<Fixture key="wheel" count={100} open={16} />))
  const scroller = host.querySelector<HTMLElement>('[data-scroller]')!
  // Away from the top edge, where the browser's anchoring holds the reader.
  Object.defineProperty(scroller, 'scrollTop', { value: 500, configurable: true })
  const waiting = () => [...host.querySelectorAll<HTMLElement>('[data-transcript-placeholder]')].filter(row => row.style.height === '0px').length
  const before = waiting()
  expect(before).toBeGreaterThan(1)
  scroller.dispatchEvent(new WheelEvent('wheel'))
  scroll(0)
  // One backfill task, still within the wheel's movement.
  act(() => vi.runOnlyPendingTimers())
  paint()
  expect(waiting()).toBe(0)
  expect(gapIsHead()).toBe(true)
})

it('draws a detached prompt above unmeasured rows, so the shelf can read it, and keeps the gap the head', () => {
  top = 100 * 80 - 400
  act(() => root.render(<Fixture key="detached-gap" count={100} open={16} detach operator />))
  const row = shell(0)
  expect(row.hasAttribute('data-transcript-detached')).toBe(true)
  expect(row.hasAttribute('data-transcript-placeholder')).toBe(false)
  expect(row.querySelector('[data-message]')).not.toBeNull()
  expect(row.style.height).toBe('0px')
  expect(rich(40)).toBeNull()
  expect(gapIsHead()).toBe(true)
})

it('counts an unmeasured prompt row as a prompt, so the shelf stops there and pins nothing older', () => {
  top = 100 * 80 - 400
  act(() => root.render(<Fixture key="unmeasured-prompt" count={100} open={16} detach operator promptAt={50} />))
  const row = shell(50)
  expect(row.style.height).toBe('0px')
  expect(rich(50)).toBeNull()
  // The window's prompt table, the shelf's lookup: the unmeasured prompt is in it.
  expect(row.hasAttribute('data-transcript-operator')).toBe(true)
  const layout = transcriptGeometry(host.querySelector<HTMLElement>('[data-scroller]')!)!.read()!
  expect(layout.prompts.map(at => layout.node(at)?.getAttribute('data-transcript-row'))).toContain('row-50')
})
