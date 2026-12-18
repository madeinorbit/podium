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
    while (w < writes.length && writes[w]!.t <= b.t) {
      const event = writes[w]!
      if (event.t > a.t) written += Number(event.fields.to ?? 0) - Number(event.fields.from ?? 0)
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
    const input =
      SCROLL_PHASES.has(b.phase) ||
      b.t - lastInput <= INPUT_WINDOW_MS ||
      (previousInput && Math.abs(browser) >= DEADBAND_PX)
    previousInput = input
    // A scripted scroll is the reader's exact movement; any other browser scroll
    // in that frame (an anchoring adjustment) is not the reader's.
    let reader = scriptedScroll ?? browser
    // A frame in which the reader row moved in the document: the browser may have
    // anchored. It held the row if what remains of its scroll is the reader's input.
    // Without anchoring every non-write scroll is the reader's.
    const shift = dy === null ? 0 : dy + ds
    if (
      timeline.anchoring &&
      scriptedScroll === null &&
      input &&
      budget !== null &&
      Math.abs(shift) >= DEADBAND_PX
    ) {
      const rest = browser - shift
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
      const room = Math.abs(budget + ahead) + INPUT_LAG_PX
      const within =
        Math.sign(rest) === Math.sign(budget + ahead) || Math.abs(rest) < DEADBAND_PX
          ? Math.abs(rest) <= room
          : Math.abs(rest) <= INPUT_LAG_PX
      if (within) reader = rest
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
      keyChanged: a.key !== null && b.key !== null && a.key !== b.key,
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
    if (frame.keyChanged && (!frame.input || Math.abs(frame.browser) < DEADBAND_PX)) lost += 1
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
  return {
    frames: timeline.frames.length,
    anchoring: timeline.anchoring,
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
    recorderCostMeanMs: round(costs.reduce((a, b) => a + b, 0) / Math.max(1, costs.length)),
    recorderCostMaxMs: round(Math.max(0, ...costs)),
    worst: top,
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
