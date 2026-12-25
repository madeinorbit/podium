/** A link to a session that does not exist, against a real server (POD-9240). */
import { expect, test } from '@playwright/test'
import { RELAY } from './_harness'

test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'Pixel Chromium proof',
)
test.setTimeout(120_000)

test('an unknown session says so and leads back to Work', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/mobile/session/nope?server=${RELAY}&e2e=1`)
  await expect(page.getByText('Session not found')).toBeVisible({ timeout: 60_000 })
  expect(errors).toEqual([])
  await page.getByRole('button', { name: 'Go to Work' }).click()
  await expect(page.getByRole('button', { name: 'New work', exact: true })).toBeVisible({
    timeout: 30_000,
  })
})
