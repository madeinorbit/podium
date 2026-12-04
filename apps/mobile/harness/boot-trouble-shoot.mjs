/** Capture the cold-start update notice: bun harness/boot-trouble-shoot.mjs <outDir>. */
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const webRequire = createRequire(new URL('../../web/package.json', import.meta.url))
const { createServer } = await import(webRequire.resolve('vite'))
process.env.HARNESS_ENTRY = 'boot-trouble-harness.html'
const server = await createServer({
  configFile: fileURLToPath(new URL('../vite.harness.config.ts', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, strictPort: false },
})
const out = process.argv[2] ?? '/tmp/phone-update-notice'
await mkdir(out, { recursive: true })
let browser
try {
  await server.listen()
  browser = await chromium.launch({
    executablePath: process.env.PODIUM_CHROMIUM_EXECUTABLE,
  })
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    colorScheme: 'dark',
  })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`${server.resolvedUrls.local[0]}boot-trouble-harness.html`)
  await page.getByText('This app needs an update to continue.').waitFor()
  await page.getByRole('button', { name: 'Reload' }).waitFor()
  if (await page.getByText('Unfinished workspace').count()) {
    throw new Error('The cold workspace must stay unmounted')
  }
  await page.evaluate(async () => {
    await document.fonts.ready
    await document.fonts.load('14px Geist_400Regular')
    await document.fonts.load('17px Geist_600SemiBold')
    await document.fonts.load('10px GeistMono_600SemiBold')
  })
  if (errors.length) throw new Error(errors.join('\n'))
  const path = join(out, 'phone-cold-update.png')
  await page.screenshot({ path })
  console.log(`Captured phone update notice at 390 × 844: ${path}`)
} finally {
  await browser?.close()
  await server.close()
}
