// Screenshot the machine command strip harness (POD-8015). Start it first with
// `bun --bun x vite --config vite.command-status-harness.config.ts` from apps/web.
// Usage: bun harness/command-status-shots.ts <outDir> [only]: with `only` (a scene label's
// start, such as `Clone`), only those scenes, in `command-status-<only>-<theme>.png`.
import { readdirSync } from 'node:fs'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '.'
const only = process.argv[3]
const cache = `${process.env.HOME}/.cache/ms-playwright`
const shell = readdirSync(cache)
  .filter((name) => name.startsWith('chromium_headless_shell-'))
  .sort()
  .at(-1)
const browser = await chromium.launch({
  executablePath: `${cache}/${shell}/chrome-headless-shell-linux64/chrome-headless-shell`,
})
const errors: string[] = []
for (const theme of ['dark', 'light']) {
  const page = await browser.newPage({ viewport: { width: 900, height: 760 } })
  page.on('pageerror', (error) => errors.push(`${theme}: ${error.message}`))
  const filter = only === undefined ? '' : `&only=${encodeURIComponent(only)}`
  await page.goto(`http://localhost:55661/harness/command-status.html?theme=${theme}${filter}`)
  await page.getByTestId('command-status-strip').first().waitFor()
  await page.waitForTimeout(400)
  const name = only === undefined ? theme : `${only.toLowerCase()}-${theme}`
  await page.screenshot({ path: `${out}/command-status-${name}.png`, fullPage: true })
  await page.close()
}
await browser.close()
if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
console.log(`wrote 2 shots to ${out}`)
