/** Capture the task box run chip (POD-7516). Start apps/web/vite.harness.config.ts, then:
 * bun apps/web/harness/run-mode-shots.ts /tmp/run-mode
 */
import { mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/run-mode'
const base = process.env.RUN_MODE_URL ?? 'http://localhost:55599/harness/run-mode.html'
mkdirSync(out, { recursive: true })
const cache = join(homedir(), '.cache/ms-playwright')
const shell = readdirSync(cache).findLast((dir) => dir.startsWith('chromium_headless_shell'))
if (!shell) throw new Error('Install the Playwright Chromium headless shell first.')
const browser = await chromium.launch({
  executablePath: join(cache, shell, 'chrome-headless-shell-linux64/chrome-headless-shell'),
})
const page = await browser.newPage({ viewport: { width: 760, height: 420 }, deviceScaleFactor: 2 })
const errors: string[] = []
page.on('pageerror', (error) => errors.push(String(error)))
try {
  for (const [name, query] of [
    ['chip-chat', 'state=chat'],
    ['menu-chat', 'state=chat'],
    ['menu-cli', 'state=cli'],
    ['menu-signed-out', 'state=signed-out'],
    ['menu-chat-light', 'state=chat&theme=light'],
  ] as const) {
    await page.goto(`${base}?${query}`)
    const trigger = page.getByTestId('cold-start-run-mode')
    await trigger.waitFor()
    if (name.startsWith('menu')) {
      await trigger.click()
      await page.getByRole('menu').waitFor()
      console.log(`${name}: ${(await page.getByRole('menu').innerText()).replace(/\s+/g, ' ')}`)
    }
    await page.mouse.move(740, 410)
    await page.waitForTimeout(200)
    await page.screenshot({ path: join(out, `${name}.png`) })
  }
  if (errors.length) throw new Error(`Browser errors: ${errors.join('\n')}`)
} finally {
  await browser.close()
}
