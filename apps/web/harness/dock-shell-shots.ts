/** VM-only screenshot of the shipping Shell panel with an offline fixture machine. */
import { existsSync } from 'node:fs'
import { mkdir, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/dock-shell-shots'
await mkdir(out, { recursive: true })
const server = Bun.spawn(['bunx', 'vite', '--config', 'vite.dock-shell-harness.config.ts'], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  env: { ...process.env, PODIUM_DEVELOPMENT: '1' },
  stdout: 'ignore',
  stderr: 'inherit',
})
try {
  const url = 'http://127.0.0.1:55664/harness/dock-shell.html'
  const deadline = Date.now() + 180_000
  let ready = false
  while (Date.now() < deadline) {
    if (
      await fetch(url).then(
        (response) => response.ok,
        () => false,
      )
    ) {
      ready = true
      break
    }
    await Bun.sleep(200)
  }
  if (!ready) throw new Error('Shell harness did not start')
  const cache = join(homedir(), '.cache/ms-playwright')
  const shell = (await readdir(cache))
    .filter((name) => name.startsWith('chromium_headless_shell-'))
    .sort()
    .at(-1)
  const browserEnv = { ...process.env }
  const userLib = join(homedir(), '.cache/podium-chromium-deps/root/usr/lib/x86_64-linux-gnu')
  if (existsSync(userLib))
    browserEnv.LD_LIBRARY_PATH = [userLib, browserEnv.LD_LIBRARY_PATH].filter(Boolean).join(':')
  const browser = await chromium.launch({
    env: browserEnv,
    executablePath: shell
      ? `${cache}/${shell}/chrome-headless-shell-linux64/chrome-headless-shell`
      : undefined,
  })
  try {
    const page = await browser.newPage({ viewport: { width: 424, height: 624 } })
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(url)
    const retry = page.getByRole('button', { name: 'Try again' })
    await retry.waitFor({ timeout: 180_000 })
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('button')?.disabled)
    const message = await page.getByRole('alert').innerText()
    if (!message.includes('laptop is offline. Start Podium on it and try again.'))
      throw new Error(message)
    if (await page.getByText('Starting shell…', { exact: true }).count())
      throw new Error('Offline Shell still shows Starting shell')
    await page.screenshot({ path: `${out}/offline-shell.png` })
    await retry.click()
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('button')?.disabled)
    if (errors.length) throw new Error(errors.join('\n'))
    console.log(`Offline Shell screenshot: ${out}/offline-shell.png`)
  } finally {
    await browser.close()
  }
} finally {
  server.kill()
  await server.exited
}
