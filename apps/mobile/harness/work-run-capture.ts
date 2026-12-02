import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const out = resolve(process.argv[2] ?? 'output/playwright/work-run')
const base = process.argv[3] ?? 'http://127.0.0.1:18096'
await mkdir(out, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const page = await browser.newPage({
    viewport: { width: 402, height: 874 },
    deviceScaleFactor: 1,
  })
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const results = []
  for (const scale of [1, 4]) {
    await page.goto(`${base}/work-run-harness.html?scale=${scale}`)
    await page.evaluate(async () => {
      await document.fonts.load('13px Geist_400Regular')
      await document.fonts.load('13px GeistMono_400Regular')
      await document.fonts.ready
    })
    const header = page.getByRole('button', { name: /^Expand work run:/ })
    await header.waitFor()
    await header.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: /^Collapse work run:/ }).waitFor()
    if (scale === 1) {
      const call = page.getByRole('button', { name: /^Expand call:/ }).first()
      await call.focus()
      await page.keyboard.press('Enter')
      await page.getByRole('button', { name: /^Show all for/ }).waitFor()
      await page.screenshot({ path: `${out}/work-run-open.png` })
    }
    await page.getByRole('button', { name: 'Find calls', exact: true }).click()
    if (scale === 4) {
      for (let at = 1; at < 8; at++)
        await page.getByRole('button', { name: 'Next', exact: true }).click()
    }
    const selected = await page.getByTestId('selected-child-id').textContent()
    await page.waitForFunction((id) => {
      const scroller = document.querySelector('[data-testid="transcript-scroller"]')
      if (!scroller) return false
      const bounds = scroller.getBoundingClientRect()
      const node = document.getElementById(`work-run-child:${id}`)
      if (!node) return false
      const rect = node.getBoundingClientRect()
      return rect.top >= bounds.top && rect.bottom <= bounds.bottom
    }, selected)
    const visible = await page
      .getByRole('button', { name: /^(Expand|Collapse) call: git diff --check$/ })
      .evaluateAll((nodes) =>
        nodes
          .map((node) => {
            const rect = node.getBoundingClientRect()
            return { top: rect.top, bottom: rect.bottom, height: rect.height }
          })
          .filter((rect) => rect.top >= 120 && rect.bottom <= 874),
      )
    if (!visible.length) throw new Error(`Selected call is outside the viewport at scale ${scale}`)
    results.push({ scale, selected, visibleSelectedCalls: visible, keyboardActivated: true })
    if (scale === 4) await page.screenshot({ path: `${out}/work-run-find.png` })
  }
  if (errors.length) throw new Error(errors.join('\n'))
  await writeFile(`${out}/layout-observations.json`, JSON.stringify(results, null, 2))
  console.log(JSON.stringify({ out, results }))
} finally {
  await browser.close()
}
