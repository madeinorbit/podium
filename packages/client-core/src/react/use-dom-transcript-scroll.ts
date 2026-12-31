// Chat scroll code: a change here needs `bun run test:chat-scroll` on an agents VM (docs/agents/testing.md).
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
  /** In a row that starts above the viewport: the point inside it the hold
   *  keeps still, and that point's offset. */
  point?: HoldPoint
  pointOffset?: number
  /** Where the point sits in the row's DOM (child indices, and for text the
   *  character), to find it again after a render replaced its node. */
  pointPath?: number[] | undefined
  pointCharacter?: number | undefined
}

/** An element, or one character of text, inside the reader's row. */
type HoldPoint = HTMLElement | Range

// Close enough to count as the tail: subpixel layout and Safari's elastic
// bounce-back leave a reader at the end a few pixels short of the maximum.
const BOTTOM_EPSILON = 10
const POSITION_EPSILON = 0.01
// Scroll dimensions and an applied offset can differ by a rounded CSS pixel.
const SCROLL_ROUNDING_EPSILON = 1
// Chromium and WebKit land element scroll offsets on whole CSS pixels.
const SUBPIXEL_HOLD = 0.5
const HISTORY_EDGE = 120
// Where the reader's eye rests, as a fraction of the viewport from its top.
// The anchor is the row on this line: growth in rows between the viewport's
// top edge and the line moves what is being read, so it is held as well.
const READING_LINE = 0.4

// Reader input is in progress until this long after its last wheel notch, key,
// touch end or momentum scroll event (when the engine sends no `scrollend`).
const REST_QUIET_MS = 150
// How long after input a movement without its scroll event still counts as the
// reader's (a long frame delays the event).
const PENDING_SCROLL_MS = 1000
// How long after a visual viewport resize (an on-screen keyboard opening or
// closing) the keyboard transition counts as running.
const KEYBOARD_TRANSITION_MS = 500

const isRow = (element: Element): boolean =>
  element.hasAttribute('data-transcript-row') || element.hasAttribute('data-block')

/** A row the reader can be reading. The web feed keeps the prompt of the turn its
 *  window starts in at the head of the list for the shelf only: no height, out of
 *  sight. Above a last turn shorter than the pane it lies below the reading line,
 *  and held as the anchor it took the reader to the start of the history when that
 *  entered (POD-9605). */
const isReadingRow = (element: Element): boolean =>
  isRow(element) && !element.hasAttribute('data-transcript-detached')

/**
 * Whether this engine holds a scroller's position across layout changes above
 * the viewport (CSS scroll anchoring). Parsing `overflow-anchor` is not enough:
 * an engine can accept the property and not anchor. A detached probe scroller
 * grows a block above its anchor and reads the adjustment. Blink applies it
 * after any layout, including this forced one. WebKit is never probed: see
 * below.
 */
let anchoringProbe: boolean | undefined
let anchoringOverride: boolean | undefined
function engineAnchors(doc: Document): boolean {
  if (anchoringOverride !== undefined) return anchoringOverride
  if (anchoringProbe !== undefined) return anchoringProbe
  const view = doc.defaultView
  // WebKit takes the fallback even where it anchors (Playwright WebKit 26.4,
  // Safari 27): it undid most of a scroll while rows mounted, one 1034 px frame
  // per fast-paging run (POD-9023). Re-test with the harness's --anchoring on.
  const webkit = view?.navigator?.vendor === 'Apple Computer, Inc.'
  if (webkit || !view?.CSS?.supports?.('overflow-anchor', 'auto') || !doc.body) {
    anchoringProbe = false
    return false
  }
  const box = doc.createElement('div')
  box.style.cssText =
    'position:fixed;left:-10000px;top:0;width:100px;height:100px;overflow-y:scroll;' +
    'overflow-anchor:auto;contain:strict;opacity:0;pointer-events:none'
  const above = doc.createElement('div')
  above.style.height = '50px'
  const anchor = doc.createElement('div')
  anchor.style.height = '100px'
  const below = doc.createElement('div')
  below.style.height = '200px'
  box.append(above, anchor, below)
  doc.body.append(box)
  try {
    box.scrollTop = 60
    above.style.height = '90px'
    anchoringProbe = Math.abs(box.scrollTop - 100) < 1
  } finally {
    box.remove()
  }
  return anchoringProbe
}

/**
 * With browser anchoring, the part of the scroll since the anchor's capture
 * that is the reader's. Scroll events re-capture, so this is movement whose
 * event has not arrived (a long frame). It is the reader's if it fits their
 * input since capture (same direction, no larger); if the browser also held a
 * change, the rest after its adjustment is. Anything else is the browser's.
 */
function readerScroll(scrolled: number, rowShift: number, travel: number): number {
  if (Number.isNaN(travel)) return 0
  if (Math.abs(scrolled) < 0.5) {
    // The offset is back at its captured value, yet the row moved on screen by
    // exactly the input since: the browser held a change and a touch step the
    // compositor held back (a long task) cancelled it in the offset. Repairing
    // it would take back the reader's step (POD-9097).
    const reader = -rowShift
    return Math.abs(reader) >= 0.5 && Math.abs(reader - travel) <= 1 ? reader : 0
  }
  if (!browserHeld(scrolled, rowShift, travel)) return scrolled
  // Held: the reader's part is the row's move on screen if it fits the input.
  // A residue under half a pixel is rounding, which the repair keeps.
  const reader = -rowShift
  return Math.abs(reader) >= 0.5 && fitsInput(reader, travel) ? reader : 0
}

/** Movement the reader's input explains: none, or no more than it, its way. */
function fitsInput(movement: number, travel: number): boolean {
  return (
    Math.abs(movement) < 0.5 ||
    (Math.sign(movement) === Math.sign(travel) && Math.abs(movement) <= Math.abs(travel) + 1)
  )
}

/**
 * Whether the browser held a layout change that came with the scroll since
 * capture. Missed: the scroll is the reader's alone (`scrolled`). Held: the
 * browser kept the row's place and the reader moved it on screen (`-rowShift`).
 * A reading fits the reader's input if it is no movement, or movement in the
 * input's direction and no larger. When both fit, the one nearer the input
 * wins; when neither does, or the input's size is unknown, the browser held.
 */
function browserHeld(scrolled: number, rowShift: number, travel: number): boolean {
  // No scroll at all: a browser that held a change would have scrolled.
  if (Math.abs(scrolled) < 0.5) return Math.abs(rowShift) < 0.5
  if (Number.isNaN(travel)) return true
  const held = -rowShift
  if (fitsInput(scrolled, travel) && fitsInput(held, travel))
    return Math.abs(held - travel) < Math.abs(scrolled - travel)
  return !fitsInput(scrolled, travel)
}

/** Tests: force browser anchoring on or off (undefined: detect). */
export function setTranscriptAnchoringForTests(anchors: boolean | undefined): void {
  anchoringOverride = anchors
}

// While reading with browser anchoring, only the row being read (or the row the
// reader just activated) may be the browser's anchor. Rows between the
// viewport's top edge and the reading line, the history pager, the spacer and
// banners are excluded with their subtrees, so growth in them moves the content
// above the reader rather than the reader.
const ANCHOR_STYLE_ID = 'podium-transcript-anchoring'
function ensureAnchorStyle(doc: Document): void {
  if (doc.getElementById(ANCHOR_STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = ANCHOR_STYLE_ID
  style.textContent =
    '[data-transcript-anchoring] > :not([data-reading-anchor]) { overflow-anchor: none; }'
  doc.head.append(style)
}

/** The outermost transcript row containing `element`: a window shell, or else
 *  the outermost `[data-block]` (an open turn nests its members' blocks). */
/** A box inside the feed that scrolls on its own holds the event's target. */
function inNestedScroller(target: EventTarget | null, scroller: HTMLElement): boolean {
  let element = target instanceof Element ? target : null
  while (element && element !== scroller) {
    if (element instanceof HTMLElement && element.scrollHeight > element.clientHeight) {
      const { overflowY } = getComputedStyle(element)
      if (overflowY === 'auto' || overflowY === 'scroll') return true
    }
    element = element.parentElement
  }
  return false
}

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
    for (const child of content.children) if (isReadingRow(child)) rows.push(child as HTMLElement)
  } else {
    for (const row of scroller.querySelectorAll<HTMLElement>('[data-transcript-row], [data-block]'))
      if (outerRow(row) === row && isReadingRow(row)) rows.push(row)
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

const MEDIA = 'img, svg, video, canvas, picture'

/** Whether the reader sees anything in `element`: text or media. A decorative
 *  box (the transcript rail runs the row's full height with no content) is not
 *  what the reader looks at. Stops at the first visible text. */
function shows(element: HTMLElement): boolean {
  if (element.matches(MEDIA) || element.querySelector(MEDIA)) return true
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    if (/\S/.test((node as Text).data)) return true
  return false
}

/** The first element of `row` with content visible below the top edge `top`:
 *  a few rects per level, no hit test. */
function firstVisibleIn(row: HTMLElement, top: number): HTMLElement {
  let at = row
  for (let depth = 0; depth < 12; depth += 1) {
    let next: HTMLElement | null = null
    for (const child of at.children) {
      if (!(child instanceof HTMLElement)) continue
      const box = child.getBoundingClientRect()
      if (box.height > 0 && box.bottom > top && shows(child)) {
        next = child
        break
      }
    }
    if (!next) break
    at = next
    if (at.getBoundingClientRect().top >= top) break
  }
  return at
}

/** The first character of `block` on the line across `edge` (with the edge
 *  between two lines, on the line below it): a binary search over
 *  one-character ranges in text order, no hit test. */
function characterAt(block: HTMLElement, edge: number): Range | null {
  const range = block.ownerDocument.createRange()
  const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    if (!text.length) continue
    range.selectNodeContents(text)
    if (range.getBoundingClientRect().bottom <= edge) continue
    let low = 0
    let high = text.length - 1
    while (low < high) {
      const middle = (low + high) >> 1
      range.setStart(text, middle)
      range.setEnd(text, middle + 1)
      if (range.getBoundingClientRect().bottom > edge) high = middle
      else low = middle + 1
    }
    // A collapsed space at a line break has no box: take the next character.
    for (let at = low; at < text.length; at += 1) {
      range.setStart(text, at)
      range.setEnd(text, at + 1)
      if (range.getBoundingClientRect().height > 0) return range
    }
  }
  return null
}

/**
 * What the hold keeps still in a row that starts above the viewport `box`:
 * what the reader sees at the top edge. Holding the row's top lets that text
 * move when the row reflows above it (a narrower pane, a late font). This is
 * the first element with content visible below the edge, or inside a leaf
 * block across the edge the first character on the line at it, picked fresh
 * at each capture. It is the rule the scroll recorder measures the reader by
 * (POD-9025, POD-9097).
 */
function holdPointIn(row: HTMLElement, box: DOMRect): HoldPoint {
  const element = firstVisibleIn(row, box.top)
  if (element.getBoundingClientRect().top >= box.top) return element
  return characterAt(element, box.top + 4) ?? element
}

function childIndex(node: Node): number {
  let index = 0
  for (let at = node.previousSibling; at; at = at.previousSibling) index += 1
  return index
}

/** Child indices from `row` down to the point's node. */
function pointPath(row: HTMLElement, point: HoldPoint): number[] | undefined {
  const path: number[] = []
  for (let at: Node = point instanceof Range ? point.startContainer : point; at !== row; ) {
    const parent = at.parentNode
    if (!parent) return undefined
    path.push(childIndex(at))
    at = parent
  }
  return path.reverse()
}

/** The anchor's point in `row` now: itself, or found again by its path after a
 *  render replaced its node with an equal one. */
function resolvePoint(anchor: ReadingAnchor, row: HTMLElement): HoldPoint | undefined {
  const point = anchor.point
  if (!point) return undefined
  const node = point instanceof Range ? point.startContainer : point
  if (node.isConnected && row.contains(node)) return point
  if (!anchor.pointPath) return undefined
  let at: Node | undefined = row
  for (const index of anchor.pointPath) at = at?.childNodes[index]
  if (!at) return undefined
  if (anchor.pointCharacter === undefined) return at instanceof HTMLElement ? at : undefined
  if (!(at instanceof Text) || anchor.pointCharacter >= at.length) return undefined
  const range = row.ownerDocument.createRange()
  range.setStart(at, anchor.pointCharacter)
  range.setEnd(at, anchor.pointCharacter + 1)
  return range
}

function holdPointRect(point: HoldPoint): DOMRect | undefined {
  const rect = point.getBoundingClientRect()
  return rect.height > 0 ? rect : undefined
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
 * The transcript has one scroll authority per mode.
 *
 * Follow is reader intent, never a conclusion drawn from a content resize.
 * While following, browser anchoring is off and the controller keeps the tail at
 * the bottom. While reading, an engine with scroll anchoring holds the row being
 * read itself (`overflow-anchor: auto`, every other row excluded); the controller
 * only tracks that row and, at rest, repairs what the browser left (a width
 * rewrap, a removed anchor). Without anchoring the controller holds the row, but
 * also only at rest. Reader input is never interrupted by a write: during input
 * a needed correction waits for rest. The one exception is the top edge, where
 * no engine anchors and the reader's upward scroll is already clamped. Explicit
 * jumps (search, minimap, pinned prompt, send, reveal) are the controller's.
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
  // End in the feed is Jump to bottom; the key handler is set up before it.
  const endKey = useRef<() => void>(() => {})
  // Whether the reader's last press was in the feed. A ref: the listeners'
  // effect re-runs as history pages in, and End comes after the press.
  const pressedInFeed = useRef(false)
  // For the first frames after a reveal, a change of scrollTop is the browser's
  // (WebKit restores a display:none scroller to a stale offset), not reading.
  const restoring = useRef(false)
  const hidden = useRef(false)
  const selectionPaused = useRef(false)
  // The row the reader last pressed or activated, until they scroll again.
  const priorityRow = useRef<HTMLElement | null>(null)
  // Whether the browser holds the reader while reading (see engineAnchors).
  const nativeAnchoring = useRef(anchoringOverride ?? anchoringProbe ?? false)
  // The row marked as the browser's only anchor candidate.
  const anchorMark = useRef<HTMLElement | null>(null)
  // Reader input: a touch or scrollbar drag in progress, or a wheel notch, key or
  // momentum scroll within REST_QUIET_MS. A correction needed meanwhile waits.
  const touchActive = useRef(false)
  const dragActive = useRef(false)
  const inputUntil = useRef(0)
  // The end of the quiet period after the last wheel notch or scroll key.
  const discreteUntil = useRef(0)
  const settlePending = useRef(false)
  // The offset before an at-rest repair, until the frame that paints it.
  const unpaintedRepair = useRef<number | null>(null)
  // The browser did not hold a large change during input (an engine that drops
  // anchoring while script or the reader scrolls). Until rest, this anchor is
  // held the way an engine without anchoring is: corrections carried, applied
  // at rest.
  const scriptHeld = useRef(false)
  // The reader's input since the anchor's capture (px, scrollTop direction): wheel
  // deltas and finger travel. NaN after keys, whose distance is not known.
  const inputTravel = useRef(0)
  // Touch state outlives the listener effect, which re-runs on renders (a
  // history page mounting) in the middle of a touch.
  const touchY = useRef<number | undefined>(undefined)
  // Finger travel since this touch started (px, downward positive).
  const touchTravel = useRef(0)
  // Until when a visual viewport resize (keyboard) is under way. Without the
  // visualViewport API every focused-composer change counts as one.
  const keyboardUntil = useRef(0)

  const setScrollerRef = useCallback<RefCallback<HTMLDivElement>>(
    (element) => {
      scrollerRef.current = element
      if (element) {
        element.style.overflowAnchor =
          nativeAnchoring.current && !following.current ? 'auto' : 'none'
        element.style.scrollBehavior = 'auto'
      }
      setScroller(element)
    },
    [scrollerRef],
  )

  const contentRef = useRef<HTMLDivElement | null>(null)
  const setContentRef = useCallback<RefCallback<HTMLDivElement>>((element) => {
    contentRef.current = element
    if (element && nativeAnchoring.current && !following.current)
      element.setAttribute('data-transcript-anchoring', '')
    setContent(element)
  }, [])

  /**
   * Hand layout changes to the browser while reading and take them back while
   * following, in the same task as the intent flips: no layout change is
   * handled by both authorities or by neither.
   */
  const applyAnchoringMode = useCallback(() => {
    const scroller = scrollerRef.current
    const browserHolds = nativeAnchoring.current && !following.current
    if (scroller) scroller.style.overflowAnchor = browserHolds ? 'auto' : 'none'
    const content = contentRef.current
    if (content) {
      if (browserHolds) content.setAttribute('data-transcript-anchoring', '')
      else content.removeAttribute('data-transcript-anchoring')
    }
  }, [scrollerRef])

  const markAnchor = useCallback((row: HTMLElement | null) => {
    if (anchorMark.current === row) return
    anchorMark.current?.removeAttribute('data-reading-anchor')
    anchorMark.current = row
    row?.setAttribute('data-reading-anchor', '')
  }, [])

  const setFollowing = useCallback(
    (next: boolean, reason: string) => {
      if (following.current === next) return
      // Also called from commits; the write that follows carries the geometry.
      traceScroll(next ? 'follow on' : 'follow off', sessionRef.current, null, {
        reason,
        browserAnchoring: nativeAnchoring.current && !next,
      })
      following.current = next
      applyAnchoringMode()
      setAtBottom(next)
      followChangeRef.current?.(next)
    },
    [applyAnchoringMode],
  )

  const readerInput = useCallback((): boolean => {
    if (touchActive.current || dragActive.current) return true
    const now = performance.now()
    if (now < inputUntil.current) return true
    // A long frame can outlast the quiet period while the reader's last movement
    // still waits for its scroll event. Until it arrives, that movement would
    // read as drift: rest needs the offset to match the last event's.
    // An anchoring adjustment also moves the offset before its event, but keeps
    // the row being read in place: only movement on screen is the reader's.
    const scroller = scrollerRef.current
    if (
      scroller === null ||
      now - inputUntil.current >= PENDING_SCROLL_MS ||
      writtenTop.current !== null ||
      Math.abs(scroller.scrollTop - lastTop.current) < SUBPIXEL_HOLD
    )
      return false
    const anchor = readingAnchor.current
    if (!nativeAnchoring.current || !anchor?.element?.isConnected) return true
    const offset = anchor.element.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    return Math.abs(offset - anchor.offset) >= 1
  }, [scrollerRef])

  const captureReadingAnchor = useCallback(
    (unappliedOffset = 0) => {
      const scroller = scrollerRef.current
      if (!scroller) return
      const viewport = scroller.getBoundingClientRect()
      readingAnchor.current = null
      inputTravel.current = 0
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
        if (
          !rect &&
          retained?.previousElementSibling &&
          isReadingRow(retained.previousElementSibling)
        ) {
          retained = retained.previousElementSibling as HTMLElement
          rect = visible(retained)
        }
      }
      if (!retained || !rect) {
        markAnchor(null)
        return
      }
      if (nativeAnchoring.current) markAnchor(retained)
      // The rich row can leave the window during a prepend. Its measured shell
      // stays connected and includes the same margins/day mark before and after.
      const block = retained.hasAttribute('data-block')
        ? retained
        : (retained.querySelector<HTMLElement>('[data-block]') ?? retained)
      // In a row that starts above the viewport the hold keeps a point inside
      // the row still, not the row's top. With browser anchoring the browser
      // holds a node inside the row too; holding the row top would undo it
      // when the row rewraps.
      const point = rect.top < viewport.top ? holdPointIn(retained, viewport) : undefined
      const pointRect = point && holdPointRect(point)
      readingAnchor.current = {
        element: retained,
        shell: retained.hasAttribute('data-transcript-row'),
        key: block.dataset.rowKey ?? retained.dataset.transcriptRow,
        offset: rect.top - viewport.top - unappliedOffset,
        scrollTop: scroller.scrollTop,
        ...(point && pointRect
          ? {
              point,
              pointOffset: pointRect.top - viewport.top - unappliedOffset,
              pointPath: pointPath(retained, point),
              pointCharacter: point instanceof Range ? point.startOffset : undefined,
            }
          : {}),
      }
      traceScroll('anchor captured', sessionRef.current, scroller, {
        anchorKey: readingAnchor.current.key,
        anchorBlock: block.dataset.block,
        anchorOffset: readingAnchor.current.offset,
        anchorPoint: point ? (point instanceof Range ? 'text' : 'element') : 'row',
        anchorPointOffset: readingAnchor.current.pointOffset,
        anchorPriority: priority,
        unappliedOffset,
      })
    },
    [markAnchor, scrollerRef],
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
      settled = false,
    }: {
      rowsResized?: boolean
      immediate?: boolean
      /** Applying a correction queued while the reader's input was in progress. */
      settled?: boolean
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
      if (
        editing &&
        keyboardMoving &&
        !rowsResized &&
        !immediate &&
        !settled &&
        !restoring.current
      ) {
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
          // With browser anchoring, never write during the reader's input: a
          // write stops iOS momentum and replaces Chromium's running scroll
          // animation, and the browser holds the reader. What it did not hold
          // waits for rest. At the top edge no engine anchors and the upward
          // scroll is already clamped, so nothing is running to interrupt.
          // Without anchoring the controller is the only hold: it writes the
          // exact correction at once, during input too.
          const atTopEdge = scroller.scrollTop <= 0 && (anchor?.scrollTop ?? 0) <= 0
          const waiting =
            nativeAnchoring.current && readerInput() && !atTopEdge && !restoring.current
          if (waiting && !scriptHeld.current) {
            // The browser holds the reader; its scroll events re-capture. The
            // reader's own movement since capture cannot be told apart from a
            // failed adjustment until rest.
            settlePending.current = true
            geometry.current = { height: scroller.scrollHeight, viewport: scroller.clientHeight }
            onPositionChange?.()
            return
          }
          let unappliedOffset = 0
          if (anchor && element?.isConnected) {
            // Include movement since capture: a compositor scroll can precede its
            // scroll event. Compensate layout without undoing that newer movement.
            // A reveal or a remembered position has no reader movement to keep.
            // A smaller range can move the browser to its boundary before either
            // callback. Only discard that observed clamp, not input which already
            // moved below the new boundary before the layout changed.
            // With browser anchoring every scroll since capture is the
            // browser's adjustment or the reader's (rest has none): what is left
            // of the row's displacement is what the browser did not hold.
            const point =
              anchor.pointOffset !== undefined ? resolvePoint(anchor, element) : undefined
            const pointRect = point && holdPointRect(point)
            const rowShift = pointRect
              ? pointRect.top - scroller.getBoundingClientRect().top - anchor.pointOffset!
              : element.getBoundingClientRect().top -
                scroller.getBoundingClientRect().top -
                anchor.offset
            const native = nativeAnchoring.current && !scriptHeld.current
            const moved =
              restoring.current || !anchor.element || (clamped && anchor.scrollTop > max)
                ? 0
                : native
                  ? readerScroll(
                      scroller.scrollTop - anchor.scrollTop,
                      rowShift,
                      inputTravel.current,
                    )
                  : scroller.scrollTop - anchor.scrollTop
            const delta = rowShift + moved
            const wanted = Math.max(0, Math.min(max, scroller.scrollTop + delta))
            // Offsets land on whole pixels (WebKit truncates a fractional write).
            // Write the nearest pixel and keep the fraction in the anchor below.
            // A write that changes no pixel changes nothing on screen, but marks
            // the next scroll event, often the reader's own, as the controller's.
            const target = Math.round(wanted)
            if (waiting) settlePending.current = true
            else if (Math.abs(target - scroller.scrollTop) >= SUBPIXEL_HOLD)
              writeOffset(
                target,
                // At the edge with the anchor taken there, the reader cannot
                // scroll further: the hold is the top-edge one whether or not
                // the page has seen the input yet (POD-9198: a slowed page
                // records wheel input late and labelled these 'hold anchor').
                atTopEdge
                  ? 'reconcile: hold at top edge'
                  : settled
                    ? 'reconcile: hold at rest'
                    : 'reconcile: hold anchor',
                {
                  anchorKey: anchor.key,
                  anchorBlock: element.dataset.block,
                  anchorRemembered: !anchor.element,
                  anchorReResolved: anchor.element !== undefined && anchor.element !== element,
                  anchorOffset: anchor.offset,
                  heldPoint: pointRect !== undefined,
                  delta,
                  moved,
                  restoring: restoring.current,
                  clamped,
                  rowsResized,
                  immediate,
                  browserAnchoring: nativeAnchoring.current,
                },
              )
            // Keep the reachable fraction the browser could not apply. Adopting
            // the rounded row offset would lose it on every small reflow.
            unappliedOffset = wanted - scroller.scrollTop
          }
          captureReadingAnchor(unappliedOffset)
          if (!waiting) scriptHeld.current = false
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
      readerInput,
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
    const anchor = readingAnchor.current
    if (
      nativeAnchoring.current &&
      !scriptHeld.current &&
      !following.current &&
      anchor?.element?.isConnected
    ) {
      // A scroll without input that leaves the row within a pixel of its place
      // is the browser's anchoring adjustment. Engines round it to whole pixels;
      // re-capturing would adopt each rounding, and many small reflows would
      // add up to a visible drift. The at-rest check repairs the remainder.
      const scroller = scrollerRef.current
      if (scroller && !readerInput()) {
        const offset =
          anchor.element.getBoundingClientRect().top - scroller.getBoundingClientRect().top
        if (Math.abs(offset - anchor.offset) < 1) return
      }
    }
    // With browser anchoring the layout read here is already adjusted.
    if ((!nativeAnchoring.current || scriptHeld.current) && !following.current && anchor?.element)
      reconcileLayout({ immediate: true })
    else captureReadingAnchor()
  }, [captureReadingAnchor, reconcileLayout, readerInput, scrollerRef])

  const releaseFollow = useCallback(
    (reason: string) => {
      userScrolling.current = true
      restoring.current = false
      const wasFollowing = following.current
      setFollowing(false, reason)
      // Input while already reading leaves a browser-held anchor alone: a
      // capture now would adopt a change the browser could not hold (the top
      // edge) before it is repaired. Its scroll events re-capture.
      if (
        wasFollowing ||
        !nativeAnchoring.current ||
        scriptHeld.current ||
        !readingAnchor.current?.element
      )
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

  // Rest: no touch or scrollbar drag, no wheel notch or key within REST_QUIET_MS,
  // and momentum over (`scrollend`, or REST_QUIET_MS without a scroll event).
  // The timer only applies a queued correction; it never rejects input.
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const settle = useCallback(() => {
    if (settleTimer.current !== null) clearTimeout(settleTimer.current)
    settleTimer.current = null
    if (touchActive.current || dragActive.current) return
    const remaining = inputUntil.current - performance.now()
    if (remaining > 0) {
      settleTimer.current = setTimeout(settle, remaining + 1)
      return
    }
    if (!settlePending.current) return
    // A movement still waiting for its scroll event: look again shortly.
    if (readerInput()) {
      settleTimer.current = setTimeout(settle, REST_QUIET_MS)
      return
    }
    settlePending.current = false
    if (following.current) return
    traceScroll('reader at rest, repairing', sessionRef.current, scrollerRef.current)
    const before = scrollerRef.current?.scrollTop
    reconcileRef.current({ settled: true })
    // Input can still arrive before this frame paints (a touch that the timer
    // beat by one task). Until then the repair can be taken back unseen.
    if (before !== undefined && scrollerRef.current?.scrollTop !== before) {
      unpaintedRepair.current = before
      requestAnimationFrame(() => {
        unpaintedRepair.current = null
      })
    }
  }, [readerInput, scrollerRef])
  /**
   * New reader input (a touch, a scrollbar drag, or a wheel notch or scroll key
   * after rest). A repair still waiting for rest is dropped: the reader starts
   * from what they see. A repair written in this frame, before it was painted,
   * is taken back for the same reason. Either way the anchor is captured anew.
   */
  const inputStarts = useCallback(() => {
    const unpainted = unpaintedRepair.current
    if (unpainted === null && !settlePending.current) return
    unpaintedRepair.current = null
    settlePending.current = false
    scriptHeld.current = false
    if (following.current) return
    if (unpainted !== null) writeOffset(unpainted, 'reconcile: take back an unpainted repair')
    trace('new input drops the pending repair')
    captureReadingAnchor()
  }, [captureReadingAnchor, writeOffset, trace])
  /** Reader input (or its momentum) continues for at least REST_QUIET_MS. */
  const noteInput = useCallback(() => {
    inputUntil.current = performance.now() + REST_QUIET_MS
    if (settleTimer.current === null) settleTimer.current = setTimeout(settle, REST_QUIET_MS + 1)
  }, [settle])
  useEffect(
    () => () => {
      if (settleTimer.current !== null) clearTimeout(settleTimer.current)
      settleTimer.current = null
    },
    [],
  )

  // The probe forces a layout once per page; run it after the first paint.
  useEffect(() => {
    if (!scroller) return
    const anchors = engineAnchors(scroller.ownerDocument)
    if (anchors) ensureAnchorStyle(scroller.ownerDocument)
    if (anchors === nativeAnchoring.current) return
    nativeAnchoring.current = anchors
    traceScroll('browser anchoring', sessionRef.current, null, { supported: anchors })
    if (!anchors) markAnchor(null)
    applyAnchoringMode()
    if (anchors && !following.current) captureReadingAnchor()
  }, [scroller, applyAnchoringMode, captureReadingAnchor, markAnchor])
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
    const answered = writtenTop.current
    const ownWrite = answered !== null && Math.abs(top - answered) <= 0.5
    const layoutChanged =
      geometry.current.height !== element.scrollHeight ||
      geometry.current.viewport !== element.clientHeight
    // While the browser anchors, the reader's scroll in a frame that also
    // changed layout is still the reader's: capture it, or rest would undo it.
    // (Asked before the event updates lastTop: a delayed event is input too.)
    const duringInput = readerInput()
    let browserHeldInput =
      layoutChanged && !ownWrite && nativeAnchoring.current && !scriptHeld.current && duringInput
    const held = readingAnchor.current
    if (browserHeldInput && held?.element?.isConnected) {
      // The row moved in the document by `shift`. If the browser did not hold
      // it, the scroll since capture is the reader's alone and fits their input;
      // a scroll beyond the input or against it carries the browser's adjustment.
      const scrolled = top - held.scrollTop
      const shift =
        held.element.getBoundingClientRect().top -
        element.getBoundingClientRect().top -
        held.offset +
        scrolled
      const travel = inputTravel.current
      if (
        Math.abs(shift) >= 1 &&
        !dragActive.current &&
        !browserHeld(scrolled, shift - scrolled, travel)
      ) {
        browserHeldInput = false
        scriptHeld.current = true
        trace('browser missed a change during input', { shift, scrolled, travel })
      }
    }
    writtenTop.current = null
    // Momentum continues the reader's input; a layout scroll at rest does not.
    if (!ownWrite && !layoutChanged && top !== previous && readerInput()) noteInput()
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
      (!layoutChanged || browserHeldInput) &&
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
    noteInput,
    readerInput,
    reconcileLayout,
    scrollerRef,
    setFollowing,
    onPositionChange,
    trace,
  ])

  // A pane hidden during a touch or a drag never sees its end.
  useEffect(() => {
    if (active) return
    touchActive.current = false
    dragActive.current = false
  }, [active])

  // Release before the browser scrolls, so streaming cannot swallow the first
  // wheel notch or touch move. Nested code/table scrollers keep their own input.
  useEffect(() => {
    if (!active || !scroller) return
    const onNativeFind = (event: Event) => {
      trace('native find', { event: event.type })
      inputTravel.current = Number.NaN
      userScrolling.current = false
      setFollowing(false, 'native find')
      readingAnchor.current = null
      writtenTop.current = null
    }
    const onWindowLayout = () => {
      trace('window layout event')
      reconcileLayout({ rowsResized: true })
    }
    // WebKit's scrolling thread can answer a tail write with an older offset,
    // clamped to a scroll range from before the last rows (the minimap's own
    // layout after a row arrives sets it off). The repair for a stray while
    // following runs at its scroll event; when that offset arrives just as the
    // first upward touch releases follow, the release would adopt it as the
    // reader's start. A first touch whose offset lies further from the tail than
    // all the finger's travel explains returns to that tail less the travel
    // before this move. Touch only, without browser anchoring: Chromium applies
    // input before the handler, so the same test would undo a wheel notch.
    const restoreTailAtTouch = (travel: number, step: number): void => {
      const tail = lastTop.current
      if (scroller.scrollTop >= tail - travel - step - SCROLL_ROUNDING_EPSILON) return
      writeOffset(tail - travel, 'restore the tail at the first touch', {
        tail,
        travel,
        step,
        stray: tail - scroller.scrollTop,
      })
    }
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
      if (performance.now() >= inputUntil.current) inputStarts()
      noteInput()
      discreteUntil.current = inputUntil.current
      if (event.deltaY < 0) onUpwardInput('wheel up')
      // After the release, whose capture starts the count from this notch.
      inputTravel.current +=
        event.deltaY *
        (event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? scroller.clientHeight : 1)
    }
    const onTouchStart = (event: TouchEvent): void => {
      touchY.current = event.touches[0]?.clientY
      touchTravel.current = 0
      touchActive.current = true
      inputStarts()
    }
    const onTouchEnd = (event: TouchEvent): void => {
      if (event.touches.length > 0) return
      touchActive.current = false
      // A fling's momentum follows; its scroll events extend the input.
      noteInput()
    }
    const onTouchMove = (event: TouchEvent): void => {
      if (!scrollsFeed(event)) return
      const y = event.touches[0]?.clientY
      priorityRow.current = null
      userScrolling.current = true
      restoring.current = false
      touchActive.current = true
      if (y !== undefined && touchY.current !== undefined && y > touchY.current) {
        if (following.current && !nativeAnchoring.current)
          restoreTailAtTouch(touchTravel.current, y - touchY.current)
        onUpwardInput('touch drag down')
      }
      if (y !== undefined && touchY.current !== undefined) {
        inputTravel.current += touchY.current - y
        touchTravel.current += y - touchY.current
      }
      touchY.current = y
    }
    // Momentum (a fling, a drag's release) is over. A wheel notch or key has no
    // end of its own: Chromium ends each discrete notch's scroll with a
    // scrollend, even while the next comes 17 ms later, so their quiet period
    // stays (POD-9025: repairs written between notches during input).
    const onScrollEnd = (): void => {
      if (touchActive.current || dragActive.current) return
      inputUntil.current = discreteUntil.current
      settle()
    }
    const onDragEnd = (): void => {
      if (!dragActive.current) return
      dragActive.current = false
      noteInput()
    }
    // END IS JUMP TO BOTTOM (POD-9202). Left to the browser it is an
    // animated scroll, and a history prepend's anchor hold during it
    // cancelled it: the reader stayed up in the history. A nested scroller,
    // a field or a modifier keeps the browser's End.
    const takeEnd = (event: KeyboardEvent): boolean => {
      if (
        event.key !== 'End' ||
        event.defaultPrevented ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        (event.target instanceof Element && event.target.closest('select')) ||
        inNestedScroller(event.target, scroller)
      )
        return false
      event.preventDefault()
      endKey.current()
      return true
    }
    // A click in the feed's text focuses nothing: the key then goes to the
    // page, and the browser scrolls the feed the reader last pressed in.
    const doc = scroller.ownerDocument
    const onPagePointerDown = (event: PointerEvent): void => {
      pressedInFeed.current = event.target instanceof Node && scroller.contains(event.target)
    }
    const onPageKeyDown = (event: KeyboardEvent): void => {
      if (
        pressedInFeed.current &&
        (event.target === doc.body || event.target === doc.documentElement)
      )
        takeEnd(event)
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
      if (takeEnd(event)) return
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
        priorityRow.current = null
        userScrolling.current = true
        restoring.current = false
        if (performance.now() >= inputUntil.current) inputStarts()
        noteInput()
        discreteUntil.current = inputUntil.current
        inputTravel.current = Number.NaN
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
        dragActive.current = true
        inputStarts()
        inputTravel.current = Number.NaN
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
    scroller.addEventListener('touchend', onTouchEnd, { passive: true })
    scroller.addEventListener('touchcancel', onTouchEnd, { passive: true })
    scroller.addEventListener('scrollend', onScrollEnd)
    view?.addEventListener('pointerup', onDragEnd, true)
    view?.addEventListener('pointercancel', onDragEnd, true)
    scroller.addEventListener('keydown', onKeyDown)
    doc.addEventListener('pointerdown', onPagePointerDown, true)
    doc.addEventListener('keydown', onPageKeyDown)
    scroller.addEventListener('pointerdown', onPointerDown)
    scroller.addEventListener('podium-transcript-find-start', onNativeFind)
    scroller.addEventListener('podium-transcript-layout', onWindowLayout)
    scroller.addEventListener('beforematch', onNativeFind, true)
    return () => {
      scroller.removeEventListener('wheel', onWheel)
      scroller.removeEventListener('touchstart', onTouchStart)
      scroller.removeEventListener('touchmove', onTouchMove)
      scroller.removeEventListener('touchend', onTouchEnd)
      scroller.removeEventListener('touchcancel', onTouchEnd)
      scroller.removeEventListener('scrollend', onScrollEnd)
      view?.visualViewport?.removeEventListener('resize', onKeyboard)
      view?.removeEventListener('pointerup', onDragEnd, true)
      view?.removeEventListener('pointercancel', onDragEnd, true)
      scroller.removeEventListener('keydown', onKeyDown)
      doc.removeEventListener('pointerdown', onPagePointerDown, true)
      doc.removeEventListener('keydown', onPageKeyDown)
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
    noteInput,
    inputStarts,
    settle,
    setFollowing,
    reconcileLayout,
    trace,
    writeOffset,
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
  endKey.current = jumpToBottom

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
