# Chat scroll recording harness (POD-9015)

Scrolls the production chat feed by script over a long, generated transcript and records what
the reader sees, frame by frame. Every change to chat scrolling (POD-9008) is accepted or
rejected by its numbers.

## What runs

- **System under test:** the real `ChatView` → `TranscriptFeed` → `useTranscriptScroll` /
  `useDomTranscriptScroll` → `useTranscriptWindow` → `ConversationPresentation` paging, built
  in production mode with the real `styles.css` and Geist fonts
  (`apps/web/vite.chat-scroll-recording.config.ts`). Only the data source is stubbed.
- **Page:** `apps/web/test/chat-scroll-recording.browser.tsx`. The transcript log is served by a
  stubbed `sessions.transcriptRead` (initial 200 items, then 400 per page, with
  `--page-delay` ms per page). The fixture replica has no transcript cache, so older history
  comes only from log paging; render-window growth (+300 rows) runs when loaded rows are
  outside the window. A live tail (`stream.start()`) grows the last item every 100 ms and
  appends one every 800 ms through the transcript subscription.
- **Transcript:** `apps/web/test/chat-scroll-transcript.ts`, generated from `--seed`. No operator
  data. `--rows` counts feed rows (prompts, narration, answers, notes, one per run of tool
  items); 5000 rows is about 18 000 items. Mix: prompts of 1–40 lines, answers with headings,
  lists, tables, highlighted code (5–60 lines), images with and without `width`/`height`
  (served late by the harness), gallery attachments, tool runs that fold into turn lines, one
  compaction note, turns spread over about 14 days (day marks). Feed rows in the oldest 40 %
  carry Cyrillic, Latin Extended and Vietnamese text, so Geist loads those subsets only when
  the reader scrolls up into them. (Box drawing is not in any Geist subset and only falls
  back to a system font, so it does not exercise the font load.) Page heads fall inside turns.
- **Recorder:** `apps/web/test/chat-scroll-recorder.ts`. One sample per rendered frame, read
  inside the frame's rendering step just before paint: each animation frame creates a fresh
  ResizeObserver on a sentinel, and observers are notified in creation order, so the sample
  comes after TranscriptWindow's frame callback and the controller's ResizeObserver writes.
  It reads what that frame paints. A sample in a task after paint is wrong: an image load or
  a React commit can run between the paint and that task, and its forced layout shows a
  state the next frame repairs before it is ever painted (the first harness version counted
  such phantom 360 px shifts). The sentinel sits 256 elements deep so it never changes which
  of the page's own resize notifications the browser re-delivers within the frame; a repair
  the page makes in such a re-delivery lands after the sample (a shift undone in the next
  frame, counted under jitter flips). Row counts run in a task after paint so they do not
  lengthen the frame. It only reads the page.
- **Controller events:** the page raises `client-core:transcript-scroll` to `trace` through the
  logger and adds a sink. Every `write` (with `reason`, `from`, `to`), follow on/off, anchor
  capture, render-window move, row-observer rebuild and ResizeObserver delivery lands in the
  timeline. `--trace 0` turns this off. Tracing reads scroll geometry inside the controller's
  callbacks, so frame times with trace on are slightly pessimistic.

## Run it

On an agents VM, never on the shared host:

```sh
remote-lane <vm> <issue> run bash -c '
  export LD_LIBRARY_PATH=$HOME/.cache/podium-chromium-deps/root/usr/lib/x86_64-linux-gnu
  export PODIUM_WEBKIT_EXECUTABLE=$HOME/.cache/podium-webkit-deps/run-webkit.sh
  bun apps/web/harness/chat-scroll-recording.ts --build \
    --scenario all --project all --rows 5000 --runs 5 \
    --out .artifacts/chat-scroll-recording/<name>'
```

Fetch the output with `ssh <vm> 'tar czf - -C ~/podium-test-<issue>/.artifacts/chat-scroll-recording <name>' > <name>.tgz`.

Options: `--scenario <name|group|all>` (comma list), `--project <chromium-desktop|chromium-pixel|webkit-iphone|all>`,
`--rows` (5000; the 300-row variant has the same mix), `--runs` (5), `--seed` (9015),
`--page-delay` ms (300), `--trace 0|1`, `--build` (rebuild; otherwise an existing build is
reused), `--build-only`, `--anchor-probe` (runs the overflow-anchor probe with a scenario
subset; `all` runs it anyway), `--out`.

`--profile` records a CPU profile of each Chromium run's recording (not its setup) from an
unminified build in `build-profile`. It writes `profiles/<project>/<scenario>-<run>.cpuprofile`,
which DevTools opens, and puts the top 40 functions by self and inclusive time in each run's
JSON under `profile`. Profiling slows the page, so leave it off for numbers that are compared.

`--from <dir>[,<dir>…] --out <dir>` starts no browser: it re-derives every run's metrics
from the saved timelines (after a metric change) and merges result folders of one row count,
say one per VM, into a single summary.

Host notes:

- Chromium needs the unpacked system libraries in `~/.cache/podium-chromium-deps` on the VMs;
  the lane toolchain's own `LD_LIBRARY_PATH` breaks it, hence the export above.
- Playwright's WebKit (WPE) needs Ubuntu packages the VMs lack and there is no sudo. They are
  unpacked with `apt-get download` + `dpkg -x` into `~/.cache/podium-webkit-deps/root`, and
  `run-webkit.sh` there launches `minibrowser-wpe/bin/MiniBrowser` with that library path (the
  bundle's own `MiniBrowser` wrapper overwrites `LD_LIBRARY_PATH`) and sets
  `__EGL_VENDOR_LIBRARY_DIRS` to the unpacked Mesa vendor file plus `LIBGL_ALWAYS_SOFTWARE=1`
  (without them WPE aborts with "Could not create WPE EGL display"). `PODIUM_WEBKIT_EXECUTABLE`
  points the harness at it. Set up once per VM.
- Headless Chromium hides scrollbars by default; the desktop project drops `--hide-scrollbars`.
- Frame times compare only between runs on the same host. WebKit on the VMs renders in
  software (WPE, `LIBGL_ALWAYS_SOFTWARE`): its frame times are far slower than an iPhone's
  and show relative cost only.

## Projects and input

| project | device | reader scroll input |
| --- | --- | --- |
| chromium-desktop | Desktop Chrome, 1280×720 | wheel: CDP `mouseWheel` in 100 px notches (Chromium's own smooth scrolling) |
| chromium-pixel | Pixel 7 | touch: CDP `Input.dispatchTouchEvent` strokes (compositor scroll; fling when released moving) |
| webkit-iphone | iPhone 13 (WebKit) | emulated touch: touch events for the controller's listeners plus `scrollBy` per frame, decaying momentum for fling (WPE has no `Touch` constructor: the events are plain `Event`s carrying a `touches` list) |

`Input.synthesizeScrollGesture` with a touch source did not move the scroller in this headless
Chromium; the self-check showed it, so touch uses raw touch events. Playwright's WebKit phone
emulation has no wheel and no compositor touch: WebKit scroll input is scripted, so WebKit
numbers show layout and controller behaviour, not WebKit's own scrolling or momentum.

## Scenarios

| name | group | what it does | not covered |
| --- | --- | --- | --- |
| self-check | — | plain scroller, no controller: scroll 500 px, then inject 37 px above the reader inside the viewport, then above the viewport top, then the same with `overflow-anchor: auto` | — |
| up-loaded | up-loaded | thousands of rows paged in first (unrecorded), reader at 70 %: 6 bursts of 600 px up, then 6 down | — |
| up-paging-normal / up-paging-fast / up-paging-fast-composer | up-paging | from the tail, continuous upward input (400 px per 200 ms / 1500 px per 100 ms) until 4 history pages loaded or 30 s; the last with the composer focused | — |
| fling | fling | 3 flings up and 3 down of 1200 px each | chromium-desktop (no touch) |
| keys | keys | composer blurred, click in the feed's left padding, PageUp ×4, PageDown ×4 (reading), then Home and End (jumps) | — |
| read-while-streaming(-composer) | read-while-streaming | tail streaming, scroll up 900 px, read for 6 s; composer blurred / focused | — |
| send-while-up / newest-while-up | send-while-up | composer focused with text, tail streaming, 1200 px up, then Enter / click "Jump to bottom"; reports time to tail and whether it held | — |
| up-paging-log150 | up-paging | up-paging-normal against a log that answers in 150 ms (POD-9018 acceptance) | — |
| return-to-tail | return-to-tail | up-paging-fast for 4 pages, then "Jump to bottom": time to the tail, frames over 50 ms on the way (POD-9018) | — |
| turn-finish | turn-finish | at the tail, follow on, no reader input: two live turns stream through turn-preview frames (prompt, narration, 6 tool calls that fold, the answer, the duration note). Each item lands on the transcript under its preview identity, and the preview retires it 150 ms later, as the server's retirement follows the item | — |
| hide-show | hide-show | reader mid-history; pane `display:none` + `active=false` for 700 ms, then shown | — |
| width-change | width-change | pane narrowed by 120 px for 1.5 s, then restored | — |
| font-late | font-late | history loaded down to 50–450 items short of the first non-Latin row, reader near its top; bursts of 300 px up until the next page brings non-Latin rows and their font subsets load (≤ 30 s), then 4 more bursts. Shell text stays in the DOM for Find, so preloading those rows would load the fonts before the recording | — |
| font-swap | font-swap | history preloaded, reader at 60 %; two bursts of 300 px up, then during a third a FontFace with Geist Mono's Latin file under the sans family name is added and loaded, so every mounted row rewraps wider while the reader scrolls; 3 more bursts. A real late font in every run, which font-late no longer guarantees (with 160-item pages its setup stops short of the non-Latin rows and the subsets are already loaded) | — |
| scrollbar-drag | scrollbar-minimap | drag the scrollbar thumb 120 px up, then down | phone projects (overlay scrollbars) |
| short-last-turn / short-last-turn-streaming | short-tail | its own transcript (three turns of 110 one-line steps, then a question and a two-line answer; `--rows` does not apply): the open draws the last turn alone, so the feed has no scroll range. One small scroll up, wait until the prepared history has entered, a second small scroll, on to the first message, "Jump to bottom" (POD-9605). `-streaming`: the first small scroll while the last turn is being written | — |
| minimap-click | scrollbar-minimap | click the minimap at 20 %, 50 %, 80 % | where the reading rail is not shown |

The composer takes focus when a chat opens, and a focused composer defers the controller's
reconciles. Every scenario records with the composer blurred, except those that name it
(`*-composer`, `send-while-up`, `newest-while-up`). Each scenario's setup (paging history in,
placing the reader) is not recorded. Each run is a
fresh browser context (no font or image cache).

## Definitions

Per frame *i*, against frame *i−1*:

- **reader row**: the `[data-transcript-row]` under the probe line at 40 % of the feed's
  height (by its stable key), and its offset from the feed's top edge. The sampler finds it by
  binary search over the row column's rects (about a dozen rect reads, all from clean layout),
  not with `elementFromPoint`: hit testing cost 40–60 ms per frame with ~3 700 loaded rows and
  inflated the frame times it was measuring. Each frame's `cost` field records what the
  sampler itself took.
- `dy`: how far the previous frame's reader row moved on screen (found again by key).
- `ds`: change of `scrollTop`. `W`: sum of the controller's traced writes (`to − from`) between
  the two samples. `B = ds − W`: scroll the browser applied (wheel, touch, keys, fling).
- **input frame**: phase `input`, or an input event (wheel, key, touch, pointer) within the last
  500 ms, or browser scroll (`|B| ≥ 0.5`) right after an input frame: smooth scrolling of a
  key or notch and fling momentum continue the input however slow the frames are. The runner
  keeps phase `input` for 250 ms after the last input of a burst and for the whole fling.
- **unexplained movement** `u`: in an input frame `u = dy + B` (a row moved only by the
  browser's scroll has `dy = −B`); in any other frame `u = dy` (nothing should move what the
  reader reads). |u| < 0.5 px is rounding and counts as 0. Reported as the sum and the
  maximum of |u| over frames, excluding phases `jump`, `follow`, `hidden` (intended movement;
  frames after a Home or End key press count as `jump` until the next input).
  A layout shift above the reader that no write repairs gives `u` = the shift; a repair one
  frame late gives the shift and its undo, so the sum is twice the shift.
  Limit: in input frames `B` also contains any browser scroll-anchoring adjustment, which these
  observables cannot separate from input. Today's feed sets `overflow-anchor: none`, so that
  part is 0. A timeline records `anchoring: true` when the feed's computed `overflow-anchor`
  is not `none`; its input-frame numbers are then an upper bound.
- **browser holds** (POD-9023, POD-9025): with `overflow-anchor` not `none` (sampled per frame from
  the scroller's inline style, which the controller switches with follow), `B` can contain the
  browser's anchoring adjustment. Only the browser's anchor row can be held: the controller's
  `[data-reading-anchor]` row, else the row across the viewport's top edge (as an engine picks
  in a plain scroller). In an input frame where that row moved in the document by `s`, the
  frame counts as held (`u = dy + B − s`) only if `B − s` fits the reader's input budget
  (wheel deltas, finger travel; any distance in a page key's direction). A shift between the
  anchor row and the reader row, or any shift with anchoring off, is never taken as held.
  Remaining limit: with anchoring on, a key scroll and a shift above the anchor row that the
  browser did not hold (a suppressed adjustment) would read as held.
- **plain measure** (POD-9025), reported next to the metric: per gesture (a run of input
  frames), the reader row's movement on screen plus the reader's own input (wheel `deltaY`,
  finger travel, scripted scroll), with no anchoring model; frames without input count `dy`.
  It is exact where the input's distance is known and fully applied, so gestures with page
  keys, pointer drags, a fling after a lifted finger, an edge clamp (`scrollTop` 0 or the
  end) or a lost reader row are not measurable and are counted apart. The summary lists, per
  scenario, the largest gap between a gesture's plain value and the metric's signed sum.
- **self-check** (acceptance): plain scroll must read 0 px, each 37 px injection 37 px. Since
  POD-9025 also during input: 37 px is injected 250 ms into a 400 px scroll (wheel, touch or
  scripted touch) and 60 ms after a PageUp, with anchoring off and on, right above the reader
  row (37 on either setting) and above the viewport (37 off, 0 on: the browser holds it). Each
  case also reports whether the injection landed in an input frame and the plain value.
- **reader row lost**: frames where the probe row's key changed with no reader input (or with
  input but no browser scroll). **reader row vanished**: the previous reader row's key is no
  longer in the DOM (re-keyed or removed).
- **scroll without input**: frames with browser-applied scroll (`|B| ≥ 0.5`) and no input:
  clamps, restores, anchoring.
- **frame time** (frames in phase `input` only): duration between successive animation-frame
  timestamps. Counted over 16.7 ms when above 17.7 ms (1 ms tolerance for timer jitter), over
  50 ms, p95 and max.
- **writes during input**: controller writes in phase `input`, by `reason`.
- **peak mounted / total**: rich rows (`[data-transcript-row]` without
  `data-transcript-placeholder`) and all rows. They are counted in a task after each sample,
  so they can catch a state that is never painted: a font-load remount makes every row rich
  for one long task, then hides them again. Read them as DOM work. The count reruns only when
  a MutationObserver saw rows added, removed or (un)mounted.
- **cause evidence**: largest one-frame rise in mounted rich rows; longest frame in any phase
  but `hidden`; frames where any of five probe lines (10–90 % of the height) hit an unmounted
  placeholder (blank space shown), overall and during input; controller row-observer
  rebuilds, ResizeObserver deliveries that resized ≥ 50 rows, reconciles deferred while the
  composer had focus; jitter flips (unexplained movement reversed within 3 frames).
- **unmounted in view at rest** (POD-9066): 500 ms after a scenario's last step, the rows
  intersecting the feed's viewport that are unmounted shells. Anything above 0 is blank space
  the reader sees with nothing moving. Each run's `outcome.atRest` also lists their keys and
  `strandedRich`: rich rows more than four viewports outside the window, which the window
  never released (a row the window lost track of, or one retained on purpose).
- **long tasks** (Chromium only; WebKit has no `longtask` entries) and CDP `Performance`
  counters (`LayoutCount`, `RecalcStyleCount`, `LayoutDuration`, …) over the recorded part.
- **repeatability**: each number is the median over `--runs` runs with [min–max]. A number is
  marked ⚠ when its spread exceeds half its median (and 1): read it as not usable alone.

Up-paging scenarios and return-to-tail also report time at the top wall: input frames at
`scrollTop` 0 while history is still loading (`wallEpisodes`, `wallMs`, `wallLongestMs`).
The turn-finish preview streams real markdown (paragraphs, a list, inline code), so the preview
row has an answer's height when the finished row replaces it.

## The required check

`bun run test:chat-scroll` (`scripts/chat-scroll-check.ts`) records a fixed subset, one run
each, and fails on the limits in `chat-scroll-thresholds.ts`; docs/agents/testing.md says when
it is required. It finds the VM's Chromium and WebKit library caches by itself. Its output
folder holds `check.md` (every limit, value and verdict) and the recordings. It exits 0 when
every limit holds or only known-open limits are exceeded, 1 when another one is exceeded, 2
when a recording failed. A scenario name selects
its group, so `send-while-up` also records `newest-while-up`, and `read-while-streaming` its
composer variant.

**Known open.** `KNOWN_OPEN` in `chat-scroll-thresholds.ts` lists limits that a filed defect
exceeds at times, one entry per scenario, engine and measure, with the issue. When such a limit
is exceeded, `check.md` marks it `KNOWN OPEN (<issue>)` and lists it under its own heading,
the summary line counts it (`96 limits, 0 exceeded, 1 known open, ...`), and the run does not
fail. Within the limit nothing changes. The limit itself is not raised. Only an entry with a
filed issue goes in, and it leaves the list when that issue is fixed. Today the list holds the
WebKit top-edge frame under the scripted fast fling (return-to-tail and up-paging-fast-composer,
reader movement, and the reader row it loses in return-to-tail: POD-9114) and the WebKit
one-frame tail stray after a tail append (send-while-up and newest-while-up, reader movement:
POD-9121).

Its 5000-row setups page history in for 20 s (`--preload-ms 20000`), not the 60 s the
recorded series use: the app reveals about one 160-item page per 1.7 s, so even 60 s loads
some 5700 of the 9000 items the setup asks for.

To prove a change to the check still catches regressions, apply the regression on the VM
inside the same command and revert it there, so the VM checkout stays clean:
`remote-lane <vm> <issue> run bash -c "trap 'git checkout -- apps/web/src' EXIT; git apply <patch> && bun scripts/chat-scroll-check.ts"`.

## Reading a timeline

`timelines/<project>/<scenario>-<run>.json` holds one run:

- `metrics`: the numbers above, with `worst`: the largest unexplained frames and the controller
  events around each (write reasons).
- `outcome`, `setup`, `cdp`, `errors`, `generated` (fixture facts).
- `timeline.frames[]`: `i, t, raf, scrollTop, scrollHeight, clientHeight, key, top, height,
  prevTop, mounted, total, blank, phase, cost` (`cost` = the sample's own milliseconds). The
  last frame has `final: true`: `stop()` waits up to 3 s for two frames, then samples once
  more, so movement in the closing moments counts even when no frame was painted.
- `timeline.events[]`: controller trace records (`event`, `fields` incl. `reason`, `from`,
  `to`, `anchorKey`, `delta`, `moved`), time `t` on the same clock as frames.
- `timeline.inputs[]`, `timeline.marks[]` (phases, history reads, scenario marks),
  `timeline.fontLoads[]`, `timeline.longTasks[]`.

To find a jump: take `metrics.worst[0].i`, look at `frames[i-1..i]` (`top` vs `prevTop`,
`scrollTop`), and the events with `t` between those two frames' `t`.
`summary.md` / `summary.json` aggregate all runs.
