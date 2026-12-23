/**
 * Frame-by-frame recording of what a reader sees in a scroller (POD-9015).
 *
 * One sample per rendered frame, taken inside the frame's rendering step just
 * before paint: each animation frame creates a fresh ResizeObserver on a 1 px
 * sentinel, and observers are notified in creation order, so its callback runs
 * after TranscriptWindow's animation-frame mount and after the controller's own
 * ResizeObserver writes. What it reads is what that frame paints.
 *
 * The sentinel sits 256 elements deep, so it never becomes the shallowest delivered
 * observation and the page's own re-delivery within the frame is unchanged; a
 * repair the page makes in such a later delivery comes after the sample (the
 * frame then shows a shift that the next frame undoes: see jitter flips).
 *
 * (A sample in a task posted after paint is wrong: an image load or a React
 * commit can run between the paint and that task, and the forced layout then shows
 * a state the next frame's ResizeObserver repairs before it is ever painted.)
 *
 * Geometry is read in the rendering step; the DOM-wide row counts, which cost more,
 * are filled in by a task after paint so they do not lengthen the frame. The
 * sample never writes to the page.
 *
 * Per frame: time, frame duration, scroll geometry, the row under the probe line
 * (40 % of the viewport height) by its stable key and viewport offset, where the
 * previous frame's reader row is now, mounted and total rows, and the phase the
 * runner declared. Input events, controller trace records, font loads and long
 * tasks are kept as separate time-stamped lists; the metrics module assigns them
 * to frames.
 */

export interface RecordedFrame {
  /** Frame number since start. */
  i: number
  /** performance.now() when the sample ran (rendering step, before paint). */
  t: number
  /** The animation frame's timestamp; frame duration is the difference. */
  raf: number
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** Reader row: key and viewport offset (row top minus scroller top), px. */
  key: string | null
  top: number | null
  height: number | null
  /** Where the PREVIOUS frame's reader row is in this frame; null when gone. */
  prevTop: number | null
  /** What `top` follows in a row that starts above the viewport: 'row', an
   *  element ('div', 'p', ...) or a character ('text in p'). */
  point?: string
  /** POD-9025: the scroller's own overflow-anchor allowed browser anchoring in
   *  this frame (inline style; the controller switches it with follow). */
  anchoring?: boolean
  /** The row the browser would anchor: the controller's `[data-reading-anchor]`
   *  row, else the row across the viewport's top edge. Its viewport offset, and
   *  where the previous frame's anchor row is now (null when gone). */
  anchorKey?: string | null
  anchorTop?: number | null
  prevAnchorTop?: number | null
  mounted: number
  total: number
  phase: string
  /** Of five probe lines (10 %, 30 %, 50 %, 70 %, 90 % of the height), how many
   *  hit an unmounted placeholder shell: the reader saw blank space there. */
  blank: number
  /** POD-9198: rows missing between two rows that are both on screen and next
   *  to each other in the feed (their transcript indexes are not consecutive,
   *  rows folded into a run excepted), and the first such pair. Absent: none. */
  holes?: number
  holeAt?: string
  /** POD-9198: the largest change since the previous frame in the gap between
   *  two rows that were next to each other on screen there and are both still
   *  on screen: rows inserted (or removed) between them. A row that resizes
   *  moves the rows below it with its bottom edge and changes no gap. Absent: 0. */
  apart?: number
  apartAt?: string
  /** The closing sample taken by stop(), outside the frame loop (no frame time). */
  final?: boolean
  /** Milliseconds this sample cost, so the recorder's own load is visible. */
  cost: number
}

export interface RecordedInput {
  t: number
  type: string
  dy?: number
  key?: string
  y?: number
}

export interface RecordedEvent {
  t: number
  event: string
  fields: Record<string, string | number | boolean | null>
}

export interface RecordedMark {
  t: number
  name: string
  data?: unknown
}

export interface Timeline {
  probe: number
  /**
   * The browser could anchor: the scroller's computed overflow-anchor was not
   * 'none' at start, or its inline overflow-anchor was 'auto' in a frame (the
   * controller allows anchoring only while reading on an anchoring engine).
   */
  anchoring: boolean
  frames: RecordedFrame[]
  inputs: RecordedInput[]
  events: RecordedEvent[]
  marks: RecordedMark[]
  longTasks: { t: number; duration: number }[] | null
  fontLoads: { t: number; families: string[] }[]
  /** Sampled by the runner 500 ms after the scenario's last input (POD-9066). */
  atRest?: AtRest | null
}

export interface AtRest {
  /** Rows intersecting the viewport that are unmounted shells: blank space. */
  unmountedInView: number
  inView: number
  keys: string[]
  /** Rich rows more than four viewports outside the window: never released. */
  strandedRich: number
  strandedKeys: string[]
  /** Why each stranded row is still mounted, by retain rule ('none': no rule holds it). */
  strandedWhy?: Record<string, number>
  /** The window's offset table against real rects, 20 sampled rows. */
  tableMaxError?: number
  tableWorst?: string | null
  staleShells?: number
}

export interface RecorderOptions {
  scroller: () => HTMLElement | null
  /** Rows by stable key: `[data-transcript-row]` in the feed. */
  rowAttribute: string
  /** Attribute present on a row that holds only its measured shell. */
  shellAttribute?: string
  probe?: number
  /** The attribute of the row the page asks the browser to anchor (POD-9025). */
  anchorAttribute?: string
  /** POD-9198: a row's position in the transcript's row order, on every row;
   *  enables the hole and row-gap measures. */
  indexAttribute?: string
  /** Present on a row that a closed fold hides: it has no height by design. */
  foldedAttribute?: string
}

const INPUT_TYPES = [
  'wheel',
  'keydown',
  'touchstart',
  'touchmove',
  'touchend',
  'pointerdown',
  'pointerup',
] as const

const MEDIA = 'img, svg, video, canvas, picture'
/** Whether the reader sees anything in `element`: text or media. A decorative
 *  box (the transcript rail runs the row's full height with no content) is
 *  not what the reader looks at. */
const shows = (element: HTMLElement) =>
  Boolean(element.textContent?.trim()) || element.matches(MEDIA) || !!element.querySelector(MEDIA)

/** For a row that starts above the viewport: the element in it that the
 *  reader looks at, the first one with content visible below the top edge
 *  `top`. A few getBoundingClientRect calls per level, no elementFromPoint
 *  (which costs tens of ms per frame on a long feed). */
function pointIn(row: HTMLElement, top: number): HTMLElement {
  let at = row
  for (let depth = 0; depth < 12; depth += 1) {
    let next: HTMLElement | null = null
    for (const child of at.children) {
      if (!(child instanceof HTMLElement) || !shows(child)) continue
      const box = child.getBoundingClientRect()
      if (box.height > 0 && box.bottom > top) {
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

/** What the metric follows inside a reader row: an element, or one character
 *  of text where the visible part of a tall leaf block starts. */
type Point = HTMLElement | Range

const connected = (point: Point) =>
  point instanceof Range ? point.startContainer.isConnected : point.isConnected

/** The first character of `block` on the line across `edge` (or, with the edge
 *  between two lines, on the line below it): a binary search
 *  over one-character ranges in text order, no hit test (caretRangeFromPoint
 *  costs as much as elementFromPoint on a long feed, and the text at the edge
 *  changes every frame of a scroll). */
function characterAt(block: HTMLElement, edge: number): Range | null {
  const range = document.createRange()
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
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
      const box = range.getBoundingClientRect()
      if (box.height > 0) return range
    }
  }
  return null
}

/** For a row that starts above the viewport `box`: what the reader sees at the
 *  top edge, picked fresh in every frame and followed into the next one. That is
 *  the first element visible below the edge, or inside a leaf block across the
 *  edge the first character on the line at it. No point is carried over from an
 *  earlier frame: a point kept further down the row let a rewrap between it and
 *  the edge move the measured point while the edge text stayed still, and a
 *  reuse rule copied from the controller would agree with its hold by
 *  construction (POD-9008, POD-9097). */
function pointFor(row: HTMLElement, box: DOMRect): Point {
  const edge = box.top + 4
  const element = pointIn(row, box.top)
  if (element.getBoundingClientRect().top >= box.top) return element
  return characterAt(element, edge) ?? element
}

export function createRecorder(options: RecorderOptions) {
  const probe = options.probe ?? 0.4
  let frames: RecordedFrame[] = []
  let inputs: RecordedInput[] = []
  let events: RecordedEvent[] = []
  let marks: RecordedMark[] = []
  let longTasks: { t: number; duration: number }[] | null = null
  let fontLoads: { t: number; families: string[] }[] = []
  let phase = 'idle'
  let anchoring = false
  let running = false
  let rafHandle = 0
  let previous: { key: string | null; anchor: Point | null; point?: Point | null } = {
    key: null,
    anchor: null,
  }
  let anchorCache: HTMLElement | null = null
  let observer: PerformanceObserver | undefined
  const channel = new MessageChannel()
  let pendingRaf = 0
  let sentinel: HTMLElement | null = null
  let sentinelRoot: HTMLElement | null = null
  let frameObserver: ResizeObserver | null = null
  /** Frames whose row counts the post-paint task still has to fill in. */
  const uncounted: RecordedFrame[] = []
  const attribute = options.rowAttribute
  const shell = options.shellAttribute
  const indexAttribute = options.indexAttribute
  const folded = options.foldedAttribute
  /** The previous frame's on-screen rows (top and bottom edges) and the pairs
   *  of them that were next to each other. */
  let shown: { edges: Map<string, [number, number]>; pairs: [string, string][] } | null = null

  const BLANK_PROBES = [0.1, 0.3, 0.5, 0.7, 0.9]
  // Rows are siblings in one column. The sampler finds them by binary search over
  // that column's live children: elementFromPoint and querySelectorAll cost tens
  // of ms per frame with thousands of rows, inside the frame being measured.
  let column: Element | null = null
  /** Row counts of the column, kept until a row is added, removed or (un)mounted. */
  let counted: { total: number; mounted: number } | null = null
  const invalidate = () => {
    counted = null
  }
  // Rows added or removed (direct children only) and rows (un)mounted: attribute
  // records come from descendants only with `subtree`.
  const columnChanges = new MutationObserver(invalidate)
  const rowChanges = new MutationObserver(invalidate)
  const rowsOf = (scroller: HTMLElement): HTMLCollection | null => {
    if (!column?.isConnected || !scroller.contains(column)) {
      column = scroller.querySelector(`[${attribute}]`)?.parentElement ?? null
      columnChanges.disconnect()
      rowChanges.disconnect()
      counted = null
      if (column) {
        columnChanges.observe(column, { childList: true })
        rowChanges.observe(column, {
          subtree: true,
          attributes: true,
          attributeFilter: shell ? [attribute, shell] : [attribute],
        })
      }
    }
    return column?.children ?? null
  }
  /** The row whose box spans `y` (viewport px), else the nearest row within 32 px. */
  const rowAt = (scroller: HTMLElement, y: number): HTMLElement | null => {
    const list = rowsOf(scroller)
    if (!list?.length) return null
    let low = 0
    let high = list.length - 1
    let found = -1
    while (low <= high) {
      const middle = (low + high) >> 1
      if (list[middle]!.getBoundingClientRect().top <= y) {
        found = middle
        low = middle + 1
      } else high = middle - 1
    }
    let best: HTMLElement | null = null
    let distance = 33
    for (const at of [found, found + 1, found - 1, found + 2, found - 2]) {
      const element = list[at] as HTMLElement | undefined
      if (!element?.hasAttribute(attribute)) continue
      const rect = element.getBoundingClientRect()
      const away = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
      if (away < distance) {
        best = element
        distance = away
      }
    }
    return best
  }

  /**
   * POD-9198: the rows the reader sees, top to bottom, and what lies between
   * them. A row of no height between two on-screen rows is either folded away
   * (a closed run) or missing: rows the feed holds without a height, or rows it
   * does not hold at all, which the transcript indexes show. A binary search
   * finds the first on-screen row; the walk reads one rect per row it passes.
   */
  const measureRows = (scroller: HTMLElement, box: DOMRect, frame: RecordedFrame) => {
    const list = rowsOf(scroller)
    if (!indexAttribute || !list?.length) {
      shown = null
      return
    }
    let low = 0
    let high = list.length - 1
    let start = 0
    while (low <= high) {
      const middle = (low + high) >> 1
      if (list[middle]!.getBoundingClientRect().top <= box.top) {
        start = middle
        low = middle + 1
      } else high = middle - 1
    }
    const edges = new Map<string, [number, number]>()
    const pairs: [string, string][] = []
    let previous: { key: string; index: number } | null = null
    let foldedBetween = 0
    for (let at = start; at < list.length; at += 1) {
      const element = list[at]!
      if (!element.hasAttribute(attribute)) continue
      const rect = element.getBoundingClientRect()
      if (rect.top >= box.bottom) break
      if (rect.height <= 0 || rect.bottom <= box.top) {
        if (previous && folded && rect.height <= 0 && element.hasAttribute(folded))
          foldedBetween += 1
        continue
      }
      const key = element.getAttribute(attribute)!
      const index = Number(element.getAttribute(indexAttribute))
      if (previous) {
        pairs.push([previous.key, key])
        const missing = index - previous.index - 1 - foldedBetween
        if (Number.isFinite(missing) && missing !== 0) {
          frame.holes = (frame.holes ?? 0) + Math.abs(missing)
          frame.holeAt ??= `${previous.key} (${previous.index}) above ${key} (${index}): ${missing} missing`
        }
      }
      edges.set(key, [rect.top - box.top, rect.bottom - box.top])
      previous = { key, index }
      foldedBetween = 0
    }
    if (shown)
      for (const [upper, lower] of shown.pairs) {
        const was = [shown.edges.get(upper), shown.edges.get(lower)]
        const now = [edges.get(upper), edges.get(lower)]
        if (!was[0] || !was[1] || !now[0] || !now[1]) continue
        const change = now[1][0] - now[0][1] - (was[1][0] - was[0][1])
        if (Math.abs(change) < 0.5 || Math.abs(change) <= (frame.apart ?? 0)) continue
        frame.apart = Math.round(Math.abs(change) * 100) / 100
        frame.apartAt = `${upper} / ${lower}: ${Math.round(change * 100) / 100} px`
      }
    shown = { edges, pairs }
  }

  const sample = () => {
    if (!running) return
    const started = performance.now()
    const scroller = options.scroller()
    // Inline style only: no style recalculation in the measured frame.
    if (scroller?.style.overflowAnchor === 'auto') anchoring = true
    const frame: RecordedFrame = {
      i: frames.length,
      t: started,
      raf: pendingRaf,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      key: null,
      top: null,
      height: null,
      prevTop: null,
      mounted: 0,
      total: 0,
      blank: 0,
      phase,
      cost: 0,
    }
    let point: Point | null = null
    if (scroller?.isConnected && scroller.clientHeight > 0) {
      const box = scroller.getBoundingClientRect()
      frame.scrollTop = scroller.scrollTop
      frame.scrollHeight = scroller.scrollHeight
      frame.clientHeight = scroller.clientHeight
      const line = box.top + scroller.clientHeight * probe
      const row = rowAt(scroller, line)
      // What the reader looks at: the row, or for a row that starts above the
      // viewport the point inside it the browser keeps still. Content that grows in
      // the hidden part of a tall row moves the row's top while the browser
      // keeps the visible text still (POD-9025, finding B).
      if (row) {
        const rect = row.getBoundingClientRect()
        point = rect.top < box.top ? pointFor(row, box) : row
        frame.key = row.getAttribute(attribute)
        frame.top = point.getBoundingClientRect().top - box.top
        frame.point =
          point === row
            ? 'row'
            : point instanceof Range
              ? `text in ${point.startContainer.parentElement?.localName ?? '?'}`
              : point.localName
        frame.height = rect.height
      }
      if (previous.key !== null) {
        const before =
          previous.point && connected(previous.point)
            ? previous.point
            : scroller.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(previous.key)}"]`)
        if (before) frame.prevTop = before.getBoundingClientRect().top - box.top
      }
      const inline = scroller.style.overflowAnchor
      frame.anchoring = inline ? inline !== 'none' : anchoring
      // The browser's anchor: the page's marked row (cached: the controller moves
      // the mark rarely), else the row across the top edge, as an engine picks.
      const mark = options.anchorAttribute
      if (mark && !(anchorCache?.isConnected && anchorCache.hasAttribute(mark)))
        anchorCache = column?.querySelector<HTMLElement>(`:scope > [${mark}]`) ?? null
      const anchorRow = (mark && anchorCache) || rowAt(scroller, box.top + 1)
      // In a row across the top edge the browser holds a point inside it, not
      // the row's top: measure the same point as for the reader row.
      let anchorPoint: Point | null = null
      if (anchorRow) {
        frame.anchorKey = anchorRow.getAttribute(attribute)
        const rowTop = anchorRow.getBoundingClientRect().top
        anchorPoint =
          rowTop < box.top
            ? anchorRow === row && point
              ? point
              : pointFor(anchorRow, box)
            : anchorRow
        frame.anchorTop =
          (anchorPoint === anchorRow ? rowTop : anchorPoint.getBoundingClientRect().top) - box.top
      }
      if (previous.anchor)
        frame.prevAnchorTop = connected(previous.anchor)
          ? previous.anchor.getBoundingClientRect().top - box.top
          : null
      previous.anchor = anchorPoint
      if (shell)
        for (const at of BLANK_PROBES) {
          const hit = rowAt(scroller, box.top + scroller.clientHeight * at)
          if (hit?.hasAttribute(shell)) frame.blank += 1
        }
      measureRows(scroller, box, frame)
    } else {
      frame.scrollTop = scroller?.scrollTop ?? 0
      shown = null
    }
    previous = {
      key: frame.key,
      anchor: frame.clientHeight > 0 ? previous.anchor : null,
      point: frame.clientHeight > 0 ? point : null,
    }
    frame.cost = performance.now() - started
    frames.push(frame)
    uncounted.push(frame)
    channel.port2.postMessage(0)
  }

  /** Mounted (rich) and total rows, for the frames sampled since the last count. */
  const count = () => {
    if (!uncounted.length) return
    const scroller = options.scroller()
    const list = scroller?.isConnected ? rowsOf(scroller) : null
    // Pending records mean the column changed since the observer last ran.
    if (columnChanges.takeRecords().length + rowChanges.takeRecords().length) counted = null
    if (!list) counted = { total: 0, mounted: 0 }
    else if (!counted) {
      counted = { total: 0, mounted: 0 }
      for (const element of list) {
        if (!element.hasAttribute(attribute)) continue
        counted.total += 1
        if (!shell || !element.hasAttribute(shell)) counted.mounted += 1
      }
    }
    const { total, mounted } = counted
    for (const frame of uncounted.splice(0)) {
      frame.total = total
      frame.mounted = mounted
    }
  }
  channel.port1.onmessage = count

  const tick = (timestamp: number) => {
    if (!running) return
    pendingRaf = timestamp
    // A new observer each frame is the newest one, so its first notification comes
    // after every other observer's in this frame's rendering step.
    frameObserver?.disconnect()
    const current = new ResizeObserver(() => {
      current.disconnect()
      sample()
    })
    frameObserver = current
    if (sentinel) current.observe(sentinel)
    rafHandle = requestAnimationFrame(tick)
  }

  const onInput = (event: Event) => {
    if (!running) return
    const entry: RecordedInput = { t: performance.now(), type: event.type }
    if (event instanceof WheelEvent) entry.dy = event.deltaY
    if (event instanceof KeyboardEvent) entry.key = event.key
    if (typeof TouchEvent !== 'undefined' && event instanceof TouchEvent)
      entry.y = event.touches[0]?.clientY
    if (event instanceof PointerEvent) entry.y = event.clientY
    inputs.push(entry)
  }
  const onFonts = (event: Event) => {
    if (!running) return
    const faces = (event as FontFaceSetLoadEvent).fontfaces ?? []
    fontLoads.push({
      t: performance.now(),
      families: [...faces].map((face) => `${face.family} ${face.unicodeRange}`),
    })
  }

  return {
    /** Controller trace records arrive here (see the page's logger sink). */
    event(event: string, fields: Record<string, unknown>) {
      if (!running) return
      const kept: RecordedEvent['fields'] = {}
      for (const [name, value] of Object.entries(fields)) {
        if (
          value === null ||
          typeof value === 'number' ||
          typeof value === 'boolean' ||
          (typeof value === 'string' && value.length < 200)
        )
          kept[name] = value as string | number | boolean | null
      }
      events.push({ t: performance.now(), event, fields: kept })
    },
    phase(name: string) {
      phase = name
      marks.push({ t: performance.now(), name: `phase:${name}` })
    },
    mark(name: string, data?: unknown) {
      marks.push({ t: performance.now(), name, data })
    },
    get running() {
      return running
    },
    start() {
      frames = []
      inputs = []
      events = []
      marks = []
      fontLoads = []
      previous = { key: null, anchor: null }
      shown = null
      anchorCache = null
      phase = 'idle'
      const scroller = options.scroller()
      anchoring = scroller ? getComputedStyle(scroller).overflowAnchor !== 'none' : false
      // Deeper than anything the page observes: the browser re-delivers resize
      // notifications in a frame only for elements deeper than the shallowest one
      // just delivered, and a shallow sentinel would change that for the page.
      sentinelRoot = document.createElement('div')
      sentinelRoot.setAttribute('aria-hidden', 'true')
      sentinelRoot.style.cssText =
        'position:fixed;left:0;top:0;width:1px;height:1px;visibility:hidden;pointer-events:none'
      let parent = sentinelRoot
      for (let depth = 0; depth < 256; depth += 1) {
        const child = document.createElement('div')
        child.style.cssText = 'width:1px;height:1px'
        parent.append(child)
        parent = child
      }
      sentinel = parent
      document.body.append(sentinelRoot)
      uncounted.length = 0
      running = true
      for (const type of INPUT_TYPES)
        window.addEventListener(type, onInput, { capture: true, passive: true })
      document.fonts?.addEventListener('loadingdone', onFonts)
      longTasks = null
      if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
        longTasks = []
        const sink = longTasks
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries())
            sink.push({ t: entry.startTime, duration: entry.duration })
        })
        observer.observe({ type: 'longtask' })
      }
      rafHandle = requestAnimationFrame(tick)
    },
    /**
     * Waits up to 3 s for two more frames, then takes one closing sample, so movement in the last moments counts even when the engine painted
     * no frame then (WebKit on a software-rendered host can block for seconds).
     */
    async stop(): Promise<Timeline> {
      await new Promise<void>((done) => {
        let seen = 0
        const next = () => {
          seen += 1
          if (seen >= 2) done()
          else requestAnimationFrame(next)
        }
        requestAnimationFrame(next)
        setTimeout(done, 3000)
      })
      sample()
      count()
      const last = frames.at(-1)
      if (last) last.final = true
      running = false
      cancelAnimationFrame(rafHandle)
      frameObserver?.disconnect()
      frameObserver = null
      columnChanges.disconnect()
      rowChanges.disconnect()
      column = null
      counted = null
      sentinelRoot?.remove()
      sentinelRoot = null
      sentinel = null
      for (const type of INPUT_TYPES) window.removeEventListener(type, onInput, { capture: true })
      document.fonts?.removeEventListener('loadingdone', onFonts)
      observer?.disconnect()
      return { probe, anchoring, frames, inputs, events, marks, longTasks, fontLoads }
    },
  }
}

export type Recorder = ReturnType<typeof createRecorder>
