// The sidebar with a Concertmaster's open ask (POD-7536), beside the same
// sidebar without one. From apps/web, with the sidebar harness served:
// bun --bun x vite --config vite.sidebar.config.ts --port 55601
// bun harness/concertmaster-attention-shots.ts <outDir>   (HARNESS_URL, default http://localhost:55601)
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/concertmaster-attention-shots'
const base = process.env.HARNESS_URL ?? 'http://localhost:55601'
const browser = await chromium.launch()
for (const [name, query] of [
  ['sidebar-ask-dark', 'rows=8&mode=dark&concertmaster=1'],
  ['sidebar-ask-light', 'rows=8&mode=light&concertmaster=1'],
  ['sidebar-before-dark', 'rows=8&mode=dark'],
] as const) {
  const page = await browser.newPage({
    viewport: { width: 1100, height: 760 },
    deviceScaleFactor: 2,
  })
  await page.goto(`${base}/sidebar-harness.html?${query}`, { timeout: 90_000 })
  await page.waitForSelector('[data-testid="sidebar-harness"] aside', { timeout: 90_000 })
  await page.waitForTimeout(1500)
  await page
    .locator('[data-testid="sidebar-harness"] aside')
    .first()
    .screenshot({ path: `${out}/${name}.png` })
  await page.close()
}
await browser.close()
console.log(`shots in ${out}`)
