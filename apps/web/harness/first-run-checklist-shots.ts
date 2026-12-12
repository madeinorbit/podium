// Screenshot the first-run checklist harness (POD-8556). Start it first with
// `bun --bun x vite --config vite.harness.config.ts` from apps/web.
// Usage: bun harness/first-run-checklist-shots.ts <outDir>
import { readdirSync } from 'node:fs'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '.'
const cache = `${process.env.HOME}/.cache/ms-playwright`
const shell = readdirSync(cache)
  .filter((name) => name.startsWith('chromium_headless_shell-'))
  .sort()
  .at(-1)
const browser = await chromium.launch({
  executablePath: `${cache}/${shell}/chrome-headless-shell-linux64/chrome-headless-shell`,
})
const errors: string[] = []
const shots: { name: string; query: string; desktop?: boolean }[] = [
  { name: '1-empty', query: 'scene=empty' },
  { name: '2-desktop-tab', query: 'scene=empty', desktop: true },
  { name: '3-machine-online', query: 'scene=online' },
  { name: '4-machine-offline', query: 'scene=offline' },
  { name: '5-all-done', query: 'scene=done' },
  { name: '6-empty-light', query: 'scene=empty&theme=light' },
]
for (const shot of shots) {
  const page = await browser.newPage({ viewport: { width: 900, height: 760 } })
  page.on('pageerror', (error) => errors.push(`${shot.name}: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`${shot.name}: ${message.text()}`)
  })
  await page.goto(`http://localhost:55599/harness/first-run-checklist.html?${shot.query}`)
  // The first page load can wait for Vite to optimise dependencies and reload.
  await page
    .getByTestId('first-run-checklist')
    .waitFor({ timeout: 90_000 })
    .catch((error) => {
      console.error(errors.join('\n'))
      throw error
    })
  if (shot.desktop) {
    await page.getByRole('tab', { name: 'Desktop app' }).click()
    await page.getByText('Download the desktop app').waitFor()
  }
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${out}/${shot.name}.png` })
  await page.close()
}
await browser.close()
if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
console.log(`wrote ${shots.length} shots to ${out}`)
