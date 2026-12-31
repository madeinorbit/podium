/**
 * The chat scroll recording page (POD-9015). The production ChatView, TranscriptFeed,
 * scroll controller, windowing and paging run over a generated transcript; only
 * the data source is stubbed. `apps/web/harness/chat-scroll-recording.ts` builds
 * this page in production mode and drives it.
 *
 * Query: rows (default 5000), seed (default 9015), pageDelay ms (default 300),
 * trace=0 to leave the controller's trace level alone, selfcheck=1 for the plain
 * scroller that proves the metric. late=N (POD-9195): the server holds only the newest
 * items, about N of them from the start of a turn, until `arriveHistory()`.
 */
import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider } from '@podium/client-core/react'
import { setTranscriptAnchoringForTests } from '@podium/client-core/react/transcript-scroll'
import type { TranscriptFollowEvent } from '@podium/client-core/transcript'
import { addSink, type LogRecord, setNamespaceLevel } from '@podium/logger'
import type { TranscriptItem } from '@podium/model/browser'
import { asSessionId, asUserId } from '@podium/model/browser'
import { type JSX, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { attachWorklistPool } from '../src/app/store-worklist-pool'
import { ChatView } from '../src/features/chat/ChatView'
import { transcriptGeometry } from '../src/features/chat/TranscriptWindow'
import { createRecorder, type Recorder } from './chat-scroll-recorder'
import { generateShortLastTurn, generateTranscript, seededRandom } from './chat-scroll-transcript'
import { createHeaderFixture } from './header-fixture'
import '../src/index.css'
import '../src/styles.css'
// POD-9025 font-swap: a real late font for the transcript's Latin text.
import monoLatin from '@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2?url'

const params = new URLSearchParams(location.search)
const rows = Number(params.get('rows') ?? 5000)
const seed = Number(params.get('seed') ?? 9015)
let pageDelay = Number(params.get('pageDelay') ?? 300)
const trace = params.get('trace') !== '0'
const late = Number(params.get('late') ?? 0)
const selfCheck = params.get('selfcheck') === '1'
// POD-9198: the chat pane's width at open (0: the whole page), as a split
// layout gives it in the app.
const paneWidth = Number(params.get('paneWidth') ?? 0)
const lastTurnRows = Number(params.get('lastTurnRows') ?? 0)
// POD-9605: so many long turns above a last turn shorter than the pane.
const shortLastTurn = Number(params.get('shortLastTurn') ?? 0)
// POD-9023: 'off' runs the controller's fallback (no browser anchoring) on an
// engine that anchors, as on Safari before 27; 'on' forces it. Default: detect.
const anchoringParam = params.get('anchoring')
if (anchoringParam === 'off' || anchoringParam === 'on')
  setTranscriptAnchoringForTests(anchoringParam === 'on')

const nextFrame = () => new Promise<number>((done) => requestAnimationFrame(done))
const frames = async (count: number) => {
  for (let n = 0; n < count; n += 1) await nextFrame()
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** Pane state the runner changes: hide/show, width, and mounting the chat
 *  (an unmounted chat remembers where its reader was, as an evicted panel). */
const pane = { active: true, hidden: false, narrowBy: 0, mounted: true }
const paneListeners = new Set<() => void>()
let paneVersion = 0
function setPane(patch: Partial<typeof pane>) {
  Object.assign(pane, patch)
  paneVersion += 1
  for (const listener of paneListeners) listener()
}
function usePane() {
  useSyncExternalStore(
    (listener) => {
      paneListeners.add(listener)
      return () => paneListeners.delete(listener)
    },
    () => paneVersion,
  )
  return pane
}

const feedScroller = () => document.querySelector<HTMLElement>('[data-feed-scroller]')
/** A scripted reader scroll, with the distance it actually moved. The read before
 *  it settles any pending layout (and the browser's anchoring adjustment), so the
 *  difference is the reader's scroll alone: the metrics use it in place of the
 *  browser-applied scroll, which also holds anchoring adjustments. */
function scriptedScroll(scroller: HTMLElement, step: number): void {
  const before = scroller.scrollTop
  scroller.scrollBy(0, step)
  recorder.mark('scripted scroll', { applied: scroller.scrollTop - before })
}
const selfScroller = () => document.querySelector<HTMLElement>('[data-selfcheck-scroller]')
const recorder: Recorder = createRecorder({
  scroller: () => (selfCheck ? selfScroller() : feedScroller()),
  rowAttribute: 'data-transcript-row',
  shellAttribute: 'data-transcript-placeholder',
  anchorAttribute: 'data-reading-anchor',
  indexAttribute: 'data-transcript-index',
  foldedAttribute: 'data-transcript-folded',
})

if (trace) {
  // Raise the controller's own trace through the logger; no product change.
  setNamespaceLevel('client-core:transcript-scroll', 'trace')
  addSink({
    name: 'chat-scroll-recording',
    minLevel: 'trace',
    write(record: LogRecord) {
      if (record.ns !== 'client-core:transcript-scroll') return
      recorder.event(record.msg.replace(/^transcript scroll: /, ''), record)
    },
  })
}

/** Common helpers the runner calls on either page. */
const activeScroller = () => (selfCheck ? selfScroller() : feedScroller())

/** What a row holds, coarsely, for the remount log (POD-9017). */
function rowKind(row: HTMLElement): string {
  const parts: string[] = []
  if (row.querySelector('[data-turn-fold]')) parts.push('turn-line')
  else if (row.querySelector('[data-operator-prompt="true"]')) parts.push('prompt')
  else if (row.querySelector('[data-system-kind="compaction"]')) parts.push('compaction')
  else if (row.querySelector('.tl-answer')) parts.push('answer')
  else if (row.querySelector('[data-transcript-run-toggle]')) parts.push('tools')
  else if (row.querySelector('.tl-say')) parts.push('narration')
  else parts.push(row.firstElementChild?.classList[0] ?? 'row')
  if (row.querySelector('.transcript-daymark')) parts.push('day')
  if (row.querySelector('img')) parts.push('img')
  if (row.querySelector('pre, code')) parts.push('code')
  if (row.querySelector('table')) parts.push('table')
  return parts.join('+')
}

/** Every shell → rich remount while recording: the shell's height, the rich
 *  row's height at its first layout, and 500 ms later (POD-9017 cause 2). */
const remountLog = (() => {
  let on = false
  const shellHeight = new Map<string, number>()
  const log: { key: string; kind: string; shell: number; first: number; later?: number }[] = []
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      const row = record.target as HTMLElement
      const key = row.dataset.transcriptRow
      if (!key) continue
      const shell = row.hasAttribute('data-transcript-placeholder')
      if (shell && record.oldValue === null) {
        shellHeight.set(key, Number.parseFloat(row.style.height) || 0)
        continue
      }
      if (shell || record.oldValue === null || !on) continue
      const before = shellHeight.get(key)
      if (before === undefined) continue
      const entry: (typeof log)[number] = {
        key,
        kind: rowKind(row),
        shell: before,
        first: row.getBoundingClientRect().height,
      }
      log.push(entry)
      setTimeout(() => {
        if (row.isConnected && !row.hasAttribute('data-transcript-placeholder'))
          entry.later = row.getBoundingClientRect().height
      }, 500)
    }
  })
  observer.observe(document.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: ['data-transcript-placeholder'],
    attributeOldValue: true,
  })
  return {
    start() {
      on = true
      log.length = 0
    },
    /** Totals and the rows whose height differed, by kind. */
    summary() {
      on = false
      const changed = (value: number | undefined, shell: number) =>
        value !== undefined && Math.abs(value - shell) >= 0.5
      const kinds: Record<string, { n: number; first: number; later: number; maxDiff: number }> = {}
      let maxDiff = 0
      for (const entry of log) {
        const kind = kinds[entry.kind] ?? { n: 0, first: 0, later: 0, maxDiff: 0 }
        kinds[entry.kind] = kind
        kind.n += 1
        const diff = Math.max(
          Math.abs(entry.first - entry.shell),
          entry.later === undefined ? 0 : Math.abs(entry.later - entry.shell),
        )
        if (changed(entry.first, entry.shell)) kind.first += 1
        if (changed(entry.later, entry.shell)) kind.later += 1
        kind.maxDiff = Math.max(kind.maxDiff, Math.round(diff * 10) / 10)
        maxDiff = Math.max(maxDiff, diff)
      }
      return {
        remounts: log.length,
        remountsChangedFirst: log.filter((entry) => changed(entry.first, entry.shell)).length,
        remountsChangedLater: log.filter((entry) => changed(entry.later, entry.shell)).length,
        remountMaxDiff: Math.round(maxDiff * 10) / 10,
        remountKinds: Object.fromEntries(
          Object.entries(kinds).filter(([, kind]) => kind.first > 0 || kind.later > 0),
        ),
        remountSamples: log
          .filter((entry) => changed(entry.first, entry.shell) || changed(entry.later, entry.shell))
          .slice(0, 8),
      }
    },
  }
})()

/** The window's offset table against real rects, for 20 rows spread over the
 *  loaded transcript (POD-9017): the largest disagreement in px. */
function tableCheck(scroller: HTMLElement) {
  const layout = transcriptGeometry(scroller)?.read()
  if (!layout) return null
  const box = scroller.getBoundingClientRect()
  const count = layout.keys.length
  let maxError = 0
  let worst: string | null = null
  for (let sample = 0; sample < 20; sample++) {
    const at = Math.min(count - 1, Math.round((sample * (count - 1)) / 19))
    const node = layout.node(at)
    if (!node) continue
    const rect = node.getBoundingClientRect()
    const error = Math.max(
      Math.abs(rect.top - box.top + scroller.scrollTop - layout.top(at)),
      Math.abs(rect.height - layout.height(at)),
    )
    if (error > maxError) {
      maxError = error
      worst = layout.keys[at] ?? null
    }
  }
  return {
    tableMaxError: Math.round(maxError * 100) / 100,
    tableWorst: worst,
    staleShells: layout.stale,
  }
}

/** Why a rich row far outside the window is still mounted (POD-9017). */
function retainedBecause(row: HTMLElement): string {
  if (row.contains(document.activeElement)) return 'focus'
  const selection = document.getSelection()
  if (selection && !selection.isCollapsed && selection.rangeCount)
    if (selection.getRangeAt(0).intersectsNode(row)) return 'selection'
  if (row.querySelector('[data-transcript-retain]')) return 'retain'
  if (row.querySelector('[aria-expanded="true"]:not([data-transcript-run-toggle])'))
    return 'expanded'
  if (row.querySelector('[data-open="true"]:not([data-transcript-run-view])')) return 'open'
  if (row.querySelector('dialog[open], details[open]')) return 'details'
  if ([...row.querySelectorAll('img')].some((image) => !image.complete)) return 'image'
  return 'none'
}
const common = {
  recorder,
  frames,
  sleep,
  /** The row under the probe line now: key and viewport offset. */
  readerRow(): { key: string; top: number } | null {
    const scroller = activeScroller()
    if (!scroller || scroller.clientHeight === 0) return null
    const box = scroller.getBoundingClientRect()
    for (const offset of [0, 3, -3, 8, -8, 16, -16, 32, -32]) {
      const row = document
        .elementFromPoint(box.left + box.width / 2, box.top + scroller.clientHeight * 0.4 + offset)
        ?.closest<HTMLElement>('[data-transcript-row]')
      if (row && scroller.contains(row))
        return { key: row.dataset.transcriptRow!, top: row.getBoundingClientRect().top - box.top }
    }
    return null
  },
  /** A row's viewport offset by key; null when it is not in the DOM. */
  rowOffset(key: string): number | null {
    const scroller = activeScroller()
    const row = scroller?.querySelector<HTMLElement>(`[data-transcript-row="${CSS.escape(key)}"]`)
    if (!scroller || !row) return null
    return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  },
  /** Touch scrolling by script for engines without compositor input
   *  (WebKit phone emulation): touch events for the controller's intent
   *  listeners, and the movement applied per frame as the browser would. */
  async emulateTouch(dy: number, durationMs: number, momentum = false) {
    const scroller = selfCheck ? selfScroller() : feedScroller()
    if (!scroller) throw new Error('No scroller')
    const box = scroller.getBoundingClientRect()
    const x = box.left + box.width / 2
    let y = box.top + box.height / 2
    // Playwright's WebKit (WPE) has no Touch constructor, so `new Touch` throws
    // there; it then gets a plain Event carrying a `touches` list, which is all
    // the scroll controller's touch listeners read. `kind` reports which was used.
    let kind: 'TouchEvent' | 'Event' | 'none' = 'none'
    const touch = (type: string) => {
      const list =
        type === 'touchend' ? [] : [{ identifier: 1, target: scroller, clientX: x, clientY: y }]
      try {
        const point = new Touch({ identifier: 1, target: scroller, clientX: x, clientY: y })
        scroller.dispatchEvent(
          new TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            touches: type === 'touchend' ? [] : [point],
            changedTouches: [point],
          }),
        )
        kind = 'TouchEvent'
      } catch {
        const event = new Event(type, { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'touches', { value: list })
        Object.defineProperty(event, 'changedTouches', { value: list })
        scroller.dispatchEvent(event)
        kind = 'Event'
      }
    }
    // iOS fires scrollend once, when the finger is up and momentum has ended;
    // each scripted step would fire its own. Hold those back for the gesture.
    const swallow = (event: Event) => event.stopImmediatePropagation()
    window.addEventListener('scrollend', swallow, true)
    touch('touchstart')
    const started = performance.now()
    let moved = 0
    let velocity = 0
    let last = started
    while (performance.now() - started < durationMs) {
      const now = await nextFrame()
      const target = (dy * Math.min(1, (performance.now() - started) / durationMs)) | 0
      const step = target - moved
      velocity = step / Math.max(1, now - last)
      last = now
      // A finger moves with the content: scrolling up drags down by as much.
      y -= step
      touch('touchmove')
      scriptedScroll(scroller, step)
      moved = target
    }
    touch('touchend')
    if (momentum) {
      // A decaying flick after the finger lifts, as iOS momentum would.
      while (Math.abs(velocity) > 0.05) {
        const now = await nextFrame()
        const elapsed = Math.max(1, now - last)
        last = now
        scriptedScroll(scroller, velocity * elapsed)
        velocity *= 0.95 ** (elapsed / 16.7)
      }
    }
    await nextFrame()
    window.removeEventListener('scrollend', swallow, true)
    scroller.dispatchEvent(new Event('scrollend'))
    return { touchEvent: kind, moved }
  },
  /** POD-9023: does this engine implement CSS overflow-anchor? Feature check and
   *  three behaviours in a plain scroller with no script repair. */
  async anchorProbe() {
    // One plain scroller per setting. Rows above the reader carry text that wraps,
    // so a width change reflows them. `none` is set from script, as the scroll
    // controller sets it on the feed.
    const probe = async (anchor: 'auto' | 'none') => {
      const host = document.createElement('div')
      host.style.cssText =
        'position:fixed;left:0;top:0;width:360px;height:400px;overflow-y:auto;z-index:99999;background:#fff;font:14px/20px sans-serif'
      host.style.overflowAnchor = anchor
      const rowsInProbe: HTMLElement[] = []
      for (let n = 0; n < 120; n += 1) {
        const row = document.createElement('div')
        row.style.cssText = 'min-height:50px;border-bottom:1px solid #ccc'
        row.textContent =
          n < 60 ? `row ${n} ${'words that wrap when the column narrows '.repeat(2)}` : `row ${n}`
        host.append(row)
        rowsInProbe.push(row)
      }
      document.body.append(host)
      const readerTop = () =>
        rowsInProbe[70]!.getBoundingClientRect().top - host.getBoundingClientRect().top
      const run = async (label: string, change: () => void) => {
        host.style.width = '360px'
        await frames(2)
        host.scrollTop = rowsInProbe[70]!.offsetTop - 100
        await frames(2)
        const before = { scrollTop: host.scrollTop, reader: readerTop() }
        change()
        await frames(3)
        const after = { scrollTop: host.scrollTop, reader: readerTop() }
        return {
          label,
          scrollTopDelta: Math.round(after.scrollTop - before.scrollTop),
          readerMoved: Math.round(after.reader - before.reader),
          held: Math.abs(after.reader - before.reader) < 1,
        }
      }
      const results = [
        await run('prepend 200px as first child', () => {
          const extra = document.createElement('div')
          extra.style.height = '200px'
          host.prepend(extra)
        }),
        await run('insert 120px above the viewport (mid list)', () => {
          const extra = document.createElement('div')
          extra.style.height = '120px'
          rowsInProbe[20]!.before(extra)
        }),
        await run('grow a row above the viewport by 80px', () => {
          rowsInProbe[30]!.style.minHeight = '130px'
        }),
        await run('narrow the scroller 360 → 240px (rows above rewrap)', () => {
          host.style.width = '240px'
        }),
      ]
      const computed = getComputedStyle(host).overflowAnchor
      host.remove()
      return { setting: anchor, computedOverflowAnchor: computed ?? null, results }
    }
    return {
      userAgent: navigator.userAgent,
      supports: CSS.supports('overflow-anchor', 'auto'),
      supportsNone: CSS.supports('overflow-anchor', 'none'),
      // `auto`: the browser should hold the reader (held: true).
      // `none`: the browser must leave scrollTop alone (scrollTopDelta 0, held: false).
      auto: await probe('auto'),
      none: await probe('none'),
    }
  },
}

function SelfCheckPage(): JSX.Element {
  // Rows of mixed height in a plain scroller. Browser anchoring is off, so an
  // injected shift stays visible, exactly what the metric must report.
  const random = seededRandom(seed)
  const heights = Array.from({ length: 300 }, () => 30 + Math.floor(random() * 120))
  return (
    <div
      data-selfcheck-scroller=""
      // Focusable, so page keys scroll it (POD-9025 key injections).
      tabIndex={-1}
      style={{ height: '100dvh', overflowY: 'auto', overflowAnchor: 'none', outline: 'none' }}
    >
      {heights.map((height, n) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: static synthetic rows.
          key={n}
          data-transcript-row={`s-${n}`}
          style={{ height, borderBottom: '1px solid #8884', padding: 4, font: '12px sans-serif' }}
        >
          Self-check row {n}
        </div>
      ))}
    </div>
  )
}

function installSelfCheck() {
  const root = createRoot(document.getElementById('root')!)
  root.render(<SelfCheckPage />)
  Object.assign(window, {
    __chatScroll: {
      ...common,
      ready: () => Boolean(selfScroller()?.querySelector('[data-transcript-row="s-299"]')),
      scroller: selfScroller,
      /** Insert `px` of height above the reader row: two rows above it (inside the
       *  viewport), or, with `aboveViewport`, before the last row wholly above the
       *  viewport top, where browser anchoring can compensate, or (`'reader'`)
       *  right before the reader row, below any row the browser anchors. */
      inject(px: number, aboveViewport: boolean | 'reader' = false) {
        const scroller = selfScroller()!
        const box = scroller.getBoundingClientRect()
        const hit = document
          .elementFromPoint(box.left + box.width / 2, box.top + scroller.clientHeight * 0.4)
          ?.closest<HTMLElement>('[data-transcript-row]')
        const above =
          aboveViewport === 'reader'
            ? hit
            : aboveViewport
              ? [...scroller.querySelectorAll<HTMLElement>('[data-transcript-row]')]
                  .filter((row) => row.getBoundingClientRect().bottom < box.top)
                  .at(-1)
              : hit?.previousElementSibling?.previousElementSibling
        if (!above) throw new Error('No row above the reader')
        const spacer = document.createElement('div')
        spacer.style.height = `${px}px`
        spacer.dataset.injected = ''
        // A row of its own, so the probe that lands on it still finds a row.
        spacer.dataset.transcriptRow = `injected-${scroller.querySelectorAll('[data-injected]').length}`
        above.before(spacer)
      },
      /** POD-9025: inject `px` after `delayMs`, while the runner's input is under
       *  way, and mark the moment. */
      injectLater(options: { px: number; delayMs: number; where: boolean | 'reader' }) {
        setTimeout(() => {
          ;(window as any).__chatScroll.inject(options.px, options.where)
          recorder.mark('injected', { where: String(options.where) })
        }, options.delayMs)
      },
      /** Put the plain scroller at `top` and give it keyboard focus. */
      async place(top: number) {
        const scroller = selfScroller()!
        scroller.focus({ preventScroll: true })
        scroller.scrollTop = top
        await frames(3)
        return scroller.scrollTop
      },
      setAnchoring(on: boolean) {
        selfScroller()!.style.overflowAnchor = on ? 'auto' : 'none'
      },
    },
  })
}

function installChat() {
  const generated =
    shortLastTurn > 0
      ? generateShortLastTurn(shortLastTurn, 110)
      : generateTranscript({
          rows,
          seed,
          origin: location.origin,
          ...(lastTurnRows > 0 ? { lastTurnRows } : {}),
        })
  let items: TranscriptItem[] = generated.items
  const turnStarts = new Set(generated.turnStarts)
  // POD-9195: the index below which the machine has not sent its items yet.
  let missingBelow =
    late > 0 ? (generated.turnStarts.findLast((start) => start <= items.length - late) ?? 0) : 0
  const fixture = createHeaderFixture(20)
  const id = asSessionId('synthetic-session-0')
  const listeners = new Set<(event: TranscriptFollowEvent) => void>()
  const errors: string[] = []
  const reads: {
    t: number
    anchor: string | null
    start: number
    count: number
    startsInsideTurn: boolean
  }[] = []
  let minServed = items.length
  const indexOf = (cursor: string) => Number(cursor.slice(2))
  Object.assign(fixture.api, {
    messages: { records: { query: async () => ({ records: [] }) } },
    sessions: {
      transcriptRead: {
        query: async (request: {
          anchor?: string
          direction: 'before' | 'after'
          limit: number
        }) => {
          if (request.direction === 'after') {
            const from = request.anchor ? indexOf(request.anchor) + 1 : items.length
            return { items: items.slice(from), hasMore: false, tail: items.at(-1)?.cursor }
          }
          if (request.anchor !== undefined && pageDelay > 0) await sleep(pageDelay)
          const end = request.anchor ? indexOf(request.anchor) : items.length
          const start = Math.max(missingBelow, end - request.limit)
          const page = items.slice(start, end)
          if (request.limit > 1) {
            minServed = Math.min(minServed, start)
            reads.push({
              t: performance.now(),
              anchor: request.anchor ?? null,
              start,
              count: page.length,
              startsInsideTurn: start > 0 && !turnStarts.has(start),
            })
            recorder.mark('history read', { start, count: page.length })
          }
          return {
            items: page,
            hasMore: start > missingBelow,
            ...(late > 0 ? { historyState: missingBelow > 0 ? null : 'done' } : {}),
            head: page[0]?.cursor,
            tail: items.at(-1)?.cursor,
          }
        },
      },
    },
  })

  // A live tail: the last item grows on a timer and new items are appended.
  let hub: { emit(kind: string, ...payload: unknown[]): void } | null = null
  let streamTimers: ReturnType<typeof setInterval>[] = []
  let streamSeq = 0
  const random = seededRandom(seed + 1)
  const stream = {
    start(growMs = 100, appendMs = 800) {
      stream.stop()
      streamTimers = [
        setInterval(() => {
          const last = items.at(-1)!
          const grown = {
            ...last,
            text: `${last.text}${last.text ? ' ' : ''}streamed word ${++streamSeq}${streamSeq % 12 === 0 ? '\n\n' : ''}`,
          }
          items = [...items.slice(0, -1), grown]
          for (const listener of listeners) listener({ kind: 'items', items: [grown] })
        }, growMs),
        setInterval(() => {
          const index = items.length
          const tool = random() < 0.5
          const next = {
            id: `r-${index}`,
            cursor: `c-${index}`,
            ts: new Date().toISOString(),
            role: tool ? 'tool' : 'assistant',
            text: tool ? '' : 'Live narration.',
            ...(tool
              ? { toolName: 'Bash', toolInput: 'git status --short', toolResult: 'ok' }
              : {}),
          } as TranscriptItem
          items = [...items, next]
          for (const listener of listeners) listener({ kind: 'items', items: [next] })
        }, appendMs),
      ]
    },
    stop() {
      for (const timer of streamTimers) clearInterval(timer)
      streamTimers = []
    },
  }

  /** One live turn as the server delivers it (POD-9066): a prompt, narration and
   *  an answer that stream through turn-preview frames and then land on the
   *  transcript under the same identity, tool calls that run in the preview
   *  before they land. The preview retires each landed item `retireMs` later, in
   *  its own frame, as a server retirement arrives after the item. */
  let turnEpoch = 0
  const turn = {
    async play(options: { tools?: number; retireMs?: number; wordMs?: number } = {}) {
      const { tools = 6, retireMs = 150, wordMs = 60 } = options
      stream.stop()
      if (!hub) throw new Error('No hub')
      const epoch = ++turnEpoch
      let seq = 0
      const preview = (previewItems: unknown[], done = false) =>
        hub!.emit('turnPreview', id, {
          type: 'turnPreview',
          sessionId: id,
          turnEpoch: epoch,
          seq: ++seq,
          items: previewItems,
          ...(done ? { done: true } : {}),
        })
      const nextId = () => `r-${items.length}`
      // Evidence: the most feed rows rendered at once under each landed item's
      // key while the preview still held it (2 = the preview seed duplicated it).
      const copies: Record<string, number> = {}
      const watch = async (key: string) => {
        for (let n = 0; n < 12; n += 1) {
          const count =
            feedScroller()?.querySelectorAll(`[data-transcript-row="${CSS.escape(key)}"]`).length ??
            0
          copies[key] = Math.max(copies[key] ?? 0, count)
          await nextFrame()
        }
      }
      const watches: Promise<void>[] = []
      // POD-9017: the preview row's height against the finished row that
      // replaces it, and how far the turn's prompt row moves on screen in the
      // frames around the hand-over (no text grows then: the reader follows).
      const handovers: Record<
        string,
        {
          preview: number | null
          landed: number | null
          shift: number
          reference: string | null
          moves: number[]
          netShift: number
          previewStillShown: number
        }
      > = {}
      const rowBox = (key: string) => {
        const scroller = feedScroller()
        const row = scroller?.querySelector<HTMLElement>(
          `[data-transcript-row="${CSS.escape(key)}"]`,
        )
        if (!scroller || !row) return null
        const rect = row.getBoundingClientRect()
        return { top: rect.top - scroller.getBoundingClientRect().top, height: rect.height }
      }
      // A painted row near the top of the viewport, above the landing row.
      const topRow = () => {
        const scroller = feedScroller()
        if (!scroller) return null
        const box = scroller.getBoundingClientRect()
        return (
          document
            .elementFromPoint(box.left + box.width / 2, box.top + 24)
            ?.closest<HTMLElement>('[data-transcript-row]')?.dataset.transcriptRow ?? null
        )
      }
      const handover = async (key: string, text: string) => {
        // The reader's row (at 40 %) is painted above the landing row while the
        // view follows the tail; the row across the top edge as a fallback.
        const reference =
          ((window as any).__chatScroll?.readerRow?.() as { key: string } | null)?.key ?? topRow()
        // The live preview block's own height (the seed row is a separate row).
        const previewBlock = feedScroller()?.querySelector<HTMLElement>('[data-turn-preview]')
        const entry = {
          preview: previewBlock?.getBoundingClientRect().height ?? null,
          landed: null as number | null,
          shift: 0,
          reference,
          // POD-9025: the reference row's per-frame moves over ~30 frames, past
          // the preview's retirement, and its net move. A hand-over that swaps
          // rows in one frame moves it once by (landed − preview); a frame that
          // shows both the landed row and the preview moves it there and back.
          moves: [] as number[],
          netShift: 0,
          previewStillShown: 0,
        }
        handovers[key] = entry
        const snippet = text.replace(/[`*_#-]/g, '').slice(0, 24)
        const first = reference ? rowBox(reference)?.top : undefined
        let last = first
        for (let n = 0; n < 30; n += 1) {
          await nextFrame()
          const top = reference ? rowBox(reference)?.top : undefined
          if (top !== undefined && last !== undefined) {
            const move = Math.round((top - last) * 100) / 100
            entry.shift = Math.max(entry.shift, Math.abs(move))
            if (move !== 0) entry.moves.push(move)
          }
          if (top !== undefined && first !== undefined)
            entry.netShift = Math.round((top - first) * 100) / 100
          // Frames in which the landed row and the preview block are both shown.
          const shown = feedScroller()?.querySelector('[data-turn-preview]')?.textContent ?? ''
          if (rowBox(key) && shown.includes(snippet)) entry.previewStillShown += 1
          last = top
        }
        entry.landed = rowBox(key)?.height ?? null
      }
      const land = (item: Partial<TranscriptItem>) => {
        const index = items.length
        const next = {
          ...item,
          id: `r-${index}`,
          cursor: `c-${index}`,
          ts: new Date().toISOString(),
        } as TranscriptItem
        items = [...items, next]
        for (const listener of listeners) listener({ kind: 'items', items: [next] })
        watches.push(watch(next.id))
        return next
      }
      // POD-9025: the preview streams real markdown, as an agent's answer does
      // (paragraphs, a list, inline code), so the preview row has a real
      // answer's height (about 150 px) when the finished row replaces it.
      const streamText = async (itemId: string, full: string) => {
        const words = full.split(' ')
        let text = ''
        for (let n = 0; n < words.length; n += 3) {
          text = words.slice(0, n + 3).join(' ')
          preview([{ kind: 'text', itemId, text }])
          await sleep(wordMs)
        }
        return full
      }
      const narrationMarkdown = `Checking the scroll controller for live turn ${epoch}: the reader stays on the row they read while \`loadOlder\` reveals a page above it, and the tail keeps following.`
      const answerMarkdown = [
        `Live turn ${epoch} is done. The transcript keeps the reader's row in place while older pages arrive, and following the tail resumes when the reader returns to it.`,
        '',
        '- The anchor row stays the row on the reading line.',
        '- A width change repairs the offset once the reader rests.',
        `- Paging reveals about one viewport per commit (\`PAGE_LIMIT\` ${160 + epoch}).`,
        '',
        'Nothing else changed; the tests for the window and the controller pass.',
      ].join('\n')
      recorder.mark('turn prompt', { epoch })
      land({ role: 'user', promptEntry: true, text: `Synthetic prompt for live turn ${epoch}.` })
      await sleep(400)
      const narration = nextId()
      const narrationText = await streamText(narration, narrationMarkdown)
      recorder.mark('turn narration lands', { id: narration })
      watches.push(handover(narration, narrationText))
      land({ role: 'assistant', text: narrationText })
      await sleep(retireMs)
      for (let n = 0; n < tools; n += 1) {
        const toolId = nextId()
        const call = {
          role: 'tool',
          text: '',
          toolName: 'Bash',
          toolInput: 'git status --short',
          toolUseId: `use-${toolId}`,
        } as const
        preview([
          {
            kind: 'running',
            itemId: toolId,
            item: {
              ...call,
              id: toolId,
              cursor: `c-${toolId.slice(2)}`,
              ts: new Date().toISOString(),
            },
          },
        ])
        await sleep(200)
        land({ ...call, toolResult: 'ok' })
        await sleep(retireMs)
      }
      const answer = nextId()
      const answerText = await streamText(answer, answerMarkdown)
      recorder.mark('turn answer lands', { id: answer })
      watches.push(handover(answer, answerText))
      land({ role: 'assistant', answer: true, text: answerText })
      await sleep(retireMs)
      preview([], true)
      land({ role: 'system', systemKind: 'duration', text: '', durationMs: 42_000 })
      recorder.mark('turn done', { epoch })
      await Promise.all(watches)
      const duplicated = Object.entries(copies)
        .filter(([, count]) => count > 1)
        .map(([key, count]) => `${key}×${count}`)
      return {
        narration,
        answer,
        duplicated: duplicated.join(' '),
        handovers,
        handoverShiftPx: Math.max(0, ...Object.values(handovers).map((entry) => entry.shift)),
      }
    },
  }

  function Pane(): JSX.Element {
    const state = usePane()
    return (
      <main style={{ height: '100dvh', display: 'flex' }}>
        <div
          data-chat-pane=""
          style={{
            height: '100%',
            width:
              paneWidth > 0
                ? `${paneWidth - state.narrowBy}px`
                : `calc(100% - ${state.narrowBy}px)`,
            display: state.hidden ? 'none' : 'flex',
            flexDirection: 'column',
          }}
        >
          {state.mounted && <ChatView sessionId={id} active={state.active} />}
        </div>
      </main>
    )
  }

  const root = createRoot(document.getElementById('root')!)
  document.documentElement.classList.add('dark')
  document.body.style.margin = '0'
  root.render(
    <StoreProvider
      principal={asClientPrincipal(asUserId('operator'))}
      config={{ httpOrigin: location.origin, wsClientUrl: 'ws://offline.invalid' }}
      api={fixture.api}
      networkEnabled={false}
      createReplicaFn={() => fixture.newReplica()}
      onFatalError={(error) => errors.push(String(error))}
      attachRuntime={(runtime) => {
        fixture.bindHub(runtime.services.connection.hub, undefined, runtime.live)
        // The hub's typed emit is private; the turn player raises turnPreview
        // frames through it as the socket would.
        hub = runtime.services.connection.hub as unknown as typeof hub
        fixture.publishMachines()
        runtime.services.connection.hub.followTranscript = (_id, _fromRev, listener) => {
          listeners.add(listener)
          return {
            refollow() {},
            close() {
              listeners.delete(listener)
            },
          }
        }
        return attachWorklistPool(runtime, (error) => errors.push(error.message))
      }}
    >
      <Pane />
    </StoreProvider>,
  )
  window.addEventListener('error', (event) => errors.push(event.message))

  /** Nudge the controller as a reader at the top would, until history from
   *  `targetIndex` is loaded and mounted, or the time runs out. Not recorded.
   *  By default it keeps nudging until the row count settles, which can load
   *  pages past the target (the baseline was recorded that way); `exact` stops
   *  nudging once the target is served. */
  async function preloadOlder(targetIndex: number, maxMs = 60_000, exact = false) {
    const started = performance.now()
    const stable = 0
    const lastTotal = -1
    // POD-9025: not recorded, so pages are served at once and the nudges come
    // as fast as rows mount. With 160-item pages and the recorded page delay
    // the loop ran out of time on every 5000-row setup.
    const recordedDelay = pageDelay
    pageDelay = 0
    try {
      return await preloadLoop(targetIndex, maxMs, exact, started, stable, lastTotal)
    } finally {
      pageDelay = recordedDelay
    }
  }
  async function preloadLoop(
    targetIndex: number,
    maxMs: number,
    exact: boolean,
    started: number,
    stable: number,
    lastTotal: number,
  ) {
    while (performance.now() - started < maxMs) {
      const scroller = feedScroller()!
      const total = scroller.querySelectorAll('[data-transcript-row]').length
      if (minServed <= targetIndex && total === lastTotal && ++stable >= 3) break
      if (total !== lastTotal) stable = 0
      lastTotal = total
      if (!exact || minServed > targetIndex) {
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }))
        scroller.scrollTop = 0
      }
      await sleep(30)
      await frames(2)
    }
    return { minServed, reads: reads.length, ms: performance.now() - started }
  }

  Object.assign(window, {
    __chatScroll: {
      ...common,
      generated: {
        rows: generated.estimatedRows,
        items: generated.items.length,
        nonLatinBefore: generated.nonLatinBefore,
        compactionAt: generated.compactionAt,
        turns: generated.turnStarts.length,
        lastTurnStart: generated.turnStarts.at(-1),
        imageCount: generated.imageCount,
      },
      ready: () =>
        listeners.size > 0 &&
        Boolean(feedScroller()?.querySelector('[data-transcript-row]')) &&
        (shortLastTurn > 0 ||
          (feedScroller()?.scrollHeight ?? 0) > (feedScroller()?.clientHeight ?? 0) + 200),
      scroller: feedScroller,
      errors: () => [...errors],
      stats: () => ({
        minServed,
        reads: reads.map((read) => ({ ...read })),
        items: items.length,
        rows: feedScroller()?.querySelectorAll('[data-transcript-row]').length ?? 0,
        fonts: [...document.fonts]
          .filter((face) => face.status === 'loaded')
          .map((face) => `${face.family} ${face.unicodeRange}`),
      }),
      /** A late font face for the transcript's Latin text: Geist Mono's file
       *  under the sans family name. Faces added to the set win over the CSS
       *  ones, so every mounted row rewraps, wider, when it has loaded. */
      async swapFont() {
        const face = new FontFace('Geist Variable', `url(${monoLatin})`, {
          weight: '100 900',
          unicodeRange: 'U+0-FF, U+131, U+152-153, U+2BB-2BC, U+2C6, U+2DA, U+2DC, U+2000-206F',
        })
        document.fonts.add(face)
        await face.load()
        return face.status
      },
      setPageDelay(ms: number) {
        pageDelay = ms
      },
      /** POD-9195: the machine has sent the older items; the session's record says so. */
      arriveHistory() {
        missingBelow = 0
        fixture.patch('session', id, { historyState: 'done' })
      },
      preloadOlder,
      /** Enter reading mode and put the reader at a fraction of the range. */
      async placeReader(fraction: number) {
        const scroller = feedScroller()!
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }))
        scroller.scrollTop = fraction * (scroller.scrollHeight - scroller.clientHeight)
        await frames(4)
        await sleep(400)
        return scroller.scrollTop
      },
      /** Put the item `index` (its row or the turn row that holds it) near the probe. */
      async placeRowNear(index: number) {
        const scroller = feedScroller()!
        const rowsInFeed = [...scroller.querySelectorAll<HTMLElement>('[data-transcript-row]')]
        const target =
          rowsInFeed.find((row) => {
            const match = /^r-(\d+)$/.exec(row.dataset.transcriptRow ?? '')
            return match && Number(match[1]) >= index
          }) ?? rowsInFeed[0]
        if (!target) return null
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }))
        const box = scroller.getBoundingClientRect()
        scroller.scrollTop +=
          target.getBoundingClientRect().top - box.top - scroller.clientHeight * 0.4
        await frames(4)
        await sleep(400)
        return target.dataset.transcriptRow
      },
      stream,
      turn,
      /** Rows intersecting the feed's viewport that are unmounted shells (blank
       *  space), and rich rows stranded far outside the window buffer. */
      unmountedInView() {
        const scroller = feedScroller()
        if (!scroller || scroller.clientHeight === 0) return null
        const box = scroller.getBoundingClientRect()
        const reach = scroller.clientHeight * 4
        const shells: string[] = []
        const stranded: string[] = []
        const strandedWhy: Record<string, number> = {}
        let inView = 0
        for (const row of scroller.querySelectorAll<HTMLElement>('[data-transcript-row]')) {
          const rect = row.getBoundingClientRect()
          const shell = row.hasAttribute('data-transcript-placeholder')
          if (rect.height > 0 && rect.bottom > box.top + 1 && rect.top < box.bottom - 1) {
            inView += 1
            if (shell) shells.push(row.dataset.transcriptRow!)
          } else if (!shell && (rect.bottom < box.top - reach || rect.top > box.bottom + reach)) {
            stranded.push(row.dataset.transcriptRow!)
            const why = retainedBecause(row)
            strandedWhy[why] = (strandedWhy[why] ?? 0) + 1
          }
        }
        return {
          unmountedInView: shells.length,
          inView,
          keys: shells.slice(0, 12),
          strandedRich: stranded.length,
          strandedKeys: stranded.slice(0, 12),
          strandedWhy,
          ...tableCheck(scroller),
        }
      },
      remounts: remountLog,
      setPane,
      composer: () => document.querySelector<HTMLTextAreaElement>('textarea'),
      /** POD-9198: the shelf against the transcript. The shelf pins the last
       *  prompt wholly above the feed's top edge: the prompt before the row at
       *  that edge. A prompt whose bottom is at the edge, inside the shelf's
       *  hysteresis, makes the step ambiguous. Also what the shelf shows, and
       *  where that prompt's row is. */
      shelf() {
        const scroller = feedScroller()
        if (!scroller) return null
        const box = scroller.getBoundingClientRect()
        // A turn's work group is keyed by its prompt: its items follow it.
        const itemOf = (row: HTMLElement) => {
          const key = row.getAttribute('data-transcript-row') ?? ''
          const item = Number(/r-(\d+)/.exec(key)?.[1] ?? -1)
          return item >= 0 && key.endsWith(':work') ? item + 1 : item
        }
        let index = -1
        let ambiguous = false
        for (const row of scroller.querySelectorAll<HTMLElement>('[data-transcript-row]')) {
          if (row.hasAttribute('data-transcript-detached')) continue
          const r = row.getBoundingClientRect()
          if (r.height <= 0 || r.bottom <= box.top - 30) continue
          const item = items[itemOf(row)]
          if (item?.role === 'user' && item.promptEntry && Math.abs(r.bottom - box.top - 10) < 16)
            ambiguous = true
          if (r.bottom > box.top + 12) {
            index = itemOf(row)
            break
          }
        }
        if (index < 0) return null
        let at = index - 1
        while (at >= 0 && !(items[at]?.role === 'user' && items[at]?.promptEntry)) at -= 1
        const expected = at >= 0 ? items[at]! : undefined
        const firstLine = String(expected?.text ?? '')
          .split('\n')[0]!
          .replace(/[*_`]/g, '')
        const shelfText = (
          document.querySelector<HTMLElement>('.brief-shelf-text')?.innerText ?? ''
        ).trim()
        const row = expected
          ? scroller.querySelector<HTMLElement>(`[data-transcript-row="${expected.id}"]`)
          : null
        const rect = row?.getBoundingClientRect()
        const detachedRow = scroller.querySelector<HTMLElement>('[data-transcript-detached]')
        const detachedPrompt = detachedRow?.querySelector<HTMLElement>(
          '[data-operator-prompt="true"]',
        )
        return {
          detachedRow: detachedRow
            ? {
                key: detachedRow.getAttribute('data-transcript-row'),
                placeholder: detachedRow.hasAttribute('data-transcript-placeholder'),
                prompt: Boolean(detachedPrompt),
                pinnable: detachedPrompt?.dataset.pinnable ?? null,
                bottomPx: detachedPrompt
                  ? Math.round(detachedPrompt.getBoundingClientRect().bottom - box.top)
                  : null,
              }
            : null,
          firstRow: scroller
            .querySelector('[data-transcript-row]:not([data-transcript-detached])')
            ?.getAttribute('data-transcript-row'),
          reader: `r-${index}`,
          ambiguous,
          shelfText: shelfText.slice(0, 40),
          expectedText: firstLine.slice(0, 40),
          expectedKey: expected?.id ?? null,
          shelfShown: shelfText !== '',
          shelfRight: shelfText !== '' && shelfText.startsWith(firstLine.slice(0, 24).trim()),
          rendered: Boolean(row),
          detached: row?.hasAttribute('data-transcript-detached') ?? false,
          placeholder: row?.hasAttribute('data-transcript-placeholder') ?? false,
          inView:
            Boolean(rect) && rect!.height > 0 && rect!.bottom > box.top && rect!.top < box.bottom,
        }
      },
      /** Words found in exactly one message, `fromEnd` messages above the newest
       *  (POD-9198: a Find result in rows an open leaves unmeasured). */
      phrase(fromEnd: number) {
        const texts = items.map((item) => ('text' in item ? String(item.text ?? '') : ''))
        for (let at = items.length - fromEnd; at > 0; at -= 1) {
          if (items[at]?.role !== 'assistant') continue
          const words = texts[at]!.split(/\s+/).filter((word) => /^[a-z]{3,}$/i.test(word))
          for (let n = 0; n + 4 <= words.length; n += 1) {
            const phrase = words.slice(n, n + 4).join(' ')
            if (texts.filter((text) => text.includes(phrase)).length === 1)
              return { key: items[at]!.id, phrase }
          }
        }
        return null
      },
    },
  })
}

if (selfCheck) installSelfCheck()
else installChat()
