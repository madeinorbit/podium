/**
 * The chat scroll click test (POD-9025): the real app on a development instance,
 * driven with real input, one long synthetic session, screen recorded.
 *
 * Run by `run.sh` next to this file, which starts the instance with the
 * long-session agent first on PATH. Alone:
 *
 *   bun apps/web/harness/click-test/click-test.ts --origin http://localhost:18797 \
 *     --cwd <registered checkout> --out <dir> [--project chromium-desktop,chromium-pixel,webkit-iphone]
 *
 * Steps, per project: open the session, page up to the start, fling, return to
 * the tail, send while scrolled up, follow the streaming turn to its end at the
 * tail, change the width, switch away and back. Each project gets a video and a
 * `steps.json` with what a frame sampler saw: the largest jump of the reader's
 * row without input, blank rows in view, and the distance from the tail while
 * following.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type BrowserContext,
  type CDPSession,
  chromium,
  devices,
  type Page,
  webkit,
} from 'playwright'

const args = process.argv.slice(2)
const option = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1]! : fallback
}
const origin = option('origin', 'http://localhost:18797')
const cwd = option('cwd', process.cwd())
const out = option('out', '.artifacts/chat-scroll-click-test')
const projects = option('project', 'chromium-desktop,chromium-pixel,webkit-iphone').split(',')
/** The agent's HOME: a prompt written to click-turn there starts a turn. */
const agentHome = option('agent-home', '')
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

const PROJECTS: Record<
  string,
  { device: Record<string, unknown>; touch: 'cdp' | 'scripted' | null }
> = {
  // Operator size.
  'chromium-desktop': {
    device: { ...devices['Desktop Chrome'], viewport: { width: 1600, height: 1000 } },
    touch: null,
  },
  'chromium-pixel': { device: devices['Pixel 7']!, touch: 'cdp' },
  'webkit-iphone': { device: devices['iPhone 13']!, touch: 'scripted' },
}

// --- server calls ------------------------------------------------------------
// The server refuses tRPC without it (CSRF guard), GETs included.
const JSON_HEADERS = { 'content-type': 'application/json' }
async function rpc<T>(page: Page, path: string, input?: unknown): Promise<T> {
  const response =
    input === undefined
      ? await page.request.get(`${origin}/trpc/${path}`, { headers: JSON_HEADERS })
      : await page.request.post(`${origin}/trpc/${path}`, { data: input, headers: JSON_HEADERS })
  if (!response.ok()) throw new Error(`${path}: ${response.status()} ${await response.text()}`)
  return ((await response.json()) as { result: { data: T } }).result.data
}

async function seedSession(page: Page, title = 'Click test long session'): Promise<string> {
  const machines = await rpc<Array<{ id?: string; machineId?: string }>>(page, 'machines.list')
  const machineId = machines[0]?.id ?? machines[0]?.machineId
  const repos = await rpc<string[]>(page, 'repos.list')
  if (!repos.includes(cwd)) await rpc(page, 'repos.add', { machineId, path: cwd })
  const { sessionId } = await rpc<{ sessionId: string }>(page, 'sessions.create', {
    agentKind: 'claude-code',
    cwd,
    title,
  })
  for (let n = 0; n < 120; n += 1) {
    const sessions = await rpc<Array<{ sessionId: string; status: string }>>(page, 'sessions.list')
    if (sessions.find((row) => row.sessionId === sessionId)?.status === 'live') return sessionId
    await sleep(1000)
  }
  throw new Error(`session ${sessionId} never went live`)
}

// --- in-page frame sampler ------------------------------------------------------
/** Installed in the page: every frame, the reader row's screen position, input
 *  since the last frame, blank rows in view and the distance from the tail. */
const SAMPLER = () => {
  const w = window as any
  if (w.__click) return
  const state = {
    step: 'open',
    inputAt: 0,
    worstJump: { px: 0, step: '', at: 0 } as Record<string, unknown> & { px: number },
    /** The reader row's movement that the frame's own scroll does not explain:
     *  a layout shift, with or without input. */
    worstShift: { px: 0 } as Record<string, unknown> & { px: number },
    blankFrames: 0,
    blankWorst: 0,
    blankRows: [] as Array<{ key: string; height: number; shell: boolean }>,
    tail: [] as number[],
    frames: 0,
    reader: null as null | { key: string; top: number },
  }
  w.__click = state
  for (const type of ['wheel', 'touchstart', 'touchmove', 'keydown', 'pointerdown'])
    addEventListener(type, () => (state.inputAt = performance.now()), {
      capture: true,
      passive: true,
    })
  const scroller = () =>
    document.querySelector<HTMLElement>('[data-feed-scroller], [data-testid="transcript-scroller"]')
  // A scroll that runs on from input (smooth wheel, fling momentum) is input
  // until the first still frame.
  let driven = false
  let last = { scrollTop: 0, scrollHeight: 0, rows: 0 }
  const tick = () => {
    const s = scroller()
    if (s) {
      state.frames += 1
      const ds = s.scrollTop - last.scrollTop
      if (performance.now() - state.inputAt <= 400) driven = true
      else if (ds === 0) driven = false
      const box = s.getBoundingClientRect()
      const rows = [...s.querySelectorAll<HTMLElement>('[data-row-key]')]
      const inView = rows.filter((row) => {
        const r = row.getBoundingClientRect()
        return r.bottom > box.top && r.top < box.bottom
      })
      const blank = inView.filter(
        (row) => row.getBoundingClientRect().height > 24 && (row.innerText ?? '').trim() === '',
      ).length
      if (blank > 0) state.blankFrames += 1
      if (blank > state.blankWorst)
        state.blankRows = inView
          .filter(
            (row) => row.getBoundingClientRect().height > 24 && (row.innerText ?? '').trim() === '',
          )
          .map((row) => ({
            key: row.dataset.rowKey ?? '',
            height: Math.round(row.getBoundingClientRect().height),
            shell: row.closest('[data-transcript-placeholder]') !== null,
          }))
      state.blankWorst = Math.max(state.blankWorst, blank)
      const line = box.top + box.height / 3
      const reader = inView.find((row) => {
        const r = row.getBoundingClientRect()
        return r.top <= line && r.bottom > line
      })
      const key = reader?.dataset.rowKey ?? ''
      const top = reader?.getBoundingClientRect().top ?? 0
      const quiet = !driven
      // Following the tail moves every row up as the turn grows: not a jump.
      const following = s.scrollHeight - s.scrollTop - s.clientHeight <= 2
      const context = () => ({
        step: state.step,
        at: Math.round(performance.now()),
        key,
        ds: Math.round(ds),
        dHeight: Math.round(s.scrollHeight - last.scrollHeight),
        dRows: rows.length - last.rows,
      })
      if (reader && state.reader && state.reader.key === key && !following) {
        const moved = top - state.reader.top
        if (quiet && Math.abs(moved) > state.worstJump.px)
          state.worstJump = { px: Math.abs(moved), ...context() }
        const shift = Math.abs(moved + ds)
        if (shift > state.worstShift.px)
          state.worstShift = { px: shift, input: !quiet, ...context() }
      }
      state.reader = reader ? { key, top } : null
      last = { scrollTop: s.scrollTop, scrollHeight: s.scrollHeight, rows: rows.length }
      if (state.step === 'streaming turn')
        state.tail.push(s.scrollHeight - s.scrollTop - s.clientHeight)
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

// --- input ---------------------------------------------------------------------
interface Driver {
  page: Page
  cdp: CDPSession | null
  touch: 'cdp' | 'scripted' | null
}
async function feedBox(page: Page) {
  const box = await page.locator(SCROLLER).first().boundingBox()
  if (!box) throw new Error('no feed scroller')
  return box
}
/** Scroll by dy (negative = up) as this project's user would. */
async function scroll(d: Driver, dy: number, durationMs: number, fling = false) {
  const box = await feedBox(d.page)
  if (d.touch === 'cdp' && d.cdp) {
    const reach = box.height * 0.6
    const strokes = Math.max(1, Math.ceil(Math.abs(dy) / reach))
    const x = Math.round(box.x + box.width / 2)
    for (let stroke = 0; stroke < strokes; stroke += 1) {
      const distance = dy / strokes
      const from = distance < 0 ? box.y + box.height * 0.2 : box.y + box.height * 0.8
      const steps = Math.max(4, Math.round(durationMs / strokes / 16))
      await d.cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y: from }],
      })
      for (let step = 1; step <= steps; step += 1) {
        await d.cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y: Math.round(from - (distance * step) / steps) }],
        })
        await sleep(16)
      }
      if (!fling)
        for (let n = 0; n < 6; n += 1) {
          await d.cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x, y: Math.round(from - distance) }],
          })
          await sleep(16)
        }
      await d.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    return
  }
  if (d.touch === 'scripted') {
    // WebKit in Playwright has no touch input. A finger, as the recording
    // harness scripts it: touchstart, then each frame a touchmove and the
    // scroll it drags, touchend and one scrollend. A bare scrollBy reads to the
    // controller as a scroll without input, and it keeps the tail (POD-9025).
    await d.page.evaluate(
      async ({ dy, durationMs, selector }) => {
        const scroller = document.querySelector<HTMLElement>(selector)
        if (!scroller) return
        const box = scroller.getBoundingClientRect()
        const x = box.left + box.width / 2
        let y = box.top + box.height / 2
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
          } catch {
            const event = new Event(type, { bubbles: true, cancelable: true })
            Object.defineProperty(event, 'touches', { value: list })
            Object.defineProperty(event, 'changedTouches', { value: list })
            scroller.dispatchEvent(event)
          }
        }
        const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve))
        const swallow = (event: Event) => event.stopImmediatePropagation()
        window.addEventListener('scrollend', swallow, true)
        ;(window as any).__click.inputAt = performance.now()
        touch('touchstart')
        const started = performance.now()
        let moved = 0
        while (performance.now() - started < durationMs) {
          await frame()
          const target = (dy * Math.min(1, (performance.now() - started) / durationMs)) | 0
          const step = target - moved
          y -= step
          ;(window as any).__click.inputAt = performance.now()
          touch('touchmove')
          scroller.scrollBy(0, step)
          moved = target
        }
        touch('touchend')
        await frame()
        window.removeEventListener('scrollend', swallow, true)
        scroller.dispatchEvent(new Event('scrollend'))
      },
      { dy, durationMs, selector: SCROLLER },
    )
    return
  }
  await d.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  const notches = Math.max(1, Math.round(Math.abs(dy) / 100))
  for (let n = 0; n < notches; n += 1) {
    await d.page.mouse.wheel(0, Math.sign(dy) * Math.min(100, Math.abs(dy)))
    await sleep(durationMs / notches)
  }
}
const scrollTop = (page: Page) =>
  page.evaluate(
    () =>
      document.querySelector<HTMLElement>(
        '[data-feed-scroller], [data-testid="transcript-scroller"]',
      )?.scrollTop ?? -1,
  )
const atTail = (page: Page) =>
  page.evaluate(() => {
    const s = document.querySelector<HTMLElement>(
      '[data-feed-scroller], [data-testid="transcript-scroller"]',
    )
    return s ? s.scrollHeight - s.scrollTop - s.clientHeight <= 2 : false
  })
/** The oldest "Turn N." prompt in the page (the fake numbers its turns), and
 *  how many turns that is above the newest. */
const oldestTurn = (page: Page) =>
  page.evaluate(() => {
    let oldest = Number.POSITIVE_INFINITY
    for (const match of (document.body.textContent ?? '').matchAll(/Turn (\d+)\./g))
      oldest = Math.min(oldest, Number(match[1]))
    return Number.isFinite(oldest) ? oldest : null
  })
const setStep = (page: Page, step: string) =>
  page.evaluate((name) => ((window as any).__click.step = name), step)

/** Whether the agent logged a submit of this text within `ms`. */
async function agentSaw(text: string, ms: number) {
  if (!agentHome) return true
  const until = Date.now() + ms
  while (Date.now() < until) {
    const log = await readFile(join(agentHome, 'click-agent.log'), 'utf8').catch(() => '')
    if (log.includes(`submit ${JSON.stringify(text)}`)) return true
    await sleep(250)
  }
  return false
}
// --- probe: the three questions from the preliminary click test (POD-9025) ------
/**
 * `--probe`: per project, (1) whether the reading position survives a switch
 * inside the app (another view or session and back) and a page load (navigate
 * away, browser back); (2) which rows are blank when End jumps to the tail
 * (desktop), three times; (3) the worst layout shift while paging up for 2
 * minutes, with its frame's context.
 */
async function runProbe(context: BrowserContext, project: string, sessionId: string) {
  const spec = PROJECTS[project]!
  const page = await context.newPage()
  await page.addInitScript(SAMPLER)
  const cdp = spec.touch === 'cdp' ? await context.newCDPSession(page) : null
  const d: Driver = { page, cdp, touch: spec.touch }
  const results: Array<Record<string, unknown>> = []
  const take = async (name: string, extra: Record<string, unknown> = {}) => {
    const state = await page.evaluate(() => {
      const c = (window as any).__click
      const result = { ...c, tail: undefined, tailMax: Math.max(0, ...c.tail) }
      c.worstJump = { px: 0, step: '', at: 0 }
      c.worstShift = { px: 0 }
      c.blankRows = []
      c.blankWorst = 0
      c.blankFrames = 0
      c.tail = []
      return result
    })
    const entry = { ...state, step: name, scrollTop: await scrollTop(page), ...extra }
    results.push(entry)
    await page.screenshot({
      path: join(out, project, `probe-${results.length}-${name.replace(/\W+/g, '-')}.png`),
    })
    console.log(
      `${project} ${name}: ${JSON.stringify({ ...entry, frames: undefined }).slice(0, 600)}`,
    )
  }
  const reader = () =>
    page.evaluate(() => (window as any).__click.reader as { key: string; top: number } | null)
  /** Click the first visible match of the first text that has one. */
  const clickText = async (...texts: string[]) => {
    for (const text of texts) {
      const exact = page.getByText(text, { exact: true }).filter({ visible: true }).first()
      if (await exact.count()) return exact.click()
      const loose = page.getByText(text).filter({ visible: true }).first()
      if (await loose.count()) return loose.click()
    }
    throw new Error(`nothing to click: ${texts.join(' / ')}`)
  }
  const url = phoneWeb(project)
    ? `${origin}/mobile/session/${sessionId}`
    : `${origin}/workspace?wt=${encodeURIComponent(cwd)}&pane=${sessionId}`
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await openChat(page)
  await sleep(3000)
  const readUp = async () => {
    await scroll(d, -6000, 1500)
    await sleep(2500)
  }

  // (1) Reading position across switches.
  const kept = async (name: string, leave: () => Promise<void>, back: () => Promise<void>) => {
    await readUp()
    const before = { scrollTop: await scrollTop(page), reader: await reader() }
    await setStep(page, name)
    await leave()
    await sleep(2000)
    await back()
    await openChat(page)
    await sleep(2500)
    const after = { scrollTop: await scrollTop(page), reader: await reader(), url: page.url() }
    await take(name, {
      before,
      after,
      kept: before.reader?.key === after.reader?.key,
      offsetMoved:
        before.reader && after.reader && before.reader.key === after.reader.key
          ? Math.round(after.reader.top - before.reader.top)
          : null,
    })
  }
  if (phoneWeb(project)) {
    await kept(
      'in-app: back to the list and open the session again',
      () => page.getByRole('button', { name: 'Back', exact: true }).first().click(),
      () => clickText('WOR-1', 'New Claude session'),
    )
  } else {
    await kept(
      'in-app: Tasks board and back to Work',
      () => clickText('Tasks'),
      () => clickText('Work'),
    )
    await kept(
      'in-app: the other session and back',
      () => clickText('WOR-2'),
      () => clickText('WOR-1'),
    )
  }
  await kept(
    'page load: navigate away and browser back',
    () =>
      page
        .goto(phoneWeb(project) ? `${origin}/mobile` : `${origin}/workspace`, {
          waitUntil: 'domcontentloaded',
        })
        .then(() => undefined),
    () => page.goBack({ waitUntil: 'domcontentloaded' }).then(() => undefined),
  )

  // (2) Blank rows on the jump to the tail (desktop: End key).
  if (!phoneWeb(project))
    for (let n = 1; n <= 3; n += 1) {
      await readUp()
      await setStep(page, `End to the tail ${n}`)
      await page.locator(SCROLLER).first().focus()
      await page.keyboard.press('End')
      await sleep(2500)
      await take(`End to the tail ${n}`, { atTail: await atTail(page) })
    }

  // (3) Layout shifts while paging up for 2 minutes.
  await setStep(page, 'page up 2 min')
  const started = Date.now()
  while (Date.now() - started < 120_000) {
    await scroll(d, -1500, 400)
    await sleep(250)
  }
  await sleep(1500)
  await take('page up 2 min', {
    rowsLoaded: await page.locator(ROWS).count(),
    oldestTurn: await oldestTurn(page),
  })
  await writeFile(join(out, project, 'probe.json'), JSON.stringify(results, null, 2))
}

// --- one project ------------------------------------------------------------------
/** The transcript scroller: the web app's feed, or phone web's transcript. */
const SCROLLER = '[data-feed-scroller], [data-testid="transcript-scroller"]'
const ROWS =
  '[data-feed-scroller] [data-row-key], [data-testid="transcript-scroller"] [data-row-key]'
/** Phone projects open phone web (the apps/mobile export at /mobile). */
const phoneWeb = (project: string) => project !== 'chromium-desktop'
/** A headed Claude session opens on its terminal: switch the pane to Chat. */
async function openChat(page: Page) {
  const rows = page.locator(ROWS).first()
  const chat = page.locator('[data-testid="mode-chat"]:visible').first()
  await Promise.race([rows.waitFor({ timeout: 60_000 }), chat.waitFor({ timeout: 60_000 })])
  if (!(await rows.isVisible()) && (await chat.isVisible())) await chat.click()
  await rows.waitFor({ timeout: 60_000 })
}
async function runProject(context: BrowserContext, project: string, sessionId: string) {
  const spec = PROJECTS[project]!
  const page = await context.newPage()
  await page.addInitScript(SAMPLER)
  const cdp = spec.touch === 'cdp' ? await context.newCDPSession(page) : null
  const d: Driver = { page, cdp, touch: spec.touch }
  const steps: Array<Record<string, unknown>> = []
  const snap = async (name: string, extra: Record<string, unknown> = {}) => {
    const state = await page.evaluate(() => {
      const c = (window as any).__click
      const result = { ...c, tail: undefined, tailMax: Math.max(0, ...c.tail) }
      c.worstJump = { px: 0, step: '', at: 0 }
      c.worstShift = { px: 0 }
      c.blankRows = []
      c.blankWorst = 0
      c.blankFrames = 0
      c.tail = []
      return result
    })
    steps.push({ ...state, step: name, scrollTop: await scrollTop(page), ...extra })
    await page.screenshot({
      path: join(out, project, `${steps.length}-${name.replace(/\W+/g, '-')}.png`),
    })
    console.log(
      `${project} ${name}: jump ${Math.round(state.worstJump.px)} px, shift ${Math.round(state.worstShift.px)} px, blank ${state.blankWorst}, tail ${state.tailMax}`,
    )
  }
  const workspace = phoneWeb(project)
    ? `${origin}/mobile/session/${sessionId}`
    : `${origin}/workspace?wt=${encodeURIComponent(cwd)}&pane=${sessionId}`
  await page.goto(workspace, { waitUntil: 'domcontentloaded' })
  await openChat(page)
  await sleep(3000)
  await snap('open')

  await setStep(page, 'page up to the start')
  const started = Date.now()
  let stillAtTop = 0
  while (Date.now() - started < 480_000 && stillAtTop < 4) {
    await scroll(d, -1500, 500)
    await sleep(250)
    stillAtTop = (await scrollTop(page)) <= 1 ? stillAtTop + 1 : 0
  }
  await snap('page up to the start', {
    seconds: Math.round((Date.now() - started) / 1000),
    reachedStart: stillAtTop >= 4,
    rowsLoaded: await page.locator(ROWS).count(),
    oldestTurn: await oldestTurn(page),
  })

  await setStep(page, 'fling')
  await scroll(d, 2500, 300, true)
  await sleep(2500)
  await snap('fling')

  await setStep(page, 'return to the tail')
  const back = Date.now()
  if (spec.touch === null) {
    await page.locator(SCROLLER).first().focus()
    await page.keyboard.press('End')
    await sleep(1500)
  }
  while (!(await atTail(page)) && Date.now() - back < 120_000) {
    await scroll(d, 3000, 300, spec.touch === 'cdp')
    await sleep(300)
  }
  await sleep(1500)
  await snap('return to the tail', { seconds: Math.round((Date.now() - back) / 1000) })

  await setStep(page, 'send while scrolled up')
  await scroll(d, -2400, 600)
  await sleep(1500)
  const composer = page.locator('textarea:visible').last()
  await composer.click()
  await composer.fill(`Click test prompt from ${project}`)
  // Phone web's composer takes Enter as a newline; it sends with its button.
  if (phoneWeb(project))
    await page.getByRole('button', { name: 'Send', exact: true }).last().click()
  else await page.keyboard.press('Enter')
  await sleep(1500)
  await snap('send while scrolled up', { atTail: await atTail(page) })

  await setStep(page, 'streaming turn')
  // If the sent prompt did not reach the agent, start the turn directly so
  // the follow-the-tail step still runs; steps.json records which it was.
  const delivered = await agentSaw(`Click test prompt from ${project}`, 5000)
  if (!delivered && agentHome)
    await writeFile(join(agentHome, 'click-turn'), `Click test turn from ${project}`)
  if (!(await atTail(page))) {
    await scroll(d, 6000, 300)
    await sleep(800)
  }
  await sleep(11_000)
  await snap('streaming turn', { atTail: await atTail(page), promptDelivered: delivered })

  await setStep(page, 'width change')
  const size = page.viewportSize()!
  await page.setViewportSize({ width: Math.round(size.width * 0.7), height: size.height })
  await sleep(1500)
  await page.setViewportSize(size)
  await sleep(1500)
  await snap('width change')

  await setStep(page, 'switch away and back')
  await scroll(d, -1800, 500)
  await sleep(1000)
  const before = await scrollTop(page)
  const readerBefore = await page.evaluate(() => (window as any).__click.reader?.key ?? null)
  await page.goto(phoneWeb(project) ? `${origin}/mobile` : `${origin}/workspace`, {
    waitUntil: 'domcontentloaded',
  })
  await sleep(2000)
  await page.goBack({ waitUntil: 'domcontentloaded' })
  await openChat(page)
  await sleep(2500)
  await snap('switch away and back', {
    scrollTopBefore: before,
    readerBefore,
    readerAfter: await page.evaluate(() => (window as any).__click.reader?.key ?? null),
  })

  await writeFile(join(out, project, 'steps.json'), JSON.stringify(steps, null, 2))
  await page.close()
}

await mkdir(out, { recursive: true })
const setupBrowser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const setupPage = await setupBrowser.newPage()
const probe = process.argv.includes('--probe')
await setupPage.goto(origin, { waitUntil: 'domcontentloaded' })
const sessionId = await seedSession(setupPage)
console.log(`session ${sessionId}`)
// The probe switches to a second session and back inside the app.
if (probe) console.log(`second session ${await seedSession(setupPage, 'Click test other session')}`)
await setupBrowser.close()

for (const project of projects) {
  const spec = PROJECTS[project]
  if (!spec) throw new Error(`unknown project ${project}`)
  await mkdir(join(out, project), { recursive: true })
  const browser = project.startsWith('webkit')
    ? await webkit.launch({ executablePath: process.env.PODIUM_WEBKIT_EXECUTABLE || undefined })
    : await chromium.launch({
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
        ignoreDefaultArgs: project === 'chromium-desktop' ? ['--hide-scrollbars'] : [],
      })
  const viewport = (spec.device.viewport as { width: number; height: number }) ?? {
    width: 1280,
    height: 800,
  }
  const context = await browser.newContext({
    ...spec.device,
    recordVideo: { dir: join(out, project), size: viewport },
  })
  try {
    await (probe ? runProbe : runProject)(context, project, sessionId)
  } catch (error) {
    console.error(`${project}: ${error instanceof Error ? error.stack : error}`)
    for (const page of context.pages())
      await page.screenshot({ path: join(out, project, 'failure.png') }).catch(() => {})
    process.exitCode = 1
  } finally {
    await context.close()
    await browser.close()
  }
}
