// Chat scroll code: a change here needs `bun run test:chat-scroll` on an agents VM (docs/agents/testing.md).
import type { JSX, ReactNode, RefObject } from 'react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react'
import { flushSync } from 'react-dom'

/** Three viewports on either side cover compositor/wheel bursts (POD-5880).
 * Every row keeps a measured shell, not its message/menu/markdown tree. Heights
 * are never estimated or evicted: paging must not change the scrollbar's scale.
 * The inert text in a shell preserves native Find without retaining rich DOM. */
const BUFFER = 3
/** An open draws rich content only for the newest rows that fill this many
 * viewports before its first paint, so an open is not one long task (POD-9124).
 * Its older rows stay unmeasured, out of flow, until the reader comes within
 * NEAR viewports of them or requests older history. They then join a batch
 * per task. Nothing grows by itself after the open, so the scrollbar holds still.
 *
 * THE GAP IS ALWAYS THE HEAD (POD-9198). An unmeasured row has no height, so a
 * row drawn above it sits on screen right above rows far below it: an older
 * message directly above a recent one, until the stretch between them fills in
 * under the reader. So the unmeasured rows are always the first rows of the
 * list. A row that enters above the lowest of them enters unmeasured too (a
 * prompt for the shelf, an older page); a row measured before the open became
 * one loses its height; a remeasure leaves an unmeasured row alone; and rows
 * get their height only from the bottom of the gap up (`fillFromBottom`), or
 * all at once (Find, Select All). */
const OPEN_FILL = 2
const NEAR = 0.75
const OPEN_BATCH = 8
/** Time budget of one backfill task; its batch size adapts toward it. */
const BACKFILL_BUDGET_MS = 8
/** While the wheel moves the reader (input this recent), a fill above the
 *  reader takes up to WHEEL_BATCH rows at once, as a history page prepends.
 *  A wheel event that lands right after an anchoring adjustment can restart
 *  the compositor's scroll from the offset before it: with a slowed CPU, 1 in
 *  about 50 adjustments during a flick moved the reader by the filled row
 *  (POD-9198). Filled one row per task, a page entering behind the gap took
 *  one adjustment per row instead of one. Waiting for the wheel to rest moved
 *  the fills between flicks, where the controller writes their subpixel rest. */
const WHEEL_ACTIVE_MS = 150
const WHEEL_BATCH = 160
/** Unmeasured rows a reveal measures per step above its row, to centre it. */
const REVEAL_BATCH = 16
/** A far jump measures its rows a step per frame while the reader's view
 *  stands still. Each step is sized from the last frame's length, aiming at
 *  JUMP_FRAME_MS: a commit with a deep window carries a fixed cost, so the
 *  floor keeps the jump moving. */
const JUMP_FILL_START = 16
const JUMP_FILL_MIN = 4
const JUMP_FILL_MAX = 64
const JUMP_FRAME_MS = 150
/** Viewports of the rows a jump measured last that stay rich for its landing. */
const JUMP_KEEP = 3
const layoutUnits = new WeakMap<Document, number>()
// Client rects lose subpixel precision at million-pixel document coordinates.
// The shell has no padding/border, so its resolved CSS height is its flow size.
const measuredHeight = (node: HTMLElement) => {
  const resolved = Number.parseFloat(getComputedStyle(node).height)
  let unit = layoutUnits.get(node.ownerDocument)
  if (!unit) {
    const probe = node.ownerDocument.createElement('div')
    probe.style.cssText =
      'position:fixed;top:0;left:0;height:0.02px;width:0;padding:0;border:0;visibility:hidden'
    node.ownerDocument.body.append(probe)
    const measured = probe.getBoundingClientRect().height
    probe.remove()
    unit = measured > 0 && measured <= 0.02 ? measured : 1 / 64
    layoutUnits.set(node.ownerDocument, unit)
  }
  // CSSOM rounds its decimal string. Recover the layout-unit fraction before
  // writing it back, or thousands of spacers accumulate a 1/64px truncation.
  return resolved ? Math.round(resolved / unit) * unit : node.getBoundingClientRect().height
}
/** Geist and Geist Mono come in five unicode-range subsets each. A browser
 * loads a subset the first time a row shows one of its characters, which is
 * mid-scroll for an older row in another script, and every mounted row then
 * rewraps under the reader. Load them all once, after the first transcript
 * paints, so they are in place before the reader gets there (POD-9017). */
const preloadedFonts = new WeakSet<Document>()
function preloadFeedFonts(doc: Document) {
  if (preloadedFonts.has(doc) || !doc.fonts) return
  preloadedFonts.add(doc)
  const load = () => {
    doc.fonts?.forEach?.((face) => {
      if (face.status === 'unloaded' && /^["']?Geist/.test(face.family)) face.load().catch(() => {})
    })
  }
  const idle = doc.defaultView?.requestIdleCallback
  if (idle) idle.call(doc.defaultView, load, { timeout: 2000 })
  else setTimeout(load, 500)
}
/** An image whose box does not depend on loading it: a fixed frame (a
 * gallery tile) or width and height attributes. A row is kept mounted until
 * its other images load, so its shell gets the loaded height. A sized image
 * does not need that, and a lazy one far from the viewport never loads: it
 * held its row rich for the rest of the session (POD-9017). */
export const sizedImage = (image: HTMLImageElement) =>
  Boolean(image.closest('[data-transcript-sized]')) ||
  (image.hasAttribute('width') && image.hasAttribute('height'))
/** Natural sizes of images that loaded in a transcript, by URL. An unsized
 * image (markdown without width and height) that comes back with its row is a
 * zero-height box until it decodes again, so the row would mount shorter than
 * its shell and grow a frame later (POD-9017). Its remembered size reserves the
 * box in the frame it mounts. Bounded: the oldest entries go first. */
const naturalSizes = new Map<string, readonly [number, number]>()
const NATURAL_SIZES_CAP = 2_000
export function rememberNaturalSize(target: EventTarget | null) {
  if (!(target instanceof HTMLImageElement) || !target.naturalWidth || !target.naturalHeight) return
  naturalSizes.delete(target.src)
  naturalSizes.set(target.src, [target.naturalWidth, target.naturalHeight])
  if (naturalSizes.size > NATURAL_SIZES_CAP)
    naturalSizes.delete(naturalSizes.keys().next().value as string)
}
export function reserveImageBoxes(row: HTMLElement) {
  for (const image of row.querySelectorAll('img')) {
    if (image.complete || sizedImage(image)) continue
    const size = naturalSizes.get(image.src)
    if (!size) continue
    image.setAttribute('width', String(size[0]))
    image.setAttribute('height', String(size[1]))
  }
}
interface Entry {
  key: string
  /** The row's absolute index, as its `data-block` carries it. */
  index: number
  node: HTMLDivElement
  mounted: boolean
  height: number
  /** The window's layout generation when `height` was measured. A shell from an
   *  older generation is stale: it keeps that height until it enters the buffer,
   *  mounts and is measured in the same frame. */
  generation: number
  text: string
  publish: (mounted: boolean, finding?: boolean) => void
  finding: boolean
  nativeProxy: boolean
  revealing: boolean
  /** Not measured yet: an open deferred it. It stays out of flow (height 0)
   * until the reader comes near it, or a reveal, Find or Select All mounts it. */
  deferred: boolean
  operator: boolean
  /** Out of flow: the shelf's prompt kept above rows that are not rendered.
   *  It has no height and is not on screen, so it is not part of the gap. */
  detached: boolean
  /** The feed's word that the row is a prompt: an unmeasured row has no
   *  markup to read it from, and the shelf must not look past it. */
  promptRow: boolean
}
function boundary(
  keys: readonly string[],
  entries: Map<string, Entry>,
  edge: number,
  bottom: boolean,
) {
  let low = 0,
    high = keys.length
  while (low < high) {
    const mid = (low + high) >>> 1
    // A key without a registered row has no geometry. Probe the next row that
    // has one instead of reading the gap as the edge (POD-9066).
    let probe = mid
    while (probe < high && !entries.has(keys[probe]!)) probe++
    const box = probe < high ? entries.get(keys[probe]!)!.node.getBoundingClientRect() : undefined
    if (box && (bottom ? box.bottom : box.top) < edge) low = probe + 1
    else high = mid
  }
  return low
}
/**
 * The window's offset table (POD-9017): every loaded row's measured height and
 * its offset in scroll coordinates (the space of `scrollTop`), from prefix sums
 * kept up to date on measure. Readers that need where rows are (the transcript
 * map, the pinned prompt, the harness) binary-search it instead of reading a
 * rect per row on every frame. Shells hold their heights in style, so the table
 * and the DOM agree; the harness checks that.
 */
export interface TranscriptLayout {
  /** Row keys in feed order. */
  readonly keys: readonly string[]
  /** Positions in `keys` of operator prompt rows, in order. */
  readonly prompts: readonly number[]
  /** Shells measured under an older layout generation (see `Entry`). */
  readonly stale: number
  /** Scroll-space top of row `i`. */
  top(i: number): number
  height(i: number): number
  /** Position of a key in `keys`, or -1. */
  indexOf(key: string): number
  /** The row holding a scroll-space offset: -1 above the first row, the last
   *  row below the end. */
  rowAt(offset: number): number
  /** The row's absolute index (`data-block`). */
  block(i: number): number
  node(i: number): HTMLElement | undefined
}
export interface TranscriptGeometry {
  /** Measure the mounted rows and return the table, or null while the
   *  scroller is hidden or empty. Rows that did not change cost nothing. */
  read(): TranscriptLayout | null
}
const geometries = new WeakMap<Element, TranscriptGeometry>()
/** The offset table of the transcript window that owns `scroller`, if any. */
export function transcriptGeometry(scroller: Element | null | undefined) {
  return scroller ? geometries.get(scroller) : undefined
}
/** A row rendered and measured off-screen before it enters the feed (POD-9018). */
export interface PreparedRow {
  height: number
  text: string
  geometryKey: string | undefined
  generation: number
  /** The row holds an operator prompt (the shelf's lookup). */
  operator: boolean
}
const OPERATOR_PROMPT = '[data-operator-prompt="true"]'
const PREPARED_CAP = 600
/** The style of a row's own box, shared by the off-screen preparation. */
export const TRANSCRIPT_ROW_STYLE = {
  flexShrink: 0,
  display: 'flow-root',
  position: 'relative',
  minWidth: 0,
} as const
export interface TranscriptWindow {
  register: (key: string, entry: Entry) => () => void
  /** Whether a row draws its rich content on its first render. */
  opensMounted: (key: string, detached?: boolean) => boolean
  /** A row that enters now lands above an unmeasured row: it enters unmeasured. */
  entersAboveGap: (key: string, detached?: boolean) => boolean
  /** The row left the flow or came back to it. */
  setDetached: (key: string, detached: boolean) => void
  /** A deferred row was measured; continue filling the open. */
  settled: () => void
  /** Fill a deferred batch ahead of a prepared page. True while it must wait. */
  requestBackfill: () => boolean
  /** Measure a row rendered off-screen under `key`. It then enters the feed
   *  as a shell of this height, with no rich mount, unless it lands in the
   *  buffer around the viewport. */
  prepare: (key: string, node: HTMLElement, geometryKey: string | undefined) => void
  /** The still valid off-screen measurement of a row, if any. */
  prepared: (key: string, geometryKey: string | undefined) => PreparedRow | undefined
  measure: (entry: Entry) => void
  refresh: () => void
  schedule: () => void
  remeasure: (key: string) => void
  beginFind: () => void
}

export function useTranscriptWindow(
  keys: readonly string[],
  scrollRef: RefObject<HTMLDivElement | null>,
  layoutKey = '',
  /** Rows mounted rich at an open before filling; 0 mounts every row. */
  openRows = 0,
): TranscriptWindow {
  const entries = useRef(new Map<string, Entry>())
  const ordered = useRef<readonly string[]>(keys)
  const mounted = useRef(new Set<string>())
  const operators = useRef<readonly string[]>([])
  const promptPositions = useRef<readonly number[]>([])
  const previousLayoutKey = useRef(layoutKey)
  // Bumped when the measured heights stop matching the layout: a width,
  // font or presentation change. Only mounted rows are measured again then.
  const generation = useRef(0)
  const frame = useRef<number | null>(null)
  const selectingAll = useRef(false)
  const armingSelectAll = useRef(false)
  const nativeFinding = useRef(false)
  const backfillTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fillQueued = useRef(false)
  const filling = useRef(false)
  const fillRound = useRef(0)
  // Start with a single row. A batch of rich messages can span several
  // viewports before we know its cost, clamping WebKit during the switch.
  const backfillBatch = useRef(1)
  const lastWheel = useRef(Number.NEGATIVE_INFINITY)
  // An open is a key list of which (almost) nothing is registered yet. Only
  // its newest rows mount rich; paging and arrivals keep measuring new rows
  // before paint, since the reader is looking at them.
  const openTail = useMemo(() => {
    if (openRows <= 0 || keys.length <= openRows) return null
    let known = 0
    for (const key of keys) if (entries.current.has(key) && ++known >= openRows) return null
    return new Set(keys.slice(-openRows))
  }, [keys, openRows])
  const opening = useRef(openTail)
  opening.current = openTail
  // A far jump grows the window above its first row in one commit: those
  // rows enter unmeasured, the gap at the head, and fill a batch per frame up
  // to the jump's row (`podium-transcript-fill`). Rich and measured in that
  // one commit, a thousand of them froze WebKit for most of a minute (POD-9198).
  const jumpEntering = useRef(false)
  const jumpAbove = useRef<Set<string> | null>(null)
  jumpAbove.current = null
  if (jumpEntering.current) {
    const first = keys.findIndex((key) => {
      const entry = entries.current.get(key)
      return entry !== undefined && !entry.detached
    })
    if (first > 0) jumpAbove.current = new Set(keys.slice(0, first))
  }
  // The jump's step size, grown or shrunk by the frames its steps take, and
  // the rows it measured last: the ones its landing shows stay rich, so the
  // landing does not draw them again in one frame.
  const fillCount = useRef(JUMP_FILL_START)
  const lastFill = useRef(0)
  const jumpKeep = useRef<string[]>([])
  // The key list being rendered: rows decide in their first render whether
  // they enter above the gap, before the window has their positions.
  const rendering = useRef(keys)
  rendering.current = keys
  const renders = useRef(0)
  renders.current += 1
  const gapCache = useRef<{
    keys: readonly string[]
    render: number
    below: Set<string> | null
  } | null>(null)
  /** Keys of `list` below its lowest unmeasured row; null when no row waits.
   *  The rows of one render pass share one walk from the tail up to the gap. */
  const belowGap = useCallback((list: readonly string[]) => {
    const cached = gapCache.current
    if (cached?.keys === list && cached.render === renders.current) return cached.below
    const below = new Set<string>()
    let gap = false
    for (let at = list.length - 1; at >= 0 && !gap; at--) {
      const entry = entries.current.get(list[at]!)
      if (entry?.detached) continue
      if (entry?.deferred && !entry.mounted) gap = true
      else below.add(list[at]!)
    }
    gapCache.current = { keys: list, render: renders.current, below: gap ? below : null }
    return gap ? below : null
  }, [])
  const entersAboveGap = useCallback(
    (key: string, detached = false) => {
      if (detached) return false
      if (jumpAbove.current?.has(key) && !entries.current.has(key)) return true
      const below = belowGap(rendering.current)
      return below !== null && !below.has(key)
    },
    [belowGap],
  )
  // A detached prompt always draws: the shelf reads its text, and with no
  // height it cannot put a row above the gap on screen.
  const opensMounted = useCallback(
    (key: string, detached = false) =>
      detached ||
      (!entersAboveGap(key) &&
        (!opening.current || opening.current.has(key) || entries.current.has(key))),
    [entersAboveGap],
  )
  // Every live row registered under a key, newest last. The feed can briefly
  // render two rows under one key: its preview seed while the same item has
  // already landed (POD-9066). Unmounting one must hand the key back to the
  // other, or that row has no entry: it never unmounts and boundary() reads it
  // as past the edge, leaving every later row in view a blank shell.
  const owners = useRef(new Map<string, Entry[]>())
  // The offset table: positions of keys, prefix sums of heights, and the
  // first row whose height changed since the sums were last built.
  const positions = useRef(new Map<string, number>())
  const starts = useRef(new Float64Array(1))
  const validTo = useRef(0)
  const preparedRows = useRef(new Map<string, PreparedRow>())
  const prepare = useCallback((key: string, node: HTMLElement, geometryKey: string | undefined) => {
    const rows = preparedRows.current
    rows.delete(key)
    rows.set(key, {
      height: measuredHeight(node as HTMLDivElement),
      text: node.innerText ?? node.textContent ?? '',
      geometryKey,
      generation: generation.current,
      operator: Boolean(node.querySelector(OPERATOR_PROMPT)),
    })
    if (rows.size > PREPARED_CAP) rows.delete(rows.keys().next().value as string)
  }, [])
  const prepared = useCallback((key: string, geometryKey: string | undefined) => {
    const row = preparedRows.current.get(key)
    if (!row) return undefined
    if (row.generation !== generation.current) {
      preparedRows.current.delete(key)
      return undefined
    }
    return row.geometryKey === geometryKey ? row : undefined
  }, [])
  const changed = useCallback((key: string) => {
    const at = positions.current.get(key)
    if (at !== undefined && at < validTo.current) validTo.current = at
  }, [])
  const register = useCallback(
    (key: string, entry: Entry) => {
      entry.generation = generation.current
      entry.key = key
      changed(key)
      owners.current.set(key, [...(owners.current.get(key) ?? []), entry])
      entries.current.set(key, entry)
      // A prepared row enters as a shell: it is not in the mounted buffer.
      if (entry.mounted) mounted.current.add(key)
      preparedRows.current.delete(key)
      return () => {
        changed(key)
        const rest = (owners.current.get(key) ?? []).filter((owner) => owner !== entry)
        const current = rest.at(-1)
        if (!current) {
          owners.current.delete(key)
          entries.current.delete(key)
          mounted.current.delete(key)
          return
        }
        owners.current.set(key, rest)
        entries.current.set(key, current)
        if (current.mounted) mounted.current.add(key)
        else mounted.current.delete(key)
      }
    },
    [changed],
  )
  const backfillStep = useRef<() => void>(() => {})
  const kickBackfill = useCallback(() => {
    if (backfillTimer.current !== null) return
    backfillTimer.current = setTimeout(() => {
      backfillTimer.current = null
      backfillStep.current()
    }, 0)
  }, [])
  const beginFind = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll || scroll.clientHeight <= 0) return
    nativeFinding.current = true
    scroll.dispatchEvent(new Event('podium-transcript-find-start'))
    flushSync(() => {
      for (const [key, entry] of entries.current) {
        entry.mounted = true
        mounted.current.add(key)
        entry.publish(true)
      }
    })
  }, [scrollRef])
  const measure = useCallback(
    (entry: Entry) => {
      const height = measuredHeight(entry.node)
      entry.generation = generation.current
      if (height === entry.height) return
      entry.height = height
      changed(entry.key)
    },
    [changed],
  )
  /** Measure every mounted row again, now. Shells keep their heights and turn
   *  stale; each is measured when it next mounts. Returns whether any mounted
   *  row's height changed. */
  const remeasureMounted = useCallback(() => {
    let changed = false
    for (const key of mounted.current) {
      const entry = entries.current.get(key)
      if (!entry || entry.node.hasAttribute('data-transcript-placeholder')) continue
      const before = entry.height
      measure(entry)
      if (Math.abs(entry.height - before) > 0.01) changed = true
    }
    return changed
  }, [measure])
  // The prompt in a deferred row is unknown until its first rich render.
  // Refresh both consumers together after a batch, before the next lookup.
  const promptsChanged = useRef(true)
  const updatePrompts = useCallback(() => {
    if (!promptsChanged.current) return
    promptsChanged.current = false
    operators.current = ordered.current.filter((key) => entries.current.get(key)?.operator)
    promptPositions.current = operators.current.map((key) => positions.current.get(key) ?? -1)
  }, [])
  /** Mounts the rows near the viewport and shells the rest. `beforeSwitch`
   *  runs once, after every read and before the first row switches; the
   *  result is the number of rows that switched. */
  const refresh = useCallback(
    (beforeSwitch?: () => void): number => {
      const scroll = scrollRef.current
      if (!scroll || scroll.clientHeight <= 0) return 0
      const viewport = scroll.getBoundingClientRect()
      const buffer = scroll.clientHeight * BUFFER
      const list = ordered.current
      // Shells stay in normal flow. Read only the logarithmic boundary probes and
      // the mounted buffer; a scroll never walks the loaded transcript's DOM.
      const first = boundary(list, entries.current, viewport.top - buffer, true)
      const last = boundary(list, entries.current, viewport.bottom + buffer, false)
      const next = new Set(list.slice(first, last))
      const selection = scroll.ownerDocument.getSelection()
      const range =
        selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null
      // Some native Find paths scroll before beforematch. Capture a committed
      // range in the inert text before replacing that exact browser-owned node.
      const proxy = selection?.anchorNode?.parentElement?.closest<HTMLElement>(
        '[data-transcript-find-proxy]',
      )
      const foundKey = proxy?.parentElement?.dataset.transcriptRow
      const found = foundKey ? entries.current.get(foundKey) : undefined
      if (range && found && !found.mounted) {
        found.finding = true
        found.mounted = true
        mounted.current.add(foundKey!)
        found.publish(true, true)
      }
      if (!range && !armingSelectAll.current) selectingAll.current = false
      if (selectingAll.current || nativeFinding.current) for (const key of list) next.add(key)
      updatePrompts()
      // The shelf needs the preceding prompt even across a scrollbar jump into
      // a long turn. Prompt shells are ordered and measured like every other row.
      let low = 0,
        high = operators.current.length
      while (low < high) {
        const mid = (low + high) >>> 1
        const node = entries.current.get(operators.current[mid]!)?.node
        if (node && node.getBoundingClientRect().bottom < viewport.top + 6) low = mid + 1
        else high = mid
      }
      const prompt = operators.current[low - 1]
      if (prompt) next.add(prompt)
      for (const key of jumpKeep.current) next.add(key)
      for (const key of mounted.current) {
        const entry = entries.current.get(key)
        if (!entry) continue
        const node = entry.node
        // Preserve both selection endpoints and the entire selected interval,
        // focused controls, and user-opened tool/detail state across scrolling.
        if (
          range?.intersectsNode(node) ||
          node.contains(scroll.ownerDocument.activeElement) ||
          node.querySelector(
            '[data-transcript-retain], [aria-expanded="true"]:not([data-transcript-run-toggle]), [data-open="true"]:not([data-transcript-run-view]), dialog[open], details[open]',
          ) ||
          [...node.querySelectorAll('img')].some((image) => !image.complete && !sizedImage(image))
        )
          next.add(key)
      }
      // A selection may span shells, including a Select All from the browser's
      // menu. Materialise the complete selected interval before native Copy.
      if (range?.intersectsNode(scroll)) {
        const endpoint = (node: Node) =>
          (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
            '[data-transcript-row]',
          )?.dataset.transcriptRow
        const a = endpoint(range.startContainer),
          b = endpoint(range.endContainer)
        const start = a ? list.indexOf(a) : 0
        const end = b ? list.indexOf(b) : list.length - 1
        for (let i = Math.max(0, start); i <= end; i++) if (list[i]) next.add(list[i]!)
      }
      // Measure every row first and switch after, so no read follows a write.
      let deferred = false
      const switches: [string, Entry, boolean][] = []
      for (const key of new Set([...mounted.current, ...next])) {
        const entry = entries.current.get(key)
        if (!entry) continue
        // Unmeasured rows wait for the nearest-first backfill.
        if (entry.deferred && !entry.mounted) {
          deferred = true
          continue
        }
        if (
          entry.mounted &&
          entry.height <= 0 &&
          !entry.node.hasAttribute('data-transcript-placeholder')
        )
          measure(entry)
        if (next.has(key)) entry.revealing = false
        const show = next.has(key) || entry.revealing || entry.height <= 0
        if (show === entry.mounted) continue
        if (!show) {
          measure(entry)
          if (!entry.finding) entry.text = entry.node.innerText ?? entry.node.textContent ?? ''
        }
        switches.push([key, entry, show])
      }
      if (switches.length > 0) beforeSwitch?.()
      for (const [key, entry, show] of switches) {
        entry.mounted = show
        if (show) mounted.current.add(key)
        else mounted.current.delete(key)
        entry.publish(show)
      }
      if (deferred) kickBackfill()
      return switches.length
    },
    [scrollRef, measure, kickBackfill, updatePrompts],
  )
  // Without scroll anchoring (WebKit), the scroll range can come out short for
  // a layout after rows switch between shell and rich at their measured
  // height, and WebKit clamps the offset to it, as if a switched row had no
  // height: a jump of tens to hundreds of pixels while reading (POD-9097).
  // Hold the column at its height across the switch, only in a frame that
  // switches rows, and let go at the next refresh that switches none, or two
  // frames later. A real change then lands and the controller holds it. The
  // hold reads the column after refresh's own reads, so it forces no layout.
  const held = useRef<{ column: HTMLElement; frame: number } | null>(null)
  const releaseColumn = useCallback(() => {
    const current = held.current
    if (!current) return
    held.current = null
    cancelAnimationFrame(current.frame)
    current.column.style.minHeight = ''
  }, [])
  const holdColumn = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll || scroll.style.overflowAnchor !== 'none' || scroll.clientHeight <= 0) return
    const column = scroll.querySelector<HTMLElement>('[data-transcript-row]')?.parentElement
    if (!column) return
    const previous = held.current
    if (previous) {
      cancelAnimationFrame(previous.frame)
      if (previous.column !== column) previous.column.style.minHeight = ''
    }
    // While held, the column measures at least the held height: a run of
    // switches keeps it until two frames after the last one.
    column.style.minHeight = `${column.getBoundingClientRect().height}px`
    held.current = {
      column,
      frame: requestAnimationFrame(() => {
        if (held.current) held.current.frame = requestAnimationFrame(releaseColumn)
      }),
    }
  }, [scrollRef, releaseColumn])
  useEffect(() => releaseColumn, [releaseColumn])
  /** Deferred rows not mounted yet, in list order. */
  const pendingRows = useCallback(() => {
    const list = ordered.current
    const pending: string[] = []
    for (const key of list) {
      const entry = entries.current.get(key)
      if (entry?.deferred && !entry.mounted && !entry.detached) pending.push(key)
    }
    return pending
  }, [])
  /** A row that leaves the flow draws at once (the shelf reads it). One that
   *  comes back is in flow again: above the gap, the keys change that brought
   *  it back defers it (holdAboveGap runs after the rows' effects). */
  const setDetached = useCallback((key: string, detached: boolean) => {
    const entry = entries.current.get(key)
    if (!entry || entry.detached === detached) return
    entry.detached = detached
    gapCache.current = null
    if (detached && !entry.mounted) {
      entry.mounted = true
      mounted.current.add(key)
      entry.publish(true)
    }
  }, [])
  const requested = useRef(false)
  const requestBackfill = useCallback(() => {
    if (!ordered.current.some((key) => entries.current.get(key)?.deferred)) return false
    requested.current = true
    kickBackfill()
    return true
  }, [kickBackfill])
  /** Mount the lowest `count` unmeasured rows (all of them by default): the
   *  only way a row of the gap gets a height, so the gap stays the head. */
  const fillFromBottom = useCallback(
    (count = Number.POSITIVE_INFINITY) => {
      const pending = pendingRows()
      const rows = count >= pending.length ? pending : pending.slice(pending.length - count)
      for (const key of rows) {
        const entry = entries.current.get(key)!
        entry.mounted = true
        mounted.current.add(key)
        entry.publish(true)
      }
      return rows
    },
    [pendingRows],
  )
  /** Rows above the lowest unmeasured one lose their height: a row measured
   *  before an open made the rows below it unmeasured (the first rows to load,
   *  the pinned prompt). Each is measured again when the gap fills up to it. */
  const holdAboveGap = useCallback(() => {
    const list = ordered.current
    let gap = list.length - 1
    for (; gap >= 0; gap--) {
      const entry = entries.current.get(list[gap]!)
      if (entry?.deferred && !entry.mounted && !entry.detached) break
    }
    for (let at = 0; at < gap; at++) {
      const entry = entries.current.get(list[at]!)
      if (!entry || entry.detached || (entry.deferred && !entry.mounted)) continue
      entry.deferred = true
      entry.height = 0
      entry.text = ''
      entry.revealing = false
      // Its markup is gone until it draws again: the feed's word stands in.
      entry.operator = entry.promptRow
      promptsChanged.current = true
      changed(entry.key)
      entry.mounted = false
      mounted.current.delete(entry.key)
      entry.publish(false)
    }
  }, [changed])
  // Before the first paint: grow the open's rich tail until it fills the
  // viewport with room to spare. Each round is one small commit whose rows
  // report back through `settled`.
  const fillOpen = useCallback(() => {
    fillQueued.current = false
    const pending = pendingRows()
    if (!pending.length) {
      filling.current = false
      return
    }
    const scroll = scrollRef.current
    // A hidden scroller has no viewport to fill: measure every row as before.
    if (!scroll || scroll.clientHeight <= 0) {
      fillFromBottom()
      return
    }
    let height = 0
    const list = ordered.current
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = entries.current.get(list[i] ?? '')
      if (!entry) continue
      if (entry.deferred) break
      height += entry.height
    }
    // Rounds double, so a tail of folded (zero-height) rows still fills in a
    // few commits.
    if (height < scroll.clientHeight * OPEN_FILL)
      fillFromBottom(OPEN_BATCH << Math.min(fillRound.current++, 4))
    else filling.current = false
  }, [scrollRef, pendingRows, fillFromBottom])
  const settled = useCallback(() => {
    promptsChanged.current = true
    if (fillQueued.current || !filling.current) return
    fillQueued.current = true
    queueMicrotask(fillOpen)
  }, [fillOpen])
  // After the first paint: once the reader comes near deferred rows, measure
  // them a batch per task, nearest first, and fold each batch straight back to
  // exact shells. A request for older history can also trigger a batch.
  backfillStep.current = () => {
    const beforePage = requested.current
    requested.current = false
    const scroll = scrollRef.current
    const pending = pendingRows()
    if (!pending.length) return
    if (!scroll || scroll.clientHeight <= 0) return
    const viewport = scroll.getBoundingClientRect()
    const margin = scroll.clientHeight * NEAR
    const list = ordered.current
    const first = boundary(list, entries.current, viewport.top - margin, true)
    const last = boundary(list, entries.current, viewport.bottom + margin, false)
    const near = new Set(list.slice(first, last))
    // A jump to the head can pass the zero-height gap completely. A page
    // requested there fills one batch even when the gap is off screen. The
    // gap is the head, so the reader near any of it is near its bottom.
    const reachable = beforePage ? pending : pending.filter((key) => near.has(key))
    if (!reachable.length) return
    const wheeling =
      performance.now() - lastWheel.current < WHEEL_ACTIVE_MS &&
      scroll.scrollTop > 0 &&
      scroll.style.overflowAnchor !== 'none'
    const batch = wheeling ? Math.max(backfillBatch.current, WHEEL_BATCH) : backfillBatch.current
    let chosen: readonly string[] = []
    const started = performance.now()
    flushSync(() => {
      chosen = fillFromBottom(batch)
    })
    // Like a prepend, a batch can add several viewports above the reader.
    // Restore the anchor before choosing shells or the reader's text can
    // unmount in the gap before ResizeObserver delivers the new heights.
    scroll.dispatchEvent(new Event('podium-transcript-layout'))
    flushSync(() => refresh(holdColumn))
    const spent = performance.now() - started
    if (!wheeling)
      backfillBatch.current = Math.max(
        1,
        Math.min(64, batch * 2, Math.round((batch * BACKFILL_BUDGET_MS) / Math.max(spent, 1))),
      )
    if (reachable.length > chosen.length) kickBackfill()
  }
  const schedule = useCallback(() => {
    if (frame.current !== null) return
    frame.current = requestAnimationFrame(() => {
      frame.current = null
      // Content that really gets shorter must not stay held: a frame that
      // switches no row lets go at once.
      if (flushSync(() => refresh(holdColumn)) === 0) releaseColumn()
    })
  }, [refresh, holdColumn, releaseColumn])
  const remeasure = useCallback(
    (key: string) => {
      const entry = entries.current.get(key)
      // An unmeasured row has nothing to measure again. Mounting it would give
      // it a height above the rest of the gap.
      if (!entry || (entry.deferred && !entry.mounted)) return
      entry.height = 0
      changed(key)
      entry.mounted = true
      mounted.current.add(key)
      entry.publish(true)
      schedule()
    },
    [schedule, changed],
  )
  useLayoutEffect(() => {
    if (ordered.current !== keys || positions.current.size !== keys.length) {
      positions.current = new Map(keys.map((key, at) => [key, at]))
      starts.current = new Float64Array(keys.length + 1)
      validTo.current = 0
    }
    ordered.current = keys
    promptsChanged.current = true
    // A jump's rows enter with the next key list, whatever it brings.
    jumpEntering.current = false
    // Before anything is measured or switched: the gap is the head.
    holdAboveGap()
    // A presentation change (compact, expanded runs, collapsed context, the
    // shelf) makes every measured shell stale. It does not mount them: the
    // buffer is measured below, and each shell when it next enters it.
    if (previousLayoutKey.current !== layoutKey) {
      previousLayoutKey.current = layoutKey
      generation.current += 1
    }
    // New page rows are measured once before paint, then immediately reduced
    // to the viewport buffer. Existing shell/row identities survive prepends.
    // A hidden scroller has no layout: keep the last heights.
    if ((scrollRef.current?.clientHeight ?? 0) > 0) remeasureMounted()
    // The shared controller restores the reading anchor before we choose the
    // new buffer. Otherwise a large prepend folds the retained viewport away
    // using the old scrollTop, then paints shells at the corrected position.
    scrollRef.current?.dispatchEvent(new Event('podium-transcript-layout'))
    refresh(holdColumn)
    if (openTail) {
      // The first round runs in this commit, so a hidden scroller (or a tail
      // short of the viewport) has its rows before anyone reads the DOM.
      filling.current = true
      fillRound.current = 0
      fillOpen()
    }
  }, [
    keys,
    refresh,
    layoutKey,
    scrollRef,
    remeasureMounted,
    holdColumn,
    openTail,
    fillOpen,
    holdAboveGap,
  ])
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    preloadFeedFonts(scroll.ownerDocument)
    const update = schedule
    const selectAll = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'a' ||
        (event.target as Element | null)?.closest?.('input, textarea, [contenteditable="true"]')
      )
        return
      if (scroll.clientHeight <= 0) return
      selectingAll.current = true
      armingSelectAll.current = true
      flushSync(() => {
        for (const [key, entry] of entries.current) {
          entry.mounted = true
          mounted.current.add(key)
          entry.publish(true)
        }
      })
      armingSelectAll.current = false
    }
    const reveal = (event: Event) => {
      const shell = (event.target as HTMLElement).closest<HTMLElement>('[data-transcript-row]')
      const entry = shell ? entries.current.get(shell.dataset.transcriptRow!) : undefined
      if (!entry) return
      flushSync(() => {
        // A jump into the unmeasured rows (Find, a fold, the shelf) measures
        // them from the bottom of the gap up through its row: the row lands
        // with its true neighbours, never above rows still unmeasured.
        if (entry.deferred && !entry.mounted) {
          const pending = pendingRows()
          const at = pending.indexOf(entry.key)
          if (at >= 0) fillFromBottom(pending.length - at)
        }
        entry.mounted = true
        entry.revealing = true
        mounted.current.add(shell!.dataset.transcriptRow!)
        entry.publish(true)
      })
      // The controller centres the row next: measure a viewport of the gap
      // above it first, still from the gap's bottom, or it lands at the top
      // edge and every later page load re-centres it (POD-9198).
      const above = () =>
        entry.node.getBoundingClientRect().top -
        scroll.getBoundingClientRect().top +
        scroll.scrollTop
      for (let room = above(); room < scroll.clientHeight; ) {
        let filled = 0
        flushSync(() => {
          filled = fillFromBottom(REVEAL_BATCH).length
        })
        if (!filled) break
        room = above()
      }
      // Restore the surrounding rows before the controller moves the viewport.
      // The extra viewport covers centering a short row; a tall row keeps both
      // of its edges ready. The normal refresh releases any excess afterwards.
      const box = entry.node.getBoundingClientRect()
      const buffer = scroll.clientHeight * (BUFFER + 1)
      const list = ordered.current
      const first = boundary(list, entries.current, box.top - buffer, true)
      const last = boundary(list, entries.current, box.bottom + buffer, false)
      flushSync(() => {
        for (const key of list.slice(first, last)) {
          const neighbor = entries.current.get(key)
          // Unmeasured rows fill from the bottom of the gap as the reader nears.
          if (!neighbor || neighbor.mounted || neighbor.deferred) continue
          neighbor.mounted = true
          mounted.current.add(key)
          neighbor.publish(true)
        }
      })
    }
    // A far jump's step: measure the gap from its bottom toward the jump's
    // row, a step's worth of rows, and a viewport above it so it can be
    // centred. The event is cancelled while there is more to do; the jump
    // dispatches it once per frame until it is not, then lands.
    const fill = (event: Event) => {
      const shell = (event.target as HTMLElement).closest<HTMLElement>('[data-transcript-row]')
      const entry = shell ? entries.current.get(shell.dataset.transcriptRow!) : undefined
      if (!entry) {
        // The row has not registered yet: the commit that brings it is coming.
        event.preventDefault()
        return
      }
      const pending = pendingRows()
      let need = 0
      if (entry.deferred && !entry.mounted) {
        const at = pending.indexOf(entry.key)
        need = at < 0 ? 0 : pending.length - at
      } else if (pending.length) {
        const room =
          entry.node.getBoundingClientRect().top -
          scroll.getBoundingClientRect().top +
          scroll.scrollTop
        if (room < scroll.clientHeight) need = REVEAL_BATCH
      }
      if (!need) return
      // The time since the last step is what that step cost the frame: its
      // commit, the measuring, the rows going back to shells.
      const now = performance.now()
      const spent = now - lastFill.current
      lastFill.current = now
      if (spent < 2000)
        fillCount.current = Math.max(
          JUMP_FILL_MIN,
          Math.min(
            JUMP_FILL_MAX,
            Math.round((fillCount.current * JUMP_FRAME_MS) / Math.max(spent, 1)),
          ),
        )
      let filled: readonly string[] = []
      flushSync(() => {
        filled = fillFromBottom(Math.min(need, fillCount.current))
      })
      // As a backfill batch: the anchor first, then the rows out of view go
      // back to shells in this task, on the layout the measuring just read.
      scroll.dispatchEvent(new Event('podium-transcript-layout'))
      // The gap fills upward: the rows measured last are the highest, nearest
      // the jump's row. Keep the top JUMP_KEEP viewports of them rich.
      const keep = [...filled, ...jumpKeep.current]
      let height = 0
      let cut = 0
      const cap = scroll.clientHeight * JUMP_KEEP
      while (cut < keep.length && height < cap)
        height += entries.current.get(keep[cut++]!)?.height ?? 0
      jumpKeep.current = keep.slice(0, cut)
      flushSync(() => refresh(holdColumn))
      event.preventDefault()
    }
    const jumpStart = () => {
      jumpKeep.current = []
      fillCount.current = JUMP_FILL_START
      lastFill.current = 0
    }
    const jumpEnter = () => {
      jumpEntering.current = true
    }
    // The reader takes over: the rows the jump kept go back to shells.
    const letGo = () => {
      if (!jumpKeep.current.length) return
      jumpKeep.current = []
      schedule()
    }
    const doc = scroll.ownerDocument
    const resize = new ResizeObserver(update)
    resize.observe(scroll)
    // A width change rewraps every row. Mounting all loaded rows to measure
    // them froze the page for seconds and let WebKit clamp the offset on the
    // briefly short content (POD-9017). The mounted buffer is measured at the
    // new width now; every shell turns stale and is measured when it mounts.
    // A hidden pane (width 0) changes nothing: it comes back at the width its
    // rows were measured at.
    let width = scroll.clientWidth
    const measureWidth = new ResizeObserver(() => {
      if (scroll.clientWidth <= 0 || scroll.clientHeight <= 0 || scroll.clientWidth === width)
        return
      width = scroll.clientWidth
      generation.current += 1
      remeasureMounted()
      update()
    })
    measureWidth.observe(scroll)
    // A font face that loads late (a Geist unicode-range subset, the first
    // time a row shows a character from it) can change wrapping. Only when the
    // mounted rows actually changed height are the shells stale.
    const fontsLoaded = () => {
      if (scroll.clientHeight <= 0) return
      if (remeasureMounted()) generation.current += 1
      update()
    }
    document.fonts?.addEventListener('loadingdone', fontsLoaded)
    const copy = () => flushSync(refresh)
    let findTimer: ReturnType<typeof setTimeout> | undefined
    const beginNativeFind = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'f' ||
        scroll.clientHeight <= 0
      )
        return
      if (findTimer !== undefined || nativeFinding.current) return
      // Let every app shortcut handler run and let the browser open its bar
      // before doing the full-row commit.
      findTimer = setTimeout(() => {
        findTimer = undefined
        if (event.defaultPrevented || !scroll.isConnected || scroll.clientHeight <= 0) return
        // Native Find owns its ranges and match count outside the document.
        // Give it the original rich rows for the session, just as Select All
        // needs them, then release everything except its committed selection.
        beginFind()
      }, 0)
    }
    const finishNativeFind = () => {
      clearTimeout(findTimer)
      findTimer = undefined
      if (!nativeFinding.current) return
      nativeFinding.current = false
      for (const entry of entries.current.values()) {
        if (!entry.finding) continue
        entry.finding = false
        entry.nativeProxy = false
        entry.publish(entry.mounted, false)
      }
      update()
    }
    const findSelection = () => {
      const selection = document.getSelection()
      if (selection && !selection.isCollapsed) finishNativeFind()
    }
    const findKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Escape') finishNativeFind()
    }
    document.addEventListener('copy', copy, true)
    scroll.addEventListener('scroll', update, { passive: true })
    scroll.addEventListener('podium-transcript-reveal', reveal)
    scroll.addEventListener('podium-transcript-fill', fill)
    scroll.addEventListener('podium-transcript-jump-enter', jumpEnter)
    scroll.addEventListener('podium-transcript-jump-start', jumpStart)
    scroll.addEventListener('wheel', letGo, { passive: true })
    scroll.addEventListener('touchstart', letGo, { passive: true })
    doc.addEventListener('keydown', letGo)
    const wheel = () => {
      lastWheel.current = performance.now()
    }
    scroll.addEventListener('wheel', wheel, { passive: true })
    const loaded = (event: Event) => {
      rememberNaturalSize(event.target)
      update()
    }
    scroll.addEventListener('load', loaded, true)
    document.addEventListener('selectionchange', update)
    document.addEventListener('keydown', selectAll, true)
    document.addEventListener('focusin', update)
    window.addEventListener('keydown', beginNativeFind)
    document.addEventListener('selectionchange', findSelection)
    document.addEventListener('keyup', findKeyUp)
    return () => {
      clearTimeout(findTimer)
      resize.disconnect()
      measureWidth.disconnect()
      document.fonts?.removeEventListener('loadingdone', fontsLoaded)
      document.removeEventListener('copy', copy, true)
      scroll.removeEventListener('scroll', update)
      scroll.removeEventListener('podium-transcript-reveal', reveal)
      scroll.removeEventListener('podium-transcript-fill', fill)
      scroll.removeEventListener('podium-transcript-jump-enter', jumpEnter)
      scroll.removeEventListener('podium-transcript-jump-start', jumpStart)
      scroll.removeEventListener('wheel', letGo)
      scroll.removeEventListener('touchstart', letGo)
      doc.removeEventListener('keydown', letGo)
      scroll.removeEventListener('wheel', wheel)
      scroll.removeEventListener('load', loaded, true)
      document.removeEventListener('selectionchange', update)
      document.removeEventListener('keydown', selectAll, true)
      document.removeEventListener('focusin', update)
      window.removeEventListener('keydown', beginNativeFind)
      document.removeEventListener('selectionchange', findSelection)
      document.removeEventListener('keyup', findKeyUp)
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      frame.current = null
      if (backfillTimer.current !== null) clearTimeout(backfillTimer.current)
      backfillTimer.current = null
    }
  }, [
    refresh,
    schedule,
    scrollRef,
    beginFind,
    remeasureMounted,
    pendingRows,
    fillFromBottom,
    holdColumn,
  ])
  const read = useCallback((): TranscriptLayout | null => {
    const scroll = scrollRef.current
    const list = ordered.current
    if (!scroll || scroll.clientHeight <= 0 || list.length === 0) return null
    // Mounted rows grow and shrink on their own (streaming, images, a fold
    // opening); shells only change when measured. The buffer is small.
    for (const key of mounted.current) {
      const entry = entries.current.get(key)
      if (entry && !entry.node.hasAttribute('data-transcript-placeholder')) measure(entry)
    }
    updatePrompts()
    const sums = starts.current
    const heightOf = (at: number) => entries.current.get(list[at]!)?.height ?? 0
    for (let at = validTo.current; at < list.length; at++) sums[at + 1] = sums[at]! + heightOf(at)
    validTo.current = list.length
    // One rect pair places the table: the first registered row's offset.
    let origin = 0
    for (let at = 0; at < list.length; at++) {
      const node = entries.current.get(list[at]!)?.node
      if (!node) continue
      origin =
        node.getBoundingClientRect().top -
        scroll.getBoundingClientRect().top +
        scroll.scrollTop -
        sums[at]!
      break
    }
    return {
      keys: list,
      prompts: promptPositions.current,
      // Counted only when asked (the harness): it walks every entry.
      get stale() {
        let count = 0
        for (const entry of entries.current.values())
          if (!entry.mounted && entry.generation < generation.current) count++
        return count
      },
      top: (at) => origin + sums[at]!,
      height: heightOf,
      indexOf: (key) => positions.current.get(key) ?? -1,
      rowAt(offset) {
        const target = offset - origin
        if (target < 0) return -1
        let low = 0,
          high = list.length - 1
        while (low < high) {
          const mid = (low + high + 1) >>> 1
          if (sums[mid]! <= target) low = mid
          else high = mid - 1
        }
        return low
      },
      block: (at) => entries.current.get(list[at]!)?.index ?? -1,
      node: (at) => entries.current.get(list[at]!)?.node,
    }
  }, [scrollRef, measure, updatePrompts])
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    const geometry = { read }
    geometries.set(scroll, geometry)
    return () => {
      if (geometries.get(scroll) === geometry) geometries.delete(scroll)
    }
  }, [scrollRef, read])
  return useMemo(
    () => ({
      register,
      opensMounted,
      entersAboveGap,
      setDetached,
      settled,
      requestBackfill,
      prepare,
      prepared,
      measure,
      refresh,
      schedule,
      remeasure,
      beginFind,
    }),
    [
      register,
      opensMounted,
      entersAboveGap,
      setDetached,
      settled,
      requestBackfill,
      prepare,
      prepared,
      measure,
      refresh,
      schedule,
      remeasure,
      beginFind,
    ],
  )
}

/** A detached row's content: above its top edge, out of sight (POD-9198). */
const DETACHED_CONTENT = {
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: '100%',
  visibility: 'hidden',
  pointerEvents: 'none',
} as const

/** A stable shell also lets the existing minimap and scroll controller address
 * off-window rows. Rich content is mounted only while needed by the reader. */
export function TranscriptWindowRow({
  window: windowing,
  rowKey,
  index,
  geometryKey,
  folded = false,
  detached = false,
  prompt = false,
  children,
}: {
  window: TranscriptWindow
  rowKey: string
  index: number
  geometryKey?: string
  /** A closed fold hides the row: it has no height by design. */
  folded?: boolean
  /** Kept only for the pinned shelf, not the next row's neighbour (POD-9198):
   *  no height and nothing on screen. Its content ends at its top edge, where
   *  the shelf takes the prompt over as the reader passes it. */
  detached?: boolean
  /** The row is an operator prompt. Its markup says so once it draws; until
   *  then (unmeasured, POD-9198) the shelf's lookup still counts it, and
   *  stops there instead of pinning an older prompt above the gap. */
  prompt?: boolean
  children: ReactNode | ((remounted: boolean) => ReactNode)
}): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const proxy = useRef<HTMLDivElement | null>(null)
  // A row measured off-screen enters as a shell of its known height: older
  // history then costs no rich mount and no measure in its commit (POD-9018).
  const initial = useRef<PreparedRow | undefined | null>(null)
  if (initial.current === null) {
    const prepared = windowing.prepared(rowKey, geometryKey)
    // A zero-height row (a folded member) renders nothing: mount it as is.
    // Above the gap the row enters unmeasured too: the gap is the head.
    initial.current =
      prepared && prepared.height > 0 && !detached && !windowing.entersAboveGap(rowKey)
        ? prepared
        : undefined
  }
  const shell = initial.current
  const [mounted, setMounted] = useState(
    () => shell === undefined && windowing.opensMounted(rowKey, detached),
  )
  const [finding, setFinding] = useState(false)
  const entry = useRef<Entry | null>(null)
  const wasMounted = useRef(mounted)
  const remounted = useRef(false)
  const previousGeometryKey = useRef(geometryKey)
  if (mounted && !wasMounted.current) remounted.current = true
  // A shell whose height the window takes back draws again unchanged mounted.
  const [, redraw] = useReducer((count: number) => count + 1, 0)
  const publish = useCallback((show: boolean, found?: boolean) => {
    setMounted(show)
    if (found !== undefined) setFinding(found)
    redraw()
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the effect below keeps the index current; a new index must not re-register the row
  useLayoutEffect(() => {
    // Only the first registration can be a prepared shell.
    const first = entry.current === null ? shell : undefined
    const value: Entry = {
      key: rowKey,
      index,
      node: ref.current!,
      mounted,
      deferred: !mounted && first === undefined,
      height: first?.height ?? 0,
      generation: 0,
      text: first?.text ?? '',
      publish,
      finding: false,
      nativeProxy: false,
      revealing: false,
      operator: first?.operator ?? (prompt || Boolean(ref.current!.querySelector(OPERATOR_PROMPT))),
      detached,
      promptRow: prompt,
    }
    entry.current = value
    return windowing.register(rowKey, value)
  }, [rowKey, windowing, publish])
  useLayoutEffect(() => {
    windowing.setDetached(rowKey, detached)
  }, [detached, rowKey, windowing])
  useLayoutEffect(() => {
    if (entry.current) entry.current.index = index
  }, [index])
  useLayoutEffect(() => {
    if (previousGeometryKey.current === geometryKey) return
    previousGeometryKey.current = geometryKey
    // A prepend can remove the old leading day mark or change its turn seam.
    // Remeasure that boundary row, even while its rich content is offscreen.
    windowing.remeasure(rowKey)
  }, [geometryKey, rowKey, windowing])
  useLayoutEffect(() => {
    if (!mounted || !entry.current) {
      wasMounted.current = mounted
      return
    }
    // A shell that comes back is measured in the frame it mounts, so a height
    // that changed while it was a shell (a stale generation) lands at once.
    if (!wasMounted.current) reserveImageBoxes(ref.current!)
    windowing.measure(entry.current)
    if (entry.current.deferred) {
      entry.current.deferred = false
      entry.current.operator =
        entry.current.promptRow || Boolean(entry.current.node.querySelector(OPERATOR_PROMPT))
      windowing.settled()
    }
    if (!wasMounted.current) windowing.schedule()
    wasMounted.current = mounted
  }, [mounted, children, windowing])
  useLayoutEffect(() => {
    const node = proxy.current
    if (!node) return
    if (!finding) node.setAttribute('hidden', 'until-found')
    const found = () => {
      const selection = document.getSelection()
      if (selection?.anchorNode && !selection.isCollapsed && node.contains(selection.anchorNode)) {
        // A committed selection owns this node until its range transfers.
        entry.current!.finding = true
        flushSync(() => setFinding(true))
        ref.current!.dispatchEvent(new Event('podium-transcript-reveal', { bubbles: true }))
      } else {
        // Menu Find has no page keydown. Preserve its first range, but lock
        // that proxy out of painting/search so Blink retries in the original
        // rich rows without a duplicate hit or a collapsed wrap boundary.
        entry.current!.finding = true
        entry.current!.nativeProxy = true
        flushSync(() => setFinding(true))
        windowing.beginFind()
      }
    }
    node.addEventListener('beforematch', found)
    return () => node.removeEventListener('beforematch', found)
  }, [mounted, finding, windowing])
  useLayoutEffect(() => {
    if (!finding) return
    const finish = () => {
      entry.current!.finding = false
      setFinding(false)
      windowing.schedule()
    }
    const transfer = () => {
      const selection = document.getSelection()
      if (!ref.current || !proxy.current) return
      if (
        !selection?.anchorNode ||
        !proxy.current?.contains(selection.anchorNode) ||
        selection.isCollapsed
      )
        return
      const text = selection.toString()
      const body = ref.current!
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
      const parts: Text[] = []
      let content = ''
      while (walker.nextNode()) {
        const part = walker.currentNode as Text
        if (proxy.current.contains(part)) continue
        parts.push(part)
        content += part.data
      }
      const source = selection.getRangeAt(0)
      const prefix = source.cloneRange()
      prefix.selectNodeContents(proxy.current)
      prefix.setEnd(source.startContainer, source.startOffset)
      const needle = text.toLocaleLowerCase()
      const occurrence = prefix.toString().toLocaleLowerCase().split(needle).length - 1
      const haystack = content.toLocaleLowerCase()
      let start = -needle.length
      for (let match = 0; match <= occurrence; match++) {
        start = haystack.indexOf(needle, start + needle.length)
        if (start < 0) return
      }
      if (start < 0) return
      const range = document.createRange()
      let offset = 0
      for (const part of parts) {
        if (start >= offset && start < offset + part.length) range.setStart(part, start - offset)
        if (start + text.length > offset && start + text.length <= offset + part.length) {
          range.setEnd(part, start + text.length - offset)
          break
        }
        offset += part.length
      }
      selection.removeAllRanges()
      selection.addRange(range)
      finish()
    }
    queueMicrotask(transfer)
    document.addEventListener('selectionchange', transfer)
    document.addEventListener('pointerdown', finish, true)
    document.addEventListener('keydown', finish, true)
    return () => {
      document.removeEventListener('selectionchange', transfer)
      document.removeEventListener('pointerdown', finish, true)
      document.removeEventListener('keydown', finish, true)
    }
  }, [finding, mounted, windowing])
  return (
    <div
      ref={ref}
      data-transcript-row={rowKey}
      // Its place in the transcript's row order, and whether a closed fold
      // hides it: what lies between two rows on screen (the scroll check).
      data-transcript-index={index}
      data-transcript-folded={folded ? '' : undefined}
      data-transcript-detached={detached ? '' : undefined}
      data-transcript-placeholder={!mounted ? '' : undefined}
      // An operator prompt row, also while it is a shell: the seam after it in
      // styles.css must not depend on the prompt's markup being mounted. A
      // detached prompt is not above the next row: no seam.
      data-transcript-operator={
        !detached && (entry.current?.operator ?? shell?.operator ?? prompt) ? '' : undefined
      }
      data-block={!mounted ? index : undefined}
      data-row-key={!mounted ? rowKey : undefined}
      style={{
        ...TRANSCRIPT_ROW_STYLE,
        height: detached ? 0 : mounted ? undefined : (entry.current?.height ?? shell?.height ?? 0),
      }}
    >
      {mounted &&
        (detached ? (
          <div style={DETACHED_CONTENT}>
            {typeof children === 'function' ? children(remounted.current) : children}
          </div>
        ) : typeof children === 'function' ? (
          children(remounted.current)
        ) : (
          children
        ))}
      {(!mounted || finding) && (
        <div
          key="find-proxy"
          ref={proxy}
          data-transcript-find-proxy=""
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: 0,
            opacity: finding ? 0 : undefined,
            contentVisibility: finding && entry.current?.nativeProxy ? 'hidden' : undefined,
            pointerEvents: 'none',
            whiteSpace: 'pre-wrap',
          }}
        >
          {entry.current?.text ?? shell?.text}
        </div>
      )}
      {!mounted && !detached && (entry.current ? !entry.current.deferred : shell !== undefined) && (
        <button
          data-pressable
          type="button"
          className="sr-only"
          aria-label={entry.current?.text ?? shell?.text}
          onFocus={(event) => {
            const reverse =
              event.relatedTarget instanceof Node &&
              Boolean(
                ref.current!.compareDocumentPosition(event.relatedTarget) &
                  Node.DOCUMENT_POSITION_FOLLOWING,
              )
            ref.current!.dispatchEvent(new Event('podium-transcript-reveal', { bubbles: true }))
            const controls = [
              ...ref.current!.querySelectorAll<HTMLElement>(
                'button, input, textarea, a[href], [tabindex]',
              ),
            ].filter(
              (control) =>
                control.tabIndex >= 0 &&
                !control.matches(':disabled') &&
                control.getClientRects().length > 0,
            )
            ;(reverse ? controls.at(-1) : controls[0])?.focus({ preventScroll: true })
          }}
        />
      )}
    </div>
  )
}
