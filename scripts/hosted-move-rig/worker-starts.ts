/**
 * HOW OFTEN A SITE'S SAVED COPY COMES UP, COUNTED (POD-9221). Browsers save a built site, its host
 * goes away (or stays), and the site is opened again and again. No API, no account: the page counts
 * as started once the app has removed `index.html`'s "did not start" notice.
 *
 *   bun --conditions=@podium/source scripts/hosted-move-rig/worker-starts.ts
 *     DIST      the built site (apps/web/dist)     PAGE  /workspace   (the phone: DIST its dist, PAGE /mobile/work)
 *     NET       cut (default) or on
 *     DRIVER    playwright, or bare: a browser that no debugger is attached to
 *     SIDE      browsers beside each other (8)     COUNT_S   how long to count, s (45)
 *     HOLD      how long a page stays open once it is up, ms (0)
 *     PROFILES  where the browser that saved the site is kept for the next run
 *     GC        force: the worker collects garbage all through a start, which brings the bug out at
 *               will; busy: it is as busy and collects nothing, for comparison
 *     UNREVISIONED  1: the worker saves assets/ under their own addresses, as builds did before the
 *               fix, so the same build shows the count before and after
 *     EXECUTABLE   another browser build
 *     CHANNEL   chromium for the whole browser instead of the headless shell
 *     OUT       a folder for the lost starts' logs
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { chromium, type Page } from '@playwright/test'

const DIST = resolve(process.env.DIST ?? 'apps/web/dist')
const PAGE = process.env.PAGE ?? '/workspace'
const BASE = PAGE.startsWith('/mobile') ? '/mobile' : ''
const NET = process.env.NET ?? 'cut'
const DRIVER = process.env.DRIVER ?? 'playwright'
const SIDE = Number(process.env.SIDE ?? 8)
const SECONDS = Number(process.env.COUNT_S ?? 45)
const HOLD = Number(process.env.HOLD ?? 0)
const CHANNEL = process.env.CHANNEL
const GC = process.env.GC
/** Another build of the browser than the installed Playwright's own. */
const EXECUTABLE = process.env.EXECUTABLE
const PORT = Number(process.env.PORT ?? 8951)
const OUT = process.env.OUT ?? mkdtempSync(join(tmpdir(), 'worker-starts-'))
const ORIGIN = `http://localhost:${PORT}`
const REPORTS = `http://localhost:${PORT + 1}`
mkdirSync(OUT, { recursive: true })
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

interface Report {
  id: string
  up: boolean
  ms: number
  controlled: boolean
  failed: string[]
  files: number
}
/** Runs in the page before anything else, so it needs no debugger to say what happened. */
const observer = (reports: string, script: string, scope: { scope: string }) => `<script>(() => {
  const id = new URLSearchParams(location.search).get('start')
  if (!id) return
  const failed = []
  addEventListener('error', (event) => {
    const at = event.target
    if (at !== window) failed.push(Date.now() + ' ' + at.tagName + ' ' + (at.src || at.href))
  }, true)
  let sent = false
  const report = (up) => {
    if (sent) return
    sent = true
    fetch(${JSON.stringify(reports)}, { method: 'POST', mode: 'no-cors', body: JSON.stringify({
      id, up, ms: Math.round(performance.now()), failed,
      controlled: navigator.serviceWorker.controller?.state === 'activated',
      files: performance.getEntriesByType('resource').length,
    }) })
  }
  // The app registers its worker once an API answered; here none does.
  addEventListener('load', () => void navigator.serviceWorker.register(${JSON.stringify(script)}, ${JSON.stringify(scope)}))
  const from = performance.now()
  let seen = false
  const timer = setInterval(() => {
    const notice = document.getElementById('app-start-fallback')
    if (notice) seen = true
    const root = document.getElementById('root')
    const up = notice ? false : seen || (root && root.childElementCount > 0)
    const saving = new URLSearchParams(location.search).has('save') && !navigator.serviceWorker.controller
    if (up && !saving) { clearInterval(timer); report(true) }
    else if (performance.now() - from > (location.search.includes('save') ? 45000 : 12000)) { clearInterval(timer); report(false) }
  }, 25)
})()</script>`

/** Work the worker does every 25 ms for the first seconds of a start. */
const every = (work: string, times: number) =>
  `let busy;self.addEventListener('fetch',()=>{if(busy)return;busy=1;let n=0;const t=setInterval(()=>{${work};if(++n>${times}){clearInterval(t);busy=0}},25)})`
const WORKER_WORK: Record<string, string> = {
  force: every('gc()', 60),
  busy: every('const end=performance.now()+30;while(performance.now()<end);', 40),
}
const TYPES: Record<string, string> = {
  ...{ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8' },
  ...{ '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' },
  ...{ '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.json': 'application/json' },
  '.webmanifest': 'application/manifest+json',
}
const shell = readFileSync(join(DIST, 'index.html'), 'utf8').replace(
  /<head>/,
  `<head>${observer(REPORTS, `${BASE}/sw.js`, { scope: BASE || '/' })}`,
)
const own = readFileSync(join(DIST, 'sw.js'), 'utf8')
const worker =
  (GC ? `${WORKER_WORK[GC]};\n` : '') +
  (process.env.UNREVISIONED
    ? own.replace(/(\{url:"assets\/[^"]+",revision:)"[^"]+"/g, '$1null')
    : own)
let site: ReturnType<typeof Bun.serve> | undefined
let served = 0
function serveSite(): void {
  site = Bun.serve({
    port: PORT,
    hostname: '127.0.0.1',
    fetch(req) {
      served++
      const path = decodeURIComponent(new URL(req.url).pathname)
      const page = { 'content-type': TYPES['.html'] as string, 'cache-control': 'no-cache' }
      if (path === `${BASE}/index.html` || req.headers.get('sec-fetch-mode') === 'navigate')
        return new Response(shell, { headers: page })
      const file = join(DIST, BASE && path.startsWith(BASE) ? path.slice(BASE.length) : path)
      if (!extname(path) || !file.startsWith(DIST) || !existsSync(file))
        return new Response(null, { status: 404 })
      if (path === `${BASE}/sw.js`)
        return new Response(worker, {
          headers: {
            ...{ 'content-type': 'text/javascript', 'cache-control': 'no-cache' },
            ...(BASE ? { 'service-worker-allowed': BASE } : {}),
          },
        })
      const kept = path.includes('/assets/') || path.includes('/_expo/')
      return new Response(Bun.file(file), {
        headers: {
          'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
          'cache-control': kept ? 'public, max-age=31536000, immutable' : 'no-cache',
        },
      })
    },
  })
}
async function cutSite(): Promise<void> {
  await site?.stop(true)
}
const waiting = new Map<string, (report: Report) => void>()
const reports = Bun.serve({
  port: PORT + 1,
  hostname: '127.0.0.1',
  async fetch(req) {
    const report = (await req.json().catch(() => undefined)) as Report | undefined
    if (report) waiting.get(report.id)?.(report)
    if (report) waiting.delete(report.id)
    return new Response(null, { status: 204 })
  },
})
/** What the page itself reports, or nothing when it never got as far as its first script. */
const reported = (id: string) =>
  Promise.race([
    new Promise<Report>((done) => waiting.set(id, done)),
    sleep(50_000).then(() => undefined),
  ])

interface Tab {
  log: string[]
  close: () => Promise<unknown>
}
interface Browser {
  open: (url: string) => Promise<Tab>
  close: () => Promise<unknown>
}
const FLAGS = ['--no-sandbox', '--disable-dev-shm-usage']

const EXTRA = GC === 'force' ? ['--js-flags=--expose-gc'] : []
const newProfile = () => mkdtempSync(join(tmpdir(), 'worker-starts-profile-'))
async function playwrightBrowser(profile: string): Promise<Browser> {
  const context = await chromium.launchPersistentContext(profile, {
    args: [...FLAGS, ...EXTRA],
    ...(CHANNEL ? { channel: CHANNEL } : {}),
    ...(EXECUTABLE ? { executablePath: EXECUTABLE } : {}),
  })
  const watch = async (page: Page, log: string[]) => {
    const from = Date.now()
    const note = (what: string) => log.push(`${Date.now() - from} ${what}`)
    page.on('requestfailed', (request) =>
      note(`failed ${request.url().replace(ORIGIN, '')} ${request.failure()?.errorText}`),
    )
    const cdp = await context.newCDPSession(page)
    cdp.on('Network.loadingFailed', (event) =>
      note(`loadingFailed ${event.type} ${event.errorText} canceled=${event.canceled}`),
    )
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      for (const one of versions) note(`worker ${one.versionId} ${one.status} ${one.runningStatus}`)
    })
    cdp.on('ServiceWorker.workerErrorReported', (event) => note(JSON.stringify(event)))
    await cdp.send('Network.enable')
    await cdp.send('ServiceWorker.enable')
  }
  return {
    open: async (url) => {
      const page = await context.newPage()
      const log: string[] = []
      await watch(page, log)
      await page.goto(url, { waitUntil: 'commit' }).catch((error) => log.push(String(error)))
      return { log, close: () => page.close() }
    },
    close: () => context.close(),
  }
}
/** Tabs opened and closed over the browser's own list of tabs. No debugger attaches to any. */
async function bareBrowser(profile: string): Promise<Browser> {
  const child = spawn(
    CHANNEL
      ? chromium.executablePath()
      : chromium
          .executablePath()
          .replace(/chromium-(\d+)/, 'chromium_headless_shell-$1')
          .replace(/chrome-linux64\/chrome$/, 'chrome-headless-shell-linux64/chrome-headless-shell'),
    [
      ...[...FLAGS, ...EXTRA, '--headless=new', '--no-first-run', '--remote-debugging-port=0'],
      ...[`--user-data-dir=${profile}`, 'about:blank'],
    ],
    { stdio: 'ignore' },
  )
  let port = ''
  for (let turn = 0; turn < 100 && !port; turn++) {
    await sleep(100)
    const file = join(profile, 'DevToolsActivePort')
    if (existsSync(file)) port = readFileSync(file, 'utf8').split('\n')[0] ?? ''
  }
  if (!port) throw new Error('the browser did not start')
  return {
    open: async (url) => {
      const made = await fetch(`http://127.0.0.1:${port}/json/new?${url}`, { method: 'PUT' })
      const { id } = (await made.json()) as { id: string }
      return { log: [], close: () => fetch(`http://127.0.0.1:${port}/json/close/${id}`) }
    },
    close: async () => {
      const gone = new Promise((done) => child.once('exit', done))
      child.kill('SIGTERM')
      await gone
    },
  }
}

serveSite()
let next = 0
const start = async (browser: Browser, hold: number, save = '') => {
  const id = String(++next)
  const answer = reported(id)
  const tab = await browser.open(`${ORIGIN}${PAGE}?start=${id}${save}`)
  const report = await answer
  if (report?.up) await sleep(hold)
  await tab.close()
  return { report, log: tab.log }
}
/** One browser saves the site; the others start from copies of its profile. A later run of the same
 * site takes the kept one. */
const key = createHash('md5').update(`${worker}${shell}${ORIGIN}${CHANNEL}${EXECUTABLE}`).digest('hex')
const kept = join(process.env.PROFILES ?? tmpdir(), `worker-starts-${key}`)
if (!existsSync(join(kept, 'saved'))) {
  const from = Date.now()
  const made = newProfile()
  const browser = await playwrightBrowser(made)
  const first = await start(browser, 2_000, '&save')
  const second = await start(browser, 1_000)
  await browser.close()
  if (!second.report?.controlled)
    throw new Error(`not saved, ${served} requests: ${JSON.stringify([first, second]).slice(0, 3_000)}`)
  cpSync(made, kept, { recursive: true })
  rmSync(made, { recursive: true })
  writeFileSync(join(kept, 'saved'), '')
  console.log(`saved after ${Date.now() - from} ms, ${served} requests`)
}
const profiles = Array.from({ length: SIDE }, () => {
  const profile = newProfile()
  cpSync(kept, profile, { recursive: true })
  return profile
})
const browsers = await Promise.all(profiles.map(DRIVER === 'bare' ? bareBrowser : playwrightBrowser))
const lost: unknown[] = []
const times: number[] = []
let lostStarts = 0
let unsaved = 0
let failedFiles = 0
try {
  if (NET === 'cut') await cutSite()
  const end = Date.now() + SECONDS * 1_000
  await Promise.all(
    browsers.map(async (browser, at) => {
      for (let turn = 0; Date.now() < end; turn++) {
        const { report, log } = await start(browser, HOLD)
        times.push(report?.ms ?? -1)
        if (report && !report.controlled) unsaved++
        const bad = !report?.up
        failedFiles += report?.failed.filter((one) => / (LINK|SCRIPT) /.test(one)).length ?? 0
        if (bad) lostStarts++
        if (bad || report.failed.length) lost.push({ at, turn, bad, report, log })
      }
    }),
  )
} finally {
  await Promise.all(browsers.map((browser) => browser.close()))
  if (NET !== 'cut') await cutSite()
  await reports.stop(true)
  for (const profile of profiles) rmSync(profile, { recursive: true, force: true })
}
writeFileSync(join(OUT, `lost-${DRIVER}-${NET}-${HOLD}.json`), JSON.stringify(lost, null, 1))
times.sort((a, b) => a - b)
console.log(
  `RESULT driver=${DRIVER} net=${NET} side=${SIDE} hold=${HOLD}${CHANNEL ? ` ${CHANNEL}` : ''}: ` +
    `${lostStarts} of ${times.length} starts lost, ${lost.length} with failed files (${failedFiles} files); ` +
    `${unsaved} without the worker; median ${times[times.length >> 1]} ms`,
)
for (const row of lost.slice(0, 2)) console.log(JSON.stringify(row).slice(0, 3_000))
process.exit(lostStarts ? 1 : 0)
