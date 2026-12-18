// Screenshot the question card harness (POD-9065). Start it first with
// `bun --bun x vite --config vite.harness.config.ts` from apps/web.
// Usage: bun harness/ask-card-shots.ts <outDir>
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
// MENU_WAIT_MS in AskUserQuestionCard.tsx is 4 s; importing it here would pull the
// card's browser-only modules into Bun.
const LATE_MS = 4_500
const errors: string[] = []
const shots: { name: string; query: string; waitMs: number }[] = [
  { name: '1-waiting-for-menu', query: 'scene=waiting', waitMs: 300 },
  { name: '2-menu-late-answer-in-terminal', query: 'scene=waiting', waitMs: LATE_MS },
  { name: '3-menu-reported', query: 'scene=ready', waitMs: 300 },
  { name: '4-menu-late-light', query: 'scene=waiting&theme=light', waitMs: LATE_MS },
]
for (const shot of shots) {
  const page = await browser.newPage({ viewport: { width: 768, height: 420 } })
  page.on('pageerror', (error) => errors.push(`${shot.name}: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`${shot.name}: ${message.text()}`)
  })
  await page.goto(`http://localhost:55599/harness/ask-card.html?${shot.query}`)
  // The first page load can wait for Vite to optimise dependencies and reload.
  await page
    .getByTestId('ask-live')
    .waitFor({ timeout: 90_000 })
    .catch((error) => {
      console.error(errors.join('\n'))
      throw error
    })
  await page.waitForTimeout(shot.waitMs)
  await page.screenshot({ path: `${out}/${shot.name}.png` })
  await page.close()
}
await browser.close()
if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
