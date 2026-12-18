// Run from apps/web with bun harness/hosted-move-shots.ts <output directory>.
import { mkdirSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'
import { checkRetiredOrigin } from './hosted-move-cold'

const output = process.argv[2] ?? '.artifacts'
mkdirSync(output, { recursive: true })
const server = await createServer({
  configFile: false,
  server: {
    host: '127.0.0.1',
    port: 55642,
    strictPort: true,
    fs: {
      allow: [resolve('../..'), realpathSync('../mobile/node_modules/@expo-google-fonts/geist')],
    },
  },
  optimizeDeps: { entries: ['harness/hosted-move.html'] },
  resolve: {
    conditions: ['@podium/source', 'browser', 'module', 'development'],
    alias: [
      { find: '@/', replacement: resolve('src') + '/' },
      {
        find: /^react-native$/,
        replacement: resolve('../mobile/node_modules/react-native-web/dist/index.js'),
      },
      {
        find: /^\.\/mobile-entity-store$/,
        replacement: resolve('../mobile/src/client/mobile-entity-store.web.ts'),
      },
    ],
    dedupe: ['react', 'react-dom'],
  },
})
try {
  await server.listen()
  const browser = await chromium.launch()
  try {
    for (const surface of ['web', 'desktop', 'phone']) {
      const page = await browser.newPage({
        viewport: surface === 'phone' ? { width: 390, height: 844 } : { width: 960, height: 680 },
      })
      page.on('pageerror', (err) => console.error(err.message))
      page.on('console', (msg) => {
        if (msg.type() === 'error') console.error(msg.text())
      })
      await page.goto('http://127.0.0.1:55642/harness/hosted-move.html?' + surface)
      await page.getByText('This workspace moved to Podium Cloud').waitFor({ timeout: 30000 })
      await page.evaluate(() => document.fonts.ready)
      await page.screenshot({ path: resolve(output, surface + '.png') })
      await page.close()
    }
    await checkRetiredOrigin(browser)
  } finally {
    await browser.close()
  }
} finally {
  await server.close()
}
