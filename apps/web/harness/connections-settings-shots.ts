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
const openGrok: Act = async (page) => {
  await page.getByRole('button', { name: 'Grok bot' }).click()
  await page.getByText('Pause Grok bot').scrollIntoViewIfNeeded()
}
const openRemembered: Act = async (page) => {
  await page.getByRole('button', { name: 'Grok bot' }).click()
  await page.getByText('What it remembers').scrollIntoViewIfNeeded()
  await page.getByText('How long the model thinks before acting.').scrollIntoViewIfNeeded()
}
const showAlerts =
  (open: Act): Act =>
  async (page) => {
    await open(page)
    await page.getByText('Last delivery').scrollIntoViewIfNeeded()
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
interface Scene {
  readonly name: string
  readonly scene?: string
  readonly size: typeof WIDE
  readonly act?: Act
}
const scenes: readonly Scene[] = [
  { name: 'wide', size: WIDE },
  { name: 'narrow', size: NARROW },
  { name: 'empty', scene: 'empty', size: WIDE },
  { name: 'empty-narrow', scene: 'empty', size: NARROW },
  { name: 'detail', size: WIDE, act: openClaude },
  { name: 'detail-narrow', size: NARROW, act: openClaude },
  { name: 'reconnect', size: WIDE, act: openCursor },
  { name: 'paused', size: WIDE, act: openGrok },
  { name: 'paused-narrow', size: NARROW, act: openGrok },
  { name: 'remembered', size: WIDE, act: openRemembered },
  { name: 'remembered-narrow', size: NARROW, act: openRemembered },
  { name: 'alerts', size: WIDE, act: showAlerts(openClaude) },
  { name: 'alerts-narrow', size: NARROW, act: showAlerts(openClaude) },
  { name: 'alerts-stopped', size: WIDE, act: showAlerts(openGrok) },
  { name: 'alerts-stopped-narrow', size: NARROW, act: showAlerts(openGrok) },
  { name: 'revoke-confirm', size: WIDE, act: askRevoke },
  { name: 'revoked', size: WIDE, act: revoke },
]

const browser = await chromium.launch()
const problems: string[] = []
type Theme = 'light' | 'dark'
async function shoot(theme: Theme, { name, scene = 'list', size, act }: Scene): Promise<void> {
  const shot = `${name}-${theme}`
  const page = await browser.newPage({ viewport: size, deviceScaleFactor: 2 })
  page.setDefaultTimeout(5_000)
  page.on('pageerror', (error) => problems.push(`${shot}: ${error}`))
  page.on('console', (line) => {
    if (line.type() === 'error') problems.push(`${shot}: ${line.text()}`)
  })
  try {
    await load(page, theme, scene, 20_000)
    await act?.(page)
  } catch (error) {
    problems.push(`${shot}: ${String(error).split('\n')[0]}`)
  }
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${out}/${shot}.png` })
  if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth))
    problems.push(`${shot}: scrolls sideways`)
  await page.close()
}

async function load(page: Page, theme: Theme, scene: string, timeout: number): Promise<void> {
  await page.goto(`${base}/harness/connections-settings.html?theme=${theme}&scene=${scene}`, {
    waitUntil: 'domcontentloaded',
    timeout,
  })
  await page
    .locator('[data-testid="assistant-connection"], [data-testid="assistant-connections-empty"]')
    .first()
    .waitFor({ timeout })
}

// The first load bundles the dependencies, so it gets more time and no shot. A page that does
// not come up is reported at once, before every scene waits for it.
const first = await browser.newPage()
first.on('pageerror', (error) => problems.push(`first load: ${error}`))
await load(first, 'light', 'list', 60_000).catch((error) => {
  console.log(`did not load: ${String(error).split('\n')[0]}; ${JSON.stringify(problems, null, 1)}`)
  process.exit(1)
})
await first.close()
await Promise.all(
  (['light', 'dark'] as const).map(async (theme) => {
    for (const scene of scenes) await shoot(theme, scene)
  }),
)
await browser.close()
console.log(`shots in ${out}; problems: ${JSON.stringify(problems, null, 1)}`)
