import { expect, test } from '@playwright/test'

test('built app lets the user reload after one deferred chunk request fails', async ({ page }) => {
  let chunkRequests = 0
  let mainFrameNavigations = 0

  // History API changes also emit framenavigated. Count full document loads.
    page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) mainFrameNavigations += 1
  })
  await page.route('**/assets/MotionDemo-*.js', async (route) => {
    chunkRequests += 1
    if (chunkRequests === 1) {
      await route.fulfill({
        status: 404,
        contentType: 'text/javascript',
        body: 'deferred chunk intentionally unavailable',
      })
      return
    }
    await route.continue()
  })

  await page.goto('/?desktop=1&e2e=1&motion-demo=1', { waitUntil: 'commit' })

  // POD-2762 requires an explicit reload after a missing chunk.
  await page.getByRole('button', { name: /reload/i }).click({ timeout: 20_000 })
  await expect(page.getByRole('heading', { name: 'Motion primitives' })).toBeVisible({
    timeout: 20_000,
  })
  expect(chunkRequests).toBe(2)
  expect(mainFrameNavigations).toBe(2)
})
