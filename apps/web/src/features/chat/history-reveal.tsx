import { observer } from 'mobx-react-lite'
import type { JSX, ReactNode, RefObject } from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { ConversationPresentation } from './conversation-presentation'
import {
  type RowEdge,
  rememberNaturalSize,
  reserveImageBoxes,
  sizedImage,
  TRANSCRIPT_ROW_STYLE,
  type TranscriptWindow,
} from './TranscriptWindow'

/**
 * OLDER HISTORY ENTERS PREPARED (POD-9018).
 *
 * A page of older items used to enter the feed in one commit: every new row
 * rendered rich (with markdown on the main thread when the worker had not
 * answered yet), was measured, then reduced to a shell. That commit was the
 * long frame of scrolling up: 350–470 ms on Chromium, over a second on WebKit,
 * long enough for WebKit to apply queued wheel deltas over the scroll hold.
 *
 * Now a page only loads into the log. Its rows wait above the window. This
 * component renders a few of them at a time in a hidden, size-contained box
 * beside the scroller, with the feed's width and classes and the worker's
 * markdown, and records each row's height and text in the window. While the
 * reader is within REVEAL_LEAD viewports of the top, whole turns of about a
 * viewport enter the feed as shells of that height: one cheap commit, which
 * the scroll controller holds in the same frame.
 */
export interface PrepItem {
  /** The row's window key. */
  key: string
  readonly geometryKey: string
  /** Absolute row index. */
  index: number
  /** The row opens a turn: a reveal may start here. */
  prompt: boolean
  /** What the row below it in the feed shows at its top edge. */
  edgeOf?: () => RowEdge
  element: ReactNode
}

/** Rows kept prepared ahead of the window's head. */
const PREP_ROWS = 40
/** Viewports above the reader within which history is prepared and fetched. */
const PREP_LEAD = 9
/** Viewports of revealed rows kept above the reader. The window mounts rows
 * rich within three viewports of it (TranscriptWindow's BUFFER): a batch
 * revealed farther out enters as shells only, and its rows mount one by one
 * as the reader nears them. */
const REVEAL_LEAD = 5
/** Rows in one reveal, unless a single turn is longer. */
const BATCH_ROWS = 40
/** Fetch the next log page when fewer loaded rows than this wait above. */
const FETCH_ROWS = 40
/** Main-thread budget for one preparation slice, per frame. */
const SLICE_MS = 8
/** How long a row waits for an image without width and height to load. */
const IMAGE_WAIT_MS = 400

const pendingImage = (node: HTMLElement) =>
  [...node.querySelectorAll('img')].some((image) => !image.complete && !sizedImage(image))

/** Pixels of revealed rows above the viewport's top edge. */
function leadAbove(scroll: HTMLElement): number {
  const first = scroll.querySelector<HTMLElement>('[data-transcript-row]')
  if (!first) return 0
  return scroll.getBoundingClientRect().top - first.getBoundingClientRect().top
}

export const HistoryReveal = observer(function HistoryReveal({
  presentation,
  windowing,
  scroller,
  items,
}: {
  presentation: ConversationPresentation
  windowing: TranscriptWindow
  scroller: RefObject<HTMLDivElement | null>
  items: readonly PrepItem[]
}): JSX.Element {
  const [slice, setSlice] = useState<readonly PrepItem[]>([])
  const shown = useRef(slice)
  shown.current = slice
  const box = useRef<HTMLDivElement | null>(null)
  const nodes = useRef(new Map<string, HTMLDivElement>())
  const latest = useRef(items)
  latest.current = items
  const state = useRef({
    urgent: false,
    frame: null as number | null,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    pumpFrame: null as number | null,
    /** Running estimate of one row's preparation cost, ms. */
    perRow: 2,
    /** Rows waiting for an image to load: their deadline. */
    waiting: new Map<string, number>(),
    /** Rows the current slice measures; the others are context. */
    measure: new Set<string>(),
  })
  // Read here so the component re-renders, and pumps, when they change.
  const renderStart = presentation.renderStart
  const following = presentation.followTail
  const markdownReady = presentation.olderMarkdownReady
  const floor = presentation.historyFloor
  const rowCount = presentation.rowCount

  const isPrepared = useCallback(
    (item: PrepItem) => windowing.prepared(item.key, item.geometryKey) !== undefined,
    [windowing],
  )

  const pump = useRef<() => void>(() => {})
  const schedulePump = useCallback(() => {
    const st = state.current
    if (st.pumpFrame !== null) return
    st.pumpFrame = requestAnimationFrame(() => {
      st.pumpFrame = null
      pump.current()
    })
  }, [])

  const runSlice = useCallback(() => {
    const st = state.current
    st.timer = undefined
    const scroll = scroller.current
    const container = box.current
    if (!scroll || !container || scroll.clientHeight <= 0) return
    const now = performance.now()
    const list = latest.current
    // A row waiting for an image stays rendered; past its deadline it is
    // measured as it is.
    const holding = (item: PrepItem) => (st.waiting.get(item.key) ?? 0) > now
    const waiting = list.filter((item) => holding(item) && !isPrepared(item))
    const todo = list.filter((item) => !isPrepared(item) && !holding(item))
    // Rows nearest the window first: a reveal walks up from its head.
    const count = Math.max(1, Math.min(12, Math.floor(SLICE_MS / Math.max(0.25, st.perRow))))
    const next = todo.slice(-count)
    if (!next.length && !waiting.length) {
      if (shown.current.length) setSlice([])
      return
    }
    // Each measured row is laid out between the rows it sits between in the
    // feed: sibling rules (the seam after a prompt, runs of work lines) then
    // give it the height it will have there.
    const measure = new Set([...waiting, ...next].map((item) => item.key))
    st.measure = measure
    const rendered = list.filter(
      (item, at) =>
        measure.has(item.key) ||
        measure.has(list[at - 1]?.key ?? '') ||
        measure.has(list[at + 1]?.key ?? ''),
    )
    // The feed's column: its width, and the scroller's reading-measure padding.
    const style = getComputedStyle(scroll)
    container.style.width = `${scroll.clientWidth}px`
    container.style.paddingLeft = style.paddingLeft
    container.style.paddingRight = style.paddingRight
    const started = performance.now()
    flushSync(() => setSlice(rendered))
    if (next.length) {
      const spent = (performance.now() - started) / next.length
      st.perRow = st.perRow * 0.6 + spent * 0.4
    }
    pump.current()
  }, [scroller, isPrepared])

  const scheduleSlice = useCallback(() => {
    const st = state.current
    if (st.frame !== null || st.timer !== undefined) return
    // One slice per frame, after it paints.
    st.frame = requestAnimationFrame(() => {
      st.frame = null
      st.timer = setTimeout(runSlice, 0)
    })
  }, [runSlice])

  // Measure each row of the slice once it is laid out in the hidden box.
  useLayoutEffect(() => {
    const st = state.current
    const now = performance.now()
    for (const item of slice) {
      if (!st.measure.has(item.key) || isPrepared(item)) continue
      const node = nodes.current.get(item.key)
      if (!node) continue
      reserveImageBoxes(node)
      const deadline = st.waiting.get(item.key) ?? now + IMAGE_WAIT_MS
      if (pendingImage(node) && deadline > now) {
        st.waiting.set(item.key, deadline)
        continue
      }
      st.waiting.delete(item.key)
      windowing.prepare(item.key, node, item.geometryKey)
    }
  }, [slice, windowing, isPrepared])

  pump.current = () => {
    const st = state.current
    const scroll = scroller.current
    if (!scroll || scroll.clientHeight <= 0 || presentation.followTail) {
      st.urgent = false
      return
    }
    const viewport = scroll.clientHeight
    const lead = leadAbove(scroll)
    if (!st.urgent && lead >= PREP_LEAD * viewport) return
    const head = presentation.renderStart
    const bottom = presentation.historyFloor
    if (head > bottom) {
      const from = presentation.turnStartAt(Math.max(bottom, head - PREP_ROWS))
      const current = presentation.prepareFrom
      if (current === null || current > from) {
        // The rows arrive with the next render, which pumps again.
        presentation.setPrepareFrom(from)
        return
      }
      const list = latest.current
      const ready = list.length > 0 && list[list.length - 1]!.index === head - 1
      if (ready && list.every(isPrepared)) {
        // The prepared rows' rich trees are no longer needed off-screen.
        if (shown.current.length && !st.waiting.size) setSlice([])
        // Never prepend above an unmeasured gap: a far jump is filling it.
        // Keep preparing ahead; the jump lands or takes its rows away.
        if ((st.urgent || lead < REVEAL_LEAD * viewport) && !windowing.hasGap())
          reveal(list, viewport)
      } else if (presentation.olderMarkdownReady) scheduleSlice()
    }
    if (presentation.renderStart - bottom < FETCH_ROWS && presentation.olderAvailable)
      void presentation.fetchOlder()
  }

  const reveal = (list: readonly PrepItem[], viewport: number) => {
    // Whole turns from the head up, until about a viewport.
    let height = 0
    let rows = 0
    let start = -1
    for (let at = list.length - 1; at >= 0; at--) {
      height += windowing.prepared(list[at]!.key, list[at]!.geometryKey)?.height ?? 0
      rows++
      if (list[at]!.prompt || at === 0) {
        start = at
        if (height >= viewport || rows >= BATCH_ROWS) break
      }
    }
    if (start < 0) return
    state.current.urgent = false
    flushSync(() => presentation.revealTo(list[start]!.index))
  }

  useEffect(() => {
    presentation.preparer = {
      // Called from input handlers and from effects: decide in the next frame.
      request: () => {
        state.current.urgent = true
        schedulePump()
      },
    }
    return () => {
      if (presentation.preparer) presentation.preparer = undefined
      presentation.setPrepareFrom(null)
    }
  }, [presentation, schedulePump])

  // Pump after every change that can move the lead or the work: a reveal, a
  // page, the markdown, new prepared rows, the reader leaving the tail.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these values are the triggers
  useEffect(() => {
    if (following) {
      if (slice.length) setSlice([])
      return
    }
    schedulePump()
  }, [items, renderStart, following, markdownReady, floor, rowCount, slice, schedulePump])

  useEffect(() => {
    const scroll = scroller.current
    if (!scroll) return
    scroll.addEventListener('scroll', schedulePump, { passive: true })
    // A folded batch can finish without changing the scroll offset.
    scroll.addEventListener('podium-transcript-layout', schedulePump)
    return () => {
      scroll.removeEventListener('scroll', schedulePump)
      scroll.removeEventListener('podium-transcript-layout', schedulePump)
    }
  }, [scroller, schedulePump])

  useEffect(
    () => () => {
      const st = state.current
      if (st.frame !== null) cancelAnimationFrame(st.frame)
      if (st.pumpFrame !== null) cancelAnimationFrame(st.pumpFrame)
      clearTimeout(st.timer)
    },
    [],
  )

  const loaded = useCallback(
    (event: Event) => {
      rememberNaturalSize(event.target)
      schedulePump()
      // A waiting row measures in the next slice.
      const st = state.current
      for (const key of st.waiting.keys()) st.waiting.set(key, 0)
      scheduleSlice()
    },
    [schedulePump, scheduleSlice],
  )
  useEffect(() => {
    const container = box.current
    if (!container) return
    container.addEventListener('load', loaded, true)
    container.addEventListener('error', loaded, true)
    return () => {
      container.removeEventListener('load', loaded, true)
      container.removeEventListener('error', loaded, true)
    }
  }, [loaded])

  return (
    <div
      ref={box}
      data-transcript-prepare=""
      aria-hidden="true"
      // Inert: no focus, no native Find, no pointer.
      inert
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        height: 0,
        overflow: 'hidden',
        contain: 'strict',
        opacity: 0,
        pointerEvents: 'none',
        boxSizing: 'border-box',
      }}
    >
      <div className="feed-column flex min-w-0 flex-col">
        {slice.map((item) => {
          const edge = item.edgeOf?.()
          return (
            <div
              key={item.key}
              ref={(node) => {
                if (node) nodes.current.set(item.key, node)
                else nodes.current.delete(item.key)
              }}
              data-transcript-row={item.key}
              data-next-work-line={edge?.workLine ? '' : undefined}
              data-next-quiet-ask={edge?.quietAsk ? '' : undefined}
              style={TRANSCRIPT_ROW_STYLE}
            >
              {item.element}
            </div>
          )
        })}
      </div>
    </div>
  )
})
