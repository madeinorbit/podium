import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, type Page, test } from '@playwright/test'

test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'real touch-drag injection is available through Chromium CDP only',
)
test.setTimeout(120_000)

const ARTIFACTS = resolve(import.meta.dirname, '../../../.artifacts/POD-504')

async function realFingerPull(page: Page, screenshot?: string): Promise<void> {
  const boundary = page.locator('[data-pull-to-refresh]:visible').first()
  await expect(boundary).toBeVisible({ timeout: 30_000 })
  await expect(boundary.getByRole('button', { name: 'Refresh list' })).toBeAttached()

  const box = await boundary.boundingBox()
  if (!box) throw new Error('pull boundary has no box')
  const x = Math.round(box.x + box.width / 2)
  const cdp = await page.context().newCDPSession(page)
  const finger = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: y === undefined ? [] : [{ x, y: Math.round(y) }],
    })

  // Chat transcripts open at the tail and stay there until a finger scrolls: a
  // scroll position set by script is put back. So swipe to the top first.
  const scrolledDown = () =>
    boundary.evaluate((element) =>
      [...element.querySelectorAll('*')].some(
        (candidate) =>
          ['auto', 'scroll'].includes(getComputedStyle(candidate).overflowY) &&
          candidate.scrollTop > 1,
      ),
    )
  for (let swipe = 0; swipe < 12 && (await scrolledDown()); swipe++) {
    await finger('touchStart', 250)
    for (let step = 1; step <= 8; step++) {
      await finger('touchMove', 250 + 44 * step)
      await page.waitForTimeout(16)
    }
    await finger('touchEnd')
    await page.waitForTimeout(500)
  }
  expect(await scrolledDown(), 'the list is at its top').toBe(false)

  // A chat's list runs on under its header, so its top edge is not where a finger
  // meets it: start at the first point where the list itself takes the press.
  const top = await boundary.evaluate((element, column) => {
    const area = element.getBoundingClientRect()
    for (let y = Math.ceil(area.top); y < area.bottom; y += 4)
      if (element.contains(document.elementFromPoint(column, y))) return y
    return -1
  }, x)
  expect(top, 'the list takes a press somewhere').toBeGreaterThanOrEqual(0)
  const startY = Math.round(top + Math.min(44, box.height * 0.2))
  const endY = Math.round(Math.min(box.y + box.height - 8, startY + 150))
  await finger('touchStart', startY)
  for (let step = 1; step <= 10; step++) {
    await finger('touchMove', startY + ((endY - startY) * step) / 10)
  }

  const indicator = boundary.locator('[data-pull-to-refresh-indicator]')
  await expect(indicator).toContainText('Release to refresh')
  if (screenshot) await page.screenshot({ path: resolve(ARTIFACTS, screenshot) })
  await finger('touchEnd')
  await expect(indicator).toContainText('Checking for updates', { timeout: 500 })
  expect(await page.evaluate(() => ({ x: scrollX, y: scrollY }))).toEqual({ x: 0, y: 0 })
}

test('installed-mode PWA lists visibly answer a compositor finger pull', async ({ page }) => {
  mkdirSync(ARTIFACTS, { recursive: true })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true })
  })

  const surfaces = [
    { route: '/mobile?demo=1', screenshot: 'tray-pull.png' },
    { route: '/mobile/work?demo=1', screenshot: 'work-pull.png' },
    { route: '/mobile/issues?demo=1', screenshot: 'tasks-pull.png' },
    { route: '/mobile/session/demo-auth?demo=1', screenshot: 'session-pull.png' },
  ]

  for (const surface of surfaces) {
    await page.goto(surface.route)
    await realFingerPull(page, surface.screenshot)
  }
})
