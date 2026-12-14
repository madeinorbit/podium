/** Run only against vite.stop-notice.config.ts. No backend or live session is used. */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '.artifacts/stop-notice'
mkdirSync(out, { recursive: true })
const cache = `${process.env.HOME}/.cache/ms-playwright`
const shell = readdirSync(cache)
  .filter((name) => name.startsWith('chromium_headless_shell-'))
  .sort()
  .at(-1)
const browser = await chromium.launch({
  ...(shell
    ? { executablePath: `${cache}/${shell}/chrome-headless-shell-linux64/chrome-headless-shell` }
    : {}),
  args: ['--no-sandbox'],
  // The lane's compiler libraries are not the VM's browser libraries.
  env: { ...process.env, LD_LIBRARY_PATH: '' },
})
const errors: string[] = []
const checks: string[] = []
try {
  for (const surface of ['chat', 'terminal']) {
    const page = await browser.newPage({
      viewport: { width: 920, height: 660 },
      deviceScaleFactor: 2,
    })
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      return url.hostname === '127.0.0.1' ? route.continue() : route.abort()
    })
    for (const before of [true, false]) {
      await page.goto(
        `http://127.0.0.1:55836/harness/stop-notice.html?surface=${surface}${before ? '&before=1' : ''}`,
      )
      await page.locator('[data-notice="interrupt-stuck"]').waitFor()
      await page.evaluate(() => document.fonts.ready)
      const panel = page.getByTestId('session-panel')
      await panel.screenshot({ path: `${out}/${before ? 'before' : 'after'}-${surface}.png` })
      if (before) continue
      if (await page.getByTestId('command-status-strip').count())
        throw new Error('Stop escaped to the header')
      if ((await page.locator('[data-notice]').count()) !== 1)
        throw new Error('duplicate Stop notice')
      const font = await page
        .locator('.interrupt-notice')
        .evaluate((el) => getComputedStyle(el).fontFamily)
      if (font.toLowerCase().includes('mono'))
        throw new Error(`${surface} notice inherited monospace`)
      await page.getByRole('button', { name: 'pending', exact: true }).click()
      await page.locator('[data-notice="interrupting"]').waitFor()
      const pendingElement = await page.locator('[data-notice]').elementHandle()
      if (!pendingElement) throw new Error('Missing pending notice')
      await page.getByRole('button', { name: 'timeout', exact: true }).click()
      const same = await page
        .locator('[data-notice="interrupt-stuck"]')
        .evaluate(
          (el, pending) => el === pending && !!el.closest('[data-testid="input-seat"]'),
          pendingElement,
        )
      await pendingElement.dispose()
      if (!same) throw new Error('Stop notice moved or remounted on outcome')
      for (const outcome of ['working', 'idle', 'succeeded']) {
        await page.getByRole('button', { name: outcome, exact: true }).click()
        if (
          (await page.locator('[data-notice]').count()) ||
          (await page.getByTestId('command-status-strip').count())
        )
          throw new Error(`${surface} retained ${outcome} notice`)
        await page.getByRole('button', { name: 'timeout', exact: true }).click()
      }
      await page.getByRole('button', { name: 'working', exact: true }).click()
      await panel.screenshot({ path: `${out}/active-${surface}.png` })
      checks.push(
        `${surface}: one sans-serif notice at input; same DOM seat pending→timeout; cleared on fresh work, idle and success; no header fallback`,
      )
    }
    await page.close()
  }
} finally {
  await browser.close()
}
if (errors.length) throw new Error(errors.join('\n'))
writeFileSync(`${out}/checks.json`, `${JSON.stringify({ checks, errors }, null, 2)}\n`)
console.log(checks.join('\n'))
