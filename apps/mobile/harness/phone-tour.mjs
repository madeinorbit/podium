// Opens every phone web screen of a built export in demo mode, in one browser,
// at phone sizes, and writes a screenshot per screen plus an audit report
// (page errors, touch targets under 44px as a finger finds them, unnamed controls, inputs iOS would zoom,
// text past the right edge).
//
//   bun run --filter @podium/mobile build
//   bun apps/mobile/harness/phone-tour.mjs --out /tmp/tour [--engine webkit]
//     [--only work,issue] [--sizes 390x844,320x568]
//
// `openDemo` is exported for one-off scripts that press through a flow.
// WebKit on a host without its libraries: WEBKIT_EXECUTABLE=<launcher>.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { chromium, devices, webkit } from 'playwright'

export const ROUTES = {
  work: '/work',
  tasks: '/issues',
  pulse: '/pulse',
  settings: '/settings',
  servers: '/settings/servers',
  devices: '/settings/devices',
  version: '/settings/version',
  inbox: '/inbox',
  new: '/new-issue',
  proposed: '/screen-proposed',
  mission: '/mission/demo-mission-root',
  deck: '/mission/demo-mission-root/details',
  issue: '/issue/demo-issue-auth',
  issueReview: '/issue/demo-issue-header',
  issueProposed: '/issue/demo-proposal-retry',
  inspect: '/inspect/demo-issue-auth',
  launch: '/launch/demo-issue-header',
  session: '/session/demo-auth',
  sessionWorking: '/session/demo-mission-coord',
  sessionOffer: '/session/demo-perf',
  terminal: '/session/demo-auth/terminal',
  missingIssue: '/issue/nope',
  missingSession: '/session/nope',
  missingRoute: '/does-not-exist',
}

const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
}

/** Serves the export at /mobile the way the server does: files, else the page. */
export async function serveExport(dist = join(import.meta.dirname, '..', 'dist')) {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
    if (!path.startsWith('/mobile')) {
      res.writeHead(404).end()
      return
    }
    const wanted = join(dist, path.slice('/mobile'.length))
    const file =
      wanted.startsWith(dist) && existsSync(wanted) && statSync(wanted).isFile()
        ? wanted
        : join(dist, 'index.html')
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
    res.end(readFileSync(file))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return { origin: `http://127.0.0.1:${port}/mobile`, close: () => server.close() }
}

export async function launchPhone(engine = 'chromium') {
  if (engine === 'webkit') {
    const executablePath = process.env.WEBKIT_EXECUTABLE
    return webkit.launch(executablePath ? { executablePath } : {})
  }
  return chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
}

export function phoneContext(browser, engine, width = 390, height = 844) {
  const device = devices[engine === 'webkit' ? 'iPhone 13' : 'Pixel 7']
  return browser.newContext({ ...device, viewport: { width, height }, serviceWorkers: 'block' })
}

/** Opens one demo route and waits until its text has stopped changing. */
export async function openDemo(context, origin, route) {
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message.slice(0, 300)))
  await page.goto(`${origin}${route}?demo=1`, { waitUntil: 'load' })
  let before = ''
  for (let i = 0; i < 16; i++) {
    await page.waitForTimeout(300)
    const now = await page.evaluate(() => document.body.innerText)
    if (now.trim() && now === before && i > 3) break
    before = now
  }
  // The text is there before its fade-in ends, later still on a busy machine.
  await page.waitForTimeout(800)
  return { page, errors }
}

function audit() {
  const label = (el) =>
    (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '')
      .trim()
      .slice(0, 50)
  // The screen below stays mounted, so count only what a finger can reach.
  const onTop = (el) => {
    const box = el.getBoundingClientRect()
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
    return hit !== null && el.contains(hit)
  }
  // What a thumb gets, not what is drawn: a control may answer beyond its own box
  // (src/lib/web-hit-area.ts), and a neighbour may take part of that back.
  const scroller = (el) => {
    for (let at = el.parentElement; at; at = at.parentElement)
      if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at.getBoundingClientRect()
    return null
  }
  const answers = (el, x, y) => {
    // Half scrolled out of its list is a place to scroll from, not a small control.
    const list = scroller(el)
    if (list && (y < list.top || y > list.bottom)) return true
    const hit = document.elementFromPoint(x, y)
    // A field has no ::before of its own: its marked box passes the press on.
    const field = el.matches('input,textarea') ? el.closest('[data-hit]') : null
    return hit === null || el.contains(hit) || hit === field
  }
  const tooSmall = (el, box) => {
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    const wide = box.width >= 44 || (answers(el, x - 20, y) && answers(el, x + 20, y))
    const tall = box.height >= 44 || (answers(el, x, y - 20) && answers(el, x, y + 20))
    return !wide || !tall
  }
  const small = []
  const unnamed = []
  const controls = 'button,a,[role=button],[role=tab],[role=switch],[role=checkbox],input,textarea'
  for (const el of document.querySelectorAll(controls)) {
    const box = el.getBoundingClientRect()
    if (box.width < 2 || box.height < 2 || !onTop(el)) continue
    if (!label(el)) unnamed.push(el.outerHTML.slice(0, 160))
    if (tooSmall(el, box))
      small.push(`${label(el)} ${Math.round(box.width)}x${Math.round(box.height)}`)
  }
  const pastEdge = []
  for (const el of document.querySelectorAll('body *')) {
    const box = el.getBoundingClientRect()
    if (!onTop(el)) continue
    if (
      el.children.length === 0 &&
      box.width &&
      box.left < innerWidth &&
      box.right > innerWidth + 1
    )
      pastEdge.push(`${(el.textContent || el.tagName).slice(0, 50)} ${Math.round(box.right)}`)
  }
  const zoomingInputs = [...document.querySelectorAll('input,textarea')]
    .filter(onTop)
    .map((el) => `${label(el)} ${getComputedStyle(el).fontSize}`)
    .filter((entry) => Number.parseFloat(entry.slice(entry.lastIndexOf(' '))) < 16)
  const fallbackFont = [...document.querySelectorAll('body *')]
    .filter((el) => el.children.length === 0 && /\p{L}/u.test(el.textContent ?? '') && onTop(el))
    .filter((el) => !/geist/i.test(getComputedStyle(el).fontFamily))
    .map((el) => el.textContent.trim().slice(0, 40))
  return {
    url: location.pathname,
    title: document.title,
    small,
    unnamed,
    pastEdge: pastEdge.slice(0, 12),
    zoomingInputs,
    fallbackFont: fallbackFont.slice(0, 12),
  }
}

function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`)
  return at > 0 ? (process.argv[at + 1] ?? fallback) : fallback
}

async function main() {
  const engine = option('engine', 'chromium')
  const out = option('out', '/tmp/phone-tour')
  const only = option('only', Object.keys(ROUTES).join(',')).split(',')
  const sizes = option('sizes', '390x844,320x568').split(',')
  mkdirSync(out, { recursive: true })
  const { origin, close } = await serveExport()
  const browser = await launchPhone(engine)
  const report = []
  for (const size of sizes) {
    const [width, height] = size.split('x').map(Number)
    const context = await phoneContext(browser, engine, width, height)
    const names = [...only]
    const worker = async () => {
      for (let name = names.shift(); name; name = names.shift()) {
        const { page, errors } = await openDemo(context, origin, ROUTES[name])
        await page.screenshot({ path: join(out, `${name}-${size}.png`) })
        report.push({ name, size, errors, ...(await page.evaluate(audit)) })
        await page.close()
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    await context.close()
  }
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 1)}\n`)
  await browser.close()
  close()
  console.log(`${report.length} screens in ${out}`)
}

if (import.meta.main) await main()
