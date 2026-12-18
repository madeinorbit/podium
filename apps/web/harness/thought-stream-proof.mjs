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
// `sameDay` dates the thought on the harness history's day, so no day mark
// comes with it and the measurement is of the hand-over alone; otherwise it
// is dated now, for a running time that reads as in a live chat.
for (const [theme, sameDay] of [
  ['dark', false],
  ['light', false],
  ['dark', true],
]) {
  const name = `${theme}${sameDay ? '-same-day' : ''}`
  const p = await page(
    `${web}/harness/turn-line.html?state=handover&width=760&height=620&theme=${theme}`,
    { width: 820, height: 700 },
    theme,
  )
  await p.waitForFunction(() => window.handoverScroller?.textContent?.includes('Reply 12.'))
  const toEnd = () =>
    p.evaluate(() => {
      const scroller = window.handoverScroller
      scroller.scrollTop = scroller.scrollHeight
    })
  const section = p.locator('[data-turn-pane]')
  const ROW = 'msg-live:thinking'
  const STARTED = sameDay
    ? new Date(Date.UTC(2026, 9, 31, 17, 15, 0)).toISOString()
    : new Date(Date.now() - 7_000).toISOString()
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
  await toEnd()
  await p.waitForTimeout(200)
  const turnLine = p.locator('[data-testid="turn-line"]').last()
  report.web[`${name}-closed`] = await turnLine.textContent()
  if (!sameDay) await section.screenshot({ path: `${out}/web-${name}-thinking-closed.png` })

  // Open the turn, then the thought, and let its words come.
  await turnLine.locator(':scope > button').click()
  await p.waitForTimeout(300)
  await frame(2, TEXT.slice(0, 60))
  await p.waitForTimeout(200)
  const thought = p.locator('[data-testid="thought-line"]').last()
  await thought.locator('button.work-line-row').click()
  await frame(3, TEXT)
  await p.waitForTimeout(400)
  await toEnd()
  const time = () => thought.locator('[data-testid="thinking-time"]').textContent()
  const t0 = await time()
  await p.waitForTimeout(2_100)
  const t1 = await time()
  report.web[`${name}-time`] = [t0, t1]
  if (!sameDay) await section.screenshot({ path: `${out}/web-${name}-thinking-open.png` })

  // The hand-over, sampled every animation frame.
  const handover = await p.evaluate(
    async ({ ROW, STARTED, TEXT }) => {
      const scroller = window.handoverScroller
      const lines = () => [...scroller.querySelectorAll('[data-testid="thought-line"]')]
      const textTop = () => {
        // The thought's opened text: the reader's place while it is open.
        const body = scroller.querySelectorAll('[data-testid="thought-text"]')
        const last = body[body.length - 1]
        return last ? last.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null
      }
      const samples = []
      let sampling = true
      const sample = () => {
        if (!sampling) return
        samples.push({ drawn: lines().length, textTop: textTop() })
        requestAnimationFrame(sample)
      }
      const frames = (n) =>
        new Promise((done) => {
          let left = n
          const step = () => (--left <= 0 ? done(null) : requestAnimationFrame(step))
          requestAnimationFrame(step)
        })
      // The thought ended and the answer began: Claude streams the answer's
      // words before the thought's record lands, so the turn is still working.
      window.handover.frame({
        turnEpoch: 1,
        seq: 4,
        items: [
          { kind: 'thinking', itemId: ROW, text: TEXT, startedAt: STARTED },
          { kind: 'text', itemId: 'msg-live', text: 'Fixed: the insert now' },
        ],
      })
      await frames(4)
      const before = { textTop: textTop(), scrollTop: scroller.scrollTop }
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
      // The turn is still working: this is the thought's own hand-over.
      const handed = { textTop: textTop(), scrollTop: scroller.scrollTop }
      const handedLabel = lines().at(-1)?.querySelector('.work-line-phrase')?.textContent ?? null
      sampling = false
      return {
        before,
        handed,
        handedLabel,
        drawnPerFrame: [...new Set(samples.map((s) => s.drawn))],
        textTopPerFrame: [...new Set(samples.map((s) => s.textTop))],
        open: lines().at(-1)?.getAttribute('data-open') ?? null,
        frames: samples.length,
      }
    },
    { ROW, STARTED, TEXT },
  )
  await section.screenshot({ path: `${out}/web-${name}-thought-finished.png` })
  // The turn ends: a turn whose only work was the thought settles into one
  // line, as a turn with one call does. Measured apart from the hand-over.
  handover.afterTurnEnds = await p.evaluate(async () => {
    const scroller = window.handoverScroller
    const textTop = () => {
      const body = scroller.querySelectorAll('[data-testid="thought-text"]')
      const last = body[body.length - 1]
      return last ? last.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null
    }
    window.handover.frame({ turnEpoch: 1, seq: 5, items: [], done: true })
    for (let at = 0; at < 10; at++) await new Promise((done) => requestAnimationFrame(done))
    return { textTop: textTop(), scrollTop: scroller.scrollTop }
  })
  report.web[`${name}-handover`] = handover
  await section.screenshot({ path: `${out}/web-${name}-turn-ended.png` })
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
