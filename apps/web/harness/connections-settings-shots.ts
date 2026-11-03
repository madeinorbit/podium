// Screenshot the Settings → Connections harness (POD-6317). Starts the harness
// server itself (vite.connections-settings-harness.config.ts, port 55617) unless
// one already answers, shoots every scene in both themes, then stops the server
// it started.
// Usage, from apps/web: bun harness/connections-settings-shots.ts <outDir>
import { mkdirSync, readdirSync } from 'node:fs'
import { chromium, type Page } from '@playwright/test'

const out = process.argv[2] ?? '.'
mkdirSync(out, { recursive: true })
const ORIGIN = 'http://localhost:55617'

const answers = async () => {
  try {
    return (await fetch(`${ORIGIN}/harness/connections-settings.html`)).ok
  } catch {
    return false
  }
}
let server: ReturnType<typeof Bun.spawn> | null = null
if (!(await answers())) {
  // vite itself, not through bunx, so the kill below reaches the server.
  server = Bun.spawn(
    ['node_modules/.bin/vite', '--config', 'vite.connections-settings-harness.config.ts'],
    {
      stdout: 'ignore',
      stderr: 'ignore',
    },
  )
  process.on('exit', () => server?.kill())
  const deadline = Date.now() + 90_000
  while (!(await answers())) {
    if (Date.now() > deadline) {
      server.kill()
      throw new Error('harness server did not start in 90 s')
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

const cache = `${process.env.HOME}/.cache/ms-playwright`
const shell = readdirSync(cache)
  .filter((name) => name.startsWith('chromium_headless_shell-'))
  .sort()
  .at(-1)
const browser = await chromium.launch({
  executablePath: `${cache}/${shell}/chrome-headless-shell-linux64/chrome-headless-shell`,
})
const errors: string[] = []

type Act = (page: Page) => Promise<void>
const row = (page: Page, name: string) =>
  page.getByTestId('assistant-connection').filter({ hasText: name })
const editClaude: Act = async (page) => {
  await row(page, 'Claude').getByRole('button', { name: 'Edit' }).click()
  await page.getByTestId('connection-editor').waitFor()
}
const revokeChatgpt: Act = async (page) => {
  await row(page, 'ChatGPT').getByRole('button', { name: 'Revoke' }).click()
  await page.getByTestId('connection-revoke-confirm').waitFor()
}

const scenes: { name: string; query: string; act?: Act }[] = [
  { name: 'list', query: '' },
  { name: 'empty', query: 'scene=empty' },
  { name: 'edit', query: '', act: editClaude },
  { name: 'revoke', query: '', act: revokeChatgpt },
]
const shots = [
  ...scenes.flatMap((scene) => [
    { ...scene, name: `${scene.name}-dark` },
    {
      ...scene,
      name: `${scene.name}-light`,
      query: [scene.query, 'theme=light'].filter(Boolean).join('&'),
    },
  ]),
  { name: 'edit-narrow-dark', query: 'width=430', act: editClaude },
]

for (const shot of shots) {
  const width = Number(new URLSearchParams(shot.query).get('width') ?? 940)
  const page = await browser.newPage({ viewport: { width, height: 760 }, deviceScaleFactor: 2 })
  page.on('pageerror', (e) => errors.push(`${shot.name}: ${String(e.stack ?? e)}`))
  page.on('console', (m) => m.type() === 'error' && errors.push(`${shot.name}: ${m.text()}`))
  try {
    await page.goto(`${ORIGIN}/harness/connections-settings.html?${shot.query}`)
    await page.getByTestId('connections-harness').waitFor({ timeout: 60_000 })
    await page
      .locator('[data-testid="assistant-connections"], [data-testid="assistant-connections-empty"]')
      .first()
      .waitFor({ timeout: 30_000 })
    await shot.act?.(page)
  } catch (e) {
    errors.push(`${shot.name}: failed: ${String(e).split('\n')[0]}`)
    console.log('errors so far', JSON.stringify(errors.slice(0, 12)))
    if (errors.length > 6) break
  }
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${out}/connections-${shot.name}.png`, fullPage: true })
  const facts = await page.evaluate(() => ({
    rows: [...document.querySelectorAll('[data-testid="assistant-connection"]')].map((el) =>
      (el.textContent ?? '').replace(/\s+/g, ' ').slice(0, 140),
    ),
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
  }))
  console.log(shot.name, JSON.stringify(facts))
  await page.close()
}
console.log('errors', JSON.stringify(errors.slice(0, 12)))
await browser.close()
server?.kill()
