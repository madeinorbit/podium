/** VM-only layout witness: capture the real refusal UI, then exercise Try again. */

import { existsSync } from 'node:fs'
import { mkdir, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/file-query-shots'
await mkdir(out, { recursive: true })
const web = fileURLToPath(new URL('..', import.meta.url))
const server = Bun.spawn(['bunx', 'vite', '--config', 'vite.file-query-harness.config.ts'], {
  cwd: web,
  env: { ...process.env, PODIUM_DEVELOPMENT: '1' },
  stdout: 'ignore',
  stderr: 'inherit',
})
try {
  const url = 'http://127.0.0.1:55662/harness/file-query.html'
  const until = Date.now() + 180_000
  let ready = false
  while (Date.now() < until) {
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
  if (!ready) throw new Error('File query harness did not start')
  const cache = `${process.env.HOME}/.cache/ms-playwright`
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
    for (const reason of ['machine-offline', 'result-too-large']) {
      const page = await browser.newPage({ viewport: { width: 800, height: 420 } })
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(`${url}?reason=${reason}`)
      await page.getByRole('button', { name: 'Try again' }).waitFor({ timeout: 180_000 })
      const sentence = await page.getByRole('alert').innerText()
      if (
        !sentence.includes(
          reason === 'machine-offline' ? 'laptop is offline.' : 'too large to show',
        )
      )
        throw new Error(sentence)
      await page.screenshot({ path: `${out}/file-viewer-${reason}.png` })
      await page.getByRole('button', { name: 'Try again' }).click()
      await page.getByText('File loaded after retry.', { exact: true }).waitFor()
      if (errors.length) throw new Error(errors.join('\n'))
      await page.close()
    }
  } finally {
    await browser.close()
  }
} finally {
  server.kill()
  await server.exited
}
