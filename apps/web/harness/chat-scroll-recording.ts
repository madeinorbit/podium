/**
 * Chat scroll recording harness (POD-9015). Builds the recording page in production
 * mode, serves it, and drives scripted scroll scenarios over a generated transcript
 * in Chromium and WebKit, recording what the reader sees per frame.
 *
 *   bun apps/web/harness/chat-scroll-recording.ts --scenario all --project all \
 *     --rows 5000 --runs 5 --out .artifacts/chat-scroll-recording/baseline
 *
 * See chat-scroll-recording.md for the definitions and how to run it on a VM.
 */

import { execFileSync } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, resolve } from 'node:path'
import {
  type Browser,
  type BrowserContext,
  type CDPSession,
  chromium,
  devices,
  type Page,
  webkit,
} from '@playwright/test'
import type { AtRest, Timeline } from '../test/chat-scroll-recorder'
import {
  deriveFrames,
  INTENDED_PHASES,
  plainGestures,
  type RunMetrics,
  round,
  runMetrics,
  summarize,
} from './chat-scroll-metrics'

const webRoot = resolve(import.meta.dirname, '..')
const repoRoot = resolve(webRoot, '../..')

// ---------------------------------------------------------------- arguments
const argv = process.argv.slice(2)
const flag = (name: string) => argv.includes(`--${name}`)
const option = (name: string, fallback: string) => {
  const at = argv.findIndex((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`))
  if (at < 0) return fallback
  const arg = argv[at]!
  return arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (argv[at + 1] ?? fallback)
}
const rows = Number(option('rows', '5000'))
const runs = Number(option('runs', '5'))
const seed = Number(option('seed', '9015'))
const pageDelay = Number(option('page-delay', '300'))
const trace = option('trace', '1') !== '0'
// POD-9023: on | off | detect (default). Off runs the controller's no-anchoring
// fallback on an engine that anchors (Safari before 27 has none).
const anchoring = option('anchoring', 'detect')
/** How long a setup may page history in before the reader is placed (the
 *  required check shortens it; the recorded series keep the default). */
const preloadMs = Number(option('preload-ms', '60000'))
const out = resolve(repoRoot, option('out', '.artifacts/chat-scroll-recording/run'))
// --profile records a CPU profile per Chromium run, from an unminified build of its own.
const profile = flag('profile')
const buildDir = resolve(
  repoRoot,
  option(
    'build-dir',
    profile
      ? '.artifacts/chat-scroll-recording/build-profile'
      : '.artifacts/chat-scroll-recording/build',
  ),
)

// ---------------------------------------------------------------- projects
type ProjectName = 'chromium-desktop' | 'chromium-pixel' | 'webkit-iphone' | 'webkit-desktop'
/** How each project moves the feed for "reader scroll" input. */
type InputKind = 'wheel' | 'touch' | 'emulated-touch'
const PROJECTS: Record<
  ProjectName,
  { device: (typeof devices)[string]; engine: 'chromium' | 'webkit'; input: InputKind }
> = {
  'chromium-desktop': { device: devices['Desktop Chrome']!, engine: 'chromium', input: 'wheel' },
  'chromium-pixel': { device: devices['Pixel 7']!, engine: 'chromium', input: 'touch' },
  'webkit-iphone': { device: devices['iPhone 13']!, engine: 'webkit', input: 'emulated-touch' },
  // The Mac app and Safari: WebKit at desktop size, scrolled by wheel events.
  'webkit-desktop': { device: devices['Desktop Safari']!, engine: 'webkit', input: 'wheel' },
}

// ---------------------------------------------------------------- scenarios
interface Ctx {
  page: Page
  project: ProjectName
  input: InputKind
  cdp: CDPSession | null
  phase: (name: string) => Promise<void>
  mark: (name: string, data?: unknown) => Promise<void>
  call: <T>(script: string, arg?: unknown) => Promise<T>
  feedBox: () => Promise<{ x: number; y: number; width: number; height: number }>
  /** Reader scroll by the project's input kind; negative is up. */
  scroll: (dy: number, durationMs: number) => Promise<void>
}
type Outcome = Record<string, unknown>
interface Scenario {
  group: string
  /** Per project: undefined = runs as is; a string = not covered, and why. */
  unsupported?: Partial<Record<ProjectName, string>>
  /** Input substitutions worth stating in the report. */
  notes?: Partial<Record<ProjectName, string>>
  selfCheck?: boolean
  /** The chat pane's width at open, px (POD-9198: the live app's split pane). */
  paneWidth?: number
  /** Rows of the transcript's last turn, prompt to tail (see generateTranscript). */
  lastTurnRows?: number
  /** Long turns above a last turn shorter than the pane (POD-9605). */
  shortLastTurn?: number
  /** Records with the composer focused (otherwise it is blurred after setup). */
  composer?: boolean
  setup?: (ctx: Ctx) => Promise<Outcome | void>
  record: (ctx: Ctx) => Promise<Outcome | void>
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/**
 * Real touch input through CDP (Input.dispatchTouchEvent): the compositor scrolls
 * and, with `fling`, flings, as on a phone. (Input.synthesizeScrollGesture with a
 * touch source did not move the scroller in this headless build; the self-check
 * caught it.) A stroke covers at most 60 % of the feed height; longer distances
 * take several strokes. Without fling the finger rests before lifting, so no
 * momentum follows. Negative dy scrolls up: the finger moves down.
 */
async function touchStrokes(
  cdp: CDPSession,
  box: { x: number; y: number; width: number; height: number },
  dy: number,
  durationMs: number,
  fling: boolean,
) {
  const reach = box.height * 0.6
  const strokes = Math.max(1, Math.ceil(Math.abs(dy) / reach))
  const x = Math.round(box.x + box.width / 2)
  for (let stroke = 0; stroke < strokes; stroke += 1) {
    const distance = dy / strokes
    // Start where the finger has room to travel: near the top for an upward scroll.
    const from = distance < 0 ? box.y + box.height * 0.2 : box.y + box.height * 0.8
    const steps = Math.max(4, Math.round(durationMs / strokes / 16))
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y: from }],
    })
    const started = Date.now()
    for (let step = 1; step <= steps; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y: Math.round(from - (distance * step) / steps) }],
      })
      await sleep(Math.max(0, started + (step * durationMs) / strokes / steps - Date.now()))
    }
    if (!fling) {
      // Hold still so the release carries no velocity.
      for (let n = 0; n < 6; n += 1) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y: Math.round(from - distance) }],
        })
        await sleep(16)
      }
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
}

async function preloadAndPlace(ctx: Ctx, fraction = 0.6) {
  const generated = await ctx.call<{ items: number }>('__chatScroll.generated')
  await ctx.call('__chatScroll.setPageDelay(arg)', 0)
  // Thousands of loaded rows above the reader, as a long session has after paging.
  const target = Math.max(0, generated.items - Math.min(9000, Math.floor(generated.items * 0.55)))
  const preload = await ctx.call<Outcome>(`__chatScroll.preloadOlder(arg, ${preloadMs})`, target)
  await ctx.call('__chatScroll.setPageDelay(arg)', pageDelay)
  const top = await ctx.call<number>('__chatScroll.placeReader(arg)', fraction)
  return { preload, placedAt: top }
}

/** Bursts of reader input, with the smooth-scroll tail kept in the input phase. */
async function bursts(ctx: Ctx, count: number, dy: number, durationMs: number, restMs: number) {
  for (let n = 0; n < count; n += 1) {
    await ctx.phase('input')
    await ctx.scroll(dy, durationMs)
    await sleep(250)
    await ctx.phase('rest')
    await sleep(restMs)
  }
}

const WHEEL_ONLY = 'wheel input only'
async function handFlicks(ctx: Ctx, slowdown: number): Promise<Outcome> {
  const box = await ctx.feedBox()
  const x = Math.round(box.x + box.width / 2)
  const y = Math.round(box.y + box.height / 2)
  await ctx.page.mouse.move(x, y)
  if (slowdown > 1) await ctx.cdp!.send('Emulation.setCPUThrottlingRate', { rate: slowdown })
  await ctx.phase('input')
  const sent: Promise<unknown>[] = []
  for (let flick = 0; flick < 12; flick += 1) {
    let due = Date.now()
    for (let step = 110; step > 2; step *= 0.95) {
      sent.push(ctx.page.mouse.wheel(0, -step).catch(() => {}))
      due += 16
      await sleep(Math.max(0, due - Date.now()))
    }
    await sleep(350)
  }
  await Promise.all(sent)
  await ctx.phase('rest')
  if (slowdown > 1) await ctx.cdp!.send('Emulation.setCPUThrottlingRate', { rate: 1 })
  await sleep(1500)
  return { slowdown }
}
const NO_FLING = 'no touch input on a desktop pointer device'
const MOBILE_SCROLLBAR = 'overlay scrollbars on a phone: nothing to drag'

/** POD-9198: back to the tail from a deep window, by End or the button. */
function endFar(by: 'End' | 'button'): Scenario {
  return {
    group: 'jumps',
    lastTurnRows: 1250,
    unsupported: { 'chromium-pixel': WHEEL_ONLY, 'webkit-iphone': WHEEL_ONLY },
    record: async (ctx) => {
      await ctx.phase('rest')
      await sleep(400)
      const target = (await ctx.call<{ expectedKey: string | null } | null>('__chatScroll.shelf()'))
        ?.expectedKey
      const present = () =>
        ctx.call<boolean>(
          `Boolean(__chatScroll.scroller().querySelector('[data-transcript-row="' + arg + '"]'))`,
          target,
        )
      const count = () =>
        ctx.call<number>(`__chatScroll.scroller().querySelectorAll('[data-transcript-row]').length`)
      await ctx.phase('setup')
      for (let climb = 0; climb < 80 && target && !(await present()); climb += 1) {
        await ctx.scroll(-4000, 120)
        await sleep(400)
      }
      await sleep(1500)
      const deep = await count()
      await ctx.call('(document.activeElement)?.blur?.()')
      const box = await ctx.feedBox()
      await ctx.page.mouse.click(box.x + 24, box.y + box.height * 0.4)
      await ctx.phase('rest')
      await sleep(600)
      await ctx.phase('jump')
      await ctx.mark(by)
      const started = Date.now()
      if (by === 'End') await ctx.page.keyboard.press('End')
      else await ctx.page.getByRole('button', { name: 'Jump to bottom' }).click()
      let collapseMs: number | null = null
      while (Date.now() - started < 300_000) {
        if ((await count()) < deep / 2) {
          collapseMs = Date.now() - started
          break
        }
        await sleep(50)
      }
      await sleep(1500)
      await ctx.phase('rest')
      await sleep(600)
      return { deepRows: deep, tailRows: await count(), collapseMs }
    },
  }
}

/** POD-9605: a last turn shorter than the pane, so the feed has no scroll range
 *  when the reader first scrolls up. One small scroll must leave the last turn
 *  where it is, with the history just above it and not the whole chat loaded;
 *  the next one moves by its own distance; scrolling on reaches the first
 *  message; Jump to bottom comes back. `streaming`: the same first scroll while
 *  the last turn is still being written. */
function shortLastTurnUp(streaming: boolean): Scenario {
  return {
    group: 'short-tail',
    shortLastTurn: 3,
    record: async (ctx) => {
      const { items, lastTurnStart } = await ctx.call<{ items: number; lastTurnStart: number }>(
        '__chatScroll.generated',
      )
      interface Place {
        scrollTop: number
        gapToTail: number
        rows: number
        minServed: number
        promptTop: number | null
        firstShown: boolean
      }
      const place = () =>
        ctx.call<Place>(
          `(() => {
          const s = __chatScroll.scroller()
          const box = s.getBoundingClientRect()
          const flow = [...s.querySelectorAll('[data-transcript-row]:not([data-transcript-detached])')]
          const first = flow.find((row) => row.dataset.transcriptRow === 'r-0')?.getBoundingClientRect()
          return {
            scrollTop: Math.round(s.scrollTop),
            gapToTail: Math.round(s.scrollHeight - s.clientHeight - s.scrollTop),
            rows: flow.length,
            minServed: __chatScroll.stats().minServed,
            promptTop: __chatScroll.rowOffset('r-' + arg),
            firstShown: Boolean(first) && first.height > 0 && first.bottom > box.top && first.top < box.bottom,
          }
        })()`,
          lastTurnStart,
        )
      const moved = (from: Place, to: Place) =>
        from.promptTop === null || to.promptTop === null
          ? null
          : Math.round(to.promptTop - from.promptTop)
      /** Until the prepared history has entered and the feed is still again. The
       *  shift is the last turn's move over the entry, within about 50 ms. */
      const historyEntered = async (before: Place) => {
        const started = Date.now()
        let last = before
        let now = before
        while (Date.now() - started < 30_000 && now.rows < before.rows + 100) {
          await sleep(50)
          last = now
          now = await place()
        }
        const enteredMs = Date.now() - started
        await sleep(3000)
        return {
          enteredMs,
          entryShift: moved(last, now),
          movedAfterEntry: moved(now, await place()),
        }
      }
      if (streaming) {
        await ctx.phase('follow')
        await ctx.call('__chatScroll.stream.start()')
        await sleep(1000)
      } else {
        await ctx.phase('rest')
        await sleep(400)
      }
      const opened = await place()
      await ctx.phase('input')
      await ctx.scroll(-100, 50)
      await sleep(250)
      await ctx.phase('rest')
      const entry = await historyEntered(opened)
      const one = await place()
      const oneScroll = {
        items,
        ...entry,
        // While the turn is written, a feed without scroll range grows upward
        // from its end: the two shifts above say whether the reader is held.
        ...(streaming ? {} : { movedByOneScroll: moved(opened, one) }),
        gapAfterOneScroll: one.gapToTail,
        servedAfterOneScroll: items - one.minServed,
        rowsAfterOneScroll: one.rows,
      }
      if (streaming) {
        await ctx.call('__chatScroll.stream.stop()')
        return oneScroll
      }
      await ctx.phase('input')
      await ctx.scroll(-100, 50)
      await sleep(400)
      await ctx.phase('rest')
      await sleep(400)
      const two = await place()
      await ctx.phase('input')
      let bursts = 0
      while (bursts < 200 && !(await place()).firstShown) {
        await ctx.scroll(-900, 150)
        await sleep(50)
        bursts += 1
      }
      await sleep(300)
      await ctx.phase('rest')
      await sleep(600)
      const top = await place()
      await ctx.phase('jump')
      await ctx.page.getByRole('button', { name: 'Jump to bottom' }).click()
      await sleep(1500)
      return {
        ...oneScroll,
        movedByNextScroll: moved(one, two),
        firstReached: top.firstShown ? 1 : 0,
        burstsToFirst: bursts,
        gapAfterJump: (await place()).gapToTail,
      }
    },
  }
}

/** `cancelAfterMs`: the reader wheels up that long after the click, while the
 *  far jump is still on its way, and flicks on at once (POD-9198). */
/** POD-9198: the pinned shelf right after opening, while the prompt of the turn
 *  the window starts in is kept out of flow: the shelf must name the prompt of
 *  the row being read, and a click must land on that prompt in flow, at the
 *  shelf's usual place, and stay there while the rows above it fill in. */
/** How long a shelf click may take to land a far jump. */
const LAND_WAIT_MS = 60_000

function shelfAfterOpen(lastTurnRows?: number, cancelAfterMs?: number): Scenario {
  return {
    group: 'jumps',
    ...(lastTurnRows ? { lastTurnRows } : {}),
    record: async (ctx) => {
      type Shelf = {
        reader: string | null
        detachedRow?: unknown
        firstRow?: string | null
        ambiguous?: boolean
        shelfText?: string
        expectedText?: string
        expectedKey: string | null
        shelfShown: boolean
        shelfRight: boolean
        rendered: boolean
        detached: boolean
        placeholder: boolean
        inView: boolean
      }
      const shelf = () => ctx.call<Shelf | null>('__chatScroll.shelf()')
      let shown = 0
      let wrong = 0
      let detachedShown = 0
      let firstStep: Shelf | null = null
      let clickFailed: string | null = null
      const wrongSamples: Array<
        Pick<Shelf, 'reader' | 'expectedKey' | 'shelfText' | 'expectedText'>
      > = []
      let clicked: Shelf | null = null
      type Landing = Shelf & { topPx: number | null }
      let landed: Landing | null = null
      let later: number | null = null
      let landMs: number | null = null
      let gapLeft: number | null = null
      await ctx.phase('rest')
      await sleep(400)
      if (lastTurnRows) {
        // The last turn's prompt is far above the loaded tail: climb until it
        // is loaded and drawn, then go back to the tail. The window keeps the
        // tail's rows; the prompt is above them, out of flow.
        const target = (await shelf())?.expectedKey
        const present = () =>
          ctx.call<boolean>(
            `Boolean(__chatScroll.scroller().querySelector('[data-transcript-row="' + arg + '"]'))`,
            target,
          )
        // Preparation, not measured: the check reads the shelf part below.
        await ctx.phase('setup')
        for (let climb = 0; climb < 80 && target && !(await present()); climb += 1) {
          await ctx.scroll(-4000, 120)
          await sleep(400)
        }
        await ctx.call('(document.activeElement)?.blur?.()')
        const box = await ctx.feedBox()
        await ctx.page.mouse.click(box.x + 24, box.y + box.height * 0.4)
        await ctx.phase('jump')
        await ctx.mark('End')
        await ctx.page.keyboard.press('End')
        await sleep(2500)
        await ctx.phase('rest')
        await sleep(600)
      }
      for (let step = 0; step < 30 && !clicked; step += 1) {
        await bursts(ctx, 1, -700, 120, 500)
        const now = await shelf()
        firstStep ??= now
        if (!now?.shelfShown || now.ambiguous) continue
        shown += 1
        if (!now.shelfRight) {
          wrong += 1
          if (wrongSamples.length < 3)
            wrongSamples.push({
              reader: now.reader,
              expectedKey: now.expectedKey,
              shelfText: now.shelfText,
              expectedText: now.expectedText,
            })
        }
        if (now.detached) {
          detachedShown += 1
          clicked = now
          await ctx.phase('jump')
          await ctx.mark('shelf click')
          const failed = await ctx.page
            .locator('.brief-shelf:visible')
            .first()
            .click({ position: { x: 40, y: 10 }, timeout: 5000 })
            .then(
              () => null,
              (error: Error) => error.message.split('\n')[0]!,
            )
          if (failed) clickFailed = failed
          if (cancelAfterMs !== undefined) {
            // The wheel cancels the jump: the window goes back to where it
            // was, and no unmeasured row stays for the flick to run into.
            await sleep(cancelAfterMs)
            await bursts(ctx, 4, -1500, 120, 150)
            await ctx.phase('rest')
            await sleep(1500)
            gapLeft = await ctx.call<number>(
              `[...__chatScroll.scroller().querySelectorAll('[data-transcript-placeholder]')].filter((row) => row.style.height === '0px').length`,
            )
            break
          }
          // A far jump loads the rows above a batch per frame before it
          // lands: wait for the prompt in flow and in view, then rest.
          const clickedAt = Date.now()
          const inPlace = () =>
            ctx.call<boolean>(
              `(() => { const s = __chatScroll.scroller(); const box = s.getBoundingClientRect();
                const row = s.querySelector('[data-transcript-row="' + arg + '"]');
                const r = row?.getBoundingClientRect();
                return Boolean(r) && !row.hasAttribute('data-transcript-detached') && r.height > 0 &&
                  r.bottom > box.top && r.top < box.bottom })()`,
              now.expectedKey,
            )
          while (Date.now() - clickedAt < LAND_WAIT_MS && !(await inPlace())) await sleep(200)
          landMs = Date.now() - clickedAt
          await sleep(1200)
          await ctx.phase('rest')
          await sleep(300)
          landed = await ctx.call<Landing | null>(
            `(() => { const s = __chatScroll.scroller(); const box = s.getBoundingClientRect();
              const row = s.querySelector('[data-transcript-row="' + arg + '"]');
              const r = row?.getBoundingClientRect();
              return { reader: null, expectedKey: arg, shelfShown: false, shelfRight: false,
                rendered: Boolean(row), detached: row?.hasAttribute('data-transcript-detached') ?? false,
                placeholder: row?.hasAttribute('data-transcript-placeholder') ?? false,
                inView: Boolean(r) && r.height > 0 && r.bottom > box.top && r.top < box.bottom,
                topPx: r ? Math.round((r.top - box.top) * 10) / 10 : null } })()`,
            now.expectedKey,
          )
          // While the rows above it fill in, the prompt must stay where it landed.
          await sleep(3000)
          later = await ctx.call<number | null>(
            `(() => { const s = __chatScroll.scroller(); const r = s.querySelector('[data-transcript-row="' + arg + '"]')?.getBoundingClientRect();
              return r ? Math.round((r.top - s.getBoundingClientRect().top) * 10) / 10 : null })()`,
            now.expectedKey,
          )
        }
      }
      return {
        shelfShownSteps: shown,
        shelfWrongSteps: wrong,
        wrongSamples,
        firstStep,
        clickFailed,
        detachedShown,
        clickedKey: clicked?.expectedKey ?? 'no detached prompt on the shelf',
        landedInFlowInView: landed ? landed.inView && !landed.detached : null,
        landedTopPx: landed?.topPx ?? null,
        landMs,
        gapLeft,
        laterShiftPx:
          landed?.topPx !== null && landed?.topPx !== undefined && later !== null
            ? Math.round((later - landed.topPx) * 10) / 10
            : null,
      }
    },
  }
}

const SCENARIOS: Record<string, Scenario> = {
  'self-check': {
    group: 'self-check',
    selfCheck: true,
    record: async (ctx) => {
      await ctx.phase('rest')
      await sleep(300)
      await ctx.phase('input')
      await ctx.scroll(500, 400)
      await sleep(300)
      await ctx.phase('rest')
      await sleep(400)
      const top = await ctx.call<number>('__chatScroll.scroller().scrollTop')
      if (top < 100)
        throw new Error(
          `self-check: the ${ctx.input} scroll did not move the plain scroller (scrollTop ${top})`,
        )
      await ctx.mark('inject')
      await ctx.call('__chatScroll.inject(arg)', 37)
      await sleep(500)
      // Control and engine check: the same shift above the viewport top, first
      // without and then with the browser's own scroll anchoring.
      await ctx.mark('inject-above')
      await ctx.call('__chatScroll.inject(arg, true)', 37)
      await sleep(500)
      await ctx.call('__chatScroll.setAnchoring(true)')
      await ctx.call('__chatScroll.frames(2)')
      await ctx.mark('inject-anchored')
      await ctx.call('__chatScroll.inject(arg, true)', 37)
      await sleep(500)
      // POD-9025: the same 37 px DURING reader input, with browser anchoring off
      // and on, for the project's scroll input and for a page key. Right before
      // the reader row it is a jump on either setting (no engine anchors below
      // its anchor row). Above the viewport it is a jump with anchoring off and
      // held (0) with it on.
      for (const anchored of [false, true]) {
        await ctx.call('__chatScroll.setAnchoring(arg)', anchored)
        for (const kind of ['scroll', 'key'] as const)
          for (const where of ['reader', 'above'] as const) {
            await ctx.phase('jump')
            await ctx.call('__chatScroll.place(arg)', 3000)
            await ctx.phase('rest')
            await sleep(300)
            await ctx.mark(`during:${anchored ? 'on' : 'off'}:${kind}:${where}`)
            await ctx.call('__chatScroll.injectLater(arg)', {
              px: 37,
              delayMs: kind === 'key' ? 60 : 250,
              where: where === 'reader' ? 'reader' : true,
            })
            await ctx.phase('input')
            if (kind === 'key') await ctx.page.keyboard.press('PageUp')
            else await ctx.scroll(-400, 500)
            await sleep(300)
            await ctx.phase('rest')
            await sleep(500)
          }
      }
      await ctx.mark('during-end')
    },
  },
  'up-loaded': {
    group: 'up-loaded',
    setup: (ctx) => preloadAndPlace(ctx, 0.7),
    record: async (ctx) => {
      await ctx.phase('rest')
      await sleep(400)
      await bursts(ctx, 6, -600, 120, 300)
      await bursts(ctx, 6, 600, 120, 300)
    },
  },
  // Reader travel (POD-9025): continuous fast paging up from the tail. Records
  // when 1000, 2000 and 5000 history items are loaded above the start, and the
  // time the reader spends at scrollTop 0 waiting for the next page.
  travel: {
    group: 'travel',
    record: async (ctx) => {
      const generated = await ctx.call<{ items: number }>('__chatScroll.generated')
      const served = async () =>
        (await ctx.call<{ minServed: number }>('__chatScroll.stats()')).minServed
      await ctx.call(`(() => {
        const state = { wall: 0, wallEpisodes: 0, last: performance.now(), atTop: false }
        window.__travel = state
        const tick = (now) => {
          const s = __chatScroll.scroller()
          const top = Boolean(s) && s.scrollTop <= 1
          if (top && state.atTop) state.wall += now - state.last
          if (top && !state.atTop) state.wallEpisodes += 1
          state.atTop = top
          state.last = now
          if (!state.done) requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })()`)
      await ctx.phase('rest')
      await sleep(400)
      const start = await served()
      await ctx.phase('input')
      const started = Date.now()
      const reached: Record<string, number | null> = { 1000: null, 2000: null, 5000: null }
      let loaded = 0
      while (Date.now() - started < 150_000) {
        await ctx.scroll(-1500, 100)
        loaded = start - (await served())
        for (const mark of [1000, 2000, 5000])
          if (reached[mark] === null && loaded >= mark) reached[mark] = Date.now() - started
        if (loaded >= 5000 || (await served()) === 0) break
      }
      const wall = await ctx.call<{ wall: number; wallEpisodes: number }>(
        '(() => { window.__travel.done = true; return window.__travel })()',
      )
      await ctx.phase('rest')
      await sleep(500)
      return {
        generatedItems: generated.items,
        startServed: start,
        loaded,
        msTo1000: reached[1000],
        msTo2000: reached[2000],
        msTo5000: reached[5000],
        inputMs: Date.now() - started,
        wallMs: Math.round(wall.wall),
        wallEpisodes: wall.wallEpisodes,
      }
    },
  },
  'up-paging-normal': {
    group: 'up-paging',
    record: (ctx) => upPaging(ctx, -400, 200),
  },
  'up-paging-fast': {
    group: 'up-paging',
    record: (ctx) => upPaging(ctx, -1500, 100),
  },
  'up-paging-fast-composer': {
    group: 'up-paging',
    composer: true,
    record: async (ctx) => {
      await ctx.page.focus('textarea')
      return upPaging(ctx, -1500, 100)
    },
  },
  // POD-9018 acceptance: normal speed against a log that answers in 150 ms.
  'up-paging-log150': {
    group: 'up-paging',
    setup: async (ctx) => {
      await ctx.call('__chatScroll.setPageDelay(arg)', 150)
    },
    record: (ctx) => upPaging(ctx, -400, 200),
  },
  // A hand on a trackpad: flicks sent on the clock, never waiting for the page.
  // The other scenarios await each event, so their input stops while the main
  // thread is busy and the reader never outruns the loaded rows.
  'hand-flick': {
    group: 'hand',
    unsupported: { 'chromium-pixel': WHEEL_ONLY, 'webkit-iphone': WHEEL_ONLY },
    record: (ctx) => handFlicks(ctx, 1),
  },
  'hand-flick-slow-cpu': {
    group: 'hand',
    unsupported: {
      'chromium-pixel': WHEEL_ONLY,
      'webkit-iphone': WHEEL_ONLY,
      'webkit-desktop': 'CPU throttling is a Chromium protocol command',
    },
    record: (ctx) => handFlicks(ctx, 6),
  },
  // POD-9198: the recorded bug's pane, about 640 px wide, scrolled up right after opening.
  'hand-flick-640': {
    group: 'hand',
    paneWidth: 640,
    unsupported: { 'chromium-pixel': WHEEL_ONLY, 'webkit-iphone': WHEEL_ONLY },
    record: (ctx) => handFlicks(ctx, 1),
  },
  // POD-9198: jumps into the rows an open leaves unmeasured, right after
  // opening: a Find result, a minimap click, Home and End. Each target must
  // land with its true neighbours (holeFrames, apartMaxPx).
  'jumps-after-open': {
    group: 'jumps',
    unsupported: { 'chromium-pixel': WHEEL_ONLY, 'webkit-iphone': WHEEL_ONLY },
    record: async (ctx) => {
      await ctx.phase('rest')
      await sleep(400)
      const found = await ctx.call<{ key: string; phrase: string } | null>(
        '__chatScroll.phrase(arg)',
        150,
      )
      let findLanded: string | null = null
      if (found) {
        // Find jumps as the phrase is typed: the jump starts with the field.
        await ctx.phase('jump')
        await ctx.mark('find')
        await ctx.page.getByRole('button', { name: 'Find in transcript' }).first().click()
        const field = ctx.page.getByRole('textbox', { name: 'Find in transcript' })
        await field.fill(found.phrase)
        await field.press('Enter')
        await sleep(1500)
        await ctx.phase('rest')
        await sleep(800)
        findLanded = await ctx.call<string | null>(
          `(() => { const s = __chatScroll.scroller(); const box = s.getBoundingClientRect();
            const row = s.querySelector('[data-transcript-row="' + arg + '"]');
            if (!row) return 'not rendered';
            const r = row.getBoundingClientRect();
            return r.height > 0 && r.bottom > box.top && r.top < box.bottom ? 'in view' : 'out of view ' + Math.round(r.top - box.top) + ' h ' + Math.round(r.height) })()`,
          found.key,
        )
        await field.press('Escape')
        await sleep(400)
      }
      const track = await ctx.page
        .locator('.minimap-track')
        .first()
        .boundingBox()
        .catch(() => null)
      if (track) {
        await ctx.phase('jump')
        await ctx.mark('minimap')
        await ctx.page.mouse.click(track.x + track.width / 2, track.y + track.height * 0.15)
        await sleep(1500)
        await ctx.phase('rest')
        await sleep(800)
      }
      await ctx.call('(document.activeElement)?.blur?.()')
      const box = await ctx.feedBox()
      await ctx.page.mouse.click(box.x + 24, box.y + box.height * 0.4)
      for (const key of ['End', 'Home', 'End']) {
        await ctx.phase('jump')
        await ctx.mark(key)
        await ctx.page.keyboard.press(key)
        await sleep(2000)
        await ctx.phase('rest')
        await sleep(600)
      }
      return {
        findKey: found?.key ?? 'no phrase',
        findLanded: findLanded ?? 'skipped',
        minimap: Boolean(track),
      }
    },
  },
  // POD-9198: the pinned shelf right after opening (see shelfAfterOpen).
  'shelf-after-open': shelfAfterOpen(),
  // The same with the prompt about 1000 rows above the tail: the window's 300
  // rows start some 700 rows below it.
  'shelf-after-open-far': shelfAfterOpen(1000),
  // Scaling of the far click: about 100, 300 and 1000 rows load above the
  // window (the last turn is that many rows plus the window's part of it).
  'shelf-far-100': shelfAfterOpen(350),
  'shelf-far-300': shelfAfterOpen(550),
  'shelf-far-1000': shelfAfterOpen(1250),
  'shelf-far-cancel': shelfAfterOpen(1250, 400),
  // POD-9198: End from a deep window (about 1100 rows) back to the tail's
  // window: how long the collapse takes. bottom-far uses the Jump to bottom
  // button instead.
  'end-far': endFar('End'),
  'bottom-far': endFar('button'),
  // POD-9198: every row's height, and the seams' paddings and margins of the
  // rows drawn, from the top of the loaded transcript to its tail: compared
  // between two builds (the work-line seams moved from CSS to attributes).
  geometry: {
    group: 'jumps',
    unsupported: { 'chromium-pixel': WHEEL_ONLY, 'webkit-iphone': WHEEL_ONLY },
    record: async (ctx) => {
      await ctx.phase('rest')
      await sleep(600)
      const sample = () =>
        ctx.call<Record<string, string>>(`(() => {
          const out = {}
          for (const row of __chatScroll.scroller().querySelectorAll('[data-transcript-row]')) {
            // Rows being prepared off-screen carry no index: kept apart.
            const key = (row.hasAttribute('data-transcript-index') ? '' : 'prep:') + row.getAttribute('data-transcript-row')
            const h = Math.round(row.getBoundingClientRect().height * 100) / 100
            if (row.hasAttribute('data-transcript-placeholder')) { out[key] = 'shell ' + h; continue }
            const parts = [...row.querySelectorAll(':scope > .transcript-row, :scope > .transcript-row > .transcript-body > .work-line')]
              .map((el) => { const c = getComputedStyle(el); return [c.paddingTop, c.paddingBottom, c.marginTop, c.marginBottom].join(',') })
            out[key] = 'rich ' + h + ' ' + parts.join(' ')
          }
          return out
        })()`)
      const rich: Record<string, string> = {}
      const heights: Record<string, string> = {}
      const take = (part: Record<string, string>) => {
        for (const [key, value] of Object.entries(part)) {
          heights[key] ??= value.split(' ')[1]!
          if (value.startsWith('rich ')) rich[key] ??= value
        }
      }
      take(await sample())
      await ctx.phase('setup')
      let last = -1
      for (let step = 0; step < 400; step += 1) {
        await ctx.scroll(-600, 80)
        await sleep(250)
        take(await sample())
        const top = await ctx.call<number>('__chatScroll.scroller().scrollTop')
        if (top <= 0 && last <= 0) break
        last = top
      }
      await sleep(1500)
      take(await sample())
      await ctx.phase('rest')
      return { geometry: { heights, rich } }
    },
  },
  // POD-9198: a chat evicted while its reader was up in the history opens again
  // at that row: right after the open, the row is one the open leaves unmeasured.
  'remembered-after-open': {
    group: 'jumps',
    unsupported: { 'chromium-pixel': WHEEL_ONLY, 'webkit-iphone': WHEEL_ONLY },
    setup: async (ctx) => {
      const generated = await ctx.call<{ items: number }>('__chatScroll.generated')
      const placed = await ctx.call<string | null>(
        '__chatScroll.placeRowNear(arg)',
        Math.max(0, generated.items - 260),
      )
      return { placed: placed ?? 'none' }
    },
    record: async (ctx) => {
      const before = await ctx.call<{ key: string; top: number } | null>('__chatScroll.readerRow()')
      await ctx.phase('hidden')
      await ctx.call('__chatScroll.setPane({ mounted: false })')
      await sleep(600)
      await ctx.phase('jump')
      await ctx.mark('reopen')
      await ctx.call('__chatScroll.setPane({ mounted: true })')
      await sleep(2500)
      await ctx.phase('rest')
      await sleep(600)
      const after = await ctx.call<{ key: string; top: number } | null>('__chatScroll.readerRow()')
      await bursts(ctx, 4, -500, 120, 300)
      return {
        beforeKey: before?.key ?? null,
        afterKey: after?.key ?? null,
        keyKept: before?.key === after?.key,
        offsetDeltaPx:
          before && after && before.key === after.key ? round(after.top - before.top) : null,
      }
    },
  },
  // POD-9018: back to the tail with Newest after paging 4 pages up.
  'return-to-tail': {
    group: 'return-to-tail',
    record: async (ctx) => {
      const paged = await upPaging(ctx, -1500, 100)
      await ctx.phase('jump')
      await ctx.mark('newest')
      await ctx.page.getByRole('button', { name: 'Jump to bottom' }).click()
      await sleep(1500)
      await ctx.phase('rest')
      await sleep(1000)
      return paged
    },
  },
  fling: {
    group: 'fling',
    unsupported: { 'chromium-desktop': NO_FLING },
    notes: {
      'webkit-iphone':
        'emulated: scripted touch moves plus a decaying momentum, not compositor fling',
    },
    setup: (ctx) => preloadAndPlace(ctx, 0.6),
    record: async (ctx) => {
      await ctx.phase('rest')
      await sleep(400)
      for (const dy of [-1200, -1200, -1200, 1200, 1200, 1200]) {
        await ctx.phase('input')
        if (ctx.input === 'touch') {
          await touchStrokes(ctx.cdp!, await ctx.feedBox(), dy, 250, true)
        } else {
          await ctx.call('__chatScroll.emulateTouch(arg[0], arg[1], true)', [dy, 300])
        }
        await sleep(2200)
        await ctx.phase('rest')
        await sleep(300)
      }
    },
  },
  keys: {
    group: 'keys',
    notes: {
      'webkit-iphone':
        'keyboard events from Playwright; whether WebKit scrolls the inner feed with them is observed, not assumed',
    },
    setup: (ctx) => preloadAndPlace(ctx, 0.6),
    record: async (ctx) => {
      // A click in the feed's left padding makes it the keyboard scroll target
      // without focusing a control (the composer stays unfocused).
      await ctx.call('(document.activeElement)?.blur?.()')
      const box = await ctx.feedBox()
      await ctx.page.mouse.click(box.x + 24, box.y + box.height * 0.4)
      await ctx.phase('rest')
      await sleep(400)
      for (const key of [
        'PageUp',
        'PageUp',
        'PageUp',
        'PageUp',
        'PageDown',
        'PageDown',
        'PageDown',
        'PageDown',
        'Home',
        'End',
      ]) {
        // Home and End jump to an end (End then follows the tail): intended
        // movement, like a minimap click. Page keys are reading scrolls.
        const jump = key === 'Home' || key === 'End'
        await ctx.phase(jump ? 'jump' : 'input')
        await ctx.page.keyboard.press(key)
        await sleep(jump ? 1500 : 450)
        await ctx.phase(jump ? 'jump' : 'rest')
        await sleep(150)
      }
      const moved = await ctx.call<number>('__chatScroll.scroller().scrollTop')
      return { finalScrollTop: moved }
    },
  },
  'read-while-streaming': {
    group: 'read-while-streaming',
    record: (ctx) => readWhileStreaming(ctx, false),
  },
  'read-while-streaming-composer': {
    group: 'read-while-streaming',
    composer: true,
    record: (ctx) => readWhileStreaming(ctx, true),
  },
  'send-while-up': {
    group: 'send-while-up',
    composer: true,
    record: (ctx) => sendWhileUp(ctx, 'send'),
  },
  'newest-while-up': {
    group: 'send-while-up',
    composer: true,
    record: (ctx) => sendWhileUp(ctx, 'newest'),
  },
  'turn-finish': {
    group: 'turn-finish',
    // POD-9066: at the tail with follow on, two live turns stream through the
    // turn preview and land on the transcript (narration, a run of tool calls
    // that folds, the answer). The preview retires each landed item in a later
    // frame, as the server's retirement does. The reader does not scroll.
    record: async (ctx) => {
      await ctx.phase('follow')
      await sleep(300)
      type Played = {
        narration: string
        answer: string
        duplicated: string
        handoverShiftPx?: number
        handovers?: Record<string, unknown>
      }
      const first = await ctx.call<Played>('__chatScroll.turn.play()')
      await sleep(400)
      const second = await ctx.call<Played>('__chatScroll.turn.play()')
      await ctx.phase('rest')
      await sleep(1000)
      return {
        turnRows: [first.narration, first.answer, second.narration, second.answer].join(' '),
        // Keys rendered twice at once while their item landed (preview seed + row).
        duplicatedKeys: [first.duplicated, second.duplicated].filter(Boolean).join(' '),
        // POD-9017: preview vs finished row height, and the prompt row's move.
        handoverShiftPx: Math.max(first.handoverShiftPx ?? 0, second.handoverShiftPx ?? 0),
        handovers: { ...first.handovers, ...second.handovers },
      }
    },
  },
  'hide-show': {
    group: 'hide-show',
    notes: {
      'chromium-desktop':
        'the pane is hidden with display:none and active=false, as a hidden tab is',
    },
    setup: (ctx) => preloadAndPlace(ctx, 0.6),
    record: async (ctx) => {
      await ctx.phase('rest')
      await sleep(500)
      const before = await ctx.call<{ key: string; top: number } | null>('__chatScroll.readerRow()')
      await ctx.phase('hidden')
      await ctx.call('__chatScroll.setPane({ active: false, hidden: true })')
      await sleep(700)
      await ctx.call('__chatScroll.setPane({ active: true, hidden: false })')
      await ctx.phase('rest')
      await ctx.call('__chatScroll.frames(2)')
      const first = before
        ? await ctx.call<number | null>('__chatScroll.rowOffset(arg)', before.key)
        : null
      await sleep(1200)
      const later = before
        ? await ctx.call<number | null>('__chatScroll.rowOffset(arg)', before.key)
        : null
      const after = await ctx.call<{ key: string; top: number } | null>('__chatScroll.readerRow()')
      return {
        beforeKey: before?.key ?? null,
        afterKey: after?.key ?? null,
        keyKept: before?.key === after?.key,
        offsetDeltaFirstFramePx: before && first !== null ? round(first - before.top) : null,
        offsetDeltaAfter1sPx: before && later !== null ? round(later - before.top) : null,
      }
    },
  },
  'width-change': {
    group: 'width-change',
    setup: (ctx) => preloadAndPlace(ctx, 0.6),
    record: async (ctx) => {
      await ctx.phase('rest')
      await sleep(500)
      const before = await ctx.call<{ key: string; top: number } | null>('__chatScroll.readerRow()')
      await ctx.mark('narrow')
      await ctx.call('__chatScroll.setPane({ narrowBy: 120 })')
      await sleep(1500)
      const narrow = before
        ? await ctx.call<number | null>('__chatScroll.rowOffset(arg)', before.key)
        : null
      await ctx.mark('widen')
      await ctx.call('__chatScroll.setPane({ narrowBy: 0 })')
      await sleep(1500)
      const wide = before
        ? await ctx.call<number | null>('__chatScroll.rowOffset(arg)', before.key)
        : null
      return {
        readerKey: before?.key ?? null,
        offsetDeltaNarrowPx: before && narrow !== null ? round(narrow - before.top) : null,
        offsetDeltaWidePx: before && wide !== null ? round(wide - before.top) : null,
      }
    },
  },
  'font-late': {
    group: 'font-late',
    // The non-Latin rows (and so the Cyrillic, Latin Extended and Vietnamese font
    // subsets) arrive during the recording, with an older history page, as when a
    // reader scrolls up into older text. Shell text stays in the DOM for Find, so
    // a preloaded page would load the fonts before the recording.
    setup: async (ctx) => {
      const generated = await ctx.call<{ items: number; nonLatinBefore: number }>(
        '__chatScroll.generated',
      )
      await ctx.call('__chatScroll.setPageDelay(arg)', 0)
      // Pages are 400 items: stop at least 50 items short of the first non-Latin row.
      const target = Math.min(generated.items - 1, generated.nonLatinBefore + 450)
      // Exact: a further page would bring the non-Latin rows before the recording.
      const preload = await ctx.call<Outcome>('__chatScroll.preloadOlder(arg, 60000, true)', target)
      await ctx.call('__chatScroll.setPageDelay(arg)', pageDelay)
      const stats = await ctx.call<{ minServed: number; fonts: string[] }>('__chatScroll.stats()')
      if (stats.minServed <= generated.nonLatinBefore)
        throw new Error(`font-late: non-Latin rows already loaded (from ${stats.minServed})`)
      const placed = await ctx.call<string | null>(
        '__chatScroll.placeRowNear(arg)',
        stats.minServed + 40,
      )
      return { preload, placed, minServed: stats.minServed, fontsBefore: stats.fonts }
    },
    record: async (ctx) => {
      const before = (await ctx.call<{ fonts: string[] }>('__chatScroll.stats()')).fonts.length
      await ctx.phase('rest')
      await sleep(400)
      const started = Date.now()
      let loadedAt: number | null = null
      while (Date.now() - started < 30_000) {
        await bursts(ctx, 1, -300, 150, 300)
        const fonts = (await ctx.call<{ fonts: string[] }>('__chatScroll.stats()')).fonts
        if (fonts.length > before) {
          loadedAt = Date.now() - started
          break
        }
      }
      // Keep reading up for a few bursts after the fonts arrived.
      if (loadedAt !== null) await bursts(ctx, 4, -300, 150, 300)
      await ctx.phase('rest')
      await sleep(1500)
      const stats = await ctx.call<{ fonts: string[] }>('__chatScroll.stats()')
      return { fontsLoadedAfterMs: loadedAt, fontsAfter: stats.fonts }
    },
  },
  'font-swap': {
    group: 'font-swap',
    // POD-9025: a late font that changes the width of every mounted row, while
    // the reader scrolls in loaded history. font-late depends on reaching the
    // fixture's non-Latin rows first; this one always loads a font.
    setup: (ctx) => preloadAndPlace(ctx, 0.6),
    record: async (ctx) => {
      await ctx.phase('rest')
      await sleep(400)
      await bursts(ctx, 2, -300, 150, 300)
      await ctx.phase('input')
      await ctx.mark('font swap')
      const [status] = await Promise.all([
        ctx.call<string>('__chatScroll.swapFont()'),
        ctx.scroll(-300, 400),
      ])
      await sleep(250)
      await ctx.phase('rest')
      await sleep(300)
      await bursts(ctx, 3, -300, 150, 300)
      await ctx.phase('rest')
      await sleep(1500)
      return { fontStatus: status }
    },
  },
  'scrollbar-drag': {
    group: 'scrollbar-minimap',
    unsupported: { 'chromium-pixel': MOBILE_SCROLLBAR, 'webkit-iphone': MOBILE_SCROLLBAR },
    setup: (ctx) => preloadAndPlace(ctx, 0.6),
    record: async (ctx) => {
      const bar = await ctx.call<{
        width: number
        top: number
        height: number
        x: number
        scrollTop: number
        scrollHeight: number
      }>(
        `(() => { const s = __chatScroll.scroller(); const b = s.getBoundingClientRect();
          return { width: s.offsetWidth - s.clientWidth, top: b.top, height: s.clientHeight, x: b.right,
            scrollTop: s.scrollTop, scrollHeight: s.scrollHeight } })()`,
      )
      if (bar.width <= 0)
        return { skipped: 'the feed shows no scrollbar to drag (overlay or hidden)' }
      const thumb = Math.max(20, (bar.height * bar.height) / bar.scrollHeight)
      const x = bar.x - bar.width / 2
      const y = bar.top + (bar.scrollTop / bar.scrollHeight) * bar.height + thumb / 2
      await ctx.phase('rest')
      await sleep(400)
      for (const direction of [-1, 1]) {
        await ctx.phase('input')
        await ctx.page.mouse.move(x, y)
        await ctx.page.mouse.down()
        for (let step = 1; step <= 30; step += 1) {
          await ctx.page.mouse.move(x, y + direction * step * 4)
          await sleep(33)
        }
        await ctx.page.mouse.up()
        await sleep(250)
        await ctx.phase('rest')
        await sleep(1000)
      }
      return { scrollbarWidth: bar.width }
    },
  },
  'short-last-turn': shortLastTurnUp(false),
  'short-last-turn-streaming': shortLastTurnUp(true),
  'minimap-click': {
    group: 'scrollbar-minimap',
    setup: (ctx) => preloadAndPlace(ctx, 0.6),
    record: async (ctx) => {
      const track = await ctx.page
        .locator('.minimap-track')
        .first()
        .boundingBox()
        .catch(() => null)
      if (!track) return { skipped: 'no minimap at this viewport (reading rail not shown)' }
      await ctx.phase('rest')
      await sleep(400)
      const tops: number[] = []
      for (const at of [0.2, 0.5, 0.8]) {
        await ctx.phase('jump')
        await ctx.page.mouse.click(track.x + track.width / 2, track.y + track.height * at)
        await sleep(400)
        await ctx.phase('rest')
        await sleep(1200)
        tops.push(await ctx.call<number>('__chatScroll.scroller().scrollTop'))
      }
      return { scrollTopAfterClicks: tops.join(' / ') }
    },
  },
}

async function upPaging(ctx: Ctx, dy: number, durationMs: number): Promise<Outcome> {
  const startReads = (await ctx.call<{ reads: unknown[] }>('__chatScroll.stats()')).reads.length
  await ctx.phase('rest')
  await sleep(400)
  await ctx.phase('input')
  const started = Date.now()
  let pages = 0
  while (Date.now() - started < 30_000) {
    await ctx.scroll(dy, durationMs)
    const stats = await ctx.call<{ reads: { anchor: string | null }[]; minServed: number }>(
      '__chatScroll.stats()',
    )
    pages = stats.reads.slice(startReads).filter((read) => read.anchor !== null).length
    if (pages >= 4 || stats.minServed === 0) break
  }
  await sleep(300)
  await ctx.phase('rest')
  await sleep(1500)
  const stats = await ctx.call<{
    reads: { start: number; count: number; startsInsideTurn: boolean; anchor: string | null }[]
  }>('__chatScroll.stats()')
  const paged = stats.reads.slice(startReads).filter((read) => read.anchor !== null)
  return {
    pagesLoaded: paged.length,
    pageHeadsInsideTurn: paged.filter((read) => read.startsInsideTurn).length,
    inputMs: Date.now() - started,
  }
}

async function readWhileStreaming(ctx: Ctx, composer: boolean): Promise<Outcome> {
  // The composer takes focus when the chat opens; the plain variant blurs it.
  if (composer) await ctx.page.focus('textarea')
  else await ctx.call('(document.activeElement)?.blur?.()')
  await ctx.call('__chatScroll.stream.start()')
  await ctx.phase('follow')
  await sleep(1500)
  await ctx.phase('input')
  await ctx.scroll(-900, 300)
  await sleep(250)
  await ctx.phase('rest')
  await sleep(6000)
  await ctx.call('__chatScroll.stream.stop()')
  const focused = await ctx.call<string>('document.activeElement?.tagName ?? ""')
  return { composerFocusedAtEnd: focused === 'TEXTAREA' }
}

async function sendWhileUp(ctx: Ctx, action: 'send' | 'newest'): Promise<Outcome> {
  await ctx.page.focus('textarea')
  await ctx.page.keyboard.type('Synthetic follow-up message')
  await ctx.call('__chatScroll.stream.start()')
  await ctx.phase('follow')
  await sleep(1000)
  await ctx.phase('input')
  await ctx.scroll(-1200, 300)
  await sleep(250)
  await ctx.phase('rest')
  await sleep(1500)
  await ctx.phase('jump')
  await ctx.mark(action)
  // Desktop sends on Enter; on a phone Enter is a newline and the send button sends.
  if (action === 'send' && ctx.input === 'wheel') await ctx.page.keyboard.press('Enter')
  else if (action === 'send')
    await ctx.page.getByRole('button', { name: 'Send', exact: true }).tap()
  else await ctx.page.getByRole('button', { name: 'Jump to bottom' }).click()
  await sleep(1200)
  // After the jump the view should follow the streaming tail.
  await ctx.phase('follow')
  await sleep(2500)
  await ctx.call('__chatScroll.stream.stop()')
  const focused = await ctx.call<string>('document.activeElement?.tagName ?? ""')
  return { composerFocusedAtEnd: focused === 'TEXTAREA' }
}

/** Tail outcome after a send or Newest: from the jump mark on. */
function tailOutcome(timeline: Timeline, markName: string) {
  const mark = timeline.marks.find((entry) => entry.name === markName)
  if (!mark) return null
  const after = timeline.frames.filter((frame) => frame.t >= mark.t && frame.clientHeight > 0)
  const gap = (frame: (typeof after)[number]) =>
    frame.scrollHeight - frame.clientHeight - frame.scrollTop
  const reached = after.find((frame) => gap(frame) <= 10)
  const reachedIndex = reached ? after.indexOf(reached) : -1
  const leftAfter = reached
    ? after.slice(reachedIndex).filter((frame) => gap(frame) > 10).length
    : null
  // The jump's own cost: frames from the jump until the tail is reached and
  // held for a second (POD-9018: returning to the tail after deep paging).
  const end = reached ? reached.t + 1000 : Number.POSITIVE_INFINITY
  const durations: number[] = []
  for (let n = 1; n < after.length; n += 1)
    if (!after[n]!.final && after[n]!.t <= end) durations.push(after[n]!.raf - after[n - 1]!.raf)
  return {
    msToTail: reached ? round(reached.t - mark.t) : null,
    framesOffTailAfterReaching: leftAfter,
    finalGapPx: after.length ? round(gap(after.at(-1)!)) : null,
    jumpFramesOver50: durations.filter((ms) => ms > 50).length,
    jumpLongestFrameMs: round(Math.max(0, ...durations)),
  }
}

/** POD-9018: time the reader spends at the top wall (scrollTop 0) while
 *  scrolling up with history still to load: episodes and total ms. */
function wallOutcome(timeline: Timeline) {
  let episodes = 0
  let ms = 0
  let longest = 0
  let current = 0
  let at = false
  for (let n = 1; n < timeline.frames.length; n += 1) {
    const frame = timeline.frames[n]!
    const wall = frame.phase === 'input' && frame.clientHeight > 0 && frame.scrollTop <= 0.5
    if (wall) {
      const dt = frame.final ? 0 : frame.raf - timeline.frames[n - 1]!.raf
      if (!at) episodes += 1
      ms += dt
      current += dt
      longest = Math.max(longest, current)
    } else current = 0
    at = wall
  }
  return { wallEpisodes: episodes, wallMs: round(ms), wallLongestMs: round(longest) }
}

/** Self-check: plain scroll must read 0, the 37 px injection must read 37. */
function selfCheckOutcome(timeline: Timeline) {
  const derived = deriveFrames(timeline)
  const inject = timeline.marks.find((mark) => mark.name === 'inject')!.t
  const above = timeline.marks.find((mark) => mark.name === 'inject-above')!.t
  const anchored = timeline.marks.find((mark) => mark.name === 'inject-anchored')!.t
  const sum = (from: number, to: number) =>
    round(
      derived
        .filter(
          (frame) =>
            frame.t > from &&
            frame.t <= to &&
            frame.unexplained !== null &&
            !INTENDED_PHASES.has(frame.phase),
        )
        .reduce((total, frame) => total + Math.abs(frame.unexplained!), 0),
    )
  const scrolled = round(
    timeline.frames.filter((frame) => frame.t <= inject).at(-1)!.scrollTop -
      timeline.frames[0]!.scrollTop,
  )
  const plain = sum(0, inject)
  const injected = sum(inject, above)
  const injectedAbove = sum(above, anchored)
  const during = timeline.marks.filter((mark) => mark.name.startsWith('during'))
  const withAnchoring = sum(anchored, during[0]?.t ?? Number.POSITIVE_INFINITY)
  // POD-9025: injections during input. Expected 37, except above the viewport
  // with browser anchoring on, which the browser holds (0).
  const gestures = plainGestures(timeline, derived)
  const injectedAt = timeline.marks.filter((mark) => mark.name === 'injected')
  const duringInput = during.slice(0, -1).map((mark, n) => {
    const end = during[n + 1]!.t
    const [, anchoring, kind, where] = mark.name.split(':')
    const expected = anchoring === 'on' && where === 'above' ? 0 : 37
    const metric = round(
      derived
        .filter(
          (frame) =>
            frame.t > mark.t &&
            frame.t <= end &&
            frame.unexplained !== null &&
            !INTENDED_PHASES.has(frame.phase),
        )
        .reduce((total, frame) => total + Math.abs(frame.unexplained!), 0),
    )
    const at = injectedAt.find((entry) => entry.t > mark.t && entry.t <= end)
    const frame = at && derived.find((entry) => entry.t > at.t)
    const plainValues = gestures
      .filter((gesture) => {
        const t = timeline.frames.find((entry) => entry.i === gesture.from)?.t ?? 0
        return t > mark.t && t <= end
      })
      .map((gesture) => gesture.plain ?? gesture.why ?? 'n/a')
    return {
      case: `${kind}, anchoring ${anchoring}, ${where === 'reader' ? 'right above the reader' : 'above the viewport'}`,
      expected,
      metric,
      plain: plainValues.join(' / '),
      inInputFrame: frame?.input ?? null,
      pass: Math.abs(metric - expected) < 1 && frame?.input === true,
    }
  })
  return {
    scrolledPx: scrolled,
    plainScrollUnexplainedPx: plain,
    injected37Px: injected,
    injected37AboveViewportPx: injectedAbove,
    injected37AboveViewportWithBrowserAnchoringPx: withAnchoring,
    duringInput,
    duringInputPass: duringInput.every((entry) => entry.pass),
    pass:
      duringInput.every((entry) => entry.pass) &&
      plain === 0 &&
      Math.abs(injected - 37) < 1 &&
      Math.abs(injectedAbove - 37) < 1 &&
      Math.abs(scrolled) > 100,
  }
}

// ---------------------------------------------------------------- build and serve
async function build() {
  const { build: viteBuild } = await import('vite')
  const base = (await import('../vite.chat-scroll-recording.config')).default as Record<string, any>
  console.log(`Building the recording page into ${buildDir}`)
  await viteBuild({
    ...base,
    configFile: false,
    logLevel: 'error',
    define: { ...base.define, __DEV__: 'false', 'process.env.NODE_ENV': '"production"' },
    plugins: (base.plugins ?? []).filter(
      (plugin: unknown) =>
        !/meter|acceptance-state|test-product-work-counters/.test(
          (plugin as { name?: string })?.name ?? '',
        ),
    ),
    build: {
      ...base.build,
      outDir: buildDir,
      emptyOutDir: true,
      minify: !profile,
      sourcemap: false,
    },
  })
  await writeFile(
    join(buildDir, 'revision.json'),
    JSON.stringify({
      head: git(['rev-parse', 'HEAD']),
      dirty: git(['status', '--porcelain']) !== '',
    }),
  )
}

function git(args: string[]) {
  try {
    return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
}

function svg(width: number, height: number, label: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#456"/><text x="12" y="28" fill="#fff" font-size="18" font-family="sans-serif">${label}</text></svg>`
}

async function serve() {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://fixture.invalid')
      const delay = Number(url.searchParams.get('delay') ?? 0)
      if (url.pathname.startsWith('/img/') || url.pathname === '/files/asset') {
        // Synthetic images arrive late on purpose, as real screenshots do.
        const size = /\/img\/(\d+)x(\d+)/.exec(url.pathname)
        await sleep(delay || 400)
        res.setHeader('content-type', 'image/svg+xml')
        res.end(svg(Number(size?.[1] ?? 480), Number(size?.[2] ?? 300), 'synthetic'))
        return
      }
      const file = resolve(buildDir, `.${url.pathname}`)
      if (!file.startsWith(`${buildDir}/`)) throw new Error('Invalid path')
      res.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream')
      res.end(await readFile(file))
    } catch {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { server, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
}

// ---------------------------------------------------------------- one run
interface RunRecord {
  scenario: string
  project: ProjectName
  run: number
  input: InputKind
  setup: Outcome | null
  outcome: Outcome | null
  metrics: RunMetrics
  cdp: Record<string, number> | null
  errors: string[]
  generated: unknown
  timeline: Timeline
  profile?: ProfileSummary
}

type CpuProfile = {
  nodes: {
    id: number
    parent?: number
    children?: number[]
    callFrame: { functionName: string; url: string; lineNumber: number }
  }[]
  startTime: number
  endTime: number
  samples: number[]
  timeDeltas: number[]
}
type ProfileSummary = {
  totalMs: number
  self: { name: string; ms: number }[]
  inclusive: { name: string; ms: number }[]
}

/** Self and inclusive time by function over the recording, top 40 of each. */
function summarizeProfile(cpu: CpuProfile): ProfileSummary {
  const byId = new Map(cpu.nodes.map((node) => [node.id, node]))
  const parent = new Map<number, number>()
  for (const node of cpu.nodes) for (const child of node.children ?? []) parent.set(child, node.id)
  const label = (id: number) => {
    const frame = byId.get(id)!.callFrame
    const file = frame.url.split('/').pop() || ''
    return `${frame.functionName || '(anonymous)'} ${file}${file ? `:${frame.lineNumber + 1}` : ''}`
  }
  const self = new Map<string, number>()
  const inclusive = new Map<string, number>()
  cpu.samples.forEach((id, index) => {
    const ms = (cpu.timeDeltas[index + 1] ?? 0) / 1000
    self.set(label(id), (self.get(label(id)) ?? 0) + ms)
    const seen = new Set<string>()
    for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) seen.add(label(at))
    for (const name of seen) inclusive.set(name, (inclusive.get(name) ?? 0) + ms)
  })
  const top = (map: Map<string, number>) =>
    [...map]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([name, ms]) => ({ name, ms: round(ms, 1) }))
  return {
    totalMs: round((cpu.endTime - cpu.startTime) / 1000, 1),
    self: top(self),
    inclusive: top(inclusive),
  }
}

const CDP_METRICS = [
  'LayoutCount',
  'RecalcStyleCount',
  'LayoutDuration',
  'RecalcStyleDuration',
  'ScriptDuration',
  'TaskDuration',
]

async function cdpMetrics(cdp: CDPSession | null) {
  if (!cdp) return null
  const { metrics } = (await cdp.send('Performance.getMetrics')) as {
    metrics: { name: string; value: number }[]
  }
  return Object.fromEntries(
    metrics.filter((metric) => CDP_METRICS.includes(metric.name)).map((m) => [m.name, m.value]),
  )
}

async function runOnce(
  browser: Browser,
  origin: string,
  name: string,
  scenario: Scenario,
  project: ProjectName,
  run: number,
): Promise<RunRecord> {
  const spec = PROJECTS[project]
  const context: BrowserContext = await browser.newContext({ ...spec.device })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  try {
    const query = new URLSearchParams({
      rows: String(rows),
      seed: String(seed),
      pageDelay: String(pageDelay),
      trace: trace ? '1' : '0',
      ...(anchoring !== 'detect' ? { anchoring } : {}),
      ...(scenario.selfCheck ? { selfcheck: '1' } : {}),
      ...(scenario.paneWidth ? { paneWidth: String(scenario.paneWidth) } : {}),
      ...(scenario.lastTurnRows ? { lastTurnRows: String(scenario.lastTurnRows) } : {}),
      ...(scenario.shortLastTurn ? { shortLastTurn: String(scenario.shortLastTurn) } : {}),
    })
    await page.goto(`${origin}/test/chat-scroll-recording.browser.html?${query}`)
    await page
      .waitForFunction(() => (window as any).__chatScroll?.ready(), null, { timeout: 90_000 })
      .catch(async (error) => {
        const detail = await page
          .evaluate(() => ({
            errors: (window as any).__chatScroll?.errors?.(),
            body: document.body.innerText.slice(0, 600),
          }))
          .catch(() => null)
        throw new Error(`${name}/${project}: page never ready: ${JSON.stringify(detail)} ${error}`)
      })
    await page.evaluate(() => document.fonts.ready)
    await sleep(600)
    const cdp = spec.engine === 'chromium' ? await context.newCDPSession(page) : null
    await cdp?.send('Performance.enable')
    const call = <T>(script: string, arg?: unknown) =>
      page.evaluate(
        ({ script, arg }) =>
          // biome-ignore lint/security/noGlobalEval: harness-only page driver.
          new Function('arg', `return (${script})`).call(window, arg),
        { script, arg },
      ) as Promise<T>
    const feedBox = () =>
      call<{ x: number; y: number; width: number; height: number }>(
        `(() => { const b = __chatScroll.scroller().getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height } })()`,
      )
    const ctx: Ctx = {
      page,
      project,
      input: spec.input,
      cdp,
      call,
      feedBox,
      phase: (phase) => call('__chatScroll.recorder.phase(arg)', phase),
      mark: (mark, data) => call('__chatScroll.recorder.mark(arg[0], arg[1])', [mark, data]),
      scroll: async (dy, durationMs) => {
        const box = await feedBox()
        const x = Math.round(box.x + box.width / 2)
        const y = Math.round(box.y + box.height / 2)
        if (spec.input === 'wheel') {
          // 100 px notches spread over the duration, as a mouse wheel delivers them.
          const notches = Math.max(1, Math.round(Math.abs(dy) / 100))
          const started = Date.now()
          if (!cdp) await page.mouse.move(x, y)
          for (let n = 0; n < notches; n += 1) {
            if (cdp)
              await cdp.send('Input.dispatchMouseEvent', {
                type: 'mouseWheel',
                x,
                y,
                deltaX: 0,
                deltaY: dy / notches,
              })
            else await page.mouse.wheel(0, dy / notches)
            await sleep(Math.max(0, started + ((n + 1) * durationMs) / notches - Date.now()))
          }
        } else if (spec.input === 'touch') {
          await touchStrokes(cdp!, box, dy, durationMs, false)
        } else {
          await call('__chatScroll.emulateTouch(arg[0], arg[1], false)', [dy, durationMs])
        }
      },
    }
    const setup = (await scenario.setup?.(ctx)) ?? null
    // The composer takes focus when a chat opens, and a focused composer defers
    // reconciles (A6). Scenarios measure with it blurred unless they say otherwise.
    if (!scenario.composer && !scenario.selfCheck) await call('(document.activeElement)?.blur?.()')
    await sleep(300)
    const before = await cdpMetrics(cdp)
    if (profile && cdp) {
      await cdp.send('Profiler.enable')
      await cdp.send('Profiler.setSamplingInterval', { interval: 200 })
      await cdp.send('Profiler.start')
    }
    await call('__chatScroll.recorder.start()')
    await call('__chatScroll.remounts?.start()')
    const outcome = ((await scenario.record(ctx)) ?? {}) as Outcome
    // POD-9066: rows in view must not stay blank once input stops.
    await sleep(500)
    const atRest = scenario.selfCheck
      ? null
      : await call<AtRest | null>('__chatScroll.unmountedInView?.() ?? null')
    const timeline = await call<Timeline>('__chatScroll.recorder.stop()')
    timeline.atRest = atRest
    if (atRest) Object.assign(outcome, { atRest })
    // POD-9017: numbers the summary aggregates across runs.
    if (atRest)
      for (const key of ['strandedRich', 'tableMaxError', 'staleShells'] as const)
        if (typeof atRest[key] === 'number') outcome[key] = atRest[key]
    // POD-9017: shells that came back rich at another height.
    const remounts = scenario.selfCheck
      ? null
      : await call<Outcome | null>('__chatScroll.remounts?.summary() ?? null')
    if (remounts) Object.assign(outcome, remounts)
    const after = await cdpMetrics(cdp)
    let profileSummary: ProfileSummary | undefined
    if (profile && cdp) {
      const { profile: cpu } = (await cdp.send('Profiler.stop')) as unknown as {
        profile: CpuProfile
      }
      const folder = join(out, 'profiles', project)
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, `${name}-${run}.cpuprofile`), JSON.stringify(cpu))
      profileSummary = summarizeProfile(cpu)
    }
    const pageErrors = await call<string[]>('__chatScroll.errors?.() ?? []')
    if (name === 'send-while-up') Object.assign(outcome, tailOutcome(timeline, 'send'))
    if (name === 'newest-while-up' || name === 'return-to-tail')
      Object.assign(outcome, tailOutcome(timeline, 'newest'))
    if (scenario.group === 'up-paging' || name === 'return-to-tail')
      Object.assign(outcome, wallOutcome(timeline))
    if (scenario.selfCheck) Object.assign(outcome, selfCheckOutcome(timeline))
    const generated = scenario.selfCheck ? null : await call('__chatScroll.generated')
    return {
      scenario: name,
      project,
      run,
      input: spec.input,
      setup: setup as Outcome | null,
      outcome,
      metrics: runMetrics(timeline),
      cdp:
        before && after
          ? Object.fromEntries(
              Object.keys(after).map((key) => [
                key,
                round((after[key] ?? 0) - (before[key] ?? 0), 4),
              ]),
            )
          : null,
      errors: [...errors, ...pageErrors],
      generated,
      timeline,
      ...(profileSummary ? { profile: profileSummary } : {}),
    }
  } finally {
    await context.close()
  }
}

// ---------------------------------------------------------------- report
const NUMBERS: (keyof RunMetrics)[] = [
  'unexplainedSumPx',
  'unexplainedMaxPx',
  'unexplainedFrames',
  'readerRowLost',
  'readerRowVanished',
  'scrollWithoutInput',
  'scrollFrames',
  'over16',
  'over50',
  'p95FrameMs',
  'maxFrameMs',
  'peakMounted',
  'peakTotal',
  'longTaskMs',
  'fontLoads',
  'maxMountedStep',
  'longestFrameMs',
  'blankFrames',
  'blankFramesDuringInput',
  'unmountedInViewAtRest',
  'observerRebuilds',
  'massResizes',
  'deferredReconciles',
  'jitterFlips',
  'plainSumPx',
  'plainMaxPx',
  'plainGestures',
  'plainUnmeasured',
  'plainVsMetricMaxPx',
  'holeFrames',
  'holeMaxRows',
  'apartMaxPx',
  'apartFrames',
]

function aggregate(records: RunRecord[]) {
  const numbers: Record<string, ReturnType<typeof summarize>> = {}
  for (const key of NUMBERS) {
    const values = records
      .map((record) => record.metrics[key])
      .filter((v) => typeof v === 'number') as number[]
    if (values.length) numbers[key] = summarize(values)
  }
  const reasons = new Set(
    records.flatMap((record) => Object.keys(record.metrics.writesDuringInput)),
  )
  const writesDuringInput = Object.fromEntries(
    [...reasons].map((reason) => [
      reason,
      summarize(records.map((record) => record.metrics.writesDuringInput[reason] ?? 0)),
    ]),
  )
  const allReasons = new Set(records.flatMap((record) => Object.keys(record.metrics.writesTotal)))
  const writesTotal = Object.fromEntries(
    [...allReasons].map((reason) => [
      reason,
      summarize(records.map((record) => record.metrics.writesTotal[reason] ?? 0)),
    ]),
  )
  const outcomeKeys = new Set(records.flatMap((record) => Object.keys(record.outcome ?? {})))
  const outcomes = Object.fromEntries(
    [...outcomeKeys].map((key) => {
      const values = records.map((record) => record.outcome?.[key])
      return [
        key,
        values.every((value) => typeof value === 'number') ? summarize(values as number[]) : values,
      ]
    }),
  )
  const cdpKeys = new Set(records.flatMap((record) => Object.keys(record.cdp ?? {})))
  const cdp = Object.fromEntries(
    [...cdpKeys].map((key) => [key, summarize(records.map((record) => record.cdp?.[key] ?? 0))]),
  )
  return {
    numbers,
    writesDuringInput,
    writesTotal,
    outcomes,
    cdp,
    errors: records.flatMap((record) => record.errors).slice(0, 10),
    worst: records.map((record) => ({ run: record.run, worst: record.metrics.worst.slice(0, 3) })),
    holes: records
      .filter((record) => record.metrics.firstHole || record.metrics.worstApart)
      .map((record) => ({
        run: record.run,
        firstHole: record.metrics.firstHole,
        worstApart: record.metrics.worstApart,
      })),
  }
}

const cell = (value: ReturnType<typeof summarize> | undefined) =>
  value === undefined
    ? 'n/a'
    : `${value.median} [${value.min}–${value.max}]${value.usable ? '' : ' ⚠'}`

function markdown(summary: Summary): string {
  const lines = [
    '# Chat scroll recording',
    '',
    `Revision ${summary.revision.head}${summary.revision.dirty ? ' (dirty)' : ''}, rows ${summary.rows}, seed ${summary.seed}, page delay ${summary.pageDelay} ms, ${summary.runs} runs, trace ${summary.trace ? 'on' : 'off'}, host ${summary.host}.`,
    '',
    'Cells: median [min–max] over runs. ⚠ = spread larger than half the median (and above 1): not usable on its own.',
    '',
    '| scenario | project | input | unexplained sum px | unexplained max px | row lost | row vanished | scroll w/o input | frames >16.7 | frames >50 | p95 ms | max ms | peak mounted | long tasks ms |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const entry of summary.results) {
    if (entry.unsupported) {
      lines.push(
        `| ${entry.scenario} | ${entry.project} | — | not covered: ${entry.unsupported} |||||||||||`,
      )
      continue
    }
    const n = entry.aggregate!.numbers
    lines.push(
      `| ${entry.scenario} | ${entry.project} | ${entry.input}${entry.note ? ' *' : ''} | ${cell(n.unexplainedSumPx)} | ${cell(n.unexplainedMaxPx)} | ${cell(n.readerRowLost)} | ${cell(n.readerRowVanished)} | ${cell(n.scrollWithoutInput)} | ${cell(n.over16)} | ${cell(n.over50)} | ${cell(n.p95FrameMs)} | ${cell(n.maxFrameMs)} | ${cell(n.peakMounted)} | ${cell(n.longTaskMs)} |`,
    )
  }
  if (summary.failures.length) {
    lines.push('', '## Failed runs', '')
    for (const failure of summary.failures)
      lines.push(`- ${failure.scenario} / ${failure.project} #${failure.run}: ${failure.error}`)
  }
  lines.push(
    '',
    '## Cause evidence (median [min–max])',
    '',
    '| scenario | project | max mounted step | longest frame ms | blank frames | blank during input | unmounted in view at rest | observer rebuilds | mass resizes | deferred reconciles | jitter flips |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  )
  for (const entry of summary.results) {
    if (!entry.aggregate) continue
    const n = entry.aggregate.numbers
    lines.push(
      `| ${entry.scenario} | ${entry.project} | ${cell(n.maxMountedStep)} | ${cell(n.longestFrameMs)} | ${cell(n.blankFrames)} | ${cell(n.blankFramesDuringInput)} | ${cell(n.unmountedInViewAtRest)} | ${cell(n.observerRebuilds)} | ${cell(n.massResizes)} | ${cell(n.deferredReconciles)} | ${cell(n.jitterFlips)} |`,
    )
  }
  lines.push(
    '',
    '## Rows on screen (POD-9198, median [min–max])',
    '',
    'Hole frames: frames where two rows next to each other on screen have transcript rows missing between them (rows folded into a run excepted). Apart px: the largest change between frames in the gap between two rows next to each other on screen, i.e. rows inserted between them.',
    '',
    '| scenario | project | hole frames | most rows missing | apart max px | apart frames |',
    '| --- | --- | --- | --- | --- | --- |',
  )
  for (const entry of summary.results) {
    if (!entry.aggregate) continue
    const n = entry.aggregate.numbers
    lines.push(
      `| ${entry.scenario} | ${entry.project} | ${cell(n.holeFrames)} | ${cell(n.holeMaxRows)} | ${cell(n.apartMaxPx)} | ${cell(n.apartFrames)} |`,
    )
    for (const run of entry.aggregate.holes.slice(0, 5))
      lines.push(
        `|  | run ${run.run} | ${run.firstHole ? `first at ${run.firstHole.t} ms (${run.firstHole.phase}): ${run.firstHole.at}` : ''} || ${run.worstApart ? `worst at ${run.worstApart.t} ms (${run.worstApart.phase}): ${run.worstApart.at}` : ''} ||`,
      )
  }
  lines.push(
    '',
    '## Plain measure next to the metric (POD-9025, median [min–max])',
    '',
    'Plain: per gesture, the reader row’s movement on screen plus the reader’s own input (wheel deltas, finger travel, scripted scroll), no anchoring model; frames without input as is. Gestures with keys, drags, flings, an edge clamp or a lost row are not measurable. Gap: the largest difference between a gesture’s plain value and the metric’s signed sum over the same frames.',
    '',
    '| scenario | project | metric sum px | plain sum px | metric max px | plain max px | gestures measured | not measurable | gap px |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  )
  for (const entry of summary.results) {
    if (!entry.aggregate) continue
    const n = entry.aggregate.numbers
    lines.push(
      `| ${entry.scenario} | ${entry.project} | ${cell(n.unexplainedSumPx)} | ${cell(n.plainSumPx)} | ${cell(n.unexplainedMaxPx)} | ${cell(n.plainMaxPx)} | ${cell(n.plainGestures)} | ${cell(n.plainUnmeasured)} | ${cell(n.plainVsMetricMaxPx)} |`,
    )
  }
  lines.push('', '## Controller writes during reader input, by reason (median [min–max])', '')
  for (const entry of summary.results) {
    if (!entry.aggregate) continue
    const writes = Object.entries(entry.aggregate.writesDuringInput)
      .map(([reason, value]) => `${reason}: ${cell(value)}`)
      .join('; ')
    lines.push(`- ${entry.scenario} / ${entry.project}: ${writes || 'none'}`)
  }
  lines.push('', '## Scenario outcomes', '')
  for (const entry of summary.results) {
    if (!entry.aggregate) continue
    const outcomes = Object.entries(entry.aggregate.outcomes)
      .map(
        ([key, value]) =>
          `${key}: ${typeof value === 'object' && value && 'median' in value ? cell(value as ReturnType<typeof summarize>) : JSON.stringify(value)}`,
      )
      .join('; ')
    if (outcomes) lines.push(`- ${entry.scenario} / ${entry.project}: ${outcomes}`)
    if (entry.note) lines.push(`  - * ${entry.note}`)
    if (entry.aggregate.errors.length)
      lines.push(`  - page errors: ${entry.aggregate.errors.join(' | ')}`)
  }
  return `${lines.join('\n')}\n`
}

interface Summary {
  revision: { head: string; dirty: boolean }
  rows: number
  seed: number
  pageDelay: number
  runs: number
  trace: boolean
  host: string
  browsers: Record<string, string>
  results: {
    scenario: string
    project: ProjectName
    input?: InputKind
    note?: string
    unsupported?: string
    aggregate?: ReturnType<typeof aggregate>
  }[]
  anchorProbe?: Record<string, unknown>
  failures: { scenario: string; project: ProjectName; run: number; error: string }[]
}

// ---------------------------------------------------------------- main
function select<T extends string>(value: string, all: readonly T[], groupOf?: (name: T) => string) {
  if (value === 'all') return [...all]
  const wanted = value.split(',')
  const chosen = all.filter(
    (name) => wanted.includes(name) || wanted.includes(groupOf?.(name) ?? ''),
  )
  if (!chosen.length) throw new Error(`Nothing matches ${value}; choose from ${all.join(', ')}`)
  return chosen
}

/**
 * `--from <dir>[,<dir>…]`: no browser. Re-derives every run's metrics from the saved
 * timelines (after a metric change) and merges result folders of the same row count
 * (say one per VM) into one summary under --out.
 */
async function recompute(dirs: string[]) {
  const { readdir } = await import('node:fs/promises')
  const sources = await Promise.all(
    dirs.map(async (dir) => ({
      dir,
      summary: JSON.parse(await readFile(join(dir, 'summary.json'), 'utf8')) as Summary,
    })),
  )
  const first = sources[0]!.summary
  for (const { dir, summary } of sources)
    if (summary.rows !== first.rows || summary.seed !== first.seed)
      throw new Error(`${dir}: rows/seed differ from ${sources[0]!.dir}`)
  const merged: Summary = {
    ...first,
    host: [...new Set(sources.map((source) => source.summary.host))].join(', '),
    revision: first.revision,
    runs: Math.max(...sources.map((source) => source.summary.runs)),
    browsers: Object.assign({}, ...sources.map((source) => source.summary.browsers)),
    anchorProbe: Object.assign({}, ...sources.map((source) => source.summary.anchorProbe ?? {})),
    failures: sources.flatMap((source) => source.summary.failures ?? []),
    results: [],
  }
  for (const { dir, summary } of sources) {
    if (summary.revision.head !== first.revision.head)
      console.log(`warning: ${dir} was recorded at ${summary.revision.head}`)
    for (const entry of summary.results) {
      if (entry.unsupported) {
        merged.results.push(entry)
        continue
      }
      const folder = join(dir, 'timelines', entry.project)
      const files = (await readdir(folder)).filter((file) =>
        new RegExp(`^${entry.scenario}-\\d+\\.json$`).test(file),
      )
      const records: RunRecord[] = []
      for (const file of files) {
        const record = JSON.parse(await readFile(join(folder, file), 'utf8')) as RunRecord
        record.metrics = runMetrics(record.timeline)
        records.push(record)
        await mkdir(join(out, 'timelines', entry.project), { recursive: true })
        await writeFile(join(out, 'timelines', entry.project, file), JSON.stringify(record))
      }
      merged.results.push({ ...entry, aggregate: aggregate(records) })
    }
  }
  await writeFile(join(out, 'summary.json'), JSON.stringify(merged, null, 2))
  await writeFile(join(out, 'summary.md'), markdown(merged))
  console.log(`Wrote ${join(out, 'summary.md')}`)
}

async function main() {
  if (option('from', '')) return recompute(option('from', '').split(','))
  const scenarioNames = select(
    option('scenario', 'all'),
    Object.keys(SCENARIOS),
    (name) => SCENARIOS[name]!.group,
  )
  const projectNames = select(option('project', 'all'), Object.keys(PROJECTS) as ProjectName[])
  const built = await stat(join(buildDir, 'test/chat-scroll-recording.browser.html')).catch(
    () => null,
  )
  if (flag('build') || !built) await build()
  if (flag('build-only')) return
  const revision = JSON.parse(await readFile(join(buildDir, 'revision.json'), 'utf8'))
  await mkdir(join(out, 'timelines'), { recursive: true })
  const { server, origin } = await serve()
  const summary: Summary = {
    revision,
    rows,
    seed,
    pageDelay,
    runs,
    trace,
    host: (await import('node:os')).hostname(),
    browsers: {},
    results: [],
    failures: [],
  }
  const failures = summary.failures
  try {
    for (const project of projectNames) {
      const spec = PROJECTS[project]
      const browser =
        spec.engine === 'chromium'
          ? await chromium.launch({
              args: ['--no-sandbox', '--disable-dev-shm-usage'],
              // Headless Chromium hides scrollbars by default; the desktop feed has one.
              ignoreDefaultArgs: project === 'chromium-desktop' ? ['--hide-scrollbars'] : [],
            })
          : // A host without WebKit's system libraries can point this at a launcher
            // that adds user-local copies (see chat-scroll-recording.md).
            await webkit.launch({
              executablePath: process.env.PODIUM_WEBKIT_EXECUTABLE || undefined,
            })
      summary.browsers[project] = `${spec.engine} ${browser.version()}`
      console.log(`${project}: ${summary.browsers[project]}`)
      try {
        if (flag('anchor-probe') || option('scenario', 'all') === 'all')
          try {
            const context = await browser.newContext({ ...spec.device })
            const page = await context.newPage()
            await page.goto(`${origin}/test/chat-scroll-recording.browser.html?selfcheck=1`)
            await page.waitForFunction(() => (window as any).__chatScroll?.ready())
            const probe = await page.evaluate(() => (window as any).__chatScroll.anchorProbe())
            summary.anchorProbe = { ...summary.anchorProbe, [project]: probe }
            console.log(`${project} overflow-anchor`, JSON.stringify(probe))
            await context.close()
          } catch (error) {
            console.log(`${project} overflow-anchor probe failed: ${error}`)
          }
        for (const name of scenarioNames) {
          const scenario = SCENARIOS[name]!
          const unsupported = scenario.unsupported?.[project]
          if (unsupported) {
            summary.results.push({ scenario: name, project, unsupported })
            console.log(`${name} ${project}: not covered (${unsupported})`)
            continue
          }
          const records: RunRecord[] = []
          for (let run = 1; run <= runs; run += 1) {
            const started = Date.now()
            let record: RunRecord
            try {
              record = await runOnce(browser, origin, name, scenario, project, run)
            } catch (error) {
              const message = String((error as Error)?.message ?? error).split('\n')[0]!
              console.log(`${name} ${project} #${run}: FAILED ${message}`)
              failures.push({ scenario: name, project, run, error: message })
              continue
            }
            records.push(record)
            await mkdir(join(out, 'timelines', project), { recursive: true })
            await writeFile(
              join(out, 'timelines', project, `${name}-${run}.json`),
              JSON.stringify(record),
            )
            const m = record.metrics
            console.log(
              `${name} ${project} #${run} ${Math.round((Date.now() - started) / 1000)}s: unexplained ${m.unexplainedSumPx}px (max ${m.unexplainedMaxPx}), lost ${m.readerRowLost}, >16.7 ${m.over16}/${m.scrollFrames}, >50 ${m.over50}, p95 ${m.p95FrameMs}ms, mounted ${m.peakMounted}/${m.peakTotal} ${JSON.stringify(record.outcome)}${record.errors.length ? ` errors: ${record.errors.slice(0, 2).join(' | ')}` : ''}`,
            )
          }
          if (!records.length) {
            summary.results.push({ scenario: name, project, unsupported: 'every run failed' })
            continue
          }
          summary.results.push({
            scenario: name,
            project,
            input: spec.input,
            note: scenario.notes?.[project],
            aggregate: aggregate(records),
          })
          await writeFile(join(out, 'summary.json'), JSON.stringify(summary, null, 2))
          await writeFile(join(out, 'summary.md'), markdown(summary))
        }
      } finally {
        await browser.close()
      }
    }
  } finally {
    server.close()
  }
  await writeFile(join(out, 'summary.json'), JSON.stringify(summary, null, 2))
  await writeFile(join(out, 'summary.md'), markdown(summary))
  console.log(`Wrote ${join(out, 'summary.md')}`)
}

await main()
