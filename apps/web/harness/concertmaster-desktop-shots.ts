// The Concertmaster desktop section's Take over and Hand back (POD-7724):
// Take over opens the large view, Hand back in it closes it.
// bun harness/concertmaster-desktop-shots.ts <outDir>   (HARNESS_URL, default http://localhost:55599)
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/concertmaster-desktop-shots'
const base = process.env.HARNESS_URL ?? 'http://localhost:55599'
const browser = await chromium.launch()
for (const theme of ['dark', 'light'] as const) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  })
  await page.goto(`${base}/harness/concertmaster.html?theme=${theme}&view=desktop&width=360`)
  await page.waitForSelector('[data-testid="concertmaster-desktop-takeover"]')
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${out}/desktop-${theme}-1-live.png` })

  await page.getByTestId('concertmaster-desktop-takeover').click()
  const overlay = page.getByTestId('concertmaster-desktop-overlay')
  await overlay.waitFor()
  await overlay.getByText('You have control').waitFor()
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${out}/desktop-${theme}-2-taken-over-large.png` })

  await overlay.getByTestId('concertmaster-desktop-handback').click()
  await overlay.waitFor({ state: 'detached' })
  await page.getByTestId('concertmaster-desktop-takeover').waitFor()
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${out}/desktop-${theme}-3-handed-back.png` })
  await page.close()
}
await browser.close()
console.log(`shots in ${out}`)
