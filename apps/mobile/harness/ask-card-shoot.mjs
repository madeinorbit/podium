// Screenshots the phone question card (POD-9065). Serve the harness first with
// `HARNESS_ENTRY=ask-card-harness.html bun --bun x vite --config vite.harness.config.ts`.
// Usage: node harness/ask-card-shoot.mjs <outdir>
import { readdirSync } from 'node:fs'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '.'
const cache = `${process.env.HOME}/.cache/ms-playwright`
const shell = readdirSync(cache)
  .filter((name) => name.startsWith('chromium_headless_shell-'))
  .sort()
  .at(-1)
const browser = await chromium.launch({
  executablePath:
    process.env.PW_EXEC ?? `${cache}/${shell}/chrome-headless-shell-linux64/chrome-headless-shell`,
})
// MENU_WAIT_MS in AskQuestionCard.tsx is 4 s.
const LATE_MS = 4_500
const errors = []
for (const [name, scene, waitMs] of [
  ['phone-1-waiting-for-menu', 'waiting', 300],
  ['phone-2-menu-late-answer-in-terminal', 'waiting', LATE_MS],
  ['phone-3-menu-reported', 'ready', 300],
]) {
  const page = await browser.newPage({
    viewport: { width: 402, height: 560 },
    deviceScaleFactor: 2,
    colorScheme: 'dark',
  })
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`))
  await page.goto(`http://localhost:8091/ask-card-harness.html?scene=${scene}`)
  // The first load can wait for Vite to optimise dependencies and reload.
  await page.getByTestId('ask-live').waitFor({ timeout: 90_000 })
  await page.waitForTimeout(waitMs)
  await page.screenshot({ path: `${out}/${name}.png` })
  await page.close()
}
await browser.close()
if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
