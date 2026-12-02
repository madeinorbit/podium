// The Concertmaster's sidebar mark (POD-7705): the state sheet of the shipping
// row and the whole column (the sidebar harness, ?concertmaster=1), both themes.
// From apps/web, with both harness servers up:
// bun --bun x vite --config harness/vite.concertmaster-sidebar.config.ts --port 55599
// bun --bun x vite --config vite.sidebar.config.ts --port 55601
// bun harness/concertmaster-sidebar-shots.ts <outDir>
//   (STATES_URL, default http://localhost:55599; SIDEBAR_URL, default http://localhost:55601)
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/concertmaster-sidebar-shots'
const states = process.env.STATES_URL ?? 'http://localhost:55599'
const sidebar = process.env.SIDEBAR_URL ?? 'http://localhost:55601'
const browser = await chromium.launch()
for (const theme of ['dark', 'light'] as const) {
  const sheet = await browser.newPage({
    viewport: { width: 306, height: 1100 },
    deviceScaleFactor: 2,
  })
  await sheet.goto(`${states}/harness/concertmaster-sidebar.html?theme=${theme}`, {
    timeout: 90_000,
  })
  await sheet.waitForSelector('[data-testid="concertmaster-face"]', { timeout: 90_000 })
  await sheet.evaluate(() => document.fonts.ready)
  await sheet.waitForTimeout(500)
  await sheet.locator('main').screenshot({
    path: `${out}/states-${theme}.png`,
    animations: 'disabled',
  })
  await sheet.close()

  const column = await browser.newPage({
    viewport: { width: 1100, height: 900 },
    deviceScaleFactor: 2,
  })
  await column.goto(`${sidebar}/sidebar-harness.html?rows=10&mode=${theme}&concertmaster=1`, {
    timeout: 90_000,
  })
  await column.waitForSelector('[data-testid="concertmaster-face"]', { timeout: 90_000 })
  await column.waitForTimeout(1500)
  await column
    .locator('[data-testid="sidebar-harness"] aside')
    .first()
    .screenshot({ path: `${out}/sidebar-${theme}.png`, animations: 'disabled' })
  await column.close()
}
await browser.close()
console.log(`shots in ${out}`)
