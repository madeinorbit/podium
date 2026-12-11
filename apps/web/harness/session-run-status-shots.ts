/** Capture the web and phone layout harnesses after starting their Vite configs (POD-8019). */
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
try {
  for (const [surface, url, width, height] of [
    ['web', 'http://localhost:55661/harness/session-run-status.html', 900, 520],
    ['phone', 'http://localhost:8093/lifecycle-transition-harness.html?scene=waiting', 390, 260],
  ] as const) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 })
    page.on('pageerror', (error) => errors.push(`${surface}: ${error.message}`))
    await page.goto(url)
    await page.getByTestId('lifecycle-transition').waitFor()
    await page.getByText('Waiting for build-box (offline)', { exact: true }).first().waitFor()
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: `${out}/session-start-${surface}.png`, fullPage: true })
    await page.close()
  }
} catch (error) {
  if (errors.length) console.error(errors.join('\n'))
  throw error
} finally {
  await browser.close()
}
if (errors.length) throw new Error(errors.join('\n'))
console.log(`wrote web and phone shots to ${out}`)
