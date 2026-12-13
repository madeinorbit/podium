import { readdirSync } from 'node:fs'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp'
const cache = `${process.env.HOME}/.cache/ms-playwright`
const shell = readdirSync(cache)
  .filter((name) => name.startsWith('chromium_headless_shell-'))
  .sort()
  .at(-1)
// The validation toolchain's shared libraries belong to Bun, not the browser binary.
const browserEnv: Record<string, string> = {}
for (const [name, value] of Object.entries(process.env)) {
  if (name !== 'LD_LIBRARY_PATH' && value !== undefined) browserEnv[name] = value
}
const browser = await chromium.launch({
  env: browserEnv,
  executablePath: `${cache}/${shell}/chrome-headless-shell-linux64/chrome-headless-shell`,
})
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 640 } })
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const address = 'http://localhost:55663/harness/git-query.html'
  const until = Date.now() + 30_000
  while (
    !(await fetch(address)
      .then((response) => response.ok)
      .catch(() => false))
  ) {
    if (Date.now() >= until) throw new Error('The git query harness did not start.')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  await page.goto('http://localhost:55663/harness/git-query.html')
  await page
    .getByText('laptop is offline. Start Podium on it and try again.')
    .waitFor({ timeout: 180_000 })
  const asks = await page.evaluate(
    () => (window as unknown as { gitQueryAsks: unknown[] }).gitQueryAsks,
  )
  if (asks.length !== 2 || asks.some((ask) => (ask as { kind: string }).kind !== 'git.read'))
    throw new Error('The panel did not ask git.read through the shipping commands.')
  await page.screenshot({ path: `${out}/git-query-offline.png` })
  if (errors.length) throw new Error(errors.join('\n'))
  console.log('Git panel offline sentence rendered through askMachine; screenshot saved.')
} finally {
  await browser.close()
}
