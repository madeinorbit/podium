// Screenshot the add-repository picker harness (POD-6869). Start it first with
// `bunx vite --config vite.repo-picker-harness.config.ts` from apps/web.
// Usage: bun harness/repo-picker-shots.ts <outDir>
import { readdirSync } from 'node:fs'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '.'
const cache = `${process.env.HOME}/.cache/ms-playwright`
const shell = readdirSync(cache)
  .filter((name) => name.startsWith('chromium_headless_shell-'))
  .sort()
  .at(-1)
const browser = await chromium.launch({
  executablePath: `${cache}/${shell}/chrome-headless-shell-linux64/chrome-headless-shell`,
})
const errors: string[] = []
const shots = [
  { name: 'local-dark', query: '' },
  { name: 'local-light', query: 'theme=light' },
  { name: 'github-dark', query: 'source=github' },
  { name: 'github-light', query: 'source=github&theme=light' },
  { name: 'github-offline', query: 'source=github&refuse=machine-offline' },
  // A refused listing (POD-8022): the reason's sentence with "Try again".
  ...['machine-offline', 'timeout', 'failed', 'forbidden'].map((reason) => ({
    name: `refused-${reason}`,
    query: `refuse=${reason}`,
  })),
]
for (const shot of shots.filter((shot) => !process.argv[3] || shot.name === process.argv[3])) {
  const page = await browser.newPage({ viewport: { width: 760, height: 720 } })
  page.on('pageerror', (error) => errors.push(`${shot.name}: ${error.message}`))
  await page.goto(`http://localhost:55661/harness/repo-picker.html?${shot.query}`)
  // The GitHub source keeps the hidden local footer mounted, so match the shown notice.
  await page
    .getByText('Podium tells each agent the folder is trusted', { exact: false })
    .filter({ visible: true })
    // A cold Vite server optimizes its dependencies on the first page; that can take a while.
    .waitFor({ timeout: 180_000 })
    .catch((error: unknown) => {
      console.error(errors.join('\n'))
      throw error
    })
  if (shot.query.startsWith('refuse=')) {
    await page.getByRole('button', { name: 'Try again' }).waitFor()
  }
  await page.screenshot({ path: `${out}/repo-picker-${shot.name}.png` })
  await page.close()
}
await browser.close()
if (errors.length > 0) {
  console.error(errors.join('\n'))
  process.exit(1)
}
