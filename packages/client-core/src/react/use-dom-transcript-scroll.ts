import { createLogger } from '@podium/logger'
import type { RefCallback, RefObject } from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface UseDomTranscriptScrollOptions {
  sessionId: string
  scrollerRef: RefObject<HTMLDivElement | null>
  active: boolean
  blockCount: number
  renderStart: number
  moreAbove: boolean
  loadingOlder: boolean
  loadOlder: () => void
  rowsToRender: unknown
  onFollowChange?: (following: boolean) => void
  onPositionChange?: () => void
  /** A retained row model resolves an old row key after a tool-run merge. */
  lookupAnchorRow?: (key: string) => number | undefined
}

export interface UseDomTranscriptScrollResult {
  atBottom: boolean
  setScrollerRef: RefCallback<HTMLDivElement>
  setContentRef: RefCallback<HTMLDivElement>
  onScroll: () => void
  onPointerUp: () => void
  jumpToBottom: () => void
  pinToBottom: () => void
  loadOlder: () => void
  scrollToBlock: (index: number, opts?: { instant?: boolean; memberKey?: string }) => void
  scrollToOffset: (offset: number) => void
  scrollBy: (delta: number) => void
  /** Hold the reading window before a folded target grows into view. */
  releaseFollow: () => void
}

interface ReadingAnchor {
  /** Absent for a position remembered across a remount until its row mounts. */
  element: HTMLElement | undefined
  shell: boolean
  key: string | undefined
  offset: number
  scrollTop: number
}

// Close enough to count as the tail: subpixel layout and Safari's elastic
// bounce-back leave a reader at the end a few pixels short of the maximum.
const BOTTOM_EPSILON = 10
const POSITION_EPSILON = 0.01
// Scroll dimensions and an applied offset can differ by a rounded CSS pixel.
const SCROLL_ROUNDING_EPSILON = 1
// Chromium and WebKit land element scroll offsets on whole CSS pixels.
const SUBPIXEL_HOLD = 0.5
const HISTORY_EDGE = 120
// How long after a visual viewport resize (an on-screen keyboard opening or
// closing) the keyboard transition counts as running.
const KEYBOARD_TRANSITION_MS = 500
// Where the reader's eye rests, as a fraction of the viewport from its top.
// The anchor is the row on this line: growth in rows between the viewport's
// top edge and the line moves what is being read, so it is held as well.
const READING_LINE = 0.4

const isRow = (element: Element): boolean =>
  element.hasAttribute('data-transcript-row') || element.hasAttribute('data-block')

/** The outermost transcript row containing `element`: a window shell, or else
 *  the outermost `[data-block]` (an open turn nests its members' blocks). */
function outerRow(element: Element | null): HTMLElement | undefined {
  const shell = element?.closest<HTMLElement>('[data-transcript-row]')
  if (shell) return shell
  let row = element?.closest<HTMLElement>('[data-block]') ?? undefined
  for (let up = row?.parentElement?.closest<HTMLElement>('[data-block]'); up; ) {
    row = up
    up = up.parentElement?.closest<HTMLElement>('[data-block]')
  }
  return row
}

/**
 * The row crossing `line` (viewport coordinates), or the nearest row to it.
 * Rows are the content column's children in flow order, so a binary search
 * reads a dozen rects rather than one per loaded row.
 */
function rowAtLine(
  scroller: HTMLElement,
  content: HTMLElement | null,
  line: number,
): HTMLElement | undefined {
  const rows: HTMLElement[] = []
  if (content?.isConnected && scroller.contains(content)) {
    for (const child of content.children) if (isRow(child)) rows.push(child as HTMLElement)
  } else {
    for (const row of scroller.querySelectorAll<HTMLElement>('[data-transcript-row], [data-block]'))
      if (outerRow(row) === row) rows.push(row)
  }
  let low = 0
  let high = rows.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (rows[mid]!.getBoundingClientRect().bottom <= line) low = mid + 1
    else high = mid
  }
  return rows[Math.min(low, rows.length - 1)]
}

// Every move of the transcript's scroll offset, and every change of follow
// intent behind it, is recorded at `trace`. Scroll events fire per frame, so
// the records are built only when someone raised the level (isLevelRequested).
// Records made during a React commit pass no scroller: reading its geometry
// there would force a layout the controller otherwise defers to the browser.
const log = createLogger('client-core:transcript-scroll')

function scrollGeometry(scroller: HTMLElement | null | undefined): Record<string, number> {
  if (!scroller) return {}
  const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  return {
    scrollTop: Math.round(scroller.scrollTop * 100) / 100,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    gapToTail: Math.round((max - scroller.scrollTop) * 100) / 100,
  }
}

function traceScroll(
  event: string,
  sessionId: string,
  scroller: HTMLElement | null | undefined,
  fields?: Record<string, unknown>,
): void {
  if (!log.isLevelRequested('trace')) return
  log.trace(`transcript scroll: ${event}`, {
    sessionId,
    ...scrollGeometry(scroller),
    ...fields,
  })
}

/** The frame that called the controller method, so a programmatic jump names
 *  its origin (minimap, search, shelf, reveal). Read only while tracing. */
function callerOf(): string | undefined {
  if (!log.isLevelRequested('trace')) return undefined
  // [0] message, [1] callerOf, [2] the controller method, [3] its caller.
  return new Error().stack?.split('\n')[3]?.trim()
}

/** A reading position outlives its panel: an evicted tab remounts where it was left. */
const savedPositions = new Map<string, Pick<ReadingAnchor, 'shell' | 'key' | 'offset'>>()
export function forgetTranscriptPositions(): void {
  savedPositions.clear()
}

/**
 * The transcript has one scroll authority.
 *
 * Follow is reader intent, never a conclusion drawn from a content resize.
 * While following, layout changes keep the tail at the bottom. While reading,
 * they keep a retained row at its viewport offset. User movement updates that
 * anchor; a page request does not own it or consume it on an intermediate commit.
 * Browser anchoring is disabled so it cannot compete with these corrections.
 */
export function useDomTranscriptScroll(
  opts: UseDomTranscriptScrollOptions,
): UseDomTranscriptScrollResult {
  const {
    sessionId,
    scrollerRef,
    active,
    moreAbove,
    loadingOlder,
    loadOlder,
    rowsToRender,
    renderStart,
    onFollowChange,
    onPositionChange,
    lookupAnchorRow,
  } = opts

  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const trace = useCallback(
    (event: string, fields?: Record<string, unknown>) =>
      traceScroll(event, sessionRef.current, scrollerRef.current, fields),
    [scrollerRef],
  )
  /** For a React commit: no geometry read. */
  const traceInCommit = useCallback(
    (event: string, fields?: Record<string, unknown>) =>
      traceScroll(event, sessionRef.current, null, fields),
    [],
  )
  const [content, setContent] = useState<HTMLDivElement | null>(null)
  const [atBottom, setAtBottom] = useState(true)
  const followChangeRef = useRef(onFollowChange)
  useLayoutEffect(() => {
    followChangeRef.current = onFollowChange
  }, [onFollowChange])
  const following = useRef(true)
  const userScrolling = useRef(false)
  const writtenTop = useRef<number | null>(null)
  const lastTop = useRef(0)
  const geometry = useRef({ height: 0, viewport: 0 })
  const rowHeights = useRef(new WeakMap<Element, number>())
  const readingAnchor = useRef<ReadingAnchor | null>(null)
  // For the first frames after a reveal, a change of scrollTop is the browser's
  // (WebKit restores a display:none scroller to a stale offset), not reading.
  const restoring = useRef(false)
  // Until when a visual viewport resize (keyboard) is under way. Without the
  // visualViewport API every focused-composer change counts as one.
  const keyboardUntil = useRef(0)
  const hidden = useRef(false)
  const selectionPaused = useRef(false)
  // The row the reader last pressed or activated, until they scroll again.
  const priorityRow = useRef<HTMLElement | null>(null)

  const setScrollerRef = useCallback<RefCallback<HTMLDivElement>>(
    (element) => {
      scrollerRef.current = element
      if (element) {
        element.style.overflowAnchor = 'none'
        element.style.scrollBehavior = 'auto'
      }
      setScroller(element)
    },
    [scrollerRef],
  )

  const contentRef = useRef<HTMLDivElement | null>(null)
  const setContentRef = useCallback<RefCallback<HTMLDivElement>>((element) => {
    contentRef.current = element
    setContent(element)
  }, [])

  const setFollowing = useCallback((next: boolean, reason: string) => {
    if (following.current === next) return
    // Also called from commits; the write that follows carries the geometry.
    traceScroll(next ? 'follow on' : 'follow off', sessionRef.current, null, { reason })
    following.current = next
    setAtBottom(next)
    followChangeRef.current?.(next)
  }, [])

  const captureReadingAnchor = useCallback(
    (unappliedOffset = 0) => {
      const scroller = scrollerRef.current
      if (!scroller) return
      const viewport = scroller.getBoundingClientRect()
      readingAnchor.current = null
      const visible = (row: HTMLElement | undefined): DOMRect | undefined => {
        if (!row?.isConnected) return undefined
        const rect = row.getBoundingClientRect()
        return rect.bottom > viewport.top && rect.top < viewport.bottom ? rect : undefined
      }
      // A row the reader just activated (a fold, a tool run) keeps its place while
      // it grows; otherwise the row being read does.
      let retained = priorityRow.current ?? undefined
      let rect = visible(retained)
      const priority = rect !== undefined
      if (!rect) {
        priorityRow.current = null
        const line = viewport.top + scroller.clientHeight * READING_LINE
        retained = rowAtLine(scroller, contentRef.current, line)
        rect = visible(retained)
        // The line can fall below the last row of a short or trailing view.
        if (!rect && retained?.previousElementSibling && isRow(retained.previousElementSibling)) {
          retained = retained.previousElementSibling as HTMLElement
          rect = visible(retained)
        }
      }
      if (!retained || !rect) return
      // The rich row can leave the window during a prepend. Its measured shell
      // stays connected and includes the same margins/day mark before and after.
      const block = retained.hasAttribute('data-block')
        ? retained
        : (retained.querySelector<HTMLElement>('[data-block]') ?? retained)
      readingAnchor.current = {
        element: retained,
        shell: retained.hasAttribute('data-transcript-row'),
        key: block.dataset.rowKey ?? retained.dataset.transcriptRow,
        offset: rect.top - viewport.top - unappliedOffset,
        scrollTop: scroller.scrollTop,
      }
      traceScroll('anchor captured', sessionRef.current, scroller, {
        anchorKey: readingAnchor.current.key,
        anchorBlock: block.dataset.block,
        anchorOffset: readingAnchor.current.offset,
        anchorPriority: priority,
        unappliedOffset,
      })
    },
    [scrollerRef],
  )

  const writeOffset = useCallback(
    (offset: number, reason: string, fields?: Record<string, unknown>) => {
      const scroller = scrollerRef.current
      if (!scroller) return
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      const target = Math.max(0, Math.min(max, offset))
      if (Math.abs(scroller.scrollTop - target) > POSITION_EPSILON) {
        traceScroll('write', sessionRef.current, scroller, {
          reason,
          from: scroller.scrollTop,
          requested: offset,
          to: target,
          following: following.current,
          ...fields,
        })
        scroller.scrollTop = target
        writtenTop.current = scroller.scrollTop
        lastTop.current = scroller.scrollTop
      }
    },
    [scrollerRef],
  )

  const reconcileLayout = useCallback(
    ({
      rowsResized = false,
      immediate = false,
    }: {
      rowsResized?: boolean
      immediate?: boolean
    } = {}) => {
      const scroller = scrollerRef.current
      if (!active || !scroller || scroller.clientHeight === 0) return
      const height = scroller.scrollHeight
      const viewport = scroller.clientHeight
      const focused = scroller.ownerDocument.activeElement
      const editing =
        focused?.matches('textarea, input') || (focused as HTMLElement | null)?.isContentEditable
      // Safari pans/resizes the viewport as its keyboard opens. Writing a new
      // tail offset during that transition can cancel focus and close it again.
      // The transition is a visual viewport resize within KEYBOARD_TRANSITION_MS.
      // Keep geometry current, but wait for an observed row change before moving
      // the offset. Keyboard chrome can change content padding as well as the
      // viewport; neither is new transcript content. This also covers duplicate
      // deliveries and a scroll event arriving before the row observation.
      // Reader input re-anchors at once: its own scroll is under way.
      const keyboardMoving =
        !scroller.ownerDocument.defaultView?.visualViewport ||
        performance.now() < keyboardUntil.current
      if (editing && keyboardMoving && !rowsResized && !immediate && !restoring.current) {
        trace('reconcile deferred while editing', { following: following.current })
        geometry.current = { height, viewport }
        lastTop.current = scroller.scrollTop
        writtenTop.current = null
        return
      }
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      // A browser clamp can happen before its scroll event. If the previously
      // observed offset is now outside the legal range, reaching the new maximum
      // is a layout adjustment, not reader input that should request history.
      const clamped =
        lastTop.current > max && Math.abs(scroller.scrollTop - max) <= SCROLL_ROUNDING_EPSILON
      if (clamped) lastTop.current = scroller.scrollTop
      if (following.current) {
        writeOffset(scroller.scrollHeight, 'reconcile: keep tail', { rowsResized, clamped })
        readingAnchor.current = null
      } else {
        const anchor = readingAnchor.current
        let element = anchor?.element
        if (anchor && !element?.isConnected && anchor.key !== undefined) {
          const index = lookupAnchorRow?.(anchor.key)
          element =
            index === undefined
              ? undefined
              : (scroller.querySelector<HTMLElement>(`[data-block="${index}"]`) ?? undefined)
          element ??= [...scroller.querySelectorAll<HTMLElement>('[data-row-key]')].find(
            (row) =>
              row.dataset.rowKey === anchor.key ||
              (row.dataset.rowAliases !== undefined &&
                (JSON.parse(row.dataset.rowAliases) as string[]).includes(anchor.key!)),
          )
          element ??= [...scroller.querySelectorAll<HTMLElement>('[data-transcript-row]')].find(
            (row) => row.dataset.transcriptRow === anchor.key,
          )
        }
        if (anchor?.shell)
          element = element?.closest<HTMLElement>('[data-transcript-row]') ?? element
        if (anchor && !anchor.element && !element?.isConnected) {
          // A remembered position waits for the first rows; if they arrive
          // without its row, open at the tail as an unremembered tab does.
          if (scroller.querySelector('[data-block]')) {
            trace('remembered row missing, opening at tail', { anchorKey: anchor.key })
            readingAnchor.current = null
            setFollowing(true, 'remembered row missing')
            writeOffset(scroller.scrollHeight, 'reconcile: remembered row missing')
          }
        } else {
          let unappliedOffset = 0
          if (anchor && element?.isConnected) {
            // Include movement since capture: a compositor scroll can precede its
            // scroll event. Compensate layout without undoing that newer movement.
            // A reveal or a remembered position has no reader movement to keep.
            // A smaller range can move the browser to its boundary before either
            // callback. Only discard that observed clamp, not input which already
            // moved below the new boundary before the layout changed.
            const moved =
              restoring.current || !anchor.element || (clamped && anchor.scrollTop > max)
                ? 0
                : scroller.scrollTop - anchor.scrollTop
            const delta =
              element.getBoundingClientRect().top -
              scroller.getBoundingClientRect().top -
              anchor.offset +
              moved
            const wanted = Math.max(0, Math.min(max, scroller.scrollTop + delta))
            // Offsets land on whole pixels (WebKit truncates a fractional write).
            // Write the nearest pixel and keep the fraction in the anchor below.
            // A write that changes no pixel changes nothing on screen, but marks
            // the next scroll event, often the reader's own, as the controller's.
            const target = Math.round(wanted)
            if (Math.abs(target - scroller.scrollTop) >= SUBPIXEL_HOLD)
              writeOffset(target, 'reconcile: hold anchor', {
                anchorKey: anchor.key,
                anchorBlock: element.dataset.block,
                anchorRemembered: !anchor.element,
                anchorReResolved: anchor.element !== undefined && anchor.element !== element,
                anchorOffset: anchor.offset,
                delta,
                moved,
                restoring: restoring.current,
                clamped,
                rowsResized,
                immediate,
              })
            // Keep the reachable fraction the browser could not apply. Adopting
            // the rounded row offset would lose it on every small reflow.
            unappliedOffset = wanted - scroller.scrollTop
          }
          captureReadingAnchor(unappliedOffset)
        }
      }
      geometry.current = { height: scroller.scrollHeight, viewport: scroller.clientHeight }
      onPositionChange?.()
    },
    [
      active,
      captureReadingAnchor,
      scrollerRef,
      onPositionChange,
      lookupAnchorRow,
      setFollowing,
      trace,
      writeOffset,
    ],
  )

  /**
   * Adopt the reader's current position as the anchor. Layout the
   * ResizeObserver has not delivered yet (an image above the reader that
   * decoded since the last frame) is already in the geometry read here.
   * Capturing straight away would count that growth as the reader's own
   * movement, and the delivery that follows would see nothing to repair. Hold
   * the live anchor against it first; scroll since its capture is kept.
   */
  const reanchor = useCallback(() => {
    if (!following.current && readingAnchor.current?.element) reconcileLayout({ immediate: true })
    else captureReadingAnchor()
  }, [captureReadingAnchor, reconcileLayout])

  const releaseFollow = useCallback(
    (reason: string) => {
      userScrolling.current = true
      restoring.current = false
      setFollowing(false, reason)
      reanchor()
    },
    [reanchor, setFollowing],
  )

  const loadOlderAnchored = useCallback(() => {
    if (!moreAbove || loadingOlder) return
    trace('load older history')
    releaseFollow('load older history')
    loadOlder()
  }, [loadOlder, loadingOlder, moreAbove, releaseFollow, trace])

  const previousRenderStart = useRef(renderStart)
  useLayoutEffect(() => {
    if (previousRenderStart.current === renderStart) return
    traceInCommit('render window moved', {
      from: previousRenderStart.current,
      to: renderStart,
      following: following.current,
    })
    previousRenderStart.current = renderStart
    if (following.current) return
    // Revealing a history window moves the mounted head. Conserve the anchor
    // in that commit; waiting for the next resize can paint the empty old tile.
    // Ordinary streaming reflows still use the shared ResizeObserver below.
    reconcileLayout()
  }, [renderStart, reconcileLayout, traceInCommit])

  // A different conversation starts at its own tail, or where it was left if
  // its panel was evicted. Hiding/showing a retained panel leaves the reader's
  // intent and anchor intact.
  useLayoutEffect(() => {
    const saved = savedPositions.get(sessionId)
    traceInCommit(saved ? 'open at remembered position' : 'open at tail', {
      anchorKey: saved?.key,
      anchorOffset: saved?.offset,
    })
    readingAnchor.current = saved ? { ...saved, element: undefined, scrollTop: 0 } : null
    selectionPaused.current = false
    userScrolling.current = false
    priorityRow.current = null
    writtenTop.current = null
    rowHeights.current = new WeakMap()
    setFollowing(!saved, saved ? 'remembered position' : 'session opened')
  }, [sessionId, setFollowing, traceInCommit])

  // Remember where a hidden or unmounted reader left off. The anchor is current
  // from its last scroll or reconcile; geometry is unreadable once hidden.
  useLayoutEffect(() => {
    if (!active) return
    // The browser's reveal offset lands with the first layout. After that, a
    // scroll is the reader's again (native Find, focus moves, autoscroll).
    let frame = 0
    if (hidden.current) {
      traceInCommit('revealed, ignoring browser scroll for two frames', {
        following: following.current,
      })
      restoring.current = true
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          restoring.current = false
          traceScroll('reveal window closed', sessionId, scrollerRef.current, {
            following: following.current,
          })
        })
      })
    }
    return () => {
      hidden.current = true
      cancelAnimationFrame(frame)
      const anchor = readingAnchor.current
      traceScroll(
        following.current || !anchor ? 'hidden, remembering tail' : 'hidden, remembering position',
        sessionId,
        null,
        { following: following.current, anchorKey: anchor?.key, anchorOffset: anchor?.offset },
      )
      if (following.current || !anchor) savedPositions.delete(sessionId)
      else
        savedPositions.set(sessionId, {
          shell: anchor.shell,
          key: anchor.key,
          offset: anchor.offset,
        })
    }
  }, [active, sessionId, scrollerRef, traceInCommit])

  const reconcileRef = useRef(reconcileLayout)
  reconcileRef.current = reconcileLayout
  const rowObserver = useRef<ResizeObserver | null>(null)
  const observerFrame = useRef<number | null>(null)
  // A row that went since the last delivery. It has no resize entry of its own,
  // but the height it took with it is a row change, not keyboard chrome.
  const rowsRemoved = useRef(false)

  // One row observer for the life of the scroller and session. Its initial
  // delivery opens a conversation at its tail. Geometry is read after the
  // browser's natural layout, before paint, rather than forcing the whole page
  // to lay out during React's commit. Two rows can resize in opposite
  // directions without changing the content box, so rows are observed too and
  // net-zero reflow still conserves place. Rows are observed as they mount and
  // released as they go; a streamed change costs its new rows, not every row.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another session starts its own observation and initial delivery.
  useLayoutEffect(() => {
    if (!active || !scroller || !content) return
    const observer = new ResizeObserver((entries) => {
      let rowsResized = rowsRemoved.current
      rowsRemoved.current = false
      let resizedRows = 0
      for (const entry of entries) {
        if (!isRow(entry.target)) continue
        const previous = rowHeights.current.get(entry.target)
        if (previous !== entry.contentRect.height) {
          rowsResized = true
          resizedRows += 1
        }
        rowHeights.current.set(entry.target, entry.contentRect.height)
      }
      // A second delivery in the same frame that resized nothing and left the
      // scroll range as the first reconcile saw it has nothing to repair.
      const frame = scroller.ownerDocument.timeline?.currentTime
      const sameFrame = typeof frame === 'number' && frame === observerFrame.current
      observerFrame.current = typeof frame === 'number' ? frame : null
      if (
        sameFrame &&
        !rowsResized &&
        geometry.current.height === scroller.scrollHeight &&
        geometry.current.viewport === scroller.clientHeight
      ) {
        traceScroll('resize coalesced', sessionRef.current, null, { entries: entries.length })
        return
      }
      traceScroll('resize observed', sessionRef.current, null, {
        entries: entries.length,
        resizedRows,
      })
      reconcileRef.current({ rowsResized })
    })
    const rows = '[data-block], [data-transcript-row]'
    const track = (node: Node, observe: boolean): number => {
      if (!(node instanceof Element)) return 0
      let count = 0
      const apply = (row: Element) => {
        if (observe) observer.observe(row)
        else observer.unobserve(row)
        count += 1
      }
      if (node.matches(rows)) apply(node)
      for (const row of node.querySelectorAll(rows)) apply(row)
      return count
    }
    observer.observe(content)
    observer.observe(scroller)
    let observed = 0
    for (const row of content.querySelectorAll(rows)) {
      observer.observe(row)
      observed += 1
    }
    const mutations = new MutationObserver((records) => {
      let added = 0
      let removed = 0
      for (const record of records) {
        for (const node of record.removedNodes) removed += track(node, false)
        for (const node of record.addedNodes) added += track(node, true)
      }
      if (removed) rowsRemoved.current = true
      if (added || removed)
        traceScroll('rows observed', sessionRef.current, null, { added, removed })
    })
    mutations.observe(content, { childList: true, subtree: true })
    rowObserver.current = observer
    traceInCommit('row observer attached', { observed })
    return () => {
      mutations.disconnect()
      observer.disconnect()
      rowObserver.current = null
      rowsRemoved.current = false
    }
  }, [sessionId, active, scroller, content, traceInCommit])

  // A row change that resizes nothing (a replacement of equal height) still
  // reconciles once. Re-arming the content box's observation delivers it after
  // this commit's layout, before paint, in the same callback as the new rows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new row list is the trigger.
  useLayoutEffect(() => {
    if (!content) return
    rowObserver.current?.observe(content)
  }, [rowsToRender, content])

  const onScroll = useCallback(() => {
    const element = scrollerRef.current
    if (!element) return
    const top = element.scrollTop
    const previous = lastTop.current
    const ownWrite = writtenTop.current !== null && Math.abs(top - writtenTop.current) <= 0.5
    const layoutChanged =
      geometry.current.height !== element.scrollHeight ||
      geometry.current.viewport !== element.clientHeight
    writtenTop.current = null
    if (top !== previous && log.isLevelRequested('trace'))
      trace('scroll event', {
        previous,
        source: ownWrite
          ? 'own write'
          : restoring.current
            ? 'browser restore'
            : layoutChanged
              ? 'layout change'
              : userScrolling.current
                ? 'reader'
                : 'browser',
        following: following.current,
        layoutChanged,
        restoring: restoring.current,
        userScrolling: userScrolling.current,
      })
    // WebKit's scrolling thread can answer a write made just after a large
    // content change with an older, clamped offset: the view leaves the tail
    // with no input and no layout change. Following is intent; put it back.
    const strayed =
      following.current &&
      !ownWrite &&
      !layoutChanged &&
      !restoring.current &&
      !userScrolling.current &&
      top < previous - SCROLL_ROUNDING_EPSILON
    if (strayed) {
      trace('browser moved off the tail while following', { previous })
      reconcileLayout({ immediate: true })
    }
    // A revealed panel's scroll comes from the browser, not the reader: put the
    // anchor back rather than adopting the restored offset as a new position.
    else if (layoutChanged || restoring.current) reconcileLayout()
    const readerMoved = !ownWrite && !layoutChanged && !restoring.current && userScrolling.current
    if (readerMoved) {
      priorityRow.current = null
      const gap = element.scrollHeight - element.clientHeight - top
      // Upward input already released follow before scrolling. Settling back
      // within the tail (an elastic bounce, subpixel rounding) is not leaving it.
      if (top < previous && gap > BOTTOM_EPSILON) setFollowing(false, 'scrolled up')
      else if (top > previous && !selectionPaused.current && gap <= BOTTOM_EPSILON) {
        setFollowing(true, 'scrolled to tail')
      }
    }
    lastTop.current = element.scrollTop
    // A remembered position stays pending until its row mounts.
    const pending = readingAnchor.current !== null && !readingAnchor.current.element
    // Reconciliation already kept the intended position. Its own scroll event
    // and duplicate no-motion events must not replace it with a rounded one.
    // Browser Find/focus and smooth navigation can move without wheel intent.
    if (
      !following.current &&
      !pending &&
      !ownWrite &&
      !layoutChanged &&
      !restoring.current &&
      (top !== previous || readingAnchor.current === null)
    )
      reanchor()
    onPositionChange?.()
    if (
      readerMoved &&
      top < previous &&
      // Start revealing history two viewports before its mounted edge. A fast
      // wheel/touch burst can cross the old 120px threshold in one frame.
      top < Math.max(HISTORY_EDGE, element.clientHeight * 2)
    )
      loadOlderAnchored()
  }, [
    reanchor,
    loadOlderAnchored,
    reconcileLayout,
    scrollerRef,
    setFollowing,
    onPositionChange,
    trace,
  ])

  // Release before the browser scrolls, so streaming cannot swallow the first
  // wheel notch or touch move. Nested code/table scrollers keep their own input.
  useEffect(() => {
    if (!active || !scroller) return
    const onNativeFind = (event: Event) => {
      trace('native find', { event: event.type })
      userScrolling.current = false
      setFollowing(false, 'native find')
      readingAnchor.current = null
      writtenTop.current = null
    }
    const onWindowLayout = () => {
      trace('window layout event')
      reconcileLayout({ rowsResized: true })
    }
    let touchY: number | undefined
    const onUpwardInput = (input: string): void => {
      trace('upward input', { input })
      releaseFollow(input)
      // A short/collapsed page has no scroll range, and input at the top
      // produces no scroll event. The reader can still request older history.
      if (scroller.scrollTop <= 0) loadOlderAnchored()
    }
    const scrollsFeed = (event: Event): boolean => {
      let target = event.target instanceof Element ? event.target : null
      while (target && target !== scroller) {
        if (
          ['auto', 'scroll'].includes(getComputedStyle(target).overflowY) &&
          target.scrollHeight > target.clientHeight
        )
          return false
        target = target.parentElement
      }
      return target === scroller
    }
    // The reader pressed or activated this row: it keeps its place while it
    // grows, even above the reading line, until the reader scrolls again.
    // While following it waits for the release its activation usually brings.
    const prioritize = (target: EventTarget | null): void => {
      const row = target instanceof Element ? outerRow(target) : undefined
      if (!row || !scroller.contains(row)) return
      priorityRow.current = row
      if (!following.current) reanchor()
    }
    const onWheel = (event: WheelEvent): void => {
      if (!scrollsFeed(event)) return
      priorityRow.current = null
      userScrolling.current = true
      restoring.current = false
      if (event.deltaY < 0) onUpwardInput('wheel up')
    }
    const onTouchStart = (event: TouchEvent): void => {
      touchY = event.touches[0]?.clientY
    }
    const onTouchMove = (event: TouchEvent): void => {
      if (!scrollsFeed(event)) return
      const y = event.touches[0]?.clientY
      priorityRow.current = null
      userScrolling.current = true
      restoring.current = false
      if (y !== undefined && touchY !== undefined && y > touchY) onUpwardInput('touch drag down')
      touchY = y
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.target instanceof Element &&
        event.target.closest('input, textarea, [contenteditable="true"]')
      )
        return
      if (
        (event.key === 'Enter' || event.key === ' ') &&
        event.target instanceof Element &&
        event.target !== scroller &&
        event.target.closest('button, summary, a[href], [role="button"]')
      ) {
        prioritize(event.target)
        return
      }
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
        priorityRow.current = null
        userScrolling.current = true
        restoring.current = false
        if (
          ['ArrowUp', 'PageUp', 'Home'].includes(event.key) ||
          (event.key === ' ' && event.shiftKey)
        )
          onUpwardInput(
            `key ${event.shiftKey ? 'Shift+' : ''}${event.key === ' ' ? 'Space' : event.key}`,
          )
      }
    }
    const onPointerDown = (event: PointerEvent): void => {
      const rect = scroller.getBoundingClientRect()
      if (
        event.pointerType !== 'touch' &&
        event.target === scroller &&
        (event.clientX >= rect.right - 18 || event.clientX <= rect.left + 18)
      ) {
        trace('pointer down at scroller edge', {
          clientX: event.clientX,
          left: rect.left,
          right: rect.right,
        })
        releaseFollow('pointer down at scroller edge')
      } else prioritize(event.target)
    }
    const view = scroller.ownerDocument.defaultView
    const onKeyboard = (): void => {
      keyboardUntil.current = performance.now() + KEYBOARD_TRANSITION_MS
    }
    view?.visualViewport?.addEventListener('resize', onKeyboard)
    scroller.addEventListener('wheel', onWheel, { passive: true })
    scroller.addEventListener('touchstart', onTouchStart, { passive: true })
    scroller.addEventListener('touchmove', onTouchMove, { passive: true })
    scroller.addEventListener('keydown', onKeyDown)
    scroller.addEventListener('pointerdown', onPointerDown)
    scroller.addEventListener('podium-transcript-find-start', onNativeFind)
    scroller.addEventListener('podium-transcript-layout', onWindowLayout)
    scroller.addEventListener('beforematch', onNativeFind, true)
    return () => {
      view?.visualViewport?.removeEventListener('resize', onKeyboard)
      scroller.removeEventListener('wheel', onWheel)
      scroller.removeEventListener('touchstart', onTouchStart)
      scroller.removeEventListener('touchmove', onTouchMove)
      scroller.removeEventListener('keydown', onKeyDown)
      scroller.removeEventListener('pointerdown', onPointerDown)
      scroller.removeEventListener('podium-transcript-find-start', onNativeFind)
      scroller.removeEventListener('podium-transcript-layout', onWindowLayout)
      scroller.removeEventListener('beforematch', onNativeFind, true)
    }
  }, [
    active,
    scroller,
    reanchor,
    releaseFollow,
    loadOlderAnchored,
    setFollowing,
    reconcileLayout,
    trace,
  ])

  const onPointerUp = useCallback(() => {
    const selection = window.getSelection()
    if (
      selection &&
      !selection.isCollapsed &&
      selection.rangeCount > 0 &&
      scrollerRef.current?.contains(selection.getRangeAt(0).commonAncestorContainer) &&
      !selectionPaused.current
    ) {
      selectionPaused.current = true
      releaseFollow('text selected (pointer up)')
    }
  }, [releaseFollow, scrollerRef])

  useEffect(() => {
    if (!active) return
    const onSelectionChange = (): void => {
      const scroller = scrollerRef.current
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        selectionPaused.current = false
        return
      }
      if (!scroller) return
      const range = selection.getRangeAt(0)
      if (scroller.contains(range.commonAncestorContainer) && !selectionPaused.current) {
        selectionPaused.current = true
        releaseFollow('text selected')
      }
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      selectionPaused.current = false
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [active, scrollerRef, releaseFollow])

  const jumpToBottom = useCallback(() => {
    trace('jump to bottom', { caller: callerOf() })
    priorityRow.current = null
    userScrolling.current = false
    readingAnchor.current = null
    setFollowing(true, 'jump to bottom')
    // Explicit intent: a send or Newest from a focused composer lands now,
    // not at the next row change. The keyboard is already open by then.
    reconcileLayout({ immediate: true })
  }, [reconcileLayout, setFollowing, trace])

  const scrollToOffset = useCallback(
    (offset: number) => {
      const scroller = scrollerRef.current
      if (!scroller) return
      trace('scroll to offset', { offset, caller: callerOf() })
      priorityRow.current = null
      userScrolling.current = true
      restoring.current = false
      // Only a move toward the tail can resume following; a small step up from
      // it (the shelf forwards raw wheel deltas) must release.
      setFollowing(
        offset >= scroller.scrollTop &&
          offset >= scroller.scrollHeight - scroller.clientHeight - BOTTOM_EPSILON,
        'scroll to offset',
      )
      writeOffset(offset, 'scroll to offset')
      captureReadingAnchor()
      onPositionChange?.()
    },
    [captureReadingAnchor, scrollerRef, setFollowing, onPositionChange, writeOffset, trace],
  )

  const scrollBy = useCallback(
    (delta: number) => {
      const scroller = scrollerRef.current
      if (scroller) scrollToOffset(scroller.scrollTop + delta)
    },
    [scrollerRef, scrollToOffset],
  )

  const scrollToBlock = useCallback(
    (index: number, opts?: { instant?: boolean; memberKey?: string }): void => {
      const scroller = scrollerRef.current
      const row = scroller?.querySelector<HTMLElement>(`[data-block="${index}"]`)
      // Row addresses intentionally group a run. Search names the exact member;
      // prefer its leaf over the turn owner's alias of that same first record.
      const member =
        opts?.memberKey === undefined
          ? undefined
          : [
              ...(scroller?.querySelectorAll<HTMLElement>(
                '[data-transcript-member-key], [data-row-key]',
              ) ?? []),
            ].find(
              (element) =>
                (element.dataset.transcriptMemberKey ??
                  (element.hasAttribute('data-turn-fold') ? undefined : element.dataset.rowKey)) ===
                opts.memberKey,
            )
      const target =
        opts?.memberKey === undefined
          ? row
          : (member ?? (row?.hasAttribute('data-transcript-placeholder') ? row : undefined))
      if (!scroller || !target) {
        trace('scroll to block: target not mounted', {
          index,
          memberKey: opts?.memberKey,
          caller: callerOf(),
        })
        return
      }
      if (target.hasAttribute('data-transcript-placeholder')) {
        trace('scroll to block: expanding placeholder first', { index, memberKey: opts?.memberKey })
        // Called by effects as well as input handlers. Expand outside React's
        // commit, then let this same controller align the real row's geometry.
        requestAnimationFrame(() => {
          if (scrollerRef.current !== scroller || !target.isConnected) return
          target.dispatchEvent(new Event('podium-transcript-reveal', { bubbles: true }))
          scrollToBlock(index, opts)
        })
        return
      }
      priorityRow.current = null
      releaseFollow('scroll to block')
      userScrolling.current = false
      const viewport = scroller.getBoundingClientRect()
      const rect = target.getBoundingClientRect()
      const top =
        scroller.scrollTop + rect.top - viewport.top - (scroller.clientHeight - rect.height) / 2
      trace('scroll to block', {
        index,
        memberKey: opts?.memberKey,
        rowKey: target.dataset.rowKey,
        to: top,
        instant: opts?.instant === true,
        caller: callerOf(),
      })
      scroller.scrollTo({ top, behavior: opts?.instant ? 'instant' : 'smooth' })
      captureReadingAnchor()
    },
    [captureReadingAnchor, releaseFollow, scrollerRef, trace],
  )

  const releaseFollowExternal = useCallback(
    () => releaseFollow(`released by caller ${callerOf()}`),
    [releaseFollow],
  )

  return {
    atBottom,
    setScrollerRef,
    setContentRef,
    onScroll,
    onPointerUp,
    jumpToBottom,
    pinToBottom: jumpToBottom,
    loadOlder: loadOlderAnchored,
    scrollToBlock,
    scrollToOffset,
    scrollBy,
    releaseFollow: releaseFollowExternal,
  }
}
