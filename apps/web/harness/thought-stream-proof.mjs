// A THOUGHT BEING WRITTEN (POD-9068), web and phone: "Thinking…" with a time
// that advances, its text growing when opened, and on the web the hand-over
// to "Thought for 12s" through a real conversation, measured frame by frame:
// the line is drawn once in every frame and its top does not move.
//   node harness/thought-stream-proof.mjs <outdir> <webOrigin> <phoneOrigin>
// Start first, from apps/web:    bunx vite --config vite.harness.config.ts --host 127.0.0.1
//            and from apps/mobile: bunx vite --config vite.thought-harness.config.ts --host 127.0.0.1
import { mkdirSync, writeFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const [out, web, phone] = process.argv.slice(2)
mkdirSync(out, { recursive: true })
const browser = await chromium.launch({ executablePath: process.env.PW_EXEC })
const report = { errors: [], web: {}, phone: {} }

async function page(url, viewport, scheme) {
  const p = await browser.newPage({ viewport, deviceScaleFactor: 2, colorScheme: scheme })
  p.on('pageerror', (e) => report.errors.push(`${url}: ${String(e)}`))
  await p.goto(url, { waitUntil: 'networkidle' })
  await p.waitForTimeout(800)
  return p
}

// ---- web: the hand-over scene of the turn-line harness ---------------------
for (const theme of ['dark', 'light']) {
  const p = await page(
    `${web}/harness/turn-line.html?state=handover&width=760&height=620&theme=${theme}`,
    { width: 820, height: 700 },
    theme,
  )
  if (theme === 'dark') await p.evaluate(() => document.documentElement.classList.add('dark'))
  await p.waitForFunction(() => window.handoverScroller?.textContent?.includes('Reply 12.'))
  const section = p.locator('[data-turn-pane]')
  const ROW = 'msg-live:thinking'
  const STARTED = new Date(Date.now() - 7_000).toISOString()
  const TEXT =
    'The guard runs before the session row exists, so the **first** send has nothing to check against.\n\nTwo ways out: move the guard after the insert, or let the insert carry the check.'
  const frame = (seq, text) =>
    p.evaluate(
      ({ seq, text, ROW, STARTED }) => {
        window.handover.frame({
          turnEpoch: 1,
          seq,
          items: [{ kind: 'thinking', itemId: ROW, text, startedAt: STARTED }],
        })
      },
      { seq, text, ROW, STARTED },
    )
  await frame(1, '')
  await p.waitForTimeout(300)
  const turnLine = p.locator('[data-testid="turn-line"]').last()
  report.web[`${theme}-closed`] = await turnLine.textContent()
  await section.screenshot({ path: `${out}/web-${theme}-thinking-closed.png` })

  // Open the turn, then the thought, and let its words come.
  await turnLine.locator(':scope > button').click()
  await p.waitForTimeout(300)
  await frame(2, TEXT.slice(0, 60))
  await p.waitForTimeout(200)
  const thought = p.locator('[data-testid="thought-line"]').last()
  await thought.locator('button.work-line-row').click()
  await frame(3, TEXT)
  await p.waitForTimeout(400)
  const time = () => thought.locator('[data-testid="thinking-time"]').textContent()
  const t0 = await time()
  await p.waitForTimeout(2_100)
  const t1 = await time()
  report.web[`${theme}-time`] = [t0, t1]
  await section.screenshot({ path: `${out}/web-${theme}-thinking-open.png` })

  // The hand-over, sampled every animation frame.
  const handover = await p.evaluate(
    async ({ ROW, STARTED, TEXT }) => {
      const scroller = window.handoverScroller
      const lines = () => [...scroller.querySelectorAll('[data-testid="thought-line"]')]
      const top = () => {
        const line = lines().at(-1)
        return line ? line.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null
      }
      const samples = []
      let sampling = true
      const sample = () => {
        if (!sampling) return
        samples.push({ drawn: lines().length, top: top() })
        requestAnimationFrame(sample)
      }
      const frames = (n) =>
        new Promise((done) => {
          let left = n
          const step = () => (--left <= 0 ? done(null) : requestAnimationFrame(step))
          requestAnimationFrame(step)
        })
      const before = { top: top(), scrollTop: scroller.scrollTop }
      requestAnimationFrame(sample)
      await frames(2)
      const end = new Date(Date.parse(STARTED) + 12_000).toISOString()
      window.handover.deliver([
        {
          id: 'uuid-live:thinking:0',
          streamId: ROW,
          role: 'thinking',
          text: TEXT,
          ts: STARTED,
          thinking: { visibility: 'summary', endTs: end },
        },
      ])
      await frames(10)
      window.handover.frame({ turnEpoch: 1, seq: 4, items: [], done: true })
      await frames(10)
      sampling = false
      const line = lines().at(-1)
      return {
        before,
        after: { top: top(), scrollTop: scroller.scrollTop },
        drawnPerFrame: [...new Set(samples.map((s) => s.drawn))],
        topPerFrame: [...new Set(samples.map((s) => s.top))],
        label: line?.querySelector('.work-line-phrase')?.textContent ?? null,
        open: line?.getAttribute('data-open') ?? null,
        frames: samples.length,
      }
    },
    { ROW, STARTED, TEXT },
  )
  report.web[`${theme}-handover`] = handover
  await section.screenshot({ path: `${out}/web-${theme}-thought-finished.png` })
  await p.close()
}

// ---- phone: the thought row harness, live ----------------------------------
for (const theme of ['dark', 'light']) {
  for (const open of ['0', '1']) {
    const p = await page(
      `${phone}/thought-harness.html?theme=${theme}&live=1&open=${open}`,
      { width: 402, height: 874 },
      theme,
    )
    const row = p.getByTestId('transcript-preview-thought')
    const time = () => row.getByTestId('thinking-time').textContent()
    const t0 = await time()
    await p.waitForTimeout(2_100)
    report.phone[`${theme}-${open}`] = { text: await row.textContent(), time: [t0, await time()] }
    await p.screenshot({
      path: `${out}/phone-${theme}-thinking-${open === '1' ? 'open' : 'closed'}.png`,
    })
    await p.close()
  }
}

await browser.close()
writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
