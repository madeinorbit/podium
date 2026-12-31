/**
 * The chat scroll check (POD-9025): which recordings `bun run test:chat-scroll`
 * makes, and the limits that fail it. The numbers come from the recordings of the
 * finished POD-9008 work, with headroom for the run-to-run spread measured over
 * ten runs on an agents VM; chat-scroll-recording.md has the definitions.
 *
 * Limits are machine-independent where they can be: movement in px, counts of
 * rows and writes, and frame cost as a ratio to the 300-row recording of the
 * same scenario in the same check. The frames-over-50-ms caps are absolute, so
 * they hold only on an agents VM (16 CPU), where the check runs.
 */

export type CheckProject =
  | 'chromium-desktop'
  | 'chromium-pixel'
  | 'webkit-iphone'
  | 'webkit-desktop'

/** One harness invocation: these scenarios, on one project, at one size. */
export interface CheckRecording {
  project: CheckProject
  rows: number
  scenarios: string[]
}

export const CHECK_RECORDINGS: CheckRecording[] = [
  {
    project: 'chromium-desktop',
    rows: 5000,
    scenarios: [
      'up-loaded',
      'up-paging-fast',
      'read-while-streaming',
      'send-while-up',
      'font-swap',
      'hide-show',
      // POD-9198: a hand on a trackpad right after the open, its flicks sent on
      // the clock without waiting for the page, also with a slowed CPU. The rows
      // the open has not measured yet are still in the feed then.
      'hand-flick',
      'hand-flick-slow-cpu',
      // POD-9198: the live app's 640 px pane, and jumps into the rows an open
      // leaves unmeasured (Find, minimap, Home and End, a remembered position).
      'hand-flick-640',
      'jumps-after-open',
      'remembered-after-open',
      'shelf-after-open',
      'shelf-after-open-far',
    ],
  },
  // The denominators of the frame-cost ratios.
  {
    project: 'chromium-desktop',
    rows: 300,
    scenarios: ['up-loaded', 'up-paging-fast', 'hand-flick', 'hand-flick-slow-cpu'],
  },
  // The Mac app and Safari: WebKit at desktop size, scrolled by wheel events.
  {
    project: 'webkit-desktop',
    rows: 5000,
    scenarios: [
      'hand-flick',
      'hand-flick-640',
      'jumps-after-open',
      'remembered-after-open',
      'shelf-after-open',
      'shelf-after-open-far',
    ],
  },
  { project: 'webkit-desktop', rows: 300, scenarios: ['hand-flick'] },
  // POD-9605: a last turn shorter than the pane (its own small transcript; the
  // rows option does not apply). One small scroll took the reader to the start.
  { project: 'chromium-desktop', rows: 1, scenarios: ['short-last-turn'] },
  { project: 'webkit-desktop', rows: 1, scenarios: ['short-last-turn'] },
  // return-to-tail: Newest after fast touch paging took back 162 px at the
  // touchdown before POD-9023 (POD-9018).
  { project: 'chromium-pixel', rows: 5000, scenarios: ['fling', 'width-change', 'return-to-tail'] },
  // C2 (opening and returning to the tail), C3 (width change) and C6 (a reader
  // row that is not the anchor row) were WebKit findings. up-paging-normal: rows
  // that grow above the reader during a touch scroll moved it 31-151 px on the
  // controller hold; return-to-tail: a page landing at the top edge with the hold
  // write moved it 815 px (POD-9025, POD-9097). up-paging-log150 and
  // up-paging-fast-composer are the paging cases POD-9097 fixed the WebKit hold on.
  {
    project: 'webkit-iphone',
    rows: 5000,
    scenarios: [
      'send-while-up',
      'width-change',
      'font-swap',
      'up-paging-normal',
      'up-paging-log150',
      'up-paging-fast-composer',
      'return-to-tail',
    ],
  },
]

/** How long a 5000-row setup pages history in before the reader is placed. The
 *  app reveals about one 160-item page per 1.7 s, so 20 s puts some 1900 items
 *  (thousands of px) above the reader; the recorded series use 60 s. */
export const CHECK_PRELOAD_MS = 20_000

/** Engines whose transcript runs with browser scroll anchoring while reading:
 *  there the controller must not write during reader input. */
export const ANCHORING_ENGINES: Record<CheckProject, boolean> = {
  'chromium-desktop': true,
  'chromium-pixel': true,
  'webkit-iphone': false,
  'webkit-desktop': false,
}

/** Controller writes that do not count as writes during input. Browsers suppress
 *  scroll anchoring at scroll offset 0, so when a page arrives with the reader
 *  at the top edge the controller must hold it (POD-9023: "Write nothing during
 *  input on the anchoring path but the top edge"). */
export const WRITES_ALLOWED_DURING_INPUT = new Set(['reconcile: hold at top edge'])

/** What a limit can bound. Each is read per run; the worst run counts. */
export type Measure =
  /** Largest unexplained movement of the reader row in one frame, px (C1, C3, C6). */
  | 'unexplainedMaxPx'
  /** Frames in which the reader's row left the viewport without input. */
  | 'readerRowLost'
  /** Frames with rows missing between two rows on screen (POD-9198). */
  | 'holeFrames'
  /** Largest change between frames in the gap between two rows next to each
   *  other on screen: rows inserted between them (POD-9198), px. */
  | 'apartMaxPx'
  /** Controller writes in the input phase, all reasons. */
  | 'writesDuringInput'
  /** Rows in view left as unmounted shells at rest (POD-9066). */
  | 'unmountedInViewAtRest'
  /** Input frames over 50 ms (absolute, agents VM). */
  | 'over50'
  /** Most rich rows mounted at once (C4: a reveal that mounts every row). */
  | 'peakMounted'
  /** Most rows (shells and rich) in the DOM at once: a page committed whole. */
  | 'peakTotal'
  /** Rows unmounted and mounted again during the recording (outcome.remounts). */
  | 'remounts'
  /** Frames in which most mounted rows changed height at once. */
  | 'massResizes'
  /** p95 input-frame time at 5000 rows over the same at 300 rows (C5, page commits). */
  | 'p95Ratio'
  /** After a send: ms until the view reaches the tail, and frames off the tail
   *  after reaching it while the reply streams (C2). */
  | 'msToTail'
  | 'framesOffTailAfterReaching'
  /** A last turn shorter than the pane: how far the first small scroll moved it,
   *  px, once the history above it had entered (POD-9605). */
  | 'movedByOneScroll'

export interface Limit {
  /** Scenario, project and rows the limit applies to; '*' for every one. */
  scenario: string
  project: CheckProject | '*'
  rows: number | '*'
  /** The largest value that passes. */
  max: Partial<Record<Measure, number>>
  /** What was measured, and why the limit sits where it does. */
  why: string
}

/** Worst values in four checks at 6916888472 (two on a 16-CPU agents VM, two on a 4-CPU
 *  one), and the headroom over them: p95 ratios 2 (up-loaded) and 1
 *  (paging), one 16.7 ms frame step of headroom; long frames up-loaded 3,
 *  paging 2, fling 22, WebKit send 2; peak mounted rows hide-show 26, font-late
 *  34; to the tail 99 ms (desktop) and 318 ms (WebKit), frames off it after 0
 *  and 5; rows in the DOM while paging 155 (deterministic); font-swap
 *  remounts 15 and no mass resize (a remount of every row on the font load:
 *  about 880 and 1). Movement, lost rows, blank rows and writes during input are the brief's
 *  fixed limits, not fitted.
 *  Ten more checks at 5c49d0e988 on the 16-CPU VM (2026-12-18) moved two long-frame caps:
 *  paging reached 5 and WebKit send 6, so they are 8 and 9. A page committed whole
 *  (6 long frames) is still caught by the rows-in-the-DOM limit (315 > 200). */
export const LIMITS: Limit[] = [
  {
    scenario: '*',
    project: '*',
    rows: '*',
    max: {
      unexplainedMaxPx: 0.99,
      readerRowLost: 0,
      unmountedInViewAtRest: 0,
      holeFrames: 0,
      apartMaxPx: 0,
    },
    why: 'The reader row never moves 1 px in a frame without the reader, is never lost, and no blank row stays in view. No frame shows two rows next to each other with transcript rows missing between them, and no row enters between two rows on screen (POD-9198: an older message sat right above a recent one, then 148 missing ones pushed in between).',
  },
  {
    scenario: 'up-loaded',
    project: 'chromium-desktop',
    rows: 5000,
    max: { p95Ratio: 3, over50: 10 },
    why: 'C5: frame cost with thousands of loaded rows, against the same scenario at 300 rows.',
  },
  {
    scenario: 'up-paging-fast',
    project: 'chromium-desktop',
    rows: 5000,
    max: { p95Ratio: 2, over50: 8, peakTotal: 200 },
    why: 'Page commits: rows enter in prepared steps (155 rows in the DOM at most); a page committed whole puts 300 more in at once and costs long frames.',
  },
  {
    scenario: 'hide-show',
    project: '*',
    rows: 5000,
    max: { peakMounted: 45 },
    why: 'C4: showing the pane again mounted every loaded row (3 760 in the baseline).',
  },
  {
    scenario: 'font-swap',
    project: '*',
    rows: 5000,
    max: { peakMounted: 60, remounts: 60, massResizes: 0 },
    why: 'A font load remounted every row rich (3 026 in the baseline font-late). font-late itself is not in the check: with 160-item pages its setup no longer reaches the non-Latin rows, so no font loads while it records.',
  },
  {
    scenario: 'send-while-up',
    project: 'chromium-desktop',
    rows: 5000,
    max: { msToTail: 400, framesOffTailAfterReaching: 2, over50: 2 },
    why: 'C2: after a send the view reaches the tail and stays there while the reply streams.',
  },
  {
    scenario: 'send-while-up',
    project: 'webkit-iphone',
    rows: 5000,
    max: { msToTail: 800, framesOffTailAfterReaching: 8, over50: 9 },
    why: 'C2 on WebKit: the tail is reached by the fallback controller, a few frames later.',
  },
  {
    scenario: 'read-while-streaming',
    project: '*',
    rows: 5000,
    max: { over50: 1 },
    why: 'Streaming above a reader costs no long frames.',
  },
  {
    scenario: 'short-last-turn',
    project: '*',
    rows: '*',
    max: { movedByOneScroll: 1 },
    why: 'POD-9605: the feed has no scroll range then, so the history enters above a reader who has not moved. The jump was 8 652 to 8 791 px in all four projects; 0 since.',
  },
  {
    scenario: 'fling',
    project: 'chromium-pixel',
    rows: 5000,
    max: { over50: 40 },
    why: 'Fling through thousands of loaded rows.',
  },
]

/** A limit the check knows is exceeded at times, by a defect filed as its own
 *  issue. An exceeded known-open limit is printed as KNOWN OPEN and does not
 *  fail the run; within the limit nothing changes. The limit itself is never
 *  raised for it. An entry needs a filed issue, and leaves this list when that
 *  issue is fixed. */
export interface KnownOpen {
  scenario: string
  project: CheckProject
  measure: Measure
  issue: string
  why: string
}

export const KNOWN_OPEN: KnownOpen[] = [
  {
    scenario: 'return-to-tail',
    project: 'webkit-iphone',
    measure: 'unexplainedMaxPx',
    issue: 'POD-9114',
    why: 'Under the scripted fast fling a page lands at the top edge with the hold write during input and moves the reader 718-815 px in about 1 run in 3; 0 px at finger pace in the click test.',
  },
  {
    scenario: 'return-to-tail',
    project: 'webkit-iphone',
    measure: 'readerRowLost',
    issue: 'POD-9114',
    why: 'The reader row leaves the viewport in that same top-edge frame (frame 179 of the cf620187b1 check: -811 px).',
  },
  {
    scenario: 'up-paging-fast-composer',
    project: 'webkit-iphone',
    measure: 'unexplainedMaxPx',
    issue: 'POD-9114',
    why: 'The same top-edge frame as return-to-tail, under the same scripted fast fling.',
  },
  {
    scenario: 'send-while-up',
    project: 'webkit-iphone',
    measure: 'unexplainedMaxPx',
    issue: 'POD-9121',
    why: 'WebKit one-frame tail stray: after a tail append while following, one frame shows the view 23-46 px off before the touch that scrolls up; about 1 run in 20 on 52ec8a8049.',
  },
  {
    scenario: 'newest-while-up',
    project: 'webkit-iphone',
    measure: 'unexplainedMaxPx',
    issue: 'POD-9121',
    why: 'The same WebKit tail stray as send-while-up; about 1 run in 20 on 52ec8a8049.',
  },
]
