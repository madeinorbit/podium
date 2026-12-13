import type { RefCallback, RefObject } from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

/**
 * Hard retention limits for issue indexes. A viewport mounts no
 * more than 72 ordinary rows, plus a focused row and an active drag source
 * while either is outside the window. Measurements are LRU-bounded separately:
 * dynamic heights do not turn a trip through a 674-task list into 674 retained
 * element records.
 */
export const ISSUE_VIRTUAL_MAX_ITEMS = 72
export const ISSUE_VIRTUAL_SIZE_CACHE = 128
const DEFAULT_OVERSCAN = 4
const DEFAULT_INITIAL_ITEMS = 16
// A grouped surface has several independent windows. A correction by one of
// them invalidates the others' scroll snapshots; it is not a user scroll that
// transfers ownership to a different section in the old layout.
interface SharedScrollState {
  anchorVersion: number
  inputVersion: number
  subscribers: number
  onInput: (event: Event) => void
}
const scrollStates = new WeakMap<HTMLElement, SharedScrollState>()
const SCROLL_INPUTS = ['wheel', 'touchmove', 'pointermove', 'keydown'] as const
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'])

function sharedScrollState(scroll: HTMLElement): SharedScrollState {
  const saved = scrollStates.get(scroll)
  if (saved) return saved
  const state: SharedScrollState = {
    anchorVersion: 0,
    inputVersion: 0,
    subscribers: 0,
    onInput(event) {
      if (
        event.type === 'pointermove' &&
        (!(event as PointerEvent).buttons || event.target !== scroll)
      )
        return
      if (event.type === 'keydown') {
        if (!SCROLL_KEYS.has((event as KeyboardEvent).key)) return
        // Row navigation may consume the key later in React's event handler.
        queueMicrotask(() => {
          if (!event.defaultPrevented) state.inputVersion++
        })
      } else state.inputVersion++
    },
  }
  scrollStates.set(scroll, state)
  return state
}

/** One set of input listeners per surface, shared by all its windows. */
function observeScrollInput(scroll: HTMLElement): () => void {
  const state = sharedScrollState(scroll)
  if (state.subscribers++ === 0)
    for (const type of SCROLL_INPUTS)
      scroll.addEventListener(type, state.onInput, { passive: true })
  return () => {
    if (--state.subscribers === 0)
      for (const type of SCROLL_INPUTS) scroll.removeEventListener(type, state.onInput)
  }
}

export interface VirtualIssueItem {
  key: string
  index: number
  start: number
  size: number
}

interface Layout {
  keys: readonly string[]
  indexes: ReadonlyMap<string, number>
  sizes: ReadonlyMap<number, number>
  corrections: readonly { index: number; delta: number }[]
  estimateSize: number
  gap: number
  totalSize: number
}

interface BoundedVirtualListOptions {
  keys: readonly string[]
  scrollRef: RefObject<HTMLElement | null>
  /** Optional spacer inside a larger scroll surface (the grouped list). */
  containerRef?: RefObject<HTMLElement | null>
  estimateSize: number
  gap?: number
  overscan?: number
  viewportBuffer?: number
  maxItems?: number
  initialItems?: number
  /** Kept mounted across the one render needed to scroll keyboard focus/drag. */
  pinnedKeys?: readonly (string | null | undefined)[]
  /** Reveal independently of retention (a drag source must not pull scroll back). */
  revealKey?: string | null
  /** Called in the commit whose layout change above the viewport the scroll
   * position absorbed, before the browser paints it. */
  onScrollAnchor?: () => void
}

interface BoundedVirtualList {
  items: VirtualIssueItem[]
  totalSize: number
  measureRef: (key: string) => RefCallback<HTMLElement>
  offsetForIndex: (index: number) => number
}

/** Unmeasured rows use the estimate. Only the bounded height cache contributes
 * corrections, so measuring a newly shown row never rebuilds every offset. */
function offsetAt(layout: Layout, index: number): number {
  let low = 0
  let high = layout.corrections.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (layout.corrections[mid]!.index < index) low = mid + 1
    else high = mid
  }
  return index * (layout.estimateSize + layout.gap) + (layout.corrections[low - 1]?.delta ?? 0)
}

const sizeAt = (layout: Layout, index: number): number =>
  layout.sizes.get(index) ?? layout.estimateSize

function itemAt(layout: Layout, offset: number): number {
  if (layout.keys.length === 0) return 0
  let low = 0
  let high = layout.keys.length - 1
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    const end = offsetAt(layout, mid) + sizeAt(layout, mid)
    if (end < offset) low = mid + 1
    else high = mid
  }
  return low
}

function localScrollTop(
  scroll: HTMLElement | null,
  container: HTMLElement | null | undefined,
): number {
  if (!scroll) return 0
  if (!container || container === scroll) return scroll.scrollTop
  const offset = containerOffset(scroll, container)
  return scroll.scrollTop - offset
}

/** Virtual rows occupy layout space, before Motion's transient transforms.
 * Bounding rectangles can leave a filtered group apparently offscreen after
 * scrollTop clamps, with only its spacer mounted and no later resize to wake it.
 * Offset parents may skip the scroller (or stop at a contained fold), so put
 * both elements in the same layout coordinate system before subtracting. */
function containerOffset(scroll: HTMLElement, container: HTMLElement): number {
  const top = (element: HTMLElement): number => {
    let result = 0
    for (
      let node: HTMLElement | null = element;
      node;
      node = node.offsetParent as HTMLElement | null
    ) {
      result += node.offsetTop + (node.offsetParent?.clientTop ?? 0)
    }
    return result
  }
  return top(container) - top(scroll)
}

/** Save the section's layout bounds with its viewport. After a whole fold
 * above it closes, the old scroll offset may lie beyond its new bounds. */
function sectionBounds(
  scroll: HTMLElement,
  container: HTMLElement | null | undefined,
): { start: number; end: number } | null {
  if (!container || container === scroll) return null
  let section: HTMLElement | null = container
  while (section && section.parentElement !== scroll) section = section.parentElement
  if (!section) return null
  const start = containerOffset(scroll, section)
  return { start, end: start + section.offsetHeight }
}

/**
 * A small variable-height virtualizer specialised for Podium's issue surfaces.
 * It deliberately owns only mounting and geometry: full issue order, selection,
 * keyboard navigation, menus and drag state remain in their existing owners.
 */
export function useBoundedVirtualList({
  keys,
  scrollRef,
  containerRef,
  estimateSize,
  gap = 0,
  overscan = DEFAULT_OVERSCAN,
  viewportBuffer = 1,
  maxItems = ISSUE_VIRTUAL_MAX_ITEMS,
  initialItems = DEFAULT_INITIAL_ITEMS,
  pinnedKeys = [],
  revealKey,
  onScrollAnchor,
}: BoundedVirtualListOptions): BoundedVirtualList {
  const sizesRef = useRef(new Map<string, number>())
  const nodesRef = useRef(new Map<string, HTMLElement>())
  const callbacksRef = useRef(new Map<string, RefCallback<HTMLElement>>())
  const observerRef = useRef<ResizeObserver | null>(null)
  const pendingMeasurements = useRef(new Set<string>())
  const measurementFrame = useRef<number | null>(null)
  const emptyLayout: Layout = {
    keys: [],
    indexes: new Map(),
    sizes: new Map(),
    corrections: [],
    estimateSize,
    gap,
    totalSize: 0,
  }
  const layoutRef = useRef<Layout>(emptyLayout)
  const priorLayoutRef = useRef<Layout>(emptyLayout)
  const priorViewportRef = useRef<{
    top: number
    scrollTop: number
    section: { start: number; end: number } | null
    anchorVersion: number
    inputVersion: number
  } | null>(null)
  const onScrollAnchorRef = useRef(onScrollAnchor)
  onScrollAnchorRef.current = onScrollAnchor
  const [revision, setRevision] = useState(0)
  const [viewport, setViewport] = useState({ top: 0, height: 0 })
  const viewportFrameRef = useRef<number | null>(null)

  const keyIndexes = useMemo(() => {
    const indexes = new Map<string, number>()
    let index = 0
    for (const key of keys) {
      indexes.set(key, index++)
    }
    return indexes
  }, [keys])

  const layout = useMemo<Layout>(() => {
    void revision
    const sizes = new Map<number, number>()
    for (const [key, size] of sizesRef.current) {
      const index = keyIndexes.get(key)
      if (index !== undefined) sizes.set(index, size)
    }
    let delta = 0
    const corrections = [...sizes]
      .sort(([a], [b]) => a - b)
      .map(([index, size]) => {
        delta += size - estimateSize
        return { index, delta }
      })
    return {
      keys,
      indexes: keyIndexes,
      sizes,
      corrections,
      estimateSize,
      gap,
      totalSize: Math.max(
        0,
        keys.length * (estimateSize + gap) + delta - (keys.length > 0 ? gap : 0),
      ),
    }
  }, [keys, keyIndexes, estimateSize, gap, revision])
  layoutRef.current = layout

  // Reconcile before replacing the saved viewport, both in React commits and
  // in resize frames. A fold can move an unchanged window without rendering it.
  const reconcileViewport = useCallback(() => {
    const current = layoutRef.current
    const prior = priorLayoutRef.current
    const scroll = scrollRef.current
    const container = containerRef?.current
    // A closing/retained fold cannot supply a visible row to anchor. In
    // particular, a folder drag hides its visited windows before restoring them.
    const visible = !container?.closest('[aria-hidden="true"], [inert]')
    const saved = priorViewportRef.current
    const shared = scroll ? sharedScrollState(scroll) : null
    const anchorVersion = shared?.anchorVersion ?? 0
    const inputVersion = shared?.inputVersion ?? 0
    // Flush layout before reading scrollTop: measuring the new extent may
    // itself clamp an offset that was valid in the previous layout.
    const maxScroll = scroll ? Math.max(0, scroll.scrollHeight - scroll.clientHeight) : 0
    const containerStart =
      scroll && container && container !== scroll ? containerOffset(scroll, container) : 0
    const scrollTop = scroll?.scrollTop ?? 0
    const currentTop = scrollTop - containerStart
    // Shrinking the scroll extent can clamp the browser's offset before any
    // observer or effect runs. That movement is not a request to change rows.
    // scrollHeight/clientHeight are rounded; animated scrollTop can be fractional.
    // Motion can briefly clamp at the final height before restoring an
    // intermediate frame. By then scrollTop is no longer at the current max.
    // Keep the original owner when its container moved without scroll input.
    const containerMoved = saved && saved.scrollTop - saved.top !== containerStart
    const anchorScrollTop =
      saved &&
      saved.inputVersion === inputVersion &&
      (containerMoved || (Math.abs(scrollTop - maxScroll) <= 1 && saved.scrollTop > maxScroll))
        ? saved.scrollTop
        : scrollTop
    const top = saved ? saved.top + anchorScrollTop - saved.scrollTop : currentTop
    const changed = prior !== current || top !== currentTop
    if (
      changed &&
      visible &&
      saved &&
      saved.anchorVersion === anchorVersion &&
      prior.keys.length > 0 &&
      scroll &&
      top < prior.totalSize &&
      top + scroll.clientHeight > 0 &&
      // Only the section that held the top edge may move a shared scroller.
      // A section below it also shifts when rows leave inside the viewport.
      (!saved.section ||
        (saved.section.start <= anchorScrollTop && anchorScrollTop < saved.section.end))
    ) {
      const anchorIndex = itemAt(prior, Math.max(0, top))
      const anchorKey = prior.keys[anchorIndex]
      const currentIndex = anchorKey ? (current.indexes.get(anchorKey) ?? -1) : -1
      if (currentIndex >= 0) {
        const delta =
          offsetAt(current, currentIndex) - offsetAt(prior, anchorIndex) + top - currentTop
        if (delta !== 0) {
          scroll.scrollTop += delta
          if (shared) shared.anchorVersion++
          onScrollAnchorRef.current?.()
        }
      }
    }
    priorLayoutRef.current = current
    const nextTop = localScrollTop(scroll, container)
    priorViewportRef.current =
      scroll && visible && (!containerRef || container)
        ? {
            top: nextTop,
            scrollTop: scroll.scrollTop,
            section: sectionBounds(scroll, container),
            anchorVersion: shared?.anchorVersion ?? 0,
            inputVersion,
          }
        : null
    return { top: nextTop, height: scroll?.clientHeight ?? 0, changed }
  }, [scrollRef, containerRef])

  const publishViewport = useCallback(() => {
    if (viewportFrameRef.current !== null) return
    viewportFrameRef.current = window.requestAnimationFrame(() => {
      viewportFrameRef.current = null
      const { top, height } = reconcileViewport()
      // The browser is about to paint the new scroll offset. A deferred React
      // commit can expose the spacer for a frame even though the rows are ready.
      // Still coalesce events to one publication per animation frame.
      flushSync(() =>
        setViewport((current) =>
          current.top === top && current.height === height ? current : { top, height },
        ),
      )
    })
  }, [reconcileViewport])

  // A grouped window may mount before its parent's scroller ref is attached.
  // Passive setup sees every ref from the commit and cannot miss scroll events.
  useEffect(() => {
    if (viewportFrameRef.current !== null) {
      window.cancelAnimationFrame(viewportFrameRef.current)
      viewportFrameRef.current = null
    }
    const scroll = scrollRef.current
    if (!scroll) return
    const stopInput = observeScrollInput(scroll)
    publishViewport()
    scroll.addEventListener('scroll', publishViewport, { passive: true })
    const resize =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publishViewport)
    resize?.observe(scroll)
    const container = containerRef?.current
    let sections: MutationObserver | null = null
    if (container && container !== scroll) {
      resize?.observe(container)
      // A nested window's viewport also depends on where it sits in the
      // scroller, and that moves without a scroll, a resize of either element
      // or a React commit here: a fold above it animating shut moves it up
      // frame by frame (POD-6052). Anything above it lives in some direct
      // child of the scroller, so watching those children catches every move.
      const observeSections = () => {
        for (const child of scroll.children) resize?.observe(child)
      }
      observeSections()
      if (resize && typeof MutationObserver !== 'undefined') {
        sections = new MutationObserver(observeSections)
        sections.observe(scroll, { childList: true })
      }
    }
    return () => {
      scroll.removeEventListener('scroll', publishViewport)
      stopInput()
      sections?.disconnect()
      resize?.disconnect()
      if (viewportFrameRef.current !== null) {
        window.cancelAnimationFrame(viewportFrameRef.current)
        viewportFrameRef.current = null
      }
    }
  }, [scrollRef, containerRef, publishViewport])

  const recordSize = useCallback(
    (key: string, node: HTMLElement): void => {
      const measured = node.getBoundingClientRect().height
      if (!Number.isFinite(measured) || measured <= 0) return
      const oldSize = sizesRef.current.get(key) ?? estimateSize
      if (Math.abs(oldSize - measured) < 0.5) return

      sizesRef.current.delete(key)
      sizesRef.current.set(key, measured)

      while (sizesRef.current.size > ISSUE_VIRTUAL_SIZE_CACHE) {
        const evicted = sizesRef.current.keys().next().value as string | undefined
        if (!evicted) break
        // Mounted entries are the useful edge of the LRU. Rotate them until an
        // off-window measurement can be released.
        if (nodesRef.current.has(evicted)) {
          const value = sizesRef.current.get(evicted) as number
          sizesRef.current.delete(evicted)
          sizesRef.current.set(evicted, value)
          if ([...sizesRef.current.keys()].every((candidate) => nodesRef.current.has(candidate))) {
            break
          }
          continue
        }
        sizesRef.current.delete(evicted)
      }
      setRevision((value) => value + 1)
    },
    [estimateSize],
  )

  // Ref callbacks run among other components' layout writes. Measure the
  // committed batch together so each row does not force another full layout.
  const queueMeasurement = useCallback(
    (key: string) => {
      pendingMeasurements.current.add(key)
      if (measurementFrame.current !== null) return
      measurementFrame.current = window.requestAnimationFrame(() => {
        measurementFrame.current = null
        const keys = [...pendingMeasurements.current]
        pendingMeasurements.current.clear()
        for (const key of keys) {
          const node = nodesRef.current.get(key)
          if (node) recordSize(key, node)
        }
      })
    },
    [recordSize],
  )

  useLayoutEffect(() => {
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver((entries) => {
            for (const entry of entries) {
              const key = (entry.target as HTMLElement).dataset.virtualIssueKey
              if (key) queueMeasurement(key)
            }
          })
    observerRef.current = observer
    for (const [key, node] of nodesRef.current) {
      observer?.observe(node)
      queueMeasurement(key)
    }
    return () => {
      observer?.disconnect()
      observerRef.current = null
      if (measurementFrame.current !== null) {
        window.cancelAnimationFrame(measurementFrame.current)
        measurementFrame.current = null
      }
      pendingMeasurements.current.clear()
    }
  }, [queueMeasurement])

  const measureRef = useCallback(
    (key: string): RefCallback<HTMLElement> => {
      const saved = callbacksRef.current.get(key)
      if (saved) return saved
      const callback: RefCallback<HTMLElement> = (node) => {
        const previous = nodesRef.current.get(key)
        if (previous && previous !== node) observerRef.current?.unobserve(previous)
        if (!node) {
          nodesRef.current.delete(key)
          callbacksRef.current.delete(key)
          pendingMeasurements.current.delete(key)
          return
        }
        node.dataset.virtualIssueKey = key
        nodesRef.current.set(key, node)
        observerRef.current?.observe(node)
        queueMeasurement(key)
      }
      callbacksRef.current.set(key, callback)
      return callback
    },
    [queueMeasurement],
  )

  // Keep the same visible row at the same pixel when expansion, filtering or a
  // replica update inserts/removes rows above it. ID snapshots are immutable;
  // their identity already signals changes without joining the whole column
  // on selection, heartbeat, or scroll renders. A section of a grouped list
  // must also follow its container when an earlier section changes, which no
  // key of its own signals, so this checks every commit and returns early
  // when neither the rows nor the container moved.
  useLayoutEffect(() => {
    if (reconcileViewport().changed) publishViewport()
  })

  const focusKey =
    revealKey === undefined
      ? pinnedKeys.find((candidate): candidate is string =>
          Boolean(candidate && layout.indexes.has(candidate)),
        )
      : revealKey
  useLayoutEffect(() => {
    if (!focusKey) return
    const index = layout.indexes.get(focusKey) ?? -1
    const scroll = scrollRef.current
    if (index < 0 || !scroll) return
    const container = containerRef?.current
    const containerStart =
      !container || container === scroll ? 0 : containerOffset(scroll, container)
    const start = containerStart + offsetAt(layout, index)
    const end = start + sizeAt(layout, index)
    const viewStart = scroll.scrollTop
    const viewEnd = viewStart + scroll.clientHeight
    if (start < viewStart) scroll.scrollTop = start
    else if (end > viewEnd) scroll.scrollTop = Math.max(0, end - scroll.clientHeight)
    publishViewport()
  }, [focusKey, layout, scrollRef, containerRef, publishViewport])

  let start = 0
  let end = 0
  const buffer = Math.max(viewport.height * viewportBuffer, overscan * (estimateSize + gap))
  if (keys.length > 0) {
    if (viewport.height <= 0) {
      start = Math.max(0, itemAt(layout, Math.max(0, viewport.top)) - overscan)
      end = Math.min(keys.length, start + Math.min(initialItems, maxItems))
    } else if (
      viewport.top - buffer < layout.totalSize &&
      viewport.top + viewport.height + buffer > 0
    ) {
      const first = itemAt(layout, Math.max(0, viewport.top))
      const last = itemAt(layout, Math.max(0, viewport.top + viewport.height))
      // One viewport in each direction covers wheel bursts independently of
      // row height. Neighbouring grouped sections enter this buffer too.
      start = itemAt(layout, Math.max(0, viewport.top - buffer))
      end = Math.min(
        keys.length,
        itemAt(layout, Math.max(0, viewport.top + viewport.height + buffer)) + 1,
      )
      if (end - start > maxItems) {
        // Spend the limit on visible rows first, then split the spare capacity
        // between the buffers. Truncating from the overscanned start can omit
        // the bottom of a tall viewport.
        const spare = Math.max(0, maxItems - (last - first + 1))
        start = Math.max(start, first - Math.ceil(spare / 2))
        end = Math.min(keys.length, start + maxItems)
      }
    }
  }

  const indexes = new Set<number>()
  for (let index = start; index < end; index++) indexes.add(index)
  for (const key of pinnedKeys) {
    if (!key) continue
    const index = layout.indexes.get(key) ?? -1
    if (index >= 0) indexes.add(index)
  }
  const items = [...indexes]
    .sort((a, b) => a - b)
    .map((index) => ({
      key: keys[index] as string,
      index,
      start: offsetAt(layout, index),
      size: sizeAt(layout, index),
    }))

  return {
    items,
    totalSize: layout.totalSize,
    measureRef,
    offsetForIndex: (index) =>
      index >= keys.length ? layout.totalSize : offsetAt(layout, Math.max(0, index)),
  }
}
