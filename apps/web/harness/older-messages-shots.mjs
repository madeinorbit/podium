// Screenshots of the older-messages note (POD-9195), web and phone.
//   node harness/older-messages-shots.mjs <outdir> <webOrigin> <phoneOrigin>
// Start first, from apps/web:    bunx vite --config vite.harness.config.ts --host 127.0.0.1
//            and from apps/mobile: bunx vite --config vite.older-messages-harness.config.ts --host 127.0.0.1
import { mkdirSync } from 'node:fs'
import { chromium } from '@playwright/test'

const [out, web, phone] = process.argv.slice(2)
mkdirSync(out, { recursive: true })
const browser = await chromium.launch({
  ...(process.env.PW_EXEC ? { executablePath: process.env.PW_EXEC } : {}),
  args: ['--no-sandbox'],
})
const errors = []
const scenes = ['loading', 'machine-offline', 'machine-gone', 'lost', 'app-offline']
for (const [name, base, viewport] of [
  ['web', `${web}/harness/older-messages.html`, { width: 1280, height: 620 }],
  ['phone', `${phone}/older-messages-harness.html`, { width: 402, height: 874 }],
])
  for (const why of scenes)
    for (const empty of [false, true]) {
      const page = await browser.newPage({ viewport, deviceScaleFactor: 2, colorScheme: 'dark' })
      page.on('pageerror', (e) => errors.push(`${name} ${why}: ${String(e)}`))
      await page.goto(`${base}?why=${why}${empty ? '&empty=1' : ''}`, { timeout: 120_000 })
      await page
        .getByText(/(messages|Messages) (of|are|will|before)/)
        .first()
        .waitFor({ timeout: 120_000 })
      await page.evaluate(() => document.fonts.ready)
      await page.waitForTimeout(500)
      await page.screenshot({ path: `${out}/${name}-${why}${empty ? '-empty' : ''}.png` })
      await page.close()
    }
await browser.close()
if (errors.length) throw new Error(errors.join('\n'))
