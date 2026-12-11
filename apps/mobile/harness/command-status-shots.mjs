/** Capture the actual phone rendering, at phone width, on an agent VM. */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const out = process.argv[2]
if (!out) throw new Error('Pass the screenshot output directory')
await mkdir(out, { recursive: true })
const browser = await chromium.launch({
  args: ['--no-sandbox'],
  ...(process.env.PODIUM_BROWSER_LIBRARY_PATH === undefined
    ? {}
    : { env: { ...process.env, LD_LIBRARY_PATH: process.env.PODIUM_BROWSER_LIBRARY_PATH } }),
})
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  })
  const errors = []
  page.on('pageerror', (error) => errors.push(String(error)))
  for (const target of ['issue', 'session']) {
    for (const state of ['offline', 'queued', 'running', 'failed', 'cancelling']) {
      await page.goto(
        `http://127.0.0.1:8094/command-status-harness.html?target=${target}&state=${state}`,
      )
      await page.getByTestId('command-status-eff_free').waitFor({ timeout: 120_000 })
      await page.evaluate(async () => {
        const faces = ['Geist_400Regular', 'Geist_600SemiBold', 'GeistMono_400Regular']
        const loaded = await Promise.all(faces.map((face) => document.fonts.load(`16px ${face}`)))
        if (loaded.some((face) => face.length === 0)) throw new Error('Phone fonts did not load')
        await document.fonts.ready
      })
      await page.screenshot({ path: join(out, `phone-${target}-${state}.png`), fullPage: true })
      console.log(`Captured ${target}: ${state}`)
    }
  }
  if (errors.length) throw new Error(errors.join('\n'))
} finally {
  await browser.close()
}
