/** Offline Check again now, captured from the stubbed machine settings layout harness. */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/inventory-refresh-shots'
mkdirSync(out, { recursive: true })
const server = spawn(
  process.execPath,
  ['--bun', 'x', 'vite', '--config', 'vite.settings-frame-harness.config.ts'],
  {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PODIUM_DEVELOPMENT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)
let logs = ''
server.stdout.on('data', (data) => {
  logs += data.toString()
})
server.stderr.on('data', (data) => {
  logs += data.toString()
})
const cache = join(process.env.HOME ?? '', '.cache/ms-playwright')
const shell = readdirSync(cache)
  .filter((name) => name.startsWith('chromium_headless_shell-'))
  .sort()
  .at(-1)
const executablePath = shell
  ? join(cache, shell, 'chrome-headless-shell-linux64/chrome-headless-shell')
  : undefined
const base = 'http://localhost:55652/harness/settings-frame.html?page=machines&populated'
try {
  let ready = false
  for (let attempt = 0; attempt < 300; attempt++) {
    try {
      if ((await fetch(base)).ok) {
        ready = true
        break
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (!ready) throw new Error(`Harness did not start: ${logs}`)
  const browserEnv = { ...process.env }
  const userLib = join(
    process.env.HOME ?? '',
    '.cache/podium-chromium-deps/root/usr/lib/x86_64-linux-gnu',
  )
  if (existsSync(userLib)) browserEnv.LD_LIBRARY_PATH = userLib
  else delete browserEnv.LD_LIBRARY_PATH
  const browser = await chromium.launch({
    env: browserEnv,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox'],
  })
  try {
    for (const theme of ['dark', 'light']) {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(`${base}&theme=${theme}`)
      await page.getByRole('heading', { name: /^Machines\b/ }).waitFor({ timeout: 60_000 })
      await page
        .getByRole('button', { name: /^Travel laptop\b/ })
        .first()
        .click()
      await page.getByRole('button', { name: 'Check again now' }).click()
      await page
        .getByRole('alert')
        .filter({ hasText: 'Travel laptop is offline. Start Podium on it and try again.' })
        .waitFor()
      await page.evaluate(() => document.fonts.ready)
      await page.screenshot({ path: join(out, `inventory-refresh-offline-${theme}.png`) })
      const calls = await page.evaluate(
        () =>
          (window as unknown as { settingsHarness: { calls: { key: string }[] } }).settingsHarness
            .calls,
      )
      if (calls.some((call) => call.key === 'machines.reprobe.mutate'))
        throw new Error('Refresh used a saved command')
      if (errors.length) throw new Error(errors.join('\n'))
      await page.close()
    }
  } finally {
    await browser.close()
  }
  console.log(`wrote ${out}`)
} finally {
  server.kill()
}
