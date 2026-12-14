import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { type APIRequestContext, expect, type Locator, type Page, test } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { RELAY } from './_harness'

/**
 * CLIENT APPS ON TWO CONNECTIONS (POD-7768), against the real harness server and its Sync child.
 *
 * The web app and the phone app open `/client` (terminals, presence, topics, drafts) and `/feed`
 * (saved data, relayed by the server to its Sync child). The web test kills the Sync child while
 * the app is open, writes 20 tasks while it is down, and expects all 20 on the board after the
 * restart without a reload. The phone test sees a live change on the feed socket. Screenshots go
 * to `.artifacts/two-connections/`.
 */
test.setTimeout(240_000)
test.use({ serviceWorkers: 'block' })

const HTTP = RELAY.replace(/^ws/, 'http')
const artifacts = resolve(import.meta.dirname, '../../../.artifacts/two-connections')

async function rpc<T>(request: APIRequestContext, proc: string, input?: unknown): Promise<T> {
  const response =
    input === undefined
      ? await request.get(`${HTTP}/trpc/${proc}`, { headers: TRPC_REQUEST_HEADERS })
      : await request.post(`${HTTP}/trpc/${proc}`, { data: input })
  if (!response.ok()) throw new Error(`${proc} -> ${response.status()}: ${await response.text()}`)
  return ((await response.json()) as { result: { data: T } }).result.data
}

interface SyncComponent {
  state: string
  ready: boolean
  restarts: number
  pid?: number
}

async function syncChild(request: APIRequestContext): Promise<SyncComponent> {
  const response = await request.get(`${HTTP}/version`)
  const body = (await response.json()) as { components?: { sync?: SyncComponent } }
  const sync = body.components?.sync
  if (!sync) throw new Error(`the harness server runs no Sync child: ${JSON.stringify(body)}`)
  return sync
}

/** Every socket path the page opened, in order. */
function recordSockets(page: Page): string[] {
  const paths: string[] = []
  page.on('websocket', (socket) => paths.push(new URL(socket.url()).pathname))
  return paths
}

/** Put away a release offer that would cover the screenshot. */
async function clearOffers(page: Page): Promise<void> {
  const offer = page.getByRole('dialog', { name: 'Podium update', exact: true })
  if (await offer.isVisible())
    await offer.getByRole('button', { name: 'Later', exact: true }).click()
}

async function repoPath(request: APIRequestContext): Promise<string> {
  const repos = await rpc<string[]>(request, 'repos.list')
  const path = repos.find((repo) => repo.includes('zz-podium-e2e-repo-')) ?? repos[0]
  if (!path) throw new Error('harness registered no repo')
  return path
}

/** The titles a virtualized board column holds, read while scrolling it top to bottom. */
async function columnTitles(column: Locator, prefix: string): Promise<Set<string>> {
  const seen = new Set<string>()
  const scroller = column.getByTestId('column-scroll')
  await scroller.evaluate((node) => {
    node.scrollTop = 0
  })
  for (let step = 0; step < 60; step++) {
    for (const text of await column.locator('[data-issue-id]').allInnerTexts()) {
      const title = text.split('\n').find((line) => line.startsWith(prefix))
      if (title) seen.add(title.trim())
    }
    const atEnd = await scroller.evaluate((node) => {
      const end = node.scrollTop + node.clientHeight >= node.scrollHeight - 2
      node.scrollTop += Math.max(200, node.clientHeight - 100)
      return end
    })
    if (atEnd) break
    await column.page().waitForTimeout(100)
  }
  return seen
}

test('web: both sockets; the Sync child is killed while 20 tasks are written, and all 20 show without a reload', async ({
  page,
  request,
  isMobile,
}) => {
  test.skip(isMobile, 'the web app on a desktop viewport')
  mkdirSync(artifacts, { recursive: true })
  const sockets = recordSockets(page)
  let loads = 0
  page.on('load', () => {
    loads += 1
  })
  const repo = await repoPath(request)
  const run = `Two sockets ${Date.now()}`

  await page.setViewportSize({ width: 1500, height: 900 })
  await page.goto(`/?server=${RELAY}&e2e=1`)
  await page.waitForFunction(() => !document.querySelector('.app-loading'), undefined, {
    timeout: 60_000,
  })
  await page.locator('aside').first().waitFor({ state: 'visible', timeout: 60_000 })
  await page.getByTestId('topbar-nav-issues').click()
  const board = page.getByRole('region', { name: 'Tasks' })
  const backlog = board
    .getByTestId('issue-column')
    .filter({ has: page.getByRole('heading', { name: 'Backlog', exact: true }) })
    .first()

  // Two connections: `/client` and `/feed`, both to the same server.
  await expect.poll(() => sockets.includes('/feed'), { timeout: 30_000 }).toBe(true)
  expect(sockets).toContain('/client')

  // A first task arrives live, on the feed socket.
  await rpc(request, 'issues.create', { repoPath: repo, title: `${run} first`, startNow: false })
  await expect(backlog.getByText(`${run} first`, { exact: true })).toBeVisible({
    timeout: 30_000,
  })
  await clearOffers(page)
  await page.screenshot({ path: resolve(artifacts, 'web-before-kill.png') })

  // The Sync child dies; the main process restarts it. Twenty tasks are written meanwhile.
  const before = await syncChild(request)
  expect(before.ready).toBe(true)
  if (before.pid === undefined) throw new Error('the Sync child reports no pid')
  const loadsBefore = loads
  process.kill(before.pid, 'SIGKILL')
  const titles = Array.from({ length: 20 }, (_, i) => `${run} #${String(i + 1).padStart(2, '0')}`)
  for (const title of titles) {
    await rpc(request, 'issues.create', { repoPath: repo, title, startNow: false })
  }
  await expect
    .poll(
      async () => {
        const now = await syncChild(request)
        return now.ready && now.restarts > before.restarts
      },
      { timeout: 90_000 },
    )
    .toBe(true)

  // All twenty on the board, on the same page load.
  await expect
    .poll(async () => [...(await columnTitles(backlog, `${run} #`))].sort(), {
      timeout: 60_000,
      intervals: [500, 1_000, 2_000],
    })
    .toEqual(titles)
  expect(loads).toBe(loadsBefore)
  // The app came back on both sockets: one more `/feed` dial at least.
  expect(sockets.filter((path) => path === '/feed').length).toBeGreaterThan(1)
  await backlog.getByText(`${run} #20`, { exact: true }).scrollIntoViewIfNeeded()
  await clearOffers(page)
  await page.screenshot({ path: resolve(artifacts, 'web-after-restart.png') })
})

test('phone: both sockets, and a change shows live', async ({ page, isMobile, browserName }) => {
  test.skip(!isMobile || browserName !== 'chromium', 'the phone app on a Pixel viewport')
  mkdirSync(artifacts, { recursive: true })
  const sockets = recordSockets(page)
  const repo = await repoPath(page.request)
  const run = `Phone two sockets ${Date.now()}`
  const created = await rpc<{ id: string }>(page.request, 'issues.create', {
    repoPath: repo,
    title: run,
    startNow: false,
  })

  // The task's own page: what it shows comes from the replica, kept live by `/feed`.
  await page.goto(`/mobile/issue/${created.id}?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByText(run, { exact: true }).first()).toBeVisible({ timeout: 60_000 })
  await expect.poll(() => sockets.includes('/feed'), { timeout: 30_000 }).toBe(true)
  expect(sockets).toContain('/client')
  await clearOffers(page)
  await page.screenshot({ path: resolve(artifacts, 'phone-before-change.png') })

  await rpc(page.request, 'issues.update', {
    id: created.id,
    patch: { title: `${run}, renamed while the phone watched` },
  })
  await expect(
    page.getByText(`${run}, renamed while the phone watched`, { exact: true }).first(),
  ).toBeVisible({ timeout: 30_000 })
  await clearOffers(page)
  await page.screenshot({ path: resolve(artifacts, 'phone-live-change.png') })
})
