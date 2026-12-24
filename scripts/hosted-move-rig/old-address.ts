/**
 * THE OLD ADDRESS, ON BROWSERS THAT USED IT BEFORE THE MOVE (POD-9208).
 *
 *   bun --conditions=@podium/source scripts/hosted-move-rig/old-address.ts
 *     OLD_CHECKOUT   a checkout with both websites built: the real previous build, served by the
 *                    e2e harness server, whose workers and saved data each browser keeps
 *     NOTICE         the checkout whose moved notice then answers on the same port (default: this)
 *     PAIRS          chromium-https,webkit-https (also -http)      ONLY   scenario names
 *     FAKETIME_LIB   libfaketime: runs `a-day-later` with the browser's clock a day ahead
 *     MOVED_TO       `machine`: the server moved to an own machine, not to Podium Cloud
 *     REPEAT         run each scenario this many times
 *     WATCH_MS       how long a page may take to say it (15000)
 *     OUT            results.json and a screenshot per scenario
 *     PODIUM_WEBKIT_EXECUTABLE   a WebKit launcher, where the host lacks its libraries
 *
 * One signed-in profile is prepared per scenario while the old server runs. Then the server stops,
 * the notice takes the port, and each scenario goes on with its own. `https` puts a TLS proxy in front, as Tailscale serve does: the address the browser
 * sees is not the one that is served. Nothing here talks to a real Podium Cloud: the destination
 * is answered by the browser context.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type BrowserContext, chromium, devices, type Page, webkit } from '@playwright/test'
import { loginTestClient } from '../../apps/server/src/test-support/client-auth'

const HERE = resolve(import.meta.dir, '../..')
const OLD = resolve(process.env.OLD_CHECKOUT ?? HERE)
const NOTICE = resolve(process.env.NOTICE ?? HERE)
const OUT = resolve(process.env.OUT ?? join(tmpdir(), 'old-address'))
const list = (name: string, all: string) => (process.env[name] ?? all).split(',')
const PORT = Number(process.env.PORT ?? 8931)
const TLS_PORT = PORT + 1
const PASSWORD = 'old-address-rig'
const APP = 'https://app.example.test'
const API = 'https://api.example.test'
const SLUG = 'moved-team'
/** The server moved to an own machine instead: the old address answers machines only. */
const TO_MACHINE = process.env.MOVED_TO === 'machine'
const DRAFT = 'A draft the old server never got'
const QUEUED = 'A message that was still waiting to be sent'
const work = mkdtempSync(join(tmpdir(), 'old-address-'))
mkdirSync(OUT, { recursive: true })

const { defaultBrowserType: _, ...iPhone } = devices['iPhone 13']
const { defaultBrowserType: __, ...desktop } = devices['Desktop Chrome']
const ORIGINS: Record<string, string> = {
  http: `http://localhost:${PORT}`,
  https: `https://localhost:${TLS_PORT}`,
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const log = (...line: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...line)

async function until(what: string, ms: number, probe: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await probe().catch(() => false)) return
    await sleep(300)
  }
  throw new Error(`timed out: ${what}`)
}

/** Each child is its own process group, so stopping it stops what it started. */
function start(cwd: string, args: string[], env: Record<string, string>): ChildProcess {
  const child = spawn('bun', ['--conditions=@podium/source', ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
  })
  return child
}
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.pid === undefined) return
  const gone = new Promise((done) => child.once('exit', done))
  process.kill(-child.pid, 'SIGTERM')
  await Promise.race([gone, sleep(12_000)])
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

/** TLS ends here and plain HTTP goes on, as behind Tailscale serve. */
function startProxy() {
  const key = join(work, 'key.pem')
  const cert = join(work, 'cert.pem')
  execFileSync(
    'openssl',
    `req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout ${key} -out ${cert}`.split(
      ' ',
    ),
    { stdio: 'ignore' },
  )
  const server = createTlsServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (req, res) => {
      const forward = httpRequest(
        {
          host: '127.0.0.1',
          port: PORT,
          method: req.method,
          path: req.url,
          headers: { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-for': '127.0.0.1' },
        },
        (answer) => {
          if (req.url?.endsWith('sw.js') || process.env.LOG_REQUESTS)
            log('    asked for:', req.method, req.url, answer.statusCode, req.headers['x-rig'] ?? '')
          res.writeHead(answer.statusCode ?? 502, answer.headers)
          answer.pipe(res)
        },
      )
      // Tailscale serve answers 502 when nobody listens behind it.
      forward.on('error', () => res.writeHead(502).end())
      req.pipe(forward)
    },
  )
  server.on('upgrade', (req, socket, head) => {
    const back = connect(PORT, '127.0.0.1', () => {
      const headers = { ...req.headers, 'x-forwarded-proto': 'https' }
      back.write(
        `${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers)
          .map(([name, value]) => `${name}: ${value}`)
          .join('\r\n')}\r\n\r\n`,
      )
      back.write(head)
      back.pipe(socket).pipe(back)
    })
    back.on('error', () => socket.destroy())
    socket.on('error', () => back.destroy())
  })
  return new Promise<typeof server>((done) => server.listen(TLS_PORT, () => done(server)))
}

type Kind = 'phone' | 'desktop'
const AFTER_A_DAY = {
  LD_PRELOAD: process.env.FAKETIME_LIB ?? '',
  FAKETIME: '+26h',
  FAKETIME_DONT_FAKE_MONOTONIC: '1',
}
async function open(
  browser: string,
  dir: string,
  kind: Kind,
  env: Record<string, string> = {},
): Promise<BrowserContext> {
  const engine = browser === 'webkit' ? webkit : chromium
  const executablePath =
    browser === 'webkit' ? process.env.PODIUM_WEBKIT_EXECUTABLE : process.env.CHROMIUM_EXECUTABLE
  const device = { ...(kind === 'phone' ? iPhone : desktop), ignoreHTTPSErrors: true }
  const launch = {
    env: { ...process.env, ...env } as Record<string, string>,
    ...(executablePath ? { executablePath } : {}),
  }
  // Playwright's WebKit stores no worker cache in a profile on disk, only in a live context.
  if (browser === 'webkit') {
    const live = await engine.launch(launch)
    const context = await live.newContext(device)
    context.once('close', () => void live.close())
    return context
  }
  const context = await engine.launchPersistentContext(dir, {
    ...device,
    ...launch,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--ignore-certificate-errors'],
  })
  return context
}

const controlled = (page: Page) =>
  page.evaluate(async () => {
    const all = await navigator.serviceWorker.getRegistrations()
    return navigator.serviceWorker.controller !== null && all.some((row) => row.active)
  })

/** One sign-in per address: the server refuses a burst of them. */
const signIns = new Map<string, Promise<Cookie>>()
type Cookie = { name: string; value: string; url: string; httpOnly: true; expires: number }
function signIn(origin: string): Promise<Cookie> {
  const known = signIns.get(origin)
  if (known) return known
  const made = loginTestClient({
    origin: `http://localhost:${PORT}`,
    password: PASSWORD,
    fetchImpl: ((url: string, init: RequestInit) =>
      fetch(url, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          ...(origin.startsWith('https') ? { 'x-forwarded-proto': 'https' } : {}),
        },
      })) as typeof fetch,
  }).then(({ cookieName, cookieValue }) => ({
    name: cookieName,
    value: cookieValue,
    url: origin,
    httpOnly: true as const,
    expires: Date.now() / 1000 + 30 * 86_400,
  }))
  signIns.set(origin, made)
  return made
}

/** What the browser did before the move: signed in, saved both websites, and typed a draft. */
async function prepare(browser: string, scheme: string, kind: Kind, dir: string, before: boolean) {
  const origin = ORIGINS[scheme]!
  const context = await open(browser, dir, kind)
  const page = context.pages()[0] ?? (await context.newPage())
  const home = kind === 'phone' ? '/mobile' : '/workspace'
  await context.addCookies([await signIn(origin)])
  await page.goto(origin + home)
  await until('the old worker is active', 60_000, () =>
    page.evaluate(async () =>
      (await navigator.serviceWorker.getRegistrations()).some((row) => row.active !== null),
    ),
  )
  await page.reload()
  await until('the old worker controls the page', 30_000, () => controlled(page))
  await sleep(4_000)
  const shot = join(OUT, `${browser}-${scheme}-${kind}-0-before-the-move.png`)
  await page.screenshot({ path: shot })
  if (before) return { page, context }
  // The app's own saved form of a draft and a message the server never got, with no app running.
  await page.goto(`${origin}/readiness`)
  const saved = await page.evaluate(
    async ({ draft, queued, database }) => {
      const key = Object.keys(localStorage).find((name) => name.endsWith('.uistate.v1'))
      if (!key) return Object.keys(localStorage)
      const state = JSON.parse(localStorage.getItem(key) ?? '{}')
      state['podium.drafts.v1'] = JSON.stringify({
        'draft-session': { text: draft, serverRev: 0, dirty: true, editedAt: Date.now() },
        'known-session': { text: 'Moved already', serverRev: 3, dirty: false, editedAt: 1 },
      })
      localStorage.setItem(key, JSON.stringify(state))
      const principal = decodeURIComponent(key.split('.principal.')[1]?.split('.uistate')[0] ?? '')
      const db = await new Promise<IDBDatabase>((done, fail) => {
        const opening = indexedDB.open(database)
        opening.onsuccess = () => done(opening.result)
        opening.onerror = () => fail(opening.error)
      })
      const writing = db.transaction('outbox', 'readwrite')
      writing.objectStore('outbox').put({
        principal,
        mutationId: 'queued-message',
        ordinal: 1,
        record: {
          state: 'queued',
          command: { name: 'sessions.sendText' },
          input: { text: queued },
        },
      })
      await new Promise((done) => (writing.oncomplete = done))
      db.close()
      return Object.keys(localStorage).filter((name) => name.includes('profiles'))
    },
    {
      draft: DRAFT,
      queued: QUEUED,
      database: kind === 'phone' ? 'podium-replica.db' : 'podium-kernel-replica',
    },
  )
  log('prepared', browser, scheme, kind, JSON.stringify(saved))
  if (browser === 'webkit') return { page, context }
  await context.close()
  return undefined
}

interface Seen {
  at: number
  url: string
  text: string
}
const results: Record<string, unknown>[] = []

/** At most this many browsers at once: the scenarios mostly wait, and none depends on another. */
const AT_ONCE = Number(process.env.AT_ONCE ?? 12)
async function sideBySide<T>(rows: readonly T[], run: (row: T) => Promise<unknown>): Promise<void> {
  const queue = [...rows]
  const next = async (): Promise<void> => {
    for (let row = queue.shift(); row !== undefined; row = queue.shift()) await run(row)
  }
  await Promise.all(Array.from({ length: AT_ONCE }, next))
}

/** The notice, unchanged this long, is where the page ends: a loop would load it again. */
const SETTLED_MS = 5_000

/** Follow one page: what it says over time, and how often it loaded a document. */
async function watch(
  name: string,
  page: Page,
  run: () => Promise<unknown>,
  ms = Number(process.env.WATCH_MS ?? 15_000),
) {
  const loads: string[] = []
  let changed = Date.now()
  const onLoad = (frame: { url(): string; parentFrame(): unknown }) => {
    if (frame.parentFrame()) return
    loads.push(frame.url())
    changed = Date.now()
  }
  page.on('framenavigated', onLoad)
  const began = Date.now()
  await run().catch((error: Error) => loads.push(`failed: ${error.message.split('\n')[0]}`))
  const seen: Seen[] = []
  let early = false
  const settled = () =>
    seen.at(-1)?.text.includes('This workspace moved') === true &&
    Date.now() - changed > SETTLED_MS
  while (Date.now() - began < ms && !settled()) {
    const text = await page
      .evaluate(() => document.body?.innerText.split('\n').filter((line) => /[a-z]{3}/i.test(line) && !/[$@%#&*]/.test(line)).join(' ').replace(/\s+/g, ' ').trim().slice(0, 300) ?? '')
      .catch(() => undefined)
    // The animated wordmark is drawn in text: a screen is new when its first words are.
    if (text !== undefined && text.slice(0, 40) !== seen.at(-1)?.text.slice(0, 40)) {
      seen.push({ at: Date.now() - began, url: page.url(), text })
      changed = Date.now()
      if (!early && text) {
        early = true
        await page.screenshot({ path: join(OUT, `${name}-1-first.png`) }).catch(() => {})
      }
    }
    await sleep(150)
  }
  page.off('framenavigated', onLoad)
  await page.screenshot({ path: join(OUT, `${name}-2-end.png`) }).catch(() => {})
  const workers = await page
    .evaluate(async () => ({
      workers: (await navigator.serviceWorker?.getRegistrations())?.map((row) => row.scope),
      caches: await Promise.all(
        (await caches.keys()).map(async (name) => [
          name,
          (await (await caches.open(name)).keys()).length,
        ]),
      ),
    }))
    .catch((error: Error) => error.message.split('\n')[0])
  // Asked once more: a page may have opened after the last look above.
  const end = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '')
  const told = end.includes('This workspace moved to Podium Cloud')
  const kept = await page
    .evaluate(() => [...document.querySelectorAll('textarea')].map((box) => box.value))
    .catch(() => [])
  const links = await page
    .evaluate(() => [...document.querySelectorAll('a')].map((link) => link.href))
    .catch(() => [])
  const result = { name, told, loads: loads.length, loadedUrls: loads, seen, links, kept, workers }
  results.push(result)
  log(told ? 'TOLD    ' : 'NOT TOLD', name, `${loads.length} loads`, JSON.stringify(seen))
  log('   ', JSON.stringify({ links, kept, workers }))
  writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 2))
  return result
}

type Scenario = (page: Page, name: string, origin: string, ctx: BrowserContext) => Promise<unknown>
interface Row {
  kind: Kind
  /** Open before the move, and left open over it. */
  before?: boolean
  /** Never used the old address: a new phone, or private browsing. */
  fresh?: boolean
  /** The browser's clock is a day ahead. */
  later?: boolean
  run: Scenario
}
const SCENARIOS: Record<string, Row> = {
  // The page at the web root: neither worker answers it.
  root: { kind: 'phone', run: (p, n, o) => watch(n, p, () => p.goto(`${o}/`)) },
  reopen: {
    kind: 'phone',
    run: async (p, n, o) => {
      await watch(n, p, () => p.goto(`${o}/mobile`))
      await watch(`${n}-reload`, p, () => p.reload(), 8_000)
    },
  },
  'deep-link': {
    kind: 'phone',
    run: (p, n, o) => watch(n, p, () => p.goto(`${o}/mobile/session/01JOLDADDRESS`)),
  },
  'open-link': {
    kind: 'phone',
    run: async (p, n, o, ctx) => {
      await watch(n, p, () => p.goto(`${o}/mobile`))
      // Only now: an intercepting context can hold back the browser's own request for a worker.
      await ctx.route(`${APP}/**`, (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<h1>Podium Cloud</h1><p>${route.request().url()}</p>`,
        }),
      )
      const popup = ctx.waitForEvent('page', { timeout: 5_000 }).catch(() => undefined)
      await p.getByRole('link').first().tap()
      const child = await popup
      await sleep(1_500)
      results.push({ name: `${n}-tapped`, landed: (child ?? p).url() })
      log('    tapped, landed on', (child ?? p).url())
    },
  },
  'desktop-root': { kind: 'desktop', run: (p, n, o) => watch(n, p, () => p.goto(`${o}/`)) },
  'desktop-deep-link': {
    kind: 'desktop',
    run: (p, n, o) => watch(n, p, () => p.goto(`${o}/workspace`), 20_000),
  },
  private: { kind: 'phone', fresh: true, run: (p, n, o) => watch(n, p, () => p.goto(`${o}/mobile`)) },
  'a-day-later': {
    kind: 'phone',
    later: true,
    run: (p, n, o) =>
      watch(n, p, async () => {
        await p.goto(`${o}/mobile`)
        log('    the browser says it is', await p.evaluate(() => new Date().toISOString()))
      }),
  },
  // The browser emptied the worker's cache and kept the worker.
  'cache-emptied': {
    kind: 'phone',
    before: true,
    run: async (p, n) => {
      await p.evaluate(async () => {
        for (const name of await caches.keys()) {
          const cache = await caches.open(name)
          for (const entry of await cache.keys()) await cache.delete(entry)
        }
      })
      await watch(n, p, () => p.reload())
    },
  },
  // A new tab of a browser that never stopped.
  'new-tab': {
    kind: 'phone',
    before: true,
    run: async (p, n, o, ctx) => {
      const tab = await ctx.newPage()
      await p.close()
      await watch(n, tab, () => tab.goto(`${o}/mobile/session/01JOLDADDRESS`))
    },
  },
  // Open before the move and still open after it.
  'left-open': { kind: 'phone', before: true, run: (p, n) => leftOpen(p, n) },
  'desktop-left-open': { kind: 'desktop', before: true, run: (p, n) => leftOpen(p, n) },
}

/** Left alone; then a phone's resume, hidden and visible again with no navigation; then reloaded. */
async function leftOpen(page: Page, name: string): Promise<void> {
  await watch(name, page, async () => {}, 8_000)
  await watch(
    `${name}-resumed`,
    page,
    () =>
      page.evaluate(() => {
        for (const state of ['hidden', 'visible']) {
          Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
          document.dispatchEvent(new Event('visibilitychange'))
        }
      }),
    5_000,
  )
  const offer = page.getByRole('button', { name: 'Refresh to the new version of Podium' })
  if (await offer.isVisible().catch(() => false))
    await watch(`${name}-refreshed`, page, () => offer.click())
  else await watch(`${name}-reloaded`, page, () => page.reload())
}

/** Browsers decide when to ask for a new worker: one pass says little about that. */
const REPEAT = Number(process.env.REPEAT ?? 1)
const only = process.env.ONLY?.split(',')
const wanted = Object.entries(SCENARIOS)
  .filter(([name]) => !only || only.includes(name))
  .filter(([, row]) => !row.later || process.env.FAKETIME_LIB)
const pairs = list('PAIRS', 'chromium-https,webkit-https').map((pair) => {
  const [browser, scheme] = pair.split('-') as [string, string]
  return { browser, scheme }
})
const health = (status: number) => async () =>
  (await fetch(`http://localhost:${PORT}/health`)).status === status

let serving: ChildProcess | undefined
const proxy = await startProxy()
try {
  serving = start(OLD, ['tests/e2e/serve-harness.ts'], {
    PORT: String(PORT),
    PODIUM_PASSWORD: PASSWORD,
    PODIUM_DEVELOPMENT: '1',
    PODIUM_UPDATE_CHANNEL: 'edge',
  })
  await until('the old server answers', 120_000, health(200))
  const left: { id: string; origin: string; row: Row; page: Page; context: BrowserContext }[] = []
  const rows = (before: boolean) =>
    pairs.flatMap((pair) =>
      wanted
        .filter(([, row]) => (row.before ?? false) === before)
        // Its profile does not outlive the browser, so no second browser can start a day later.
        .filter(([, row]) => !(row.later && pair.browser === 'webkit'))
        .flatMap(([name, row]) =>
          Array.from({ length: REPEAT }, (_, turn) => ({
            ...pair,
            name: turn ? `${name}-again-${turn}` : name,
            row,
          })),
        ),
    )
  const dirOf = (browser: string, scheme: string, name: string) =>
    join(work, `${browser}-${scheme}-${name}`)
  await sideBySide([...rows(false), ...rows(true)], async ({ browser, scheme, name, row }) => {
    if (row.fresh) return
    const id = `${browser}-${scheme}-${name}`
    const dir = dirOf(browser, scheme, name)
    try {
      const open = await prepare(browser, scheme, row.kind, dir, row.before === true)
      if (open) left.push({ id, origin: ORIGINS[scheme]!, row, ...open })
    } catch (error) {
      log('PREPARE FAILED', id, (error as Error).message)
      results.push({ name: `prepare-${id}`, failed: (error as Error).message })
    }
  })
  await stop(serving)

  await until('the old server leaves the port', 30_000, () =>
    fetch(`http://localhost:${PORT}/health`).then(
      () => false,
      () => true,
    ),
  )
  await sleep(1_000)
  log('the notice takes the port, from', NOTICE)
  serving = start(
    NOTICE,
    [
      '-e',
      `import { startMovedNotice } from './packages/runtime/src/moved-notice'
       import { mintUpdateSigningKey, signMoveStatement } from './packages/runtime/src/update-signing-key'
       const at = { bindHost: '0.0.0.0', port: ${PORT} }
       const up = await startMovedNotice(${TO_MACHINE}
         ? { serverMovedTo: { ...at, statement: signMoveStatement(mintUpdateSigningKey(), {
             kind: 'machine', movedTo: 'http://192.0.2.10:18787', at: new Date().toISOString() }) } }
         : { workspaceId: 'ws_moved', movedTo: {
             ...at, url: '${API}', appUrl: '${APP}', workspaceSlug: '${SLUG}' } })
       if (!up) throw new Error('the notice did not bind')
       setInterval(() => {}, 1000)`,
    ],
    {},
  )
  await until('the notice listens', 30_000, () =>
    TO_MACHINE
      ? fetch(`http://localhost:${PORT}/health`).then(
          () => false,
          (error: { code?: string }) => error.code !== 'ConnectionRefused',
        )
      : health(410)(),
  )
  const afterwards = sideBySide(left, async ({ id, origin, row, page: old, context }) => {
    // Not one that was left open: a new tab of the same browser.
    const page = row.before ? old : await context.newPage()
    if (page !== old) await old.close()
    await row
      .run(page, id, origin, context)
      .catch((error: Error) => log('SCENARIO FAILED', id, error.message))
    await context.close()
  })
  await sideBySide(rows(false), async ({ browser, scheme, name, row }) => {
    const id = `${browser}-${scheme}-${name}`
    if (left.some((open) => open.id === id)) return
    const later = row.later ? AFTER_A_DAY : {}
    const context = await open(browser, dirOf(browser, scheme, name), row.kind, later)
    const page = context.pages()[0] ?? (await context.newPage())
    await row
      .run(page, id, ORIGINS[scheme]!, context)
      .catch((error: Error) => log('SCENARIO FAILED', id, error.message))
    await context.close()
  })
  await afterwards
} finally {
  if (serving) await stop(serving)
  proxy.closeAllConnections()
  proxy.close()
}
log('done', OUT)
process.exit(0)
