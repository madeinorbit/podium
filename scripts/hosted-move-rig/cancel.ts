/**
 * THE OWNER CANCELS A MOVE on the hosted account page, in a browser: sign in, the organization's
 * page, the move named RIG_SLUG under "Moves", "Cancel the move", confirm. The grant stops
 * working and the hosted side removes what it received; the self-hosted server reads the abort
 * from its next status poll and releases its fence.
 *
 * Writes RIG_OUT/cancel.json and a screenshot before and after.
 *
 *   bun scripts/hosted-move-rig/cancel.ts
 *     RIG_APP      the hosted account page's origin  (https://<VM B>:7443)
 *     RIG_OWNER_EMAIL, RIG_OWNER_PASSWORD  the owner's hosted account
 *     RIG_SLUG     the move's workspace name         RIG_OUT  where evidence goes
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const need = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}
const APP = need('RIG_APP')
const OUT = need('RIG_OUT')
const SLUG = need('RIG_SLUG')
mkdirSync(OUT, { recursive: true })

const browser = await chromium.launch()
const context = await browser.newContext({
  ignoreHTTPSErrors: true,
  viewport: { width: 1440, height: 900 },
})
const events: Record<string, unknown>[] = []
const event = (what: string, data: Record<string, unknown> = {}) => {
  const entry = { at: new Date().toISOString(), what, ...data }
  events.push(entry)
  console.log(JSON.stringify(entry))
}
const page = await context.newPage()
try {
  await page.goto(`${APP}/account/sign-in`)
  await page.locator('input[name="email"]').fill(need('RIG_OWNER_EMAIL'))
  await page.locator('input[name="password"]').fill(need('RIG_OWNER_PASSWORD'))
  await page.getByRole('button', { name: 'Sign in' }).click()
  const first = page.getByRole('link', { name: 'Get an import grant' })
  // Wait for a link to follow, not the list's heading: the workspace list shows its heading
  // while it loads and may then send a new account on to "Name your workspace".
  const org = page.locator('ul.link-list a[href^="/org/"]').first()
  await first.or(org).first().waitFor({ timeout: 60_000 })
  if (await first.isVisible()) await first.click()
  else await org.click()
  const move = page
    .getByRole('list', { name: 'Moves' })
    .locator('li')
    .filter({ has: page.getByRole('heading', { name: SLUG, exact: true }) })
  await move.waitFor({ timeout: 60_000 })
  event('move shown', { condition: (await move.locator('p').first().textContent())?.trim() })
  await page.screenshot({ path: join(OUT, 'cancel-1-before.png') })
  await move.getByRole('button', { name: 'Cancel the move' }).click()
  await move.locator('form').getByRole('button', { name: 'Cancel the move' }).click()
  // The confirm button turns into "Please wait…" while the request runs: done is when the
  // confirmation form itself has gone (the move then shows its new condition).
  await move.locator('form').waitFor({ state: 'detached', timeout: 120_000 })
  event('cancelled', { condition: (await move.locator('p').first().textContent())?.trim() })
  await page.screenshot({ path: join(OUT, 'cancel-2-after.png') })
} catch (error) {
  await page.screenshot({ path: join(OUT, 'cancel-failed.png') }).catch(() => {})
  event('cancel failed', { error: String((error as Error)?.message ?? error).slice(0, 600) })
  process.exitCode = 1
} finally {
  writeFileSync(join(OUT, 'cancel.json'), JSON.stringify({ slug: SLUG, events }, null, 2))
  await browser.close()
}
