// The Concertmaster desktop section's Take over and Hand back (POD-7724):
// Take over opens the large view, Hand back in it closes it.
// From apps/web: bun --conditions=@podium/source harness/concertmaster-desktop-shots.ts <outDir>
// Starts the scene's own Vite server unless HARNESS_URL names a running one.
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'

const out = resolve(process.argv[2] ?? '.artifacts/concertmaster-desktop-shots')
mkdirSync(out, { recursive: true })
let server: ViteDevServer | undefined
let base = process.env.HARNESS_URL
if (!base) {
  server = await createServer({
    configFile: fileURLToPath(new URL('./vite.concertmaster.config.ts', import.meta.url)),
    server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: {} },
  })
  await server.listen()
  const address = server.httpServer?.address()
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
}
// Agent VMs keep Chromium's libraries in the user's cache (no sudo there).
const env = { ...process.env } as Record<string, string>
const userLib = resolve(homedir(), '.cache/podium-chromium-deps/root/usr/lib/x86_64-linux-gnu')
if (existsSync(userLib)) env.LD_LIBRARY_PATH = userLib
else delete env.LD_LIBRARY_PATH
const browser = await chromium.launch({ env, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
try {
  for (const theme of ['dark', 'light'] as const) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.goto(`${base}/harness/concertmaster.html?theme=${theme}&view=desktop&width=360`)
    await page.getByTestId('concertmaster-desktop-takeover').waitFor({ timeout: 60_000 })
    await page.waitForTimeout(400)
    await page.screenshot({ path: `${out}/desktop-${theme}-1-live.png` })

    await page.getByTestId('concertmaster-desktop-takeover').click()
    const overlay = page.getByTestId('concertmaster-desktop-overlay')
    await overlay.getByText('You have control').waitFor()
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${out}/desktop-${theme}-2-taken-over-large.png` })

    await overlay.getByTestId('concertmaster-desktop-handback').click()
    await overlay.waitFor({ state: 'detached' })
    await page.getByTestId('concertmaster-desktop-takeover').waitFor()
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${out}/desktop-${theme}-3-handed-back.png` })
    await page.close()
  }
} finally {
  await browser.close()
  await server?.close()
}
console.log(`shots in ${out}`)
