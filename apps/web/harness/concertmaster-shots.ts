// bun harness/concertmaster-shots.ts <outDir>   (HARNESS_URL, default http://localhost:55599)
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/concertmaster-shots'
const base = process.env.HARNESS_URL ?? 'http://localhost:55599'
const browser = await chromium.launch()
for (const [name, query, width] of [
  ['chat-dark', 'theme=dark&view=chat&width=760', 760],
  ['chat-light', 'theme=light&view=chat&width=760', 760],
  ['chat-narrow-dark', 'theme=dark&view=chat&width=390', 390],
  ['dock-dark', 'theme=dark&view=dock&width=360', 360],
  ['dock-light', 'theme=light&view=dock&width=360', 360],
  ['murmur-dark', 'theme=dark&view=murmur&width=760', 760],
  ['murmur-light', 'theme=light&view=murmur&width=760', 760],
  ['murmur-narrow-dark', 'theme=dark&view=murmur&width=390', 390],
  ['murmur-faces-dark', 'theme=dark&view=faces&width=760', 760],
  ['murmur-faces-light', 'theme=light&view=faces&width=760', 760],
  ['labels-dark', 'theme=dark&view=labels&width=760', 760],
  ['labels-light', 'theme=light&view=labels&width=760', 760],
  ['labels-narrow-dark', 'theme=dark&view=labels&width=390', 390],
] as const) {
  const page = await browser.newPage({ viewport: { width, height: 1150 }, deviceScaleFactor: 2 })
  await page.goto(`${base}/harness/concertmaster.html?${query}`)
  await page.waitForSelector('[data-testid="scene"]')
  await page.waitForTimeout(400)
  await page.locator('main').screenshot({ path: `${out}/${name}.png` })
  await page.close()
}
// The murmur in motion: one slot walking through a turn, both themes; then
// activity labels arriving after each call's fixed phrase (POD-7528).
for (const [theme, scene] of [
  ['dark', 'murmur-live'],
  ['light', 'murmur-live'],
  ['dark', 'labels-live'],
  ['light', 'labels-live'],
] as const) {
  const context = await browser.newContext({
    viewport: { width: 760, height: 260 },
    recordVideo: { dir: out, size: { width: 760, height: 260 } },
  })
  const page = await context.newPage()
  await page.goto(`${base}/harness/concertmaster.html?theme=${theme}&view=${scene}&width=760`)
  await page.waitForSelector('[data-testid="scene"]')
  await page.waitForTimeout(16_000)
  const video = page.video()
  await context.close()
  await video?.saveAs(`${out}/${scene}-${theme}.webm`)
  await video?.delete()
}
await browser.close()
console.log(`shots in ${out}`)
