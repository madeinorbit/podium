/**
 * Derived numbers for a chat scroll timeline (POD-9015). Pure functions over the
 * recorder's output; the definitions are in chat-scroll-recording.md.
 *
 * Unexplained movement, per frame i (previous frame i-1):
 *   dy  = where the previous reader row is now  - where it was        (viewport px)
 *   ds  = scrollTop[i] - scrollTop[i-1]
 *   W   = sum of controller writes (to - from) traced between the two samples
 *   B   = ds - W         the scroll the browser applied (wheel, touch, keys, fling)
 *   u   = dy + B         a row moved by the browser's scroll alone has dy = -B, so u = 0
 * In a frame with no reader input (phase other than 'input' and no input event
 * in the last INPUT_WINDOW_MS) the reader caused no scroll, so u = dy: any
 * on-screen movement of the reader row is unexplained, and a browser scroll that
 * keeps the row still (its own scroll anchoring, a clamp) is not counted.
 * |u| under 0.5 px is rounding and counts as 0. A layout shift above the reader
 * that no write repairs gives u = the shift; a repair that lands a frame late
 * gives the shift once and its undo once.
 *
 * During input, B also contains any browser anchoring adjustment. Two cases
 * separate it from the reader's scroll:
 * - Scripted input (WebKit touch and fling): the page records the distance each
 *   scripted scroll moved (`scripted scroll` marks), and u = dy + that distance.
 * - Otherwise, in a frame where the reader row moved in the document by
 *   shift = dy + ds, the browser either held it (B = reader + shift) or did not
 *   (B = reader, u = shift). It held it if B - shift fits the reader's input:
 *   wheel deltas and finger travel add to a budget that the reader's scroll
 *   spends (with INPUT_LAG_PX for input the page has not seen yet); keys and the
 *   fling after a lifted finger allow any distance in their direction.
 * Scrollbar drags have no budget: there u = dy + B, an upper bound when
 * anchoring is on (`anchoring: true`).
 */
import type { RecordedFrame, Timeline } from '../test/chat-scroll-recorder'

export const DEADBAND_PX = 0.5
/** Phases whose movement is intended: explicit jumps, following the tail, hidden. */
export const INTENDED_PHASES = new Set(['jump', 'follow', 'hidden', 'setup'])
/** Phases in which the reader's input is moving the view. */
export const SCROLL_PHASES = new Set(['input'])
/** An input event this recent still drives scrolling (smooth wheel, key animation). */
export const INPUT_WINDOW_MS = 500
/** Input the page has not seen yet when the compositor already scrolled by it. */
export const INPUT_LAG_PX = 40

export interface FrameDerivation {
  i: number
  t: number
  dt: number
  ds: number
  writes: number
  browser: number
  dy: number | null
  unexplained: number | null
  keyChanged: boolean
  phase: string
  /** Reader input was driving the scroll in this frame. */
  input: boolean
}

export interface RunMetrics {
  frames: number
  /** The scroller had browser scroll anchoring on; input-frame numbers are an upper bound. */
  anchoring: boolean
  unexplainedSumPx: number
  unexplainedMaxPx: number
  unexplainedFrames: number
  /** The probe row's key changed while the browser applied no scroll. */
  readerRowLost: number
  /** The previous reader row was no longer in the DOM (re-keyed or removed). */
  readerRowVanished: number
  /** Frames with browser-applied scroll and no reader input (clamps, anchoring, restore). */
  scrollWithoutInput: number
  scrollFrames: number
  over16: number
  over50: number
  p95FrameMs: number
  maxFrameMs: number
  writesDuringInput: Record<string, number>
  writesTotal: Record<string, number>
  peakMounted: number
  peakTotal: number
  /** Largest rise in mounted rich rows from one frame to the next (A3). */
  maxMountedStep: number
  /** Longest frame in any recorded phase but `hidden`, ms (page commits, remounts). */
  longestFrameMs: number
  /** Frames where a probe line (of five) hit an unmounted placeholder (A7). */
  blankFrames: number
  blankFramesDuringInput: number
  /** Rows in the viewport left as unmounted shells 500 ms after the last input
   *  (POD-9066); null when the page has no feed. */
  unmountedInViewAtRest: number | null
  /** Controller: row ResizeObserver rebuilds (A5), deliveries resizing ≥ 50 rows (A2),
   *  reconciles deferred while the composer had focus (A6). */
  observerRebuilds: number
  massResizes: number
  deferredReconciles: number
  /** Unexplained movement followed within 3 frames by movement the other way (B2). */
  jitterFlips: number
  longTasks: number | null
  longTaskMs: number | null
  fontLoads: number
  recorderCostMeanMs: number
  recorderCostMaxMs: number
  /** POD-9025, the plain measure: per reader gesture, how far the reader row moved
   *  on screen minus the reader's own input (wheel deltas, finger travel, scripted
   *  scroll), with no judgement about anchoring; frames without input count their
   *  movement as is. Sum and largest single value (a gesture or a frame), gestures
   *  measured and not measurable (keys, drags, flings, an edge clamp, a lost row),
   *  and the largest gap between a gesture's plain value and the metric's signed
   *  sum over the same frames. */
  plainSumPx: number
  plainMaxPx: number
  plainGestures: number
  plainUnmeasured: number
  plainVsMetricMaxPx: number
  /** POD-9198: frames with rows missing between two rows on screen (a hole),
   *  the most rows missing in one frame, and the first such frame. */
  holeFrames: number
  holeMaxRows: number
  firstHole: { i: number; t: number; phase: string; at: string } | null
  /** POD-9198: the largest change from one frame to the next in the gap between
   *  two rows next to each other on screen (rows inserted between them, so the
   *  rows on screen move by different amounts), frames with one, the worst. */
  apartMaxPx: number
  apartFrames: number
  worstApart: { i: number; t: number; phase: string; at: string } | null
  /** Largest unexplained frames, for evidence. */
  worst: { i: number; t: number; u: number; phase: string; reasons: string[] }[]
}

const percentile = (values: number[], p: number) => {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!
}

const KEY_DIRECTION: Record<string, number> = {
  ArrowUp: -1,
  PageUp: -1,
  Home: -1,
  ArrowDown: 1,
  PageDown: 1,
  End: 1,
  ' ': 1,
}

export function isWrite(event: { event: string }) {
  return event.event === 'write'
}

export function deriveFrames(timeline: Timeline): FrameDerivation[] {
  const out: FrameDerivation[] = []
  const writes = timeline.events.filter(isWrite)
  let w = 0
  const frames = timeline.frames
  const inputTimes = timeline.inputs.map((entry) => entry.t)
  const scripted = timeline.marks
    .filter((mark) => mark.name === 'scripted scroll')
    .map((mark) => ({
      t: mark.t,
      applied: Number((mark.data as { applied?: number })?.applied ?? 0),
    }))
  const inputs = timeline.inputs
  let m = 0
  let k = 0
  // The reader's unspent scroll (px, scrollTop direction); null: not bounded.
  let budget: number | null = null
  let fingerY: number | null = null
  let direction = 0
  let lastInput = Number.NEGATIVE_INFINITY
  let previousInput = false
  for (let i = 1; i < frames.length; i += 1) {
    const a = frames[i - 1]!
    const b = frames[i]!
    let written = 0
    // The row drift the controller's holds measured in this frame (see below).
    let held = 0
    // A write in the frame that took the offset off the top edge.
    let leftEdge = false
    while (w < writes.length && writes[w]!.t <= b.t) {
      const event = writes[w]!
      if (event.t > a.t) {
        written += Number(event.fields.to ?? 0) - Number(event.fields.from ?? 0)
        if (
          Number(event.fields.from ?? 0) <= DEADBAND_PX &&
          Number(event.fields.to ?? 0) > DEADBAND_PX
        )
          leftEdge = true
        if (String(event.fields.reason ?? '').startsWith('reconcile: hold'))
          held += Number(event.fields.delta ?? 0)
      }
      w += 1
    }
    const ds = b.scrollTop - a.scrollTop
    const browser = ds - written
    let scriptedScroll: number | null = null
    while (m < scripted.length && scripted[m]!.t <= b.t) {
      if (scripted[m]!.t > a.t) scriptedScroll = (scriptedScroll ?? 0) + scripted[m]!.applied
      m += 1
    }
    const measurable =
      a.top !== null && b.prevTop !== null && a.clientHeight > 0 && b.clientHeight > 0
    const dy = measurable ? b.prevTop! - a.top! : null
    while (k < inputTimes.length && inputTimes[k]! <= b.t) {
      const entry = inputs[k]!
      const fresh = entry.t - lastInput > INPUT_WINDOW_MS
      if (entry.type === 'wheel' && typeof entry.dy === 'number')
        budget = (fresh || budget === null || !Number.isFinite(budget) ? 0 : budget) + entry.dy
      else if (entry.type === 'touchstart') {
        budget = 0
        fingerY = entry.y ?? null
      } else if (entry.type === 'touchmove' && typeof entry.y === 'number') {
        if (fingerY !== null && budget !== null && Number.isFinite(budget))
          budget += fingerY - entry.y
        if (fingerY !== null && entry.y !== fingerY) direction = Math.sign(fingerY - entry.y)
        fingerY = entry.y
      } else if (entry.type === 'touchend' || entry.type === 'touchcancel') {
        // A lifted finger may fling on, in the stroke's direction only.
        budget = direction === 0 ? 0 : direction * Number.POSITIVE_INFINITY
        fingerY = null
      } else if (entry.type === 'keydown' && entry.key && KEY_DIRECTION[entry.key] !== undefined) {
        // Key scrolls animate by amounts not recorded, in the key's direction.
        direction = KEY_DIRECTION[entry.key]!
        budget = direction * Number.POSITIVE_INFINITY
      } else if (entry.type !== 'touchmove' && entry.type !== 'keyup') {
        budget = null
        fingerY = null
      }
      lastInput = inputTimes[k++]!
    }
    // Browser scroll that continues an input-driven scroll (smooth scrolling of a
    // key or wheel notch, fling momentum) is input too, however slow the frames.
    const input: boolean =
      SCROLL_PHASES.has(b.phase) ||
      b.t - lastInput <= INPUT_WINDOW_MS ||
      (previousInput && Math.abs(browser) >= DEADBAND_PX)
    previousInput = input
    // A scripted scroll is the reader's exact movement; any other browser scroll
    // in that frame (an anchoring adjustment) is not the reader's.
    let reader = scriptedScroll ?? browser
    // A frame in which the browser's anchor row moved in the document: the browser
    // may have held it, adding that shift to its scroll. It held it if what remains
    // of its scroll is the reader's input. Only the anchor row can be held: a shift
    // between the anchor and the reader row moves the reader (POD-9025), and with
    // overflow-anchor none (in the frame before or after) nothing is held.
    const anchoringOn = a.anchoring ?? b.anchoring ?? timeline.anchoring
    const anchorDy =
      a.anchorTop !== undefined
        ? a.anchorTop !== null && b.prevAnchorTop !== null && b.prevAnchorTop !== undefined
          ? b.prevAnchorTop - a.anchorTop
          : null
        : dy
    // No engine anchors from scroll offset 0 (POD-9023): in a frame that starts
    // at the top edge the browser held nothing, and a write that keeps the row
    // still there is the controller's own hold, not the reader's scroll (POD-9198).
    // Once a hold in the frame has left the edge, the browser anchors again:
    // its own scroll after it holds growth, attributed as anywhere else.
    const atTopEdge = a.scrollTop <= DEADBAND_PX && !(leftEdge && Math.abs(browser) >= DEADBAND_PX)
    const shift =
      !(anchoringOn || b.anchoring) || anchorDy === null || atTopEdge ? 0 : anchorDy + ds
    if (scriptedScroll === null && input && budget !== null && Math.abs(shift) >= DEADBAND_PX) {
      // The browser holds its anchor to whole pixels. The fraction it misses is
      // the drift the controller's hold measures and writes back, rounded to a
      // whole pixel too: the hold's own delta, not its rounded write, is the
      // part the browser left (POD-9198: 1 px "jumps" with a slowed CPU).
      const rest = browser - shift + held
      // Input the page records after this sample may already have scrolled
      // the compositor: input up to the next frame, and a finger's next
      // recorded position, however late a long frame or a coalesced
      // touchmove records it. The compositor is never ahead of the finger.
      const next = frames[i + 1]?.t ?? b.t
      let ahead = 0
      let y = fingerY
      for (let n = k; n < inputs.length; n += 1) {
        const entry = inputs[n]!
        const touch = y !== null && entry.type === 'touchmove'
        if (entry.t > next && !touch) break
        if (entry.type === 'wheel' && typeof entry.dy === 'number') ahead += entry.dy
        if (entry.type === 'touchmove' && typeof entry.y === 'number') {
          if (y !== null) ahead += y - entry.y
          y = entry.y
          if (entry.t > next) break
        }
      }
      const expected = budget + ahead
      const room = Math.abs(expected) + INPUT_LAG_PX
      const within =
        Math.sign(rest) === Math.sign(expected) || Math.abs(rest) < DEADBAND_PX
          ? Math.abs(rest) <= room
          : Math.abs(rest) <= INPUT_LAG_PX
      // A browser scroll against the reader's input is not the reader's: the
      // browser held its anchor. With a slowed CPU the compositor scrolls by
      // wheel input the page has already counted as spent, so the remainder can
      // exceed the unspent budget; it stays within the gesture's recent wheel
      // travel (POD-9198).
      let recent = 0
      for (const entry of inputs) {
        if (entry.t > next) break
        if (
          entry.t > a.t - INPUT_WINDOW_MS &&
          entry.type === 'wheel' &&
          typeof entry.dy === 'number'
        )
          recent += entry.dy
      }
      const against =
        Math.abs(browser) >= DEADBAND_PX &&
        expected !== 0 &&
        Math.sign(browser) !== Math.sign(expected) &&
        Math.sign(rest) === Math.sign(expected) &&
        Math.abs(rest) <= Math.abs(recent) + INPUT_LAG_PX
      if (within || against) reader = rest
    } else if (
      scriptedScroll === null &&
      input &&
      budget === null &&
      Math.abs(shift) >= DEADBAND_PX
    ) {
      // The input in the window scrolls nothing (Escape, a click): a browser
      // scroll that matches the anchor's shift is the browser's hold, not the
      // reader's (POD-9198: 370 px read as unexplained after Find's Escape).
      const rest = browser - shift + held
      if (Math.abs(rest) < 1) reader = rest
    }
    if (scriptedScroll === null && budget !== null && Number.isFinite(budget) && input) {
      budget = Math.sign(budget) === Math.sign(reader) ? budget - reader : budget
      if (Math.sign(budget) !== Math.sign(budget + reader) && reader !== 0) budget = 0
    }
    let unexplained = dy === null ? null : input ? dy + reader : dy
    if (unexplained !== null && Math.abs(unexplained) < DEADBAND_PX) unexplained = 0
    out.push({
      i: b.i,
      t: b.t,
      dt: b.final ? 0 : b.raf - a.raf,
      ds,
      writes: written,
      browser,
      dy,
      unexplained,
      // A viewport whose height changed moves the probe line onto another row
      // while the reader's row stays where it was: not a lost row (finding H).
      keyChanged:
        a.key !== null &&
        b.key !== null &&
        a.key !== b.key &&
        !(a.clientHeight !== b.clientHeight && dy !== null && Math.abs(dy) < DEADBAND_PX),
      phase: b.phase,
      input,
    })
  }
  return out
}

/** Keys that jump to an end of the transcript: navigation, not reading. */
const JUMP_KEYS = new Set(['Home', 'End'])

/**
 * Frames from a Home or End key press until the next input count as phase
 * `jump` (intended movement), whatever phase the runner had declared: the page
 * can be busy for seconds after such a jump, so a declared phase lands late.
 */
function withJumpKeys(timeline: Timeline): Timeline {
  const windows: [number, number][] = []
  timeline.inputs.forEach((entry, n) => {
    if (entry.type !== 'keydown' || !JUMP_KEYS.has(entry.key ?? '')) return
    const next = timeline.inputs
      .slice(n + 1)
      .find((later) => later.type !== 'keydown' || later.key !== entry.key)
    windows.push([entry.t, next?.t ?? Number.POSITIVE_INFINITY])
  })
  if (!windows.length) return timeline
  return {
    ...timeline,
    frames: timeline.frames.map((frame) =>
      windows.some(([from, to]) => frame.t > from && frame.t < to)
        ? { ...frame, phase: 'jump' }
        : frame,
    ),
  }
}

export function runMetrics(recorded: Timeline): RunMetrics {
  const timeline = withJumpKeys(recorded)
  const derived = deriveFrames(timeline)
  let sum = 0
  let max = 0
  let count = 0
  let lost = 0
  let vanished = 0
  let withoutInput = 0
  const worst: RunMetrics['worst'] = []
  const scrollDurations: number[] = []
  const frameByIndex = new Map<number, RecordedFrame>(timeline.frames.map((f) => [f.i, f]))
  let jitterFlips = 0
  let lastMove: { i: number; sign: number } | null = null
  for (const frame of derived) {
    const intended = INTENDED_PHASES.has(frame.phase)
    if (SCROLL_PHASES.has(frame.phase) && frame.dt > 0) scrollDurations.push(frame.dt)
    if (intended) continue
    const previous = frameByIndex.get(frame.i - 1)
    const current = frameByIndex.get(frame.i)
    if (previous?.key && current && current.clientHeight > 0 && current.prevTop === null)
      vanished += 1
    // A reader row that stayed within a pixel is not lost: the probe line sat
    // on its edge and a subpixel move put it on the next row (POD-9198).
    const stayed = frame.dy !== null && Math.abs(frame.dy) < 1
    if (frame.keyChanged && !stayed && (!frame.input || Math.abs(frame.browser) < DEADBAND_PX))
      lost += 1
    if (Math.abs(frame.browser) >= DEADBAND_PX && !frame.input) withoutInput += 1
    if (frame.unexplained === null || frame.unexplained === 0) continue
    const sign = Math.sign(frame.unexplained)
    if (lastMove && lastMove.sign !== sign && frame.i - lastMove.i <= 3) jitterFlips += 1
    lastMove = { i: frame.i, sign }
    const size = Math.abs(frame.unexplained)
    sum += size
    count += 1
    max = Math.max(max, size)
    worst.push({ i: frame.i, t: frame.t, u: frame.unexplained, phase: frame.phase, reasons: [] })
  }
  worst.sort((a, b) => Math.abs(b.u) - Math.abs(a.u))
  const top = worst.slice(0, 8)
  for (const entry of top) {
    const before = timeline.frames.find((f) => f.i === entry.i - 1)?.t ?? entry.t - 50
    entry.reasons = timeline.events
      .filter((event) => event.t > before - 50 && event.t <= entry.t)
      .map((event) =>
        event.fields.reason ? `${event.event}: ${event.fields.reason}` : event.event,
      )
      .filter((reason, n, all) => all.indexOf(reason) === n)
      .slice(0, 8)
  }
  const writesTotal: Record<string, number> = {}
  const writesDuringInput: Record<string, number> = {}
  const phaseAt = (t: number) => {
    let phase = 'idle'
    for (const frame of timeline.frames) {
      if (frame.t > t) break
      phase = frame.phase
    }
    return phase
  }
  for (const event of timeline.events.filter(isWrite)) {
    const reason = String(event.fields.reason ?? 'unknown')
    writesTotal[reason] = (writesTotal[reason] ?? 0) + 1
    if (SCROLL_PHASES.has(phaseAt(event.t)))
      writesDuringInput[reason] = (writesDuringInput[reason] ?? 0) + 1
  }
  const costs = timeline.frames.map((frame) => frame.cost)
  const eventCount = (
    name: string,
    test: (fields: Record<string, unknown>) => boolean = () => true,
  ) => timeline.events.filter((event) => event.event === name && test(event.fields)).length
  let maxMountedStep = 0
  let longestFrameMs = 0
  let blankFrames = 0
  let blankFramesDuringInput = 0
  for (let n = 1; n < timeline.frames.length; n += 1) {
    const a = timeline.frames[n - 1]!
    const b = timeline.frames[n]!
    if (b.phase === 'hidden' || b.clientHeight === 0) continue
    maxMountedStep = Math.max(maxMountedStep, b.mounted - a.mounted)
    if (!b.final && a.phase !== 'hidden') longestFrameMs = Math.max(longestFrameMs, b.raf - a.raf)
    if (b.blank > 0) {
      blankFrames += 1
      if (SCROLL_PHASES.has(b.phase)) blankFramesDuringInput += 1
    }
  }
  let holeFrames = 0
  let holeMaxRows = 0
  let firstHole: RunMetrics['firstHole'] = null
  let apartMaxPx = 0
  let apartFrames = 0
  let worstApart: RunMetrics['worstApart'] = null
  for (const frame of timeline.frames) {
    if (frame.clientHeight <= 0) continue
    if (frame.holes) {
      holeFrames += 1
      holeMaxRows = Math.max(holeMaxRows, frame.holes)
      firstHole ??= { i: frame.i, t: round(frame.t), phase: frame.phase, at: frame.holeAt ?? '' }
    }
    if (frame.apart) {
      apartFrames += 1
      if (frame.apart > apartMaxPx) {
        apartMaxPx = frame.apart
        worstApart = { i: frame.i, t: round(frame.t), phase: frame.phase, at: frame.apartAt ?? '' }
      }
    }
  }
  return {
    frames: timeline.frames.length,
    anchoring: timeline.anchoring,
    holeFrames,
    holeMaxRows,
    firstHole,
    apartMaxPx: round(apartMaxPx),
    apartFrames,
    worstApart,
    unexplainedSumPx: round(sum),
    unexplainedMaxPx: round(max),
    unexplainedFrames: count,
    readerRowLost: lost,
    readerRowVanished: vanished,
    scrollWithoutInput: withoutInput,
    scrollFrames: scrollDurations.length,
    over16: scrollDurations.filter((ms) => ms > 16.7 + 1).length,
    over50: scrollDurations.filter((ms) => ms > 50).length,
    p95FrameMs: round(percentile(scrollDurations, 95)),
    maxFrameMs: round(Math.max(0, ...scrollDurations)),
    writesDuringInput,
    writesTotal,
    peakMounted: Math.max(0, ...timeline.frames.map((frame) => frame.mounted)),
    peakTotal: Math.max(0, ...timeline.frames.map((frame) => frame.total)),
    maxMountedStep,
    longestFrameMs: round(longestFrameMs),
    blankFrames,
    blankFramesDuringInput,
    unmountedInViewAtRest: timeline.atRest?.unmountedInView ?? null,
    observerRebuilds: eventCount('row observer attached'),
    massResizes: eventCount('resize observed', (fields) => Number(fields.resizedRows ?? 0) >= 50),
    deferredReconciles: eventCount('reconcile deferred while editing'),
    jitterFlips,
    longTasks: timeline.longTasks ? timeline.longTasks.length : null,
    longTaskMs: timeline.longTasks
      ? round(timeline.longTasks.reduce((total, task) => total + task.duration, 0))
      : null,
    fontLoads: timeline.fontLoads.length,
    ...plainMeasure(timeline, derived),
    recorderCostMeanMs: round(costs.reduce((a, b) => a + b, 0) / Math.max(1, costs.length)),
    recorderCostMaxMs: round(Math.max(0, ...costs)),
    worst: top,
  }
}

const SCROLL_KEYS = new Set(Object.keys(KEY_DIRECTION))
/** Finger travel Chromium's compositor does not scroll at the start of a stroke
 *  (touch slop), CSS px, measured with the self-check's injections on the Pixel
 *  emulation: every stroke's plain value was off by exactly this much. */
export const TOUCH_SLOP_PX = 9.2
/** A touch stroke that starts this soon after the previous one lifted may still
 *  carry that stroke's fling (Chromium fling on the Pixel emulation). */
const FLING_CARRY_MS = 300

export interface PlainGesture {
  /** First and last frame index of the gesture. */
  from: number
  to: number
  /** Reader row movement on screen plus the reader's input; null: not measurable. */
  plain: number | null
  /** The metric's signed unexplained sum over the same frames. */
  metric: number
  why?: string
}

/**
 * The plain measure (POD-9025): over each run of input frames (one gesture), the
 * reader row's movement on screen plus the reader's input. That needs no model of
 * the browser, so it cannot mistake a jump for an anchoring hold; it is exact only
 * where the input's scroll distance is known and fully applied: wheel deltas,
 * finger travel of a stroke without a fling, scripted scroll. Gestures with keys,
 * pointer drags, a fling, a lost reader row or an edge clamp are not measurable.
 */
export function plainGestures(timeline: Timeline, derived = deriveFrames(timeline)) {
  const gestures: PlainGesture[] = []
  const frames = new Map(timeline.frames.map((frame) => [frame.i, frame]))
  let run: FrameDerivation[] = []
  const close = () => {
    if (!run.length) return
    const first = run[0]!
    const last = run.at(-1)!
    const before = frames.get(first.i - 1)
    const from = before?.t ?? first.t
    const inside = (t: number) => t > from && t <= last.t
    const metric = round(run.reduce((total, frame) => total + (frame.unexplained ?? 0), 0))
    const gesture: PlainGesture = { from: first.i, to: last.i, plain: null, metric }
    gestures.push(gesture)
    const dys = run
    run = []
    if (dys.some((frame) => frame.dy === null)) {
      gesture.why = 'reader row lost'
      return
    }
    const scripted = timeline.marks.filter(
      (mark) => mark.name === 'scripted scroll' && inside(mark.t),
    )
    const inputs = timeline.inputs.filter((entry) => inside(entry.t))
    let reader = 0
    if (scripted.length) {
      for (const mark of scripted)
        reader += Number((mark.data as { applied?: number })?.applied ?? 0)
    } else {
      if (inputs.some((entry) => entry.type === 'keydown' && SCROLL_KEYS.has(entry.key ?? ''))) {
        gesture.why = 'keys'
        return
      }
      const touch = inputs.some((entry) => entry.type.startsWith('touch'))
      if (!touch && inputs.some((entry) => entry.type === 'pointerdown')) {
        gesture.why = 'pointer drag'
        return
      }
      // A stroke that starts while the previous stroke's fling still scrolls
      // the page: the compositor's scroll is not the finger's travel.
      const firstTouch = inputs.find((entry) => entry.type === 'touchstart')
      const priorLift = firstTouch
        ? timeline.inputs.findLast(
            (entry) =>
              (entry.type === 'touchend' || entry.type === 'touchcancel') &&
              entry.t <= firstTouch.t,
          )
        : undefined
      if (firstTouch && priorLift && firstTouch.t - priorLift.t < FLING_CARRY_MS) {
        gesture.why = 'fling carry-over'
        return
      }
      let finger: number | null = null
      let travel = 0
      let lifted: number | null = null
      for (const entry of inputs) {
        if (entry.type === 'wheel') reader += entry.dy ?? 0
        else if (entry.type === 'touchstart') finger = entry.y ?? null
        else if (entry.type === 'touchmove' && typeof entry.y === 'number') {
          if (finger !== null) travel += finger - entry.y
          finger = entry.y
        } else if (entry.type === 'touchend' || entry.type === 'touchcancel') lifted = entry.t
      }
      // Compositor touch scrolling starts only once the finger leaves the touch
      // slop, and never applies that first stretch of travel.
      if (travel !== 0)
        reader += travel - Math.sign(travel) * Math.min(Math.abs(travel), TOUCH_SLOP_PX)
      // Scroll after the finger lifted is a fling, of no recorded distance. The
      // first frame after the lift may still paint the last move; a later one
      // that scrolls is the fling, which starts at the lift.
      const afterLift = lifted === null ? [] : dys.filter((frame) => frame.t > lifted!)
      if (afterLift.slice(1).some((frame) => Math.abs(frame.browser) >= DEADBAND_PX)) {
        gesture.why = 'fling'
        return
      }
    }
    // Input against an edge is not applied: scrolling up at scrollTop 0, down at the end.
    const span = [before, ...dys.map((frame) => frames.get(frame.i))]
    if (
      span.some(
        (frame) =>
          frame &&
          frame.clientHeight > 0 &&
          ((reader < 0 && frame.scrollTop <= DEADBAND_PX) ||
            (reader > 0 &&
              frame.scrollTop >= frame.scrollHeight - frame.clientHeight - DEADBAND_PX)),
      )
    ) {
      gesture.why = 'edge clamp'
      return
    }
    gesture.plain = round(dys.reduce((total, frame) => total + frame.dy!, 0) + reader)
  }
  // A touch stroke is its own gesture: a new finger starts a new one.
  const strokes = timeline.inputs
    .filter((entry) => entry.type === 'touchstart')
    .map((entry) => entry.t)
  let stroke = 0
  let previousT = Number.NEGATIVE_INFINITY
  for (const frame of derived) {
    let started = false
    while (stroke < strokes.length && strokes[stroke]! <= frame.t) {
      if (strokes[stroke]! > previousT) started = true
      stroke += 1
    }
    previousT = frame.t
    if (started) close()
    if (frame.input && !INTENDED_PHASES.has(frame.phase)) run.push(frame)
    else close()
  }
  close()
  return gestures
}

function plainMeasure(timeline: Timeline, derived: FrameDerivation[]) {
  const gestures = plainGestures(timeline, derived)
  let sum = 0
  let max = 0
  for (const frame of derived) {
    if (frame.input || INTENDED_PHASES.has(frame.phase) || !frame.unexplained) continue
    sum += Math.abs(frame.unexplained)
    max = Math.max(max, Math.abs(frame.unexplained))
  }
  let gap = 0
  for (const gesture of gestures) {
    if (gesture.plain === null) continue
    const size = Math.abs(gesture.plain) < DEADBAND_PX ? 0 : Math.abs(gesture.plain)
    sum += size
    max = Math.max(max, size)
    gap = Math.max(gap, Math.abs(gesture.plain - gesture.metric))
  }
  const measured = gestures.filter((gesture) => gesture.plain !== null).length
  return {
    plainSumPx: round(sum),
    plainMaxPx: round(max),
    plainGestures: measured,
    plainUnmeasured: gestures.length - measured,
    plainVsMetricMaxPx: round(gap),
  }
}

export function round(value: number, digits = 2) {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

/** Median and spread of one number over repeated runs. */
export function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  const median =
    sorted.length === 0
      ? 0
      : sorted.length % 2
        ? sorted[(sorted.length - 1) / 2]!
        : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2
  const spread = sorted.length ? sorted.at(-1)! - sorted[0]! : 0
  // Usable when the runs agree: spread at most half the median, or both tiny.
  const usable = spread <= Math.max(0.5 * Math.abs(median), 1)
  return {
    median: round(median),
    min: round(sorted[0] ?? 0),
    max: round(sorted.at(-1) ?? 0),
    spread: round(spread),
    usable,
    n: values.length,
  }
}
