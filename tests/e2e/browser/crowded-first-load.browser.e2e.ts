/**
 * THE FIRST VISIT BEHIND A PROXY THAT REFUSES REQUESTS (POD-9570). A Cloudflare
 * quick tunnel answers 429 above 200 requests at once; the page used to ask for 250
 * files before it started, and ended in "Podium's app did not start". Each test is a
 * new visitor: Playwright's context has no cache and no service worker.
 */
import { expect, type Page, test } from '@playwright/test'
import { type CrowdedProxy, startCrowdedProxy } from '../crowded-proxy'
import { RELAY } from './_harness'

const TARGET = RELAY.replace(/^ws/, 'http')
const SCRIPT = /^\/(?:mobile\/_expo|assets)\/.*\.js$/
/** What a page needs to start; the rest is fetched by the app that runs. */
const START = /^\/(?:mobile\/_expo\/.*|assets\/(?:index|packages|rolldown-runtime)-[^/]*)\.js$/

test.use({ ignoreHTTPSErrors: true })
test.setTimeout(90_000)
test.skip(({ isMobile }) => isMobile, 'The desktop and the phone page are both opened by address.')

let proxy: CrowdedProxy
let opened: CrowdedProxy | undefined
async function open(options: Omit<Parameters<typeof startCrowdedProxy>[0], 'target'>) {
  opened = await startCrowdedProxy({ target: TARGET, ...options })
  return opened
}
test.afterEach(async () => {
  await opened?.close()
  opened = undefined
})

const fallback = (page: Page) => page.locator('#app-start-fallback')

async function appStarted(page: Page): Promise<void> {
  await expect(async () => {
    expect((await page.locator('#root').innerText()).trim()).not.toBe('')
  }).toPass({ timeout: 40_000 })
  await expect(fallback(page)).toHaveCount(0)
}

/** Fails the test if the message is ever on screen, not only at the end. */
async function watchMessage(page: Page): Promise<() => Promise<boolean>> {
  await page.addInitScript(() => {
    setInterval(() => {
      const message = document.getElementById('app-start-fallback')
      if (message && !message.hidden) sessionStorage.setItem('test.message-shown', '1')
    }, 50)
  })
  return () => page.evaluate(() => sessionStorage.getItem('test.message-shown') === '1')
}

for (const path of ['/?desktop=1', '/mobile']) {
  test(`${path}: the first load stays far below the limit`, async ({ page }) => {
    proxy = await open({ limit: 100, delayMs: 100 })
    const messageShown = await watchMessage(page)
    await page.goto(`${proxy.origin}${path}`)
    await appStarted(page)
    // The app fetches the rest of itself after the first paint: over 200 files on the
    // desktop page. Without them this would only prove a sign-in page.
    const scripts = () => proxy.asked.filter((asked) => SCRIPT.test(asked)).length
    if (path.startsWith('/?')) await expect.poll(scripts, { timeout: 30_000 }).toBeGreaterThan(150)
    await page.waitForTimeout(5_000)
    console.log(`${path}: at most ${proxy.peak()} at once, ${proxy.asked.length} requests in all`)
    expect(proxy.refused).toEqual([])
    expect(proxy.peak()).toBeLessThan(90)
    expect(await messageShown()).toBe(false)
  })

  test(`${path}: refused scripts are asked for again and the app starts`, async ({ page }) => {
    proxy = await open({
      delayMs: 50,
      refuse: (asked, seen) =>
        START.test(asked) && seen < 2 ? { status: 429, retryAfter: 2 } : undefined,
    })
    const messageShown = await watchMessage(page)
    await page.goto(`${proxy.origin}${path}`)
    await appStarted(page)
    expect(proxy.refused.length).toBeGreaterThan(0)
    await page.waitForTimeout(4_000)
    await appStarted(page)
    expect(await messageShown()).toBe(false)
  })
}

test('the app stays when a file it fetches in the background is refused', async ({ page }) => {
  const UPDATER = /^\/assets\/UpdatesEngine-/
  proxy = await open({ refuse: (asked) => (UPDATER.test(asked) ? { status: 429 } : undefined) })
  await page.goto(`${proxy.origin}/?desktop=1`)
  await expect.poll(() => proxy.refused.length, { timeout: 30_000 }).toBeGreaterThan(0)
  await page.waitForTimeout(4_000)
  await appStarted(page)
})

test('a server that never gives the scripts ends in the message, without a reload', async ({
  page,
}) => {
  proxy = await open({
    refuse: (asked) => (SCRIPT.test(asked) ? { status: 503 } : undefined),
  })
  await page.goto(`${proxy.origin}/?desktop=1`)
  await expect(fallback(page)).toBeVisible({ timeout: 30_000 })
  await expect(fallback(page).getByRole('button', { name: 'Reload' })).toBeVisible()
  const asked = proxy.asked.length
  await page.waitForTimeout(3_000)
  expect(proxy.asked.length).toBe(asked)
  expect(proxy.asked.filter((one) => one === '/')).toHaveLength(1)
})

test('scripts that arrive but never load end in the message after two reloads', async ({
  page,
}) => {
  proxy = await open({
    cacheControl: 'no-store',
    refuse: (asked, _seen, destination) =>
      SCRIPT.test(asked) && destination === 'script' ? { status: 429 } : undefined,
  })
  await page.goto(`${proxy.origin}/?desktop=1`)
  await expect(fallback(page)).toBeVisible({ timeout: 30_000 })
  await page.waitForTimeout(3_000)
  expect(proxy.asked.filter((one) => one === '/')).toHaveLength(3)
})

test('a page that starts from the saved files without its server is not repaired', async ({
  page,
}) => {
  proxy = await open({ plain: true })
  const messageShown = await watchMessage(page)
  await page.goto(proxy.origin)
  await appStarted(page)
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js')
    await navigator.serviceWorker.ready
    while (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  })
  await proxy.close()
  opened = undefined
  await page.reload()
  await appStarted(page)
  await page.waitForTimeout(5_000)
  expect(await messageShown()).toBe(false)
  expect(await page.evaluate(() => sessionStorage.getItem('podium.first-load-repair'))).toBeNull()
  expect(await page.evaluate(() => document.documentElement.dataset.firstLoad)).toBeUndefined()
})
