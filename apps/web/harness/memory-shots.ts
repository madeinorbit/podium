// bun harness/memory-shots.ts <outDir>   (HARNESS_URL, default http://localhost:55599)
// The Memory screen (POD-7748) at desktop and phone width, light and dark, and
// with a fact selected (its row actions) and the Faded and History tabs.
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/memory-shots'
const base = process.env.HARNESS_URL ?? 'http://localhost:55599'
const browser = await chromium.launch()
for (const [name, query, width] of [
  ['desktop-light', 'theme=light&width=980', 1040],
  ['desktop-dark', 'theme=dark&width=980', 1040],
  ['phone-light', 'theme=light&width=390', 390],
  ['phone-dark', 'theme=dark&width=390', 390],
  ['desktop-selected-dark', 'theme=dark&width=980&select=m40', 1040],
  ['phone-selected-light', 'theme=light&width=390&select=m31', 390],
  ['desktop-faded-light', 'theme=light&width=980&tab=faded', 1040],
  ['desktop-history-dark', 'theme=dark&width=980&tab=history', 1040],
] as const) {
  const page = await browser.newPage({ viewport: { width, height: 1400 }, deviceScaleFactor: 2 })
  await page.goto(`${base}/harness/memory.html?${query}`, {
    waitUntil: 'domcontentloaded',
    timeout: 180_000,
  })
  await page.waitForSelector('[data-testid="memory-preview"]', { timeout: 180_000 })
  await page.waitForTimeout(400)
  await page.locator('main').screenshot({ path: `${out}/${name}.png` })
  await page.close()
}
await browser.close()
console.log(`shots in ${out}`)
