// THOUGHT LINE CAPTURES (POD-9063), web and phone, closed and open, light and
// dark, plus how far a line's top moves when it opens and closes.
//   node harness/thought-shots.mjs <outdir> <webOrigin> <phoneOrigin>
// Start first, from apps/web:    bunx vite --config vite.harness.config.ts --host 127.0.0.1
//            and from apps/mobile: bunx vite --config vite.thought-harness.config.ts --host 127.0.0.1
import { mkdirSync, writeFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const [out, web, phone] = process.argv.slice(2)
mkdirSync(out, { recursive: true })
const browser = await chromium.launch({ executablePath: process.env.PW_EXEC })
const report = { errors: [], moves: {} }

async function page(url, viewport, scheme) {
  const p = await browser.newPage({ viewport, deviceScaleFactor: 2, colorScheme: scheme })
  p.on('pageerror', (e) => report.errors.push(`${url}: ${String(e)}`))
  await p.goto(url, { waitUntil: 'networkidle' })
  await p.waitForTimeout(800)
  return p
}

const top = (locator) => locator.evaluate((el) => el.getBoundingClientRect().top)

for (const theme of ['dark', 'light']) {
  // Web: unfold the work run, then shoot closed and open.
  for (const open of ['0', '1']) {
    const p = await page(
      `${web}/harness/thought-line.html?theme=${theme}&open=${open}&width=760`,
      { width: 820, height: 760 },
      theme,
    )
    await p.locator('[data-transcript-run-toggle]').first().click()
    await p.waitForTimeout(400)
    if (open === '0') {
      const line = p.locator('[data-testid="thought-line"]').first()
      const before = await top(line)
      await line.locator('button').first().click()
      await p.waitForTimeout(300)
      const opened = await top(line)
      await line.locator('button').first().click()
      await p.waitForTimeout(300)
      const closed = await top(line)
      report.moves[`web-${theme}`] = { open: opened - before, close: closed - before }
    }
    await p.locator('main').screenshot({
      path: `${out}/web-${theme}-${open === '1' ? 'open' : 'closed'}.png`,
    })
    await p.close()
  }
  // Phone: unfold the run, then shoot closed and open. The measurement runs
  // on a transcript taller than the screen; a short one sits at the bottom
  // and grows upward, so it has no reading place to keep.
  for (const open of ['0', '1', 'measure']) {
    const p = await page(
      `${phone}/thought-harness.html?theme=${theme}&open=${open === '1' ? 1 : 0}${open === 'measure' ? '&long=1' : ''}`,
      { width: 402, height: 874 },
      theme,
    )
    await p
      .getByLabel(/^Expand work run:/)
      .first()
      .click()
    await p.waitForTimeout(400)
    if (open === 'measure') {
      const row = p.getByTestId('thought-row').first()
      // The first row whose top is inside the list: the reading place.
      const firstVisible = () =>
        p.evaluate(() => {
          // Text leaves: an element whose own first child is a text node.
          const cells = [...document.querySelectorAll('div, span')].filter(
            (el) => el.firstChild?.nodeType === 3 && el.textContent.trim().length > 12,
          )
          const seen = cells
            .map((el) => ({ id: el.textContent.slice(0, 40), top: el.getBoundingClientRect().top }))
            .filter((c) => c.top >= 0)
            .sort((a, b) => a.top - b.top)[0]
          return seen ?? null
        })
      const before = await top(row)
      const firstBefore = await firstVisible()
      await p.getByLabel('Expand thinking: Thought for 12s').click()
      await p.waitForTimeout(300)
      const opened = await top(row)
      const firstOpened = await firstVisible()
      await p.getByLabel('Collapse thinking: Thought for 12s').click()
      await p.waitForTimeout(300)
      const closed = await top(row)
      const firstClosed = await firstVisible()
      report.firstVisible ??= {}
      report.firstVisible[`phone-${theme}`] = {
        before: firstBefore,
        opened: firstOpened,
        closed: firstClosed,
      }
      report.moves[`phone-${theme}`] = { open: opened - before, close: closed - before }
      await p.close()
      continue
    }
    await p.screenshot({ path: `${out}/phone-${theme}-${open === '1' ? 'open' : 'closed'}.png` })
    await p.close()
  }
}
// The one note for a harness that records no thinking.
const note = await page(
  `${phone}/thought-harness.html?theme=dark&kind=cursor`,
  { width: 402, height: 874 },
  'dark',
)
await note.screenshot({ path: `${out}/phone-dark-no-thinking-note.png` })
await note.close()
await browser.close()
writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
