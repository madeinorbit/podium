// Chat scroll code: a change here needs `bun run test:chat-scroll` on an agents VM (docs/agents/testing.md).
import type { JSX } from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import {
  type BlockOffset,
  type ChatRow,
  type MinimapTick,
  measureBlockOffsets,
  rowTickMeta,
  ticksFromOffsets,
} from './chat'
import { transcriptGeometry } from './TranscriptWindow'
import { FOLD_GEOMETRY_EVENT } from './turn-fold'

/**
 * THE TRANSCRIPT MAP (POD-413) — a barcode that now says what its bars are.
 *
 * The geometry is unchanged and still the good part: one tick per block,
 * placed from real DOM offsets (painted on one canvas, POD-9097), so ticks, the viewport box and
 * click-to-scrub all live in ONE linear coordinate space (ratios of
 * scrollHeight). What was missing was meaning. Four greys and a blue with no
 * legend and no hover target is a texture, not an instrument — you could see
 * that something was there and never what.
 *
 * Two additions, both of which pay for the column:
 *
 *  LEGEND ON HOVER, NOT IN A CORNER. A static key would need a row of its own
 *  and would teach the mapping in the one place the eye is not. Instead the
 *  band under the pointer names itself — "You · reclaim the header", "Work ·
 *  Read ChatView, TranscriptFeed +3" — with a swatch in that band's own colour.
 *  The legend is therefore delivered exactly when it is asked for, tied to the
 *  colour it explains, and it doubles as a preview of where a scrub would land.
 *  Row titles come free: `ToolBatchRow.title` is the named work line the fold
 *  already computes (POD-376), so a work band reads as the work.
 *
 *  SEARCH LIVES HERE NOW. Search moved behind the rail's find button, so the map
 *  is where match DISTRIBUTION is read: every matching band gets a Superade mark
 *  and the one under the cursor gets a full-width one. Closing the find bar no
 *  longer means losing sight of where the hits were — which is more integration
 *  than the permanent search row ever had.
 */

/** What a band means, in the reader's words, plus the swatch that teaches it. */
type BandKind = 'you' | 'answer' | 'agent' | 'work'
const BAND_WORD: Record<BandKind, string> = {
  you: 'You',
  answer: 'Answer',
  agent: 'Agent',
  work: 'Work',
}

/** The two bands a reader scrubs FOR, as against the field they stand out of.
 *  They paint last and they get a bigger floor — see the tick loop below. */
const LANDMARK: ReadonlySet<BandKind> = new Set<BandKind>(['you', 'answer'])

interface Band {
  kind: BandKind
  /** The row's own words — a prompt, an answer, or the named work line. */
  text: string
}

/** The band's rung alone. Cheap: the map computes it for every row. */
function rowKind(row: ChatRow, isPrompt: (row: ChatRow) => boolean): BandKind {
  if (row.kind === 'tools') return 'work'
  const { item } = row.block
  if (item.role === 'user') return isPrompt(row) ? 'you' : 'work'
  if (item.answer === true) return 'answer'
  if (item.role === 'assistant') return 'agent'
  return 'work'
}

/** The band with its words, for the one row under the pointer. */
function rowBand(row: ChatRow, isPrompt: (row: ChatRow) => boolean): Band {
  const kind = rowKind(row, isPrompt)
  if (row.kind === 'tools') return { kind, text: row.title }
  return { kind, text: (row.block.item.text ?? '').replace(/\s+/g, ' ').trim() }
}

/**
 * Where each row is, from the transcript window's offset table when the
 * scroller has one: one rect pair, not a rect per block (POD-9017). A row
 * with no height (a member of a closed fold) has no band of its own; its
 * fold's band is cut from the anchor row below. Without a window (tests, a
 * feed that does not window) it falls back to reading the DOM.
 */
function rowOffsets(scroller: HTMLElement, total: number): BlockOffset[] {
  const layout = transcriptGeometry(scroller)?.read()
  if (!layout) return measureBlockOffsets(scroller)
  const offsets: BlockOffset[] = []
  for (let at = 0; at < layout.keys.length; at++) {
    const height = layout.height(at)
    const index = layout.block(at)
    if (height < 0.5 || index < 0) continue
    offsets.push({ index, top: layout.top(at) / total, height: height / total })
  }
  return offsets
}

/** What the map draws, in paint order: later wins the overlap. Positions are
 *  ratios of the scroller's scrollHeight, like the ticks they come from. */
export type MinimapShape =
  | { shape: 'tick'; kind: BandKind; row: number; top: number; height: number; hover: boolean }
  | { shape: 'mark'; active: boolean; top: number; height: number }

/** Every band, then every search mark. The field is painted first and the
 *  landmarks over it, so a prompt or an answer is never hidden under the work
 *  around it. Search marks are an OVERLAY on the right edge, not a recolouring:
 *  a hit is orthogonal to what the band is, and a reader mid-search should
 *  still be able to see that the thing they found is an answer. */
export function minimapShapes(
  ticks: readonly MinimapTick[],
  kinds: readonly BandKind[],
  hoverRow: number | undefined,
  rowMatch: (i: number) => 'active' | 'match' | null,
): MinimapShape[] {
  const field: MinimapShape[] = []
  const landmarks: MinimapShape[] = []
  const marks: MinimapShape[] = []
  for (const tick of ticks) {
    const kind = kinds[tick.index]
    if (kind === undefined) continue
    const height = Math.max(0.004, tick.height)
    ;(LANDMARK.has(kind) ? landmarks : field).push({
      shape: 'tick',
      kind,
      row: tick.index,
      top: tick.top,
      height,
      hover: hoverRow === tick.index,
    })
    const mark = rowMatch(tick.index)
    if (mark) marks.push({ shape: 'mark', active: mark === 'active', top: tick.top, height })
  }
  return [...field, ...landmarks, ...marks]
}

/** How far the canvas reaches past the track on each side: the search marks
 *  ride outside its right edge, the viewport box 2px outside both, and the
 *  active mark's glow further. */
const CANVAS_PAD = 8

interface BoxStyle {
  color: string
  left: number | undefined
  right: number | undefined
  width: number | undefined
  minHeight: number
  radius: number
  borderColor: string
  borderWidth: number
  shadow: { color: string; blur: number; spread: number } | undefined
  filter: string
}

const px = (value: string): number | undefined => {
  const number = Number.parseFloat(value)
  return Number.isFinite(number) ? number : undefined
}

/** A computed box-shadow, `<color> <x> <y> <blur> <spread>`, for the one shadow
 *  each band style has. */
function shadowOf(value: string): BoxStyle['shadow'] {
  const match = /^(.*\))\s+(-?[\d.]+)px\s+(-?[\d.]+)px\s+(-?[\d.]+)px(?:\s+(-?[\d.]+)px)?/.exec(
    value,
  )
  const [, color, , , blur, spread] = match ?? []
  if (!color) return undefined
  return { color, blur: Number(blur), spread: Number(spread ?? 0) }
}

function boxStyle(element: Element | null): BoxStyle | undefined {
  if (!element) return undefined
  const style = getComputedStyle(element)
  return {
    color: style.backgroundColor,
    left: px(style.left),
    right: px(style.right),
    width: px(style.width),
    minHeight: px(style.minHeight) ?? 0,
    radius: px(style.borderTopLeftRadius) ?? 0,
    borderColor: style.borderTopColor,
    borderWidth: px(style.borderTopWidth) ?? 0,
    shadow: shadowOf(style.boxShadow),
    filter: style.filter && style.filter !== 'none' ? style.filter : 'none',
  }
}

function roundedRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2))
  context.beginPath()
  context.moveTo(x + r, y)
  context.arcTo(x + width, y, x + width, y + height, r)
  context.arcTo(x + width, y + height, x, y + height, r)
  context.arcTo(x, y + height, x, y, r)
  context.arcTo(x, y, x + width, y, r)
  context.closePath()
}

/** The last drawing of each canvas, for tests: a canvas keeps no record. */
const drawn = new WeakMap<
  HTMLCanvasElement,
  { shapes: readonly MinimapShape[]; view: { top: number; height: number } }
>()
export function drawnMinimap(
  canvas: Element | null,
): { shapes: readonly MinimapShape[]; view: { top: number; height: number } } | undefined {
  return canvas instanceof HTMLCanvasElement ? drawn.get(canvas) : undefined
}

/** Paint the bands, the search marks and the viewport box. Their look stays in
 *  the stylesheet: each is read from a hidden swatch carrying its classes. */
function drawMap(
  canvas: HTMLCanvasElement,
  track: HTMLElement,
  swatches: HTMLElement,
  shapes: readonly MinimapShape[],
  view: { top: number; height: number },
): void {
  drawn.set(canvas, { shapes, view })
  const width = track.clientWidth
  const height = track.clientHeight
  const ratio = window.devicePixelRatio || 1
  const backingWidth = Math.round((width + 2 * CANVAS_PAD) * ratio)
  const backingHeight = Math.round((height + 2 * CANVAS_PAD) * ratio)
  if (canvas.width !== backingWidth) canvas.width = backingWidth
  if (canvas.height !== backingHeight) canvas.height = backingHeight
  let context: CanvasRenderingContext2D | null = null
  try {
    context = canvas.getContext('2d')
  } catch {
    context = null
  }
  if (!context) return
  context.setTransform(ratio, 0, 0, ratio, 0, 0)
  context.clearRect(0, 0, width + 2 * CANVAS_PAD, height + 2 * CANVAS_PAD)
  const styles = new Map<string, BoxStyle | undefined>()
  const style = (key: string) => {
    if (!styles.has(key))
      styles.set(key, boxStyle(swatches.querySelector(`[data-swatch="${key}"]`)))
    return styles.get(key)
  }
  // Edges on whole device pixels, as the browser places a box: an edge between
  // two pixels would blur the line between two bands.
  const snap = (value: number) => Math.round(value * ratio) / ratio
  const span = (top: number, size: number): [number, number] => {
    const start = snap(top)
    return [start, snap(top + size) - start]
  }
  for (const shape of shapes) {
    const top = CANVAS_PAD + shape.top * height
    if (shape.shape === 'tick') {
      const look = style(shape.kind)
      if (!look) continue
      const x = CANVAS_PAD + (look.left ?? 0)
      const w = width - (look.left ?? 0) - (look.right ?? 0)
      const [y, h] = span(top, Math.max(look.minHeight, shape.height * height))
      const hover = shape.hover ? style('hover') : undefined
      // The hover lift (a filter) and its ring (a 1px spread shadow in the ground
      // colour); the filter covers the ring too, as it does on a box.
      if (hover && hover.filter !== 'none' && 'filter' in context) context.filter = hover.filter
      if (hover?.shadow) {
        const spread = hover.shadow.spread
        context.fillStyle = hover.shadow.color
        roundedRect(
          context,
          x - spread,
          y - spread,
          w + 2 * spread,
          h + 2 * spread,
          look.radius + spread,
        )
        context.fill()
      }
      context.fillStyle = look.color
      roundedRect(context, x, y, w, h, look.radius)
      context.fill()
      if ('filter' in context) context.filter = 'none'
    } else {
      const look = style(shape.active ? 'mark-active' : 'mark')
      if (!look) continue
      const w = look.width ?? 2
      const x = CANVAS_PAD + width - (look.right ?? 0) - w
      const [y, h] = span(top, Math.max(look.minHeight, shape.height * height))
      if (look.shadow && look.shadow.blur > 0) {
        context.shadowColor = look.shadow.color
        context.shadowBlur = look.shadow.blur
      }
      context.fillStyle = look.color
      roundedRect(context, x, y, w, h, look.radius)
      context.fill()
      context.shadowColor = 'transparent'
      context.shadowBlur = 0
    }
  }
  const box = style('view')
  if (box && box.borderWidth > 0) {
    const x = CANVAS_PAD + (box.left ?? 0)
    const w = width - (box.left ?? 0) - (box.right ?? 0)
    const [y, h] = span(CANVAS_PAD + view.top * height, Math.max(0.04, view.height) * height)
    const line = box.borderWidth
    context.lineWidth = line
    context.strokeStyle = box.borderColor
    roundedRect(context, x + line / 2, y + line / 2, w - line, h - line, box.radius - line / 2)
    context.stroke()
  }
}

/**
 * The bands, search marks and viewport box, painted on one canvas. Not one
 * element per band: on WebKit a layout or paint of any box beside the feed in
 * the frame after a tail write let its scrolling thread answer that write with
 * an offset clamped to the range from before the newest rows, 23-46 px short
 * of the tail. A canvas redraw does not (POD-9097). The viewport box follows
 * scrolling by a redraw in the next frame, with no React render.
 */
function MinimapCanvas({
  shapes,
  scrollerRef,
  trackRef,
}: {
  shapes: readonly MinimapShape[]
  scrollerRef: React.RefObject<HTMLDivElement | null>
  trackRef: React.RefObject<HTMLDivElement | null>
}): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const swatchesRef = useRef<HTMLSpanElement | null>(null)
  const shapesRef = useRef(shapes)
  const view = useRef({ top: 0, height: 1 })
  const draw = useCallback(() => {
    const canvas = canvasRef.current
    const track = trackRef.current
    const swatches = swatchesRef.current
    if (canvas && track && swatches)
      drawMap(canvas, track, swatches, shapesRef.current, view.current)
  }, [trackRef])

  useLayoutEffect(() => {
    shapesRef.current = shapes
    draw()
  }, [shapes, draw])

  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    let rafId: number | undefined
    const read = () => {
      rafId = undefined
      const total = el.scrollHeight || 1
      view.current = { top: el.scrollTop / total, height: el.clientHeight / total }
      draw()
    }
    const schedule = () => {
      if (rafId === undefined) rafId = requestAnimationFrame(read)
    }
    schedule()
    el.addEventListener('scroll', schedule, { passive: true })
    const ro = new ResizeObserver(schedule)
    ro.observe(el)
    if (el.firstElementChild) ro.observe(el.firstElementChild)
    if (trackRef.current) ro.observe(trackRef.current)
    // A theme switch changes the colours the swatches resolve to.
    const theme = new MutationObserver(schedule)
    theme.observe(document.documentElement, { attributes: true })
    const scheme = window.matchMedia?.('(prefers-color-scheme: dark)')
    scheme?.addEventListener?.('change', schedule)
    return () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId)
      el.removeEventListener('scroll', schedule)
      ro.disconnect()
      theme.disconnect()
      scheme?.removeEventListener?.('change', schedule)
    }
  }, [scrollerRef, trackRef, draw])

  return (
    <>
      <canvas ref={canvasRef} className="minimap-canvas" />
      <span ref={swatchesRef} className="minimap-swatches" aria-hidden="true">
        {(Object.keys(BAND_WORD) as BandKind[]).map((kind) => (
          <span key={kind} data-swatch={kind} className={`minimap-tick minimap-tick--${kind}`} />
        ))}
        <span data-swatch="hover" className="minimap-tick minimap-tick--hover" />
        <span data-swatch="mark" className="minimap-mark" />
        <span data-swatch="mark-active" className="minimap-mark minimap-mark--active" />
        <span data-swatch="view" className="minimap-view" />
      </span>
    </>
  )
}

/** Trim a band's text to flyout width without cutting mid-word where avoidable. */
function snippet(text: string, max = 68): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
}

export interface ClosedFold {
  first: number
  anchor: number
}
const NO_CLOSED_FOLDS: readonly ClosedFold[] = []
/** A closed fold's line, about this tall, sits at the top of its anchor row. */
const FOLD_LINE_PX = 32

/**
 * One band per closed fold. A mounted line measures itself (it carries the
 * first hidden row's `data-block`); a virtualized one does not exist, so its
 * band is cut from the top of its anchor row's shell, which holds the line.
 */
export function withFoldBands(
  offsets: BlockOffset[],
  folds: readonly ClosedFold[],
  total: number,
): BlockOffset[] {
  if (folds.length === 0) return offsets
  const byIndex = new Map(offsets.map((o) => [o.index, o]))
  for (const { first, anchor } of folds) {
    const shell = byIndex.get(anchor)
    if (byIndex.has(first) || !shell) continue
    const height = Math.min(shell.height / 2, FOLD_LINE_PX / total)
    byIndex.set(first, { index: first, top: shell.top, height })
    byIndex.set(anchor, { index: anchor, top: shell.top + height, height: shell.height - height })
  }
  return [...byIndex.values()]
}

export function Minimap({
  rows,
  baseIndex,
  isOperatorPromptRow,
  scrollerRef,
  scrollToOffset,
  matches = [],
  activeMatch,
  closedFolds = NO_CLOSED_FOLDS,
  revealRow,
}: {
  rows: ChatRow[]
  /** The ABSOLUTE row index of `rows[0]` — the feed's `renderStart`. Needed to
   *  read the DOM, because `[data-block]` carries absolute indices. No default:
   *  a wrong base misplaces every band silently, so the caller states it. */
  baseIndex: number
  /** "The human typed this row" — the feed's predicate, not the `user` role. */
  isOperatorPromptRow: (row: ChatRow) => boolean
  scrollerRef: React.RefObject<HTMLDivElement | null>
  scrollToOffset: (offset: number) => void
  /** Matching BLOCK indices from the search slice — marked on the map so the
   *  spread of hits stays visible with the find bar closed. */
  matches?: readonly number[]
  /** The block index under the match cursor, marked more strongly. */
  activeMatch?: number | undefined
  /** Closed folds (POD-2285), by ABSOLUTE first hidden row and the row their
   *  line sits above. Each gets one band, whether or not its line is mounted. */
  closedFolds?: readonly ClosedFold[]
  /** Land on an ABSOLUTE row the map cannot simply scroll to — one inside a
   *  closed fold. Returns whether it took the jump. */
  revealRow?: (index: number) => boolean
}): JSX.Element | null {
  const [ticks, setTicks] = useState<MinimapTick[]>([])
  const [hover, setHover] = useState<{ row: number; at: number } | null>(null)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const dragging = useRef(false)

  // Re-measure the bands after a resize, a fold change or a new row list. Not
  // on scroll: a band is a ratio of scrollHeight, which scrolling leaves alone,
  // and the viewport box follows scrolling by itself (MinimapView).
  // We use rAF so the browser has laid out before we read the geometry.
  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    let rafId: number | undefined

    const measure = () => {
      rafId = undefined
      const total = el.scrollHeight || 1
      // The rendered [data-block] indices are ABSOLUTE into the full row list
      // (renderStart + ri) so scroll-to-match can target a row by its absolute
      // index. The minimap only sees the windowed `rows` (0-based), so rebase the
      // measured offsets by the window's base before zipping them with
      // `rows.map(rowTickMeta)`.
      //
      // THE BASE IS TOLD TO US, NOT GUESSED (POD-1218). This used to rebase by the
      // SMALLEST measured index, on the assumption that the mounted blocks are the
      // window. They are not: past RENDER_WINDOW rows the feed also mounts the
      // nearest operator prompt from ABOVE the window as a one-row sticky
      // continuation, carrying its own (smaller) absolute index — so the whole map
      // was rebased by that row's index instead of renderStart. When the prompt sat
      // just above, every band was shifted one row and described the row after
      // itself; when it sat far above, the rebased indices landed past the end of
      // `rows`, matched nothing, and the map drew a single tick for an entire
      // transcript. Either way the bands stopped being where their rows are.
      //
      // Blocks below the base are dropped rather than rebased: the continuation is
      // a REPEAT of a row the map already covers further down, and giving it a band
      // would draw the same prompt twice.
      const measured = rowOffsets(el, total)
      const offsets = withFoldBands(measured, closedFolds, total)
        .filter((o) => o.index >= baseIndex)
        .map((o) => ({ ...o, index: o.index - baseIndex }))
      setTicks(ticksFromOffsets(rows.map(rowTickMeta), offsets))
    }

    const schedMeasure = () => {
      if (rafId === undefined) rafId = requestAnimationFrame(measure)
    }

    schedMeasure()
    const ro = new ResizeObserver(schedMeasure)
    ro.observe(el)
    // The content column too: a fold opening or closing (POD-2285) moves every
    // band below it without changing the scrollport or the row list.
    if (el.firstElementChild) ro.observe(el.firstElementChild)
    el.addEventListener(FOLD_GEOMETRY_EVENT, schedMeasure)
    return () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId)
      el.removeEventListener(FOLD_GEOMETRY_EVENT, schedMeasure)
      ro.disconnect()
    }
  }, [scrollerRef, rows, baseIndex, closedFolds])

  // Ticks are STATE measured from the DOM a frame behind the rows they describe,
  // so a commit that SHORTENS `rows` renders the new list against the old, longer
  // tick set. That happens in ordinary use — summary verbosity filters rows out,
  // and a second batchable tool call folds two rows into one — and every tick
  // past the end then indexes nothing. Drop them here, once, rather than at each
  // consumer: the next measure pass replaces the whole set anyway.
  const liveTicks = useMemo(() => ticks.filter((t) => t.index < rows.length), [ticks, rows.length])
  // Each row's rung, once per row list rather than per tick per render.
  const kinds = useMemo(
    () => rows.map((row) => rowKind(row, isOperatorPromptRow)),
    [rows, isOperatorPromptRow],
  )
  // Search marks are computed from BLOCK indices, not row positions, so nothing
  // here depends on where the render window happens to start.
  const rowMatch = useMemo(() => {
    const matchSet = new Set(matches)
    return (i: number): 'active' | 'match' | null => {
      const row = rows[i]
      if (!row || matchSet.size === 0) return null
      const indices = row.kind === 'tools' ? row.blockIndices : [row.blockIndex]
      if (activeMatch !== undefined && indices.includes(activeMatch)) return 'active'
      return indices.some((b) => matchSet.has(b)) ? 'match' : null
    }
  }, [rows, matches, activeMatch])

  /** Pointer Y → ratio of the track, which IS the ratio of scrollHeight. */
  const shapes = useMemo(
    () => minimapShapes(liveTicks, kinds, hover?.row, rowMatch),
    [liveTicks, kinds, hover?.row, rowMatch],
  )

  const ratioAt = (clientY: number): number | null => {
    const track = trackRef.current
    if (!track) return null
    const r = track.getBoundingClientRect()
    return Math.max(0, Math.min(1, (clientY - r.top) / (r.height || 1)))
  }

  // Map a pointer Y on the strip to a scroll position, centring the viewport on
  // the pointer — so a click jumps there and a drag scrubs continuously.
  const scrubTo = (clientY: number) => {
    const el = scrollerRef.current
    const f = ratioAt(clientY)
    if (!el || f === null) return
    const max = Math.max(0, el.scrollHeight - el.clientHeight)
    const fromTop = Math.max(0, Math.min(max, f * el.scrollHeight - el.clientHeight / 2))
    scrollToOffset(fromTop)
  }

  // Which band is under the pointer. Ticks are laid out in the same ratio space,
  // so this is a containment test; a pointer in the gap between two short blocks
  // falls back to the nearest band above it rather than blanking the flyout.
  const bandAt = (clientY: number) => {
    const f = ratioAt(clientY)
    if (f === null) return
    let found: MinimapTick | undefined
    for (const tick of liveTicks) {
      if (tick.top > f) break
      found = tick
    }
    const hit = liveTicks.find((t) => f >= t.top && f <= t.top + t.height) ?? found
    setHover(hit ? { row: hit.index, at: f } : null)
  }

  // A closed fold's work is one band (POD-2285). Releasing the pointer on it —
  // after a click or at the end of a drag — hands the row to `revealRow`, which
  // opens the fold and lands on its work. On release rather than on every band
  // a drag crosses, so a scrub does not open each fold it passes over.
  const revealAt = (clientY: number) => {
    const f = ratioAt(clientY)
    const tick = f === null ? undefined : liveTicks.find((t) => f >= t.top && f <= t.top + t.height)
    if (tick && closedFolds.some((fold) => fold.first === baseIndex + tick.index))
      revealRow?.(baseIndex + tick.index)
  }

  if (rows.length < 2) return null

  const hoveredBand = hover ? rows[hover.row] : undefined
  const band = hoveredBand ? rowBand(hoveredBand, isOperatorPromptRow) : null

  return (
    <div className="minimap">
      {/* The whole strip is the scrub surface; the painted bands take no
          pointer input, so clicks/drags reach the track. */}
      <div
        ref={trackRef}
        className="minimap-track"
        role="presentation"
        title="Transcript map — click or drag to scrub. Hover a band to see what it is."
        onPointerDown={(e) => {
          e.preventDefault()
          dragging.current = true
          e.currentTarget.setPointerCapture(e.pointerId)
          scrubTo(e.clientY)
        }}
        onPointerMove={(e) => {
          if (dragging.current) scrubTo(e.clientY)
          bandAt(e.clientY)
        }}
        onPointerLeave={() => setHover(null)}
        onPointerUp={(e) => {
          if (dragging.current) revealAt(e.clientY)
          dragging.current = false
        }}
        onPointerCancel={() => {
          dragging.current = false
          setHover(null)
        }}
      >
        <MinimapCanvas shapes={shapes} scrollerRef={scrollerRef} trackRef={trackRef} />
      </div>
      {/* The legend, delivered where it is asked for: the word names the colour
          under the pointer, the text names that particular band. */}
      {band && (
        <div className="minimap-flyout" style={{ top: `${(hover?.at ?? 0) * 100}%` }}>
          <span className={cn('minimap-swatch', `minimap-tick--${band.kind}`)} aria-hidden="true" />
          <span className="minimap-flyout-kind">{BAND_WORD[band.kind]}</span>
          {band.text && <span className="minimap-flyout-text">{snippet(band.text)}</span>}
        </div>
      )}
    </div>
  )
}
