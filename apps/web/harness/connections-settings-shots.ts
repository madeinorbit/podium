// Screenshots of Settings → Connections (POD-9279), every scene in light and dark.
// From apps/web, with the harness server up
// (`bunx vite --config vite.connections-settings-harness.config.ts`):
//   bun harness/connections-settings-shots.ts <outDir>
import { mkdirSync } from 'node:fs'
import { chromium, type Page } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/connections-shots'
const base = process.env.HARNESS_URL ?? 'http://localhost:55665'
mkdirSync(out, { recursive: true })

type Act = (page: Page) => Promise<void>
const openClaude: Act = async (page) => {
  await page.getByRole('button', { name: 'Claude' }).click()
  await page.getByText('What it may do').waitFor()
}
const openCursor: Act = async (page) => {
  await page.getByRole('button', { name: 'Cursor' }).click()
  await page.getByText('What it may do').waitFor()
}
const askRevoke: Act = async (page) => {
  await openClaude(page)
  await page.getByRole('button', { name: 'Revoke…' }).click()
  await page.getByRole('button', { name: 'Revoke Claude' }).scrollIntoViewIfNeeded()
}
const revoke: Act = async (page) => {
  await askRevoke(page)
  await page.getByRole('button', { name: 'Revoke Claude' }).click()
  await page.getByText('Claude revoked').waitFor()
}
const WIDE = { width: 1180, height: 860 }
const NARROW = { width: 390, height: 844 }
const scenes: { name: string; scene?: string; size: typeof WIDE; act?: Act }[] = [
  { name: 'wide', size: WIDE },
  { name: 'narrow', size: NARROW },
  { name: 'empty', scene: 'empty', size: WIDE },
  { name: 'empty-narrow', scene: 'empty', size: NARROW },
  { name: 'detail', size: WIDE, act: openClaude },
  { name: 'detail-narrow', size: NARROW, act: openClaude },
  { name: 'reconnect', size: WIDE, act: openCursor },
  { name: 'revoke-confirm', size: WIDE, act: askRevoke },
  { name: 'revoked', size: WIDE, act: revoke },
]

const browser = await chromium.launch()
const problems: string[] = []
for (const theme of ['light', 'dark']) {
  for (const { name, scene = 'list', size, act } of scenes) {
    const shot = `${name}-${theme}`
    const page = await browser.newPage({ viewport: size, deviceScaleFactor: 2 })
    page.on('pageerror', (error) => problems.push(`${shot}: ${error}`))
    page.on('console', (line) => {
      if (line.type() === 'error') problems.push(`${shot}: ${line.text()}`)
    })
    await page.goto(`${base}/harness/connections-settings.html?theme=${theme}&scene=${scene}`, {
      waitUntil: 'domcontentloaded',
      timeout: 180_000,
    })
    await page
      .locator('[data-testid="assistant-connection"], [data-testid="assistant-connections-empty"]')
      .first()
      .waitFor({ timeout: 180_000 })
    try {
      await act?.(page)
    } catch (error) {
      problems.push(`${shot}: ${String(error).split('\n')[0]}`)
    }
    await page.waitForTimeout(400)
    await page.screenshot({ path: `${out}/${shot}.png` })
    const wide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)
    if (wide) problems.push(`${shot}: scrolls sideways`)
    await page.close()
  }
}
await browser.close()
console.log(`shots in ${out}; problems: ${JSON.stringify(problems, null, 1)}`)
