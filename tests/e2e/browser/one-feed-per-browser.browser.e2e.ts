import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { resolve } from 'node:path'
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Page,
  test,
  type WebSocket,
} from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { harnessEnv } from '../harness-env'
import { RELAY } from './_harness'

/**
 * ONE FEED SOCKET PER BROWSER PROFILE (POD-7889), against the real harness server and its Sync
 * child.
 *
 * Five tabs of one browser profile open the web app. One of them leads and alone holds `/feed`;
 * every tab keeps its own `/client`. A task written over the API shows on all five boards. The
 * leading tab closes; another takes the feed over, and the next task shows on the four left.
 *
 * Writes the socket counts and server memory with five tabs to
 * `.artifacts/one-feed-per-browser/measure-<MEASURE_LABEL>.json`. `MEASURE_ONLY=1` stops after
 * the measurement (the run against the base build, which opens a feed socket per tab).
 */
test.setTimeout(300_000)
test.use({ serviceWorkers: 'block' })

const HTTP = RELAY.replace(/^ws/, 'http')
const artifacts = resolve(import.meta.dirname, '../../../.artifacts/one-feed-per-browser')
const TABS = 5

async function rpc<T>(request: APIRequestContext, proc: string, input?: unknown): Promise<T> {
  const response =
    input === undefined
      ? await request.get(`${HTTP}/trpc/${proc}`, { headers: TRPC_REQUEST_HEADERS })
      : await request.post(`${HTTP}/trpc/${proc}`, { data: input })
  if (!response.ok()) throw new Error(`${proc} -> ${response.status()}: ${await response.text()}`)
  return ((await response.json()) as { result: { data: T } }).result.data
}

interface SyncComponent {
  ready: boolean
  pid?: number
}

async function syncChild(request: APIRequestContext): Promise<SyncComponent & { sockets: number }> {
  const response = await request.get(`${HTTP}/version`)
  const body = (await response.json()) as { components?: { sync?: SyncComponent } }
  const sync = body.components?.sync
  if (!sync) throw new Error(`the harness server runs no Sync child: ${JSON.stringify(body)}`)
  // On this Linux fixture the child listens beside the isolated SQLite file. Read
  // its own count there, since public readiness no longer exposes live traffic.
  const { stateDir } = harnessEnv(Number(process.env.PORT ?? 8799))
  const socketPath = resolve(stateDir, 'sync', 'podium.db.sock')
  const sockets = await new Promise<number>((resolveCount, reject) => {
    get({ socketPath, path: '/version' }, async (response) => {
      try {
        let text = ''
        for await (const chunk of response) text += chunk
        resolveCount(JSON.parse(text).sockets)
      } catch (error) {
        reject(error)
      }
    }).on('error', reject)
  })
  return { ...sync, sockets }
}

function rssKb(pid: number): number {
  const match = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))
  return Number(match?.[1] ?? Number.NaN)
}

function parentPid(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
}

/** What the server holds: open feed sockets on the Sync child, and both processes' memory. */
async function serverNumbers(request: APIRequestContext) {
  const sync = await syncChild(request)
  if (sync.pid === undefined) throw new Error('the Sync child reports no pid')
  const main = parentPid(sync.pid)
  return { feedSockets: sync.sockets, syncRssKb: rssKb(sync.pid), serverRssKb: rssKb(main) }
}

/** Every `/feed` and `/client` socket the context's pages open, and which are still open. */
function trackSockets(context: BrowserContext, first: Page) {
  const open = { '/feed': new Set<WebSocket>(), '/client': new Set<WebSocket>() }
  const dialled = { '/feed': 0, '/client': 0 }
  const track = (page: Page) => {
    const own: Array<[keyof typeof open, WebSocket]> = []
    page.on('websocket', (socket) => {
      const path = new URL(socket.url()).pathname as keyof typeof open
      if (!(path in open)) return
      dialled[path] += 1
      open[path].add(socket)
      own.push([path, socket])
      socket.on('close', () => open[path].delete(socket))
    })
    // Playwright reports no socket close for a page that closed: its sockets went with it.
    page.on('close', () => {
      for (const [path, socket] of own) open[path].delete(socket)
    })
  }
  track(first)
  context.on('page', track)
  return {
    open: () => ({ feed: open['/feed'].size, client: open['/client'].size }),
    dialled: () => ({ ...dialled }),
  }
}

async function clearOffers(page: Page): Promise<void> {
  const offer = page.getByRole('dialog', { name: 'Podium update', exact: true })
  if (await offer.isVisible())
    await offer.getByRole('button', { name: 'Later', exact: true }).click()
}

async function openBoard(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1400, height: 860 })
  await page.goto(`/?server=${RELAY}&e2e=1`)
  await page.waitForFunction(() => !document.querySelector('.app-loading'), undefined, {
    timeout: 90_000,
  })
  await page.locator('aside').first().waitFor({ state: 'visible', timeout: 90_000 })
  await page.getByTestId('topbar-nav-issues').click()
}

function backlog(page: Page) {
  return page
    .getByRole('region', { name: 'Tasks' })
    .getByTestId('issue-column')
    .filter({ has: page.getByRole('heading', { name: 'Backlog', exact: true }) })
    .first()
}

async function repoPath(request: APIRequestContext): Promise<string> {
  const repos = await rpc<string[]>(request, 'repos.list')
  const path = repos.find((repo) => repo.includes('zz-podium-e2e-repo-')) ?? repos[0]
  if (!path) throw new Error('harness registered no repo')
  return path
}

test('web: five tabs share one /feed socket, and the next tab takes it over when the leader closes', async ({
  context,
  page,
  request,
  isMobile,
}) => {
  test.skip(isMobile, 'the web app on a desktop viewport')
  mkdirSync(artifacts, { recursive: true })
  const label = process.env.MEASURE_LABEL ?? 'branch'
  const sockets = trackSockets(context, page)
  const idle = await serverNumbers(request)

  const pages = [page]
  for (let i = 1; i < TABS; i++) pages.push(await context.newPage())
  for (const tab of pages) await openBoard(tab)
  // Let every tab finish its bootstrap and the sockets settle.
  await page.waitForTimeout(10_000)
  const loaded = await serverNumbers(request)
  const measure = {
    label,
    tabs: TABS,
    browserOpen: sockets.open(),
    browserDialled: sockets.dialled(),
    idle,
    loaded,
    syncRssDeltaKb: loaded.syncRssKb - idle.syncRssKb,
    serverRssDeltaKb: loaded.serverRssKb - idle.serverRssKb,
  }
  writeFileSync(
    resolve(artifacts, `measure-${label}.json`),
    `${JSON.stringify(measure, null, 2)}\n`,
  )
  console.log('one-feed measure', JSON.stringify(measure))
  if (process.env.MEASURE_ONLY === '1') return

  expect(sockets.open()).toEqual({ feed: 1, client: TABS })
  expect(loaded.feedSockets).toBe(1)

  // A change reaches all five boards over the one feed socket.
  const repo = await repoPath(request)
  const run = `One feed ${Date.now()}`
  await rpc(request, 'issues.create', { repoPath: repo, title: `${run} first`, startNow: false })
  for (const [i, tab] of pages.entries()) {
    await expect(backlog(tab).getByText(`${run} first`, { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await clearOffers(tab)
    await tab.screenshot({ path: resolve(artifacts, `tab-${i + 1}-first.png`) })
  }

  // The leading tab (the first, which took the lock first) closes; the next one leads.
  await pages[0]?.close()
  const left = pages.slice(1)
  await expect
    .poll(async () => ({ open: sockets.open(), server: (await syncChild(request)).sockets }), {
      timeout: 30_000,
    })
    .toEqual({ open: { feed: 1, client: TABS - 1 }, server: 1 })

  await rpc(request, 'issues.create', { repoPath: repo, title: `${run} after`, startNow: false })
  for (const [i, tab] of left.entries()) {
    await expect(backlog(tab).getByText(`${run} after`, { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await clearOffers(tab)
    await tab.screenshot({ path: resolve(artifacts, `tab-${i + 2}-after-handover.png`) })
  }
  // One dial for the first leader, at least one for the next (a reconnect may add one).
  expect(sockets.dialled()['/feed']).toBeGreaterThanOrEqual(2)
  writeFileSync(
    resolve(artifacts, `handover-${label}.json`),
    `${JSON.stringify({ open: sockets.open(), dialled: sockets.dialled(), server: await serverNumbers(request) }, null, 2)}\n`,
  )
})
