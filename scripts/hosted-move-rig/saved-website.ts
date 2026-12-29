/**
 * THE HOSTED WEBSITE'S SAVED COPY, IN REAL BROWSERS (POD-9211, POD-9215): Podium Cloud's two sites
 * start without a network, take a newer release, and show nobody another workspace's data.
 *
 *   bun --conditions=@podium/source scripts/hosted-move-rig/saved-website.ts
 *     SITES     name=folder,name=folder: `new` and `newer` (two builds), and optionally `old`, a
 *               site whose app host does not allow the phone's worker. Each folder is laid out as the deployed app host's:
 *               serve.ts, src/ and dist/. The rig's `up` runs with RIG_NO_APP=1; this script is the
 *               app host, so it can change the release and cut the network.
 *     CONTROL_TOKEN  the hosted rig's control token        RIG_TLS  its tls folder
 *     ENGINES   webkit,chromium      ONLY  phone,accounts,desktop,web-accounts,web-starts,signed-out
 *     PODIUM_WEBKIT_EXECUTABLE   a WebKit launcher, where the host lacks its libraries
 *     FIXTURE   a file that keeps the accounts and workspaces for the next run
 *     OUT       results.json and screenshots
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer, type Server } from 'node:https'
import { join } from 'node:path'
import { type BrowserContext, chromium, devices, type Page, webkit } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from '../../apps/server/src/router'

const need = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}
const SITES = Object.fromEntries(
  need('SITES')
    .split(',')
    .map((row) => row.split('=') as [string, string]),
)
const TLS = need('RIG_TLS')
const OUT = need('OUT')
const APP = 'https://localhost:7443'
const API = 'https://localhost:7444'
const ENGINES = (process.env.ENGINES ?? 'webkit,chromium').split(',')
const ONLY = (
  process.env.ONLY ?? 'phone,accounts,desktop,web-accounts,web-starts,signed-out'
).split(',')
const RUN = Date.now().toString(36)
mkdirSync(OUT, { recursive: true })
const { defaultBrowserType: _, ...iPhone } = devices['iPhone 13']
const { defaultBrowserType: __, ...desktop } = devices['Desktop Chrome']
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const began = Date.now()

const results: { check: string; pass: boolean; evidence: unknown }[] = []
async function check(name: string, run: () => Promise<unknown>): Promise<void> {
  let pass = true
  const evidence = await run().catch((error: Error) => {
    pass = false
    return String(error.message ?? error).slice(0, 4_000)
  })
  results.push({ check: name, pass, evidence })
  const s = ((Date.now() - began) / 1000).toFixed(0)
  console.log(`${pass ? 'PASS' : 'FAIL'} ${s}s ${name} ${JSON.stringify(evidence)}`)
  writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 2))
}
async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined | false>) {
  const end = Date.now() + ms
  let last: unknown
  while (Date.now() < end) {
    try {
      const value = await probe()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(200)
  }
  throw new Error(`timed out: ${what}${last ? ` (${String(last).split('\n')[0]})` : ''}`)
}
function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

// ---- the app host, its releases and the network -------------------------------------------------

let host: ChildProcess | undefined
/** Every script of the phone site takes this long: a slow network. */
let scriptDelayMs = 0
async function serve(site: string): Promise<void> {
  if (host) {
    const gone = new Promise((done) => host?.once('exit', done))
    host.kill('SIGTERM')
    await gone
  }
  const folder = SITES[site]
  if (!folder) throw new Error(`SITES names no ${site}`)
  host = spawn(process.execPath, [join(folder, 'serve.ts')], {
    env: { ...process.env, PODIUM_APP_URL: APP },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  await until(
    `${site} is served`,
    15_000,
    async () => (await fetch('http://127.0.0.1:8081/version')).ok,
  )
}
const versionOf = (site: string) =>
  JSON.parse(readFileSync(join(SITES[site]!, 'dist/mobile/podium-build.json'), 'utf8'))
    .appVersion as string

let front: Server | undefined
async function connectNetwork(): Promise<void> {
  if (front) return
  await control('/api-join')
  front = createServer(
    { key: readFileSync(join(TLS, 'server.key')), cert: readFileSync(join(TLS, 'server.crt')) },
    (req, res) => {
      const forward = () =>
        req.pipe(
          httpRequest(
            {
              host: '127.0.0.1',
              port: 8081,
              method: req.method,
              path: req.url,
              headers: req.headers,
            },
            (answer) => {
              res.writeHead(answer.statusCode ?? 502, answer.headers)
              answer.pipe(res)
            },
          ).on('error', () => res.writeHead(502).end()),
        )
      if (scriptDelayMs && req.url?.startsWith('/mobile/_expo/')) setTimeout(forward, scriptDelayMs)
      else forward()
    },
  )
  await new Promise<void>((done) => front?.listen(7443, () => done()))
}
const control = (path: string, body?: unknown) =>
  fetch(`http://localhost:7499${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${need('CONTROL_TOKEN')}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
/** Both hosts refuse connections. Not the browsers' own offline switch: WebKit's also stops pages
 * a worker would answer. */
async function cutNetwork(): Promise<void> {
  await control('/api-cut')
  const closing = front
  front = undefined
  closing?.closeAllConnections()
  await new Promise((done) => closing?.close(done))
}

// ---- accounts -----------------------------------------------------------------------------------

const PASSWORD = 'saved-website-rig-1'
const api = (path: string, init: RequestInit = {}, cookie = '') =>
  fetch(`${API}${path}`, {
    ...init,
    headers: { origin: APP, 'content-type': 'application/json', cookie },
    tls: { rejectUnauthorized: false },
  } as RequestInit)
interface Account {
  email: string
  cookies: string[]
  organisationId: string
}
async function account(name: string): Promise<Account> {
  const email = `${name}-${RUN}@example.com`
  // The platform limits sign-ups per address: a refused one waits its turn.
  let made: { organisationId?: string; status?: number } = {}
  for (let attempt = 0; attempt < 12; attempt++) {
    const answer = await control('/account', { name, email, password: PASSWORD, plan: 'team' })
    made = (await answer.json()) as typeof made
    if (made.status !== 429) break
    await sleep(10_000)
  }
  if (!made.organisationId) throw new Error(`no account ${email}: ${JSON.stringify(made)}`)
  return { email, organisationId: made.organisationId, cookies: await signIn(email) }
}
async function signIn(email: string): Promise<string[]> {
  const body = JSON.stringify({ email, password: PASSWORD })
  const answer = await until('a sign-in', 60_000, async () => {
    const response = await api('/platform/auth/sign-in/email', { method: 'POST', body })
    if (response.status === 429) await sleep(5_000)
    return response.ok && response
  })
  return answer.headers.getSetCookie().map((row) => row.split(';')[0]!)
}
/** A workspace with one task, whose title says which workspace it is. */
async function workspace(owner: Account, slug: string) {
  const cookie = owner.cookies.join('; ')
  const made = await api(
    '/platform/workspaces',
    { method: 'POST', body: JSON.stringify({ slug, organizationId: owner.organisationId }) },
    cookie,
  )
  if (made.status !== 201) throw new Error(`no workspace: ${made.status} ${await made.text()}`)
  const { id } = (await made.json()) as { id: string }
  const client = createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `${API}/trpc`,
        headers: { ...TRPC_REQUEST_HEADERS, cookie, origin: APP, 'Podium-Workspace-Id': id },
        fetch: ((url: string, init: RequestInit) =>
          fetch(url, { ...init, tls: { rejectUnauthorized: false } } as RequestInit)) as never,
      }),
    ],
  })
  // A task belongs to a repository on a machine. No screen here needs the machine itself, so it is
  // two rows in the rig's own database rather than a second computer.
  const machineId = `machine-${slug}`
  const now = new Date().toISOString()
  execFileSync('docker', [
    ...['exec', 'move-rig-pg', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'podium'],
    ...['-d', 'podium_pools', '-c'],
    `insert into machines (workspace_id, id, name, hostname, token_hash, created_at, last_seen_at)
       values ('${id}', '${machineId}', 'Rig', 'rig', 'none', '${now}', '${now}');
     insert into repos (workspace_id, machine_id, path, repo_name, added_at, repo_id)
       values ('${id}', '${machineId}', '/work', 'work', '${now}', 'repo-${slug}');`,
  ])
  const title = `Task of ${slug}`
  await until(`${slug} takes a task`, 60_000, async () => {
    const made = (await client.issues.create.mutate({
      ...{ title, repoPath: '/work', machineId, startNow: false },
    } as never)) as { id: string }
    // The Work list shows it only once it is under way.
    await client.issues.update.mutate({ id: made.id, patch: { stage: 'in_progress' } } as never)
    return true
  })
  return { id, slug, title }
}

// ---- browsers -----------------------------------------------------------------------------------

async function open(engine: string, kind: 'phone' | 'desktop', who?: Account, cookies?: string[]) {
  const executablePath = engine === 'webkit' ? process.env.PODIUM_WEBKIT_EXECUTABLE : undefined
  const browser = await (engine === 'webkit' ? webkit : chromium).launch({
    ...(executablePath ? { executablePath } : {}),
    args: engine === 'webkit' ? [] : ['--no-sandbox', '--ignore-certificate-errors'],
  })
  const context = await browser.newContext({
    ...(kind === 'phone' ? iPhone : desktop),
    ignoreHTTPSErrors: true,
  })
  context.once('close', () => void browser.close())
  if (who) await signInBrowser(context, cookies ?? who.cookies)
  return context
}
async function signInBrowser(context: BrowserContext, cookies: string[]): Promise<void> {
  await context.addCookies(
    cookies.map((row) => {
      const at = row.indexOf('=')
      return {
        name: row.slice(0, at),
        value: row.slice(at + 1),
        url: API,
        secure: true,
        httpOnly: true,
        sameSite: 'Lax' as const,
      }
    }),
  )
}
/** What the page says, without the wordmark, which is drawn in text. */
const text = (page: Page) =>
  page.evaluate(() =>
    (document.body?.innerText ?? '')
      .split('\n')
      .filter((line) => !/[$]/.test(line))
      .join('\n'),
  )
let failures = 0
const shows = (page: Page, what: string, ms = 12_000) =>
  until(`the page shows "${what}"`, ms, async () => (await text(page)).includes(what)).catch(
    async (error: Error) => {
      const seen = await text(page).catch(() => '(no page)')
      await shot(page, `failed-${++failures}`).catch(() => {})
      throw new Error(
        `${error.message} at ${page.url()}: ${seen.replace(/\s+/g, ' ').slice(0, 300)}`,
      )
    },
  )
const shot = (page: Page, name: string) => page.screenshot({ path: join(OUT, `${name}.png`) })
const buildOf = (page: Page) =>
  page.evaluate(() =>
    document.querySelector('meta[name="podium-version"]')?.getAttribute('content'),
  )
const worker = (page: Page) =>
  page.evaluate(async () => {
    const rows = await navigator.serviceWorker.getRegistrations()
    const saved = await Promise.all(
      (await caches.keys()).map(async (name) => (await (await caches.open(name)).keys()).length),
    )
    return {
      scopes: rows.map((row) => new URL(row.scope).pathname).sort(),
      controlled: navigator.serviceWorker.controller?.state === 'activated',
      saved: saved.reduce((sum, count) => sum + count, 0),
    }
  })
/** The browser has saved the whole site and the open page is under its worker. */
async function saved(page: Page, site?: string) {
  let now: Awaited<ReturnType<typeof worker>> | undefined
  return until('', 30_000, async () => {
    now = await worker(page)
    return now.controlled && now.saved >= filesOf(site ?? 'new') && now
  }).catch((error: Error) => {
    throw new Error(`the site is not saved: ${JSON.stringify(now)} ${error.message}`)
  })
}
/** How many files the phone site's worker saves. */
const filesOf = (site: string) =>
  readFileSync(join(SITES[site] as string, 'dist/mobile/sw.js'), 'utf8').match(/\{url:"/g)
    ?.length ?? 0
/** Every document this page loaded, for finding loops. */
function documents(page: Page): string[] {
  const seen: string[] = []
  page.on('domcontentloaded', () => seen.push(page.url().replace(APP, '')))
  return seen
}
async function offline<T>(run: () => Promise<T>): Promise<T> {
  await cutNetwork()
  try {
    return await run()
  } finally {
    await connectNetwork()
  }
}
/** Now and then Chromium drops some of the saved copy's scripts, and the page offers Reload
 * (`ONLY=web-starts` counts it). Press it once, as a person would, and say so in the evidence. */
const reloaded = new WeakSet<Page>()
async function reloadOnce(page: Page): Promise<boolean> {
  if (reloaded.has(page) || !(await text(page)).includes('app did not start')) return false
  reloaded.add(page)
  await page.reload()
  return true
}
/** Wait for the page's own screen, past one Reload. Whoever calls says what must be on it. */
const started = (page: Page, expected: string) =>
  until('the app starts', 20_000, async () => {
    if ((await text(page)).includes(expected)) return true
    return reloadOnce(page)
  }).catch(() => {})
/** What the desktop app's window tells the page about a server elsewhere (remote_injection_script). */
const desktopApp = 'window.__PODIUM_SKIP_SETUP__ = true'
/** Open an address in a new tab with no network and wait for what it must show. */
async function startOffline(
  context: BrowserContext,
  path: string,
  expected: string,
  name: string,
  inDesktopApp = false,
) {
  const page = await context.newPage()
  if (inDesktopApp) await page.addInitScript(desktopApp)
  const loads = documents(page)
  const answered: string[] = []
  page.on('response', (response) => {
    if (response.url().startsWith(API)) answered.push(response.url())
  })
  try {
    const from = Date.now()
    await page.goto(APP + path)
    await started(page, expected)
    await shows(page, expected)
    const ms = Date.now() - from
    await sleep(1_500)
    await shot(page, name)
    expect(answered.length === 0, `the API answered: ${answered[0]}`)
    return {
      ...{ ms, url: page.url().replace(APP, ''), loads: loads.length, build: await buildOf(page) },
      ...(reloaded.has(page) ? { reloaded: true } : {}),
    }
  } finally {
    await page.close()
  }
}
const each = (run: (engine: string) => Promise<unknown>) => Promise.all(ENGINES.map(run))

// ---- the scenarios ------------------------------------------------------------------------------

async function makeFixture() {
  const alice = await account('alice')
  const bob = await account('bob')
  const [team, home, other] = await Promise.all([
    workspace(alice, `team-${RUN}`),
    workspace(alice, `home-${RUN}`),
    workspace(bob, `other-${RUN}`),
  ])
  return { alice, bob, team, home, other }
}
const kept = process.env.FIXTURE
const fixture: Awaited<ReturnType<typeof makeFixture>> =
  kept && existsSync(kept) ? JSON.parse(readFileSync(kept, 'utf8')) : await makeFixture()
if (kept) writeFileSync(kept, JSON.stringify(fixture), { mode: 0o600 })
const { alice, bob, team, home, other } = fixture
// A run signs its first account out, so each run signs in again.
alice.cookies = await signIn(alice.email)
bob.cookies = await signIn(bob.email)
console.log('workspaces', JSON.stringify([team, home, other]))
const LIST = '/mobile/work'
const at = (id: string, path = LIST) => `${path}?workspaceId=${id}`
await connectNetwork()

async function phone(): Promise<void> {
  const one = new Map<string, BrowserContext>()
  const two = new Map<string, BrowserContext>()
  await each(async (engine) => {
    one.set(engine, await open(engine, 'phone', alice))
    two.set(engine, await open(engine, 'phone', alice))
  })
  const all = [...one.values(), ...two.values()]

  if (SITES.old) {
    await serve('old')
    const refusals = new Map<string, string[]>()
    await each((engine) =>
      check(`${engine} before the fix: the site opens and saves nothing`, async () => {
        const context = one.get(engine)!
        const page = await context.newPage()
        const said: string[] = []
        refusals.set(engine, said)
        page.on('console', (message) => {
          if (/service worker|scope/i.test(message.text())) said.push(message.text().slice(0, 200))
        })
        await page.goto(APP + at(team.id))
        await shows(page, team.title)
        await sleep(3_000)
        const now = await worker(page)
        await page.close()
        expect(now.scopes.length === 0, `registered ${now.scopes}`)
        return { said, ...now }
      }),
    )
    await offline(() =>
      each((engine) =>
        check(`${engine} before the fix: no start without a network`, async () => {
          const page = await one.get(engine)!.newPage()
          const failed = await page.goto(APP + at(team.id), { timeout: 10_000 }).then(
            () => undefined,
            (error: Error) => error.message.split('\n')[0],
          )
          await page.close()
          expect(failed, 'the page opened')
          return failed
        }),
      ),
    )
  }

  await serve('new')
  await each((engine) =>
    check(`${engine}: the phone site registers its worker and saves itself`, async () => {
      const page = await one.get(engine)!.newPage()
      const loads = documents(page)
      await page.goto(APP + at(team.id))
      await shows(page, team.title)
      const now = await saved(page)
      const isolated = await page.evaluate(() => crossOriginIsolated)
      const index = await page.evaluate(async () => {
        const response = await caches.match('/mobile/index.html', { ignoreSearch: true })
        return response?.headers.get('content-security-policy')?.includes('sha256-')
      })
      expect(index, 'the saved page has no policy')
      await sleep(3_000)
      expect(loads.length <= 2, `loads: ${loads}`)
      return { ...now, isolated, loads, build: await buildOf(page) }
    }),
  )
  // A second browser opens both workspaces; its first visit uses the name.
  await each((engine) =>
    check(`${engine}: a browser with two workspaces, the first opened by its name`, async () => {
      const page = await two.get(engine)!.newPage()
      const loads = documents(page)
      await page.goto(`${APP}${LIST}?workspace=${team.slug}`)
      await shows(page, team.title)
      expect(page.url().includes(`workspaceId=${team.id}`), page.url())
      const first = await saved(page)
      await page.goto(APP + at(home.id))
      await shows(page, home.title)
      expect(!(await text(page)).includes(team.title), 'shows the other workspace')
      expect(first && first.scopes.join() === '/mobile', `scopes ${first && first.scopes}`)
      await sleep(3_000)
      const seen = [...loads]
      const second = await saved(page)
      await page.close()
      return { loads: seen, first, second }
    }),
  )

  await offline(async () => {
    await each(async (engine) => {
      const single = one.get(engine)!
      const both = two.get(engine)!
      // Each has a tab of its own and none changes what another reads.
      await Promise.all([
        check(`${engine} offline: the workspace's address`, () =>
          startOffline(single, at(team.id), team.title, `${engine}-offline-workspace`),
        ),
        check(`${engine} offline: the bare address, one workspace held`, async () => {
          const seen = await startOffline(single, LIST, team.title, `${engine}-offline-bare`)
          expect(seen.url.includes(`workspaceId=${team.id}`), seen.url)
          return seen
        }),
        check(`${engine} offline: the home-screen address opens the app`, () =>
          startOffline(single, '/mobile', team.title, `${engine}-offline-home-screen`),
        ),
        check(`${engine} offline: each of two workspaces under its own address`, async () => [
          await startOffline(both, at(team.id), team.title, `${engine}-offline-two-team`),
          await startOffline(both, at(home.id), home.title, `${engine}-offline-two-home`),
        ]),
        check(`${engine} offline: the name opens the workspace it had`, async () => {
          const path = `${LIST}?workspace=${team.slug}`
          const seen = await startOffline(both, path, team.title, `${engine}-offline-name`)
          expect(seen.url.includes(`workspaceId=${team.id}`), seen.url)
          return seen
        }),
        check(`${engine} offline: an address this browser never opened shows no data`, () =>
          startOffline(single, at(home.id), 'Cannot reach', `${engine}-offline-not-held`),
        ),
        check(`${engine} offline: the bare address with two held asks for the network`, () =>
          startOffline(both, '/mobile', 'Cannot reach', `${engine}-offline-ambiguous`),
        ),
      ])
    })
  })

  const refresh = async (engine: string, page: Page, name: string, loads: string[]) => {
    const offer = page.getByTestId('served-build-refresh')
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await offer.waitFor({ timeout: 20_000 })
    await shot(page, `${engine}-${name}-offer`)
    loads.length = 0
    await page.getByRole('button', { name: /^Refresh to the new version/ }).tap()
    const from = Date.now()
    await until(
      'the page runs the newer build',
      60_000,
      async () => (await buildOf(page)) === versionOf('newer'),
    )
    const ms = Date.now() - from
    await shows(page, team.title)
    await sleep(6_000)
    const seen = [...loads]
    expect(page.url().includes(`workspaceId=${team.id}`), `ended at ${page.url()}`)
    expect(!(await offer.isVisible()), 'the offer is still there')
    await shot(page, `${engine}-${name}-after`)
    expect(seen.length <= 4, `a loop: ${seen}`)
    // The next tab is served by the new worker, with all of its files.
    // On a slow network it first finishes its downloads.
    const nextTab = async () => {
      const tab = await page.context().newPage()
      try {
        await tab.goto(APP + at(team.id))
        await saved(tab, 'newer')
        return (await buildOf(tab)) === versionOf('newer')
      } finally {
        await tab.close()
      }
    }
    await until('the next tab runs the newer build', 40_000, nextTab)
    return { ms, nextTabMs: Date.now() - from, loads: seen }
  }
  const pages = new Map<string, Page>()
  await each(async (engine) => {
    const page = await two.get(engine)!.newPage()
    await page.goto(APP + at(team.id))
    await shows(page, team.title)
    pages.set(engine, page)
  })
  // `one` still has the page it opened first: neither has asked for a worker since.
  await serve('newer')
  await each((engine) =>
    check(
      `${engine} a new release: opening the site brings it, with nothing to offer`,
      async () => {
        const page = await one.get(engine)!.newPage()
        const loads = documents(page)
        await page.goto(APP + at(team.id))
        await shows(page, team.title)
        const build = await buildOf(page)
        expect(build === versionOf('newer'), `build ${build}`)
        // Its worker saves the new site and takes over, under the page that runs it.
        await saved(page, 'newer')
        await sleep(3_000)
        const seen = [...loads]
        const offered = await page.getByTestId('served-build-refresh').isVisible()
        await page.close()
        expect(seen.length <= 2 && !offered, `loads ${seen}, offered ${offered}`)
        return { build, loads: seen }
      },
    ),
  )
  await each((engine) =>
    check(`${engine} a new release: Refresh brings it`, async () => {
      const page = one.get(engine)!.pages()[0]!
      return refresh(engine, page, 'refresh', documents(page))
    }),
  )
  scriptDelayMs = 1_000
  await each((engine) =>
    check(`${engine} a new release on a slow network: Refresh brings it`, async () => {
      const page = pages.get(engine)!
      return refresh(engine, page, 'refresh-slow', documents(page))
    }),
  )
  scriptDelayMs = 0
  await offline(() =>
    each((engine) =>
      check(`${engine} offline after the release: starts, on the newer build`, async () => {
        const seen = await startOffline(
          one.get(engine)!,
          at(team.id),
          team.title,
          `${engine}-offline-newer`,
        )
        expect(seen.build === versionOf('newer'), `build ${seen.build}`)
        return seen
      }),
    ),
  )

  await Promise.all(all.map((context) => context.close()))
}

/** "Use another account" signs the first one out, then opens the form at an address of its own. */
async function signedOutForm(page: Page): Promise<void> {
  await page.goto(`${APP}/account/sign-in?switchAccount=1`)
  await until('the account is signed out', 15_000, async () => {
    return !page.url().includes('switchAccount')
  }).catch(async (error: Error) => {
    throw new Error(`${error.message}: ${(await text(page)).slice(0, 300)}`)
  })
  await page.locator('input[name="email"]').waitFor({ timeout: 15_000 })
}

/** One browser, two workspaces of one account, then a sign-out, by each of its two ways. */
async function accounts(): Promise<void> {
  await serve('new')
  const phoneOut = new Map<string, BrowserContext>()
  const pageOut = new Map<string, BrowserContext>()
  // Each browser is its own sign-in: one that signs out must not end the others'.
  const signIns: string[][] = []
  for (const _ of ENGINES) signIns.push(await signIn(alice.email), await signIn(alice.email))
  const prepare = async (engine: string) => {
    const context = await open(engine, 'phone', alice, signIns.pop())
    const page = await context.newPage()
    for (const space of [team, home]) {
      await page.goto(APP + at(space.id))
      await shows(page, space.title)
    }
    await saved(page)
    return { context, page }
  }
  await each((engine) =>
    Promise.all([
      check(`${engine}: Log out in one of two workspaces`, async () => {
        const { context, page } = await prepare(engine)
        phoneOut.set(engine, context)
        await page.goto(APP + at(team.id, '/mobile/settings'))
        try {
          await page.getByLabel('Log out').first().tap({ timeout: 15_000 })
          await until('the sign-in screen', 15_000, async () =>
            /SIGN IN TO PODIUM CLOUD|Continue with Podium Cloud/.test(await text(page)),
          )
        } catch (error) {
          throw new Error(`${error} at ${page.url()}: ${(await text(page)).slice(0, 300)}`)
        } finally {
          await shot(page, `${engine}-signed-out`)
          await page.close()
        }
      }),
      check(`${engine}: another account on the account page`, async () => {
        const { context, page } = await prepare(engine)
        pageOut.set(engine, context)
        await signedOutForm(page)
        await signInBrowser(context, bob.cookies)
        await page.goto(APP + at(other.id))
        await shows(page, other.title)
        expect(!(await text(page)).includes(team.title), 'shows the first account')
        await page.close()
      }),
    ]),
  )
  await offline(() =>
    each((engine) => {
      const none = (context: BrowserContext, id: string, name: string) =>
        startOffline(context, at(id), 'Cannot reach', `${engine}-${name}`)
      return Promise.all([
        check(`${engine} offline after Log out: neither workspace opens`, async () => [
          await none(phoneOut.get(engine)!, team.id, 'after-logout-team'),
          await none(phoneOut.get(engine)!, home.id, 'after-logout-home'),
        ]),
        check(`${engine} offline after the switch: the new account's workspace only`, async () => [
          await startOffline(
            pageOut.get(engine)!,
            at(other.id),
            other.title,
            `${engine}-after-switch-other`,
          ),
          await none(pageOut.get(engine)!, team.id, 'after-switch-team'),
          await none(pageOut.get(engine)!, home.id, 'after-switch-home'),
        ]),
      ])
    }),
  )
  for (const context of [...phoneOut.values(), ...pageOut.values()]) await context.close()
}

async function desktopSite(): Promise<void> {
  const contexts = new Map<string, BrowserContext>()
  const accountPages = new Map<string, { page: Page; loads: string[] }>()
  // Each its own sign-in: one signs out below.
  for (const engine of ENGINES)
    contexts.set(engine, await open(engine, 'desktop', alice, await signIn(alice.email)))
  const all = [...contexts.values()]
  await serve('new')
  await each((engine) =>
    check(`${engine} desktop: the web site saves itself, and leaves /mobile alone`, async () => {
      const page = await contexts.get(engine)!.newPage()
      await page.goto(`${APP}/w/${team.slug}/workspace`)
      const now = await saved(page)
      const phonePage = await contexts.get(engine)!.newPage()
      await phonePage.goto(APP + at(team.id))
      await shows(phonePage, team.title)
      const both = await saved(phonePage)
      await phonePage.close()
      expect(both.scopes.join() === '/,/mobile', `scopes ${both.scopes}`)
      return { now, both }
    }),
  )
  // The worker answers these addresses itself, so the page must send a phone on.
  const signIns = new Map<string, string[]>()
  for (const engine of ENGINES) signIns.set(engine, await signIn(alice.email))
  await each((engine) =>
    check(`${engine} phone with the web site saved: /w/<name> opens the phone app`, async () => {
      const context = await open(engine, 'phone', alice, signIns.get(engine))
      const page = await context.newPage()
      await page.goto(APP + web(team.slug))
      const now = await saved(page)
      const ends: string[] = []
      for (const path of ['', '/workspace?pane=none-such']) {
        await page.goto(APP + web(team.slug, path))
        await until('the phone app', 20_000, async () => page.url().startsWith(`${APP}/mobile`))
        if (!path) await shows(page, team.title)
        ends.push(page.url().replace(APP, ''))
      }
      await context.close()
      return { now, ends }
    }),
  )
  await offline(() =>
    each(async (engine) => {
      const visit = async (path: string) => {
        const page = await contexts.get(engine)!.newPage()
        try {
          await page.goto(`${APP}/w/${team.slug}${path}`, { timeout: 10_000 })
          await started(page, team.title)
          await shows(page, team.title)
          await shot(page, `${engine}-desktop-offline${path.replaceAll('/', '-')}`)
          return reloaded.has(page) ? { reloaded: true } : {}
        } finally {
          await page.close()
        }
      }
      await check(`${engine} desktop offline: a page inside the workspace opens`, () =>
        visit('/issues'),
      )
      for (const path of ['', '/workspace'])
        await check(`${engine} desktop offline: /w/<name>${path} opens`, () => visit(path))
    }),
  )
  await each(async (engine) => {
    // A sign-in form in the worker's scope, half filled in while the release arrives.
    const page = await contexts.get(engine)!.newPage()
    const loads = documents(page)
    await signedOutForm(page)
    await page.locator('input[name="email"]').fill('typed@example.com')
    loads.length = 0
    accountPages.set(engine, { page, loads })
  })
  // A browser of its own, with a page that stays open over the release.
  const openPages = new Map<string, Page>()
  for (const engine of ENGINES) {
    const context = await open(engine, 'desktop', alice, await signIn(alice.email))
    all.push(context)
    openPages.set(engine, await context.newPage())
  }
  await each(async (engine) => {
    const page = openPages.get(engine)!
    await page.goto(APP + web(team.slug))
    await shows(page, team.title, 30_000)
    await saved(page)
  })
  // Coming back to the window sooner than this after a page load asks nothing.
  await sleep(10_000)
  await serve('newer')
  await each((engine) =>
    check(`${engine} desktop: an open page says so, and its Reload brings it there`, async () => {
      const page = openPages.get(engine)!
      const loads = documents(page)
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      const notice = page.getByTestId('wire-skew-banner')
      await notice.waitFor({ timeout: 10_000 })
      const said = await notice.innerText()
      await shot(page, `${engine}-desktop-notice`)
      await notice.getByRole('button', { name: 'Reload' }).click()
      await until(
        'the newer build',
        20_000,
        async () => (await buildOf(page)) === versionOf('newer'),
      )
      await shows(page, team.title, 30_000)
      await sleep(3_000)
      expect(page.url() === APP + web(team.slug), `ended at ${page.url()}`)
      expect(!(await notice.isVisible()), 'the notice is still there')
      expect(loads.length <= 2, `loads ${loads}`)
      return { said, loads }
    }),
  )
  await each((engine) =>
    check(`${engine} desktop: opening a page after a release brings it at once`, async () => {
      const page = contexts.get(engine)!.pages()[0]!
      const loads = documents(page)
      await page.goto(APP + web(team.slug))
      const build = await buildOf(page)
      expect(build === versionOf('newer'), `build ${build}`)
      // This browser is signed out by now (the half-typed sign-in): the build is what counts.
      await sleep(8_000)
      expect(!(await page.getByTestId('wire-skew-banner').isVisible()), 'a needless notice')
      expect(loads.length <= 2, `loads ${loads}`)
      return { loads }
    }),
  )
  await each((engine) =>
    check(`${engine} desktop: the release leaves a half-typed sign-in alone`, async () => {
      const { page, loads } = accountPages.get(engine)!
      const typed = await page.locator('input[name="email"]').inputValue()
      expect(
        loads.length === 0 && typed === 'typed@example.com',
        `loads ${loads}, typed "${typed}"`,
      )
      return typed
    }),
  )
  await Promise.all(all.map((context) => context.close()))
}

/** The web site offline: whatever this address may not show, it shows none of it. */
async function refusedOffline(
  context: BrowserContext,
  path: string,
  name: string,
  inDesktopApp = false,
) {
  const secrets = [team, home, other].map((space) => space.title)
  const page = await context.newPage()
  if (inDesktopApp) await page.addInitScript(desktopApp)
  const said: string[] = []
  page.on('pageerror', (error) => said.push(String(error)))
  page.on('requestfailed', (request) => {
    if (request.url().startsWith(APP)) said.push(`${request.url()} ${request.failure()?.errorText}`)
  })
  try {
    await page.goto(APP + path, { timeout: 10_000 })
    const from = Date.now()
    const look = async () => {
      const seen = await text(page)
      const leaked = secrets.find((title) => seen.includes(title))
      if (leaked) {
        await shot(page, name)
        throw new Error(`${path} shows "${leaked}" at ${page.url().replace(APP, '')}`)
      }
      return seen
    }
    let seen = ''
    let settled = 0
    // It tries the server for about eight seconds before it says so.
    while (!settled && Date.now() - from < 30_000) {
      seen = await look()
      await reloadOnce(page)
      // The browser's screen, or the desktop app's.
      if (/retry|try again|^\s*offline/im.test(seen)) settled = Date.now() - from
      await sleep(200)
    }
    if (!settled) await shot(page, name)
    expect(settled, `${path} never said it has no connection: ${seen.slice(0, 200)} ${said}`)
    await sleep(2_000)
    seen = await look()
    await shot(page, name)
    return {
      ...{ settled, seen: seen.replace(/\s+/g, ' ').slice(0, 120) },
      ...(reloaded.has(page) ? { reloaded: true } : {}),
    }
  } finally {
    await page.close()
  }
}
const web = (slug: string, path = '/issues') => `/w/${slug}${path}`

/** What a page of this site can still read from this browser's storage, whoever is signed in. */
const leftBehind = (page: Page, titles: string[]) =>
  page.evaluate(async (titles) => {
    const holds = (value: unknown) => {
      const row = JSON.stringify(value) ?? ''
      return titles.some((title) => row.includes(title))
    }
    const stores: string[] = []
    for (const { name } of await indexedDB.databases()) {
      if (!name) continue
      const db = await new Promise<IDBDatabase>((done, fail) => {
        const opening = indexedDB.open(name)
        opening.onsuccess = () => done(opening.result)
        opening.onerror = () => fail(opening.error)
      })
      for (const store of db.objectStoreNames) {
        const rows = await new Promise<unknown[]>((done, fail) => {
          const reading = db.transaction(store).objectStore(store).getAll()
          reading.onsuccess = () => done(reading.result)
          reading.onerror = () => fail(reading.error)
        })
        const found = rows.filter(holds).length
        if (found) stores.push(`${name}/${store}: ${found} of ${rows.length}`)
      }
      db.close()
    }
    const keys = Object.keys(localStorage)
    return {
      stores,
      keys: keys.filter((key) => holds(localStorage.getItem(key))),
      // Everything that is not under one person's own prefix.
      shared: keys.filter((key) => !key.includes('.principal.')),
    }
  }, titles)

/** The web site offline goes by its address, and only while its person is signed in here. */
async function desktopAccounts(): Promise<void> {
  await serve('new')
  const byPage = new Map<string, BrowserContext>()
  const byApp = new Map<string, BrowserContext>()
  const elsewhere = new Map<string, { context: BrowserContext; cookies: string[] }>()
  const ownAddress = new Map<string, { context: BrowserContext; cookies: string[] }>()
  const signIns: string[][] = []
  for (const _ of ENGINES) for (let i = 0; i < 4; i++) signIns.push(await signIn(alice.email))
  const visit = async (context: BrowserContext, ...spaces: (typeof team)[]) => {
    const page = await context.newPage()
    for (const space of spaces) {
      await page.goto(APP + web(space.slug))
      await shows(page, space.title, 30_000)
      // Going on before the first visit saved the site would stop the saving.
      await saved(page)
    }
    // The replica writes behind the screen.
    await sleep(2_000)
    // WebKit drops a temporary browser's saved site with its last page. This one, which only the
    // host answers, keeps it and runs nothing of the site.
    await page.goto(`${APP}/health`)
    await page.evaluate(async () => {
      for (const name of await caches.keys()) await (await caches.open(name)).keys()
    })
  }
  await each((engine) =>
    check(`${engine} web: four browsers open workspaces of one account`, async () => {
      const cookies = [signIns.pop()!, signIns.pop()!, signIns.pop()!, signIns.pop()!]
      const [one, two, three, four] = [
        await open(engine, 'desktop', alice, cookies[0]),
        await open(engine, 'desktop', alice, cookies[1]),
        await open(engine, 'desktop', alice, cookies[2]),
        await open(engine, 'desktop', alice, cookies[3]),
      ]
      byPage.set(engine, one!)
      byApp.set(engine, two!)
      elsewhere.set(engine, { context: three!, cookies: cookies[2]! })
      ownAddress.set(engine, { context: four!, cookies: cookies[3]! })
      await Promise.all([
        visit(one!, team),
        visit(two!, team, home),
        visit(three!, team),
        visit(four!, team),
      ])
    }),
  )
  await offline(() =>
    each(async (engine) => {
      const one = byPage.get(engine)!
      const two = byApp.get(engine)!
      await Promise.all([
        check(`${engine} web offline: the workspace's address`, () =>
          startOffline(one, web(team.slug), team.title, `${engine}-web-team`),
        ),
        check(`${engine} web offline in the desktop app's window: the same`, async () => [
          await startOffline(one, web(team.slug), team.title, `${engine}-app-team`, true),
          await refusedOffline(one, web(home.slug), `${engine}-app-not-held`, true),
        ]),
        check(`${engine} web offline: another workspace's address shows no data`, () =>
          refusedOffline(one, web(home.slug), `${engine}-web-not-held`),
        ),
        check(`${engine} web offline: each of two workspaces under its own address`, async () => [
          await startOffline(two, web(team.slug), team.title, `${engine}-web-two-team`),
          await startOffline(two, web(home.slug), home.title, `${engine}-web-two-home`),
        ]),
      ])
    }),
  )
  await each((engine) =>
    Promise.all([
      check(`${engine} web: signs out on the account page`, async () => {
        const page = await byPage.get(engine)!.newPage()
        await signedOutForm(page)
        const left = await leftBehind(page, [team.title, home.title])
        await page.close()
        return left
      }),
      check(`${engine} web: signs out in one of two workspaces`, async () => {
        const page = await byApp.get(engine)!.newPage()
        await page.goto(APP + web(team.slug, '/settings/account'))
        try {
          // The list names every sign-in of the account: the row of this one.
          const row = '//*[text()="This device"]/ancestor::*[.//button][1]'
          await page
            .locator(row)
            .getByRole('button', { name: 'Sign out' })
            .click({ timeout: 15_000 })
          const sure = page.getByRole('button', { name: /^Sign out (client app|anyway)$/ })
          await sure.click({ timeout: 3_000 }).catch(() => {})
          // The settings page says "sign in" too: it must be gone.
          await until('the sign-in screen', 15_000, async () => {
            const now = await text(page)
            return !/Where you’re signed in/.test(now) && /Continue with|Sign in/i.test(now)
          })
          return await leftBehind(page, [team.title, home.title])
        } catch (error) {
          throw new Error(`${error} at ${page.url()}: ${(await text(page)).slice(0, 300)}`)
        } finally {
          await shot(page, `${engine}-web-signed-out`)
          await page.close()
        }
      }),
      check(`${engine} web: signed out from elsewhere, then the account page`, async () => {
        const { context, cookies } = elsewhere.get(engine)!
        await api('/platform/auth/sign-out', { method: 'POST', body: '{}' }, cookies.join('; '))
        const page = await context.newPage()
        // The form is there before the page knows whether somebody is signed in.
        const answer = page.waitForResponse((response) => response.url().includes('/get-session'))
        await page.goto(`${APP}/account/sign-in`)
        const session = await (await answer).json()
        await page.locator('input[name="email"]').waitFor({ timeout: 15_000 })
        await sleep(1_000)
        const kept = await page.evaluate(
          () => Object.entries(localStorage).filter(([key]) => key.includes('signed-in')).length,
        )
        await page.close()
        return { session, kept }
      }),
      check(`${engine} web: signed out from elsewhere, then the workspace's address`, async () => {
        const { context, cookies } = ownAddress.get(engine)!
        await api('/platform/auth/sign-out', { method: 'POST', body: '{}' }, cookies.join('; '))
        const page = await context.newPage()
        await page.goto(APP + web(team.slug))
        await page
          .getByText(/Continue with|Sign in/i)
          .first()
          .waitFor({ timeout: 20_000 })
        await page.close()
      }),
    ]),
  )
  const nothing = (contexts: (engine: string) => BrowserContext, after: string) =>
    each((engine) =>
      check(`${engine} web offline after ${after}: neither workspace opens`, async () => [
        await refusedOffline(contexts(engine), web(team.slug), `${engine}-web-after-${after}-team`),
        await refusedOffline(contexts(engine), web(home.slug), `${engine}-web-after-${after}-home`),
      ]),
    )
  await offline(() =>
    Promise.all([
      nothing((engine) => byPage.get(engine)!, 'account-page'),
      nothing((engine) => byApp.get(engine)!, 'log-out'),
      each((engine) =>
        check(`${engine} web offline after account-page, in the desktop app's window`, () =>
          refusedOffline(byPage.get(engine)!, web(team.slug), `${engine}-app-after`, true),
        ),
      ),
      nothing((engine) => elsewhere.get(engine)!.context, 'ended-elsewhere'),
      nothing((engine) => ownAddress.get(engine)!.context, 'ended-elsewhere-own-address'),
    ]),
  )
  // The next person at the same browser.
  await each((engine) =>
    check(`${engine} web: the next person online sees only their own`, async () => {
      const context = byPage.get(engine)!
      await signInBrowser(context, bob.cookies)
      const page = await context.newPage()
      const seen: string[] = []
      for (const space of [team, home]) {
        await page.goto(APP + web(space.slug))
        const until = Date.now() + 8_000
        while (Date.now() < until) {
          const now = await text(page)
          expect(!now.includes(team.title) && !now.includes(home.title), `shows ${space.slug}`)
          await sleep(100)
        }
        seen.push((await text(page)).replace(/\s+/g, ' ').slice(0, 120))
        await shot(page, `${engine}-web-next-person-${space === team ? 'team' : 'home'}`)
      }
      await page.goto(APP + web(other.slug))
      await shows(page, other.title, 30_000)
      const left = await leftBehind(page, [team.title, home.title])
      await sleep(2_000)
      await page.close()
      return { seen, left }
    }),
  )
  await offline(() =>
    each((engine) =>
      check(`${engine} web offline: the next person's workspace only`, async () => [
        await startOffline(
          byPage.get(engine)!,
          web(other.slug),
          other.title,
          `${engine}-web-next-person-offline`,
        ),
        await refusedOffline(byPage.get(engine)!, web(team.slug), `${engine}-web-next-person-team`),
      ]),
    ),
  )
  for (const context of [...byPage.values(), ...byApp.values()]) await context.close()
  for (const { context } of [...elsewhere.values(), ...ownAddress.values()]) await context.close()
}

/** The web site starts offline again and again, each page running a while before the next one
 * opens: how often its app does not come up, and what that page waits for. */
async function webStarts(): Promise<void> {
  const [times, side] = [Number(process.env.STARTS ?? 6), Number(process.env.SIDE ?? 8)]
  const cookies = await signIn(alice.email)
  for (const site of ['old', 'new'].filter((name) => SITES[name])) {
    await serve(site)
    const contexts = new Map<string, BrowserContext[]>()
    await each(async (engine) => {
      const all = await Promise.all(
        Array.from({ length: side }, async () => {
          const context = await open(engine, 'desktop', alice, cookies)
          const page = await context.newPage()
          await page.goto(APP + web(team.slug))
          await shows(page, team.title, 45_000)
          await saved(page)
          await sleep(2_000)
          await page.goto(`${APP}/health`)
          return context
        }),
      )
      contexts.set(engine, all)
    })
    const lost: unknown[] = []
    const start = async (context: BrowserContext, turn: number) => {
      const page = await context.newPage()
      const said: string[] = []
      const from = Date.now()
      const note = (what: string) => said.push(`${Date.now() - from} ${what.slice(0, 200)}`)
      page.on('pageerror', (error) => note(`error ${error.stack ?? error}`))
      page.on('requestfailed', (request) => {
        if (request.url().startsWith(APP))
          note(`failed ${request.url().replace(APP, '')} ${request.failure()?.errorText}`)
      })
      await page
        .goto(APP + web(team.slug), { timeout: 10_000, waitUntil: 'commit' })
        .catch((error: Error) => note(`goto ${error.message}`))
      const gone = () => !document.getElementById('app-start-fallback')
      const up = await page.waitForFunction(gone, undefined, { timeout: 12_000 }).then(
        () => true,
        () => false,
      )
      if (up) await sleep(9_000)
      else {
        const state = await page
          .evaluate(async () => {
            const script = document.querySelector<HTMLScriptElement>(
              'script[type=module][src]',
            )?.src
            const again = await Promise.race([
              fetch(script ?? '').then((answer) => `${answer.status}`, String),
              new Promise((done) => setTimeout(() => done('no answer in 3 s'), 3_000)),
            ])
            const rows = await navigator.serviceWorker.getRegistrations()
            return {
              ready: document.readyState,
              script,
              again,
              controller: navigator.serviceWorker.controller?.state,
              workers: rows.map((row) =>
                [row.installing, row.waiting, row.active].map((w) => w?.state),
              ),
              loaded: performance.getEntriesByType('resource').length,
            }
          })
          .catch(String)
        lost.push({ turn, said, state })
      }
      await page.close()
    }
    await offline(() =>
      each((engine) =>
        check(`${engine} web offline, ${site}: ${times * side} starts`, async () => {
          await Promise.all(
            contexts.get(engine)!.map(async (context) => {
              for (let turn = 0; turn < times; turn++) await start(context, turn)
            }),
          )
          expect(lost.length === 0, `${lost.length} lost: ${JSON.stringify(lost)}`)
          return times * side
        }),
      ),
    )
    await Promise.all([...contexts.values()].flat().map((context) => context.close()))
  }
}

/** A signed-out phone page left open for a minute: how often it posts its log. */
async function signedOut(): Promise<void> {
  for (const site of ['old', 'new'].filter((name) => SITES[name])) {
    await serve(site)
    await each((engine) =>
      check(`${engine} signed out for 60 s, ${site}: posts of its log`, async () => {
        const context = await open(engine, 'phone')
        const page = await context.newPage()
        const posts: number[] = []
        const from = Date.now()
        page.on('response', (response) => {
          if (response.url().includes('/trpc/logs.forward')) posts.push(response.status())
        })
        await page.goto(`${APP}/mobile?workspace=${team.slug}`)
        await sleep(60_000 - (Date.now() - from))
        await shot(page, `${engine}-signed-out-${site}`)
        await context.close()
        if (site === 'new') expect(posts.length <= 3, `${posts.length} posts`)
        return posts
      }),
    )
  }
}

try {
  if (ONLY.includes('phone')) await phone()
  if (ONLY.includes('accounts')) await accounts()
  if (ONLY.includes('desktop')) await desktopSite()
  if (ONLY.includes('web-accounts')) await desktopAccounts()
  if (ONLY.includes('web-starts')) await webStarts()
  if (ONLY.includes('signed-out')) await signedOut()
} finally {
  host?.kill('SIGTERM')
}
const failed = results.filter((row) => !row.pass)
console.log(`${results.length - failed.length} of ${results.length} passed in ${OUT}`)
process.exit(failed.length ? 1 : 0)
