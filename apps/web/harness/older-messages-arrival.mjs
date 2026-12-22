// Late messages arrive in an open chat (POD-9195): the reader's place must hold, frame by frame,
// for a reader at the start of the chat, one in the middle and one following the newest message.
//   node harness/older-messages-arrival.mjs <outdir> <webOrigin> <phoneOrigin>
// The servers are the ones older-messages-shots.mjs names.
import { mkdirSync, writeFileSync } from 'node:fs'
import { chromium, webkit } from '@playwright/test'

const [out, web, phone] = process.argv.slice(2)
mkdirSync(out, { recursive: true })
// PW_ENGINE=webkit: the engine of the desktop app and of iOS (PW_EXEC then names its launcher).
const engine = process.env.PW_ENGINE === 'webkit' ? webkit : chromium
const browser = await engine.launch({
  ...(process.env.PW_EXEC ? { executablePath: process.env.PW_EXEC } : {}),
  ...(engine === chromium ? { args: ['--no-sandbox'] } : {}),
})
console.log(`${engine.name()} ${browser.version()}`)
const LATE = 60
const surfaces = [
  {
    name: 'web',
    url: `${web}/test/chat-scroll-recording.browser.html?rows=300&late=${LATE}`,
    viewport: { width: 1100, height: 720 },
    scroller: '[data-feed-scroller]',
    row: 'data-transcript-row',
    note: '[data-testid="older-messages-note"]',
  },
  {
    name: 'phone',
    url: `${phone}/older-messages-harness.html?late=${LATE}`,
    viewport: { width: 402, height: 874 },
    scroller: '[data-testid="transcript-scroller"]',
    row: 'data-row-key',
    note: '[data-testid="older-messages-note"]',
  },
]
// The same without the browser's own scroll anchoring, as on Safari before 27.
for (const surface of [...surfaces])
  surfaces.push({
    ...surface,
    name: `${surface.name}-unanchored`,
    url: `${surface.url}&anchoring=off`,
  })
const results = []
const failures = []
async function check(surface, reader) {
  const label = `${surface.name} ${reader}`
  const page = await browser.newPage({ viewport: surface.viewport, colorScheme: 'dark' })
  page.on('pageerror', (error) => failures.push(`${label}: ${error}`))
  await page.goto(surface.url, { timeout: 45_000 })
  // Rows outside the window are hidden shells, so wait for the feed to have something to scroll.
  await page.waitForFunction(
    ({ scroller, row }) => {
      const node = document.querySelector(scroller)
      return node?.querySelector(`[${row}]`) && node.scrollHeight > node.clientHeight + 200
    },
    surface,
    { timeout: 30_000 },
  )
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(1500)
  const box = await page.locator(surface.scroller).boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  const top = () => page.locator(surface.scroller).evaluate((node) => node.scrollTop)
  if (reader !== 'tail') {
    // Real wheel input up to the start of the chat, where the note is.
    for (let n = 0; n < 200 && (await top()) > 0; n += 1) {
      await page.mouse.wheel(0, -900)
      await page.waitForTimeout(40)
    }
    await page.waitForTimeout(800)
    if (!(await page.locator(surface.note).count())) failures.push(`${label}: no note at the start`)
    if (reader === 'middle') {
      await page.mouse.wheel(0, 1500)
      await page.waitForTimeout(800)
    }
    await page.screenshot({ path: `${out}/arrival-${surface.name}-${reader}-before.png` })
  }
  const result = await page.evaluate(
    async ({ scroller: selector, row, note }) => {
      const scroller = document.querySelector(selector)
      const box = scroller.getBoundingClientRect()
      const held = document
        .elementFromPoint(box.left + box.width / 2, box.top + scroller.clientHeight * 0.4)
        ?.closest(`[${row}]`)
        ?.getAttribute(row)
      const read = () => {
        const node = scroller.querySelector(`[${row}="${CSS.escape(held)}"]`)
        return node ? node.getBoundingClientRect().top - box.top : null
      }
      const fromEnd = () =>
        Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)
      const count = () => window.__arrival?.items() ?? window.__chatScroll.stats().minServed
      const before = {
        top: read(),
        fromEnd: fromEnd(),
        count: count(),
        height: scroller.scrollHeight,
      }
      ;(window.__arrival ?? { arrive: window.__chatScroll?.arriveHistory }).arrive()
      let moved = 0
      let missing = 0
      let away = 0
      let frames = 0
      const shifts = []
      const started = performance.now()
      while (performance.now() - started < 4000) {
        // After the frame's own layout work (resize observers), so this is what was painted.
        await new Promise((done) =>
          requestAnimationFrame(() => {
            const { port1, port2 } = new MessageChannel()
            port1.onmessage = done
            port2.postMessage(null)
          }),
        )
        frames += 1
        const now = read()
        if (now === null) missing += 1
        else {
          moved = Math.max(moved, Math.abs(now - before.top))
          if (Math.abs(now - before.top) > 1)
            shifts.push([
              Math.round(performance.now() - started),
              Math.round((now - before.top) * 10) / 10,
            ])
        }
        away = Math.max(away, fromEnd())
      }
      return {
        held,
        frames,
        movedPx: Math.round(moved * 10) / 10,
        framesWithoutTheRow: missing,
        fromEndBefore: before.fromEnd,
        maxFromEnd: away,
        shiftedFrames: shifts.length,
        shifts: [...shifts.slice(0, 4), ...shifts.slice(-1)],
        fromEndAfter: fromEnd(),
        count: [before.count, count()],
        grewPx: scroller.scrollHeight - before.height,
        note: document.querySelector(note)?.textContent ?? null,
      }
    },
    { scroller: surface.scroller, row: surface.row, note: surface.note },
  )
  await page.screenshot({ path: `${out}/arrival-${surface.name}-${reader}-after.png` })
  results.push({ label, ...result })
  if (result.movedPx > 1 || result.framesWithoutTheRow > 0)
    failures.push(`${label}: the reader's row moved ${result.movedPx}px`)
  if (reader === 'tail' && result.maxFromEnd > 1) failures.push(`${label}: left the newest message`)
  if (reader !== 'tail' && result.grewPx <= 0) failures.push(`${label}: nothing appeared above`)
  if (result.count[0] === result.count[1]) failures.push(`${label}: no older page was read`)
  if (result.note) failures.push(`${label}: the note is still there`)
  // The older messages are reachable: up to the very start of the chat, without a reload.
  if (reader === 'start') {
    let last = -1
    for (let n = 0, still = 0; n < 600 && still < 12; n += 1) {
      await page.mouse.wheel(0, -1500)
      await page.waitForTimeout(60)
      const now = await page.locator(surface.scroller).evaluate((node) => node.scrollHeight)
      still = (await top()) <= 0 && now === last ? still + 1 : 0
      last = now
    }
    const first = await page
      .locator(`${surface.scroller} [${surface.row}]`)
      .first()
      .getAttribute(surface.row)
    results.push({ label: `${label}, scrolled up`, first })
    if (!/r-0$/.test(first ?? ''))
      failures.push(`${label}: the start is ${first}, not the first message`)
    if (await page.locator(surface.note).count())
      failures.push(`${label}: a note at the true start`)
  }
  await page.close()
}
// Each case has its own page and they measure positions, not speed, so they run side by side.
const cases = surfaces.flatMap((surface) =>
  ['start', 'middle', 'tail'].map((reader) =>
    check(surface, reader).catch((error) => failures.push(`${surface.name} ${reader}: ${error}`)),
  ),
)
await Promise.all(cases)
await browser.close()
writeFileSync(`${out}/arrival.json`, JSON.stringify({ results, failures }, null, 2))
for (const result of results) console.log(JSON.stringify(result))
if (failures.length) {
  console.error(failures.join('\n'))
  process.exit(1)
}
console.log('OK: the reader keeps their place')
