/**
 * Measures the hand-over from streamed text to the finished item (POD-9049) in
 * the turn-line harness, through a real conversation:
 *
 *   follow:   scrolled to the end, the reply's last line must stay where it is
 *             across the swap (0 px).
 *   scrolled: scrolled up with the streaming row in view, the first visible row
 *             must not move (0 px).
 *
 * Every animation frame from the first preview frame to the terminal is sampled,
 * and the reply's text must be in the DOM exactly once in each.
 *
 * Start the harness server first (from apps/web):
 *   bunx vite --config vite.harness.config.ts
 * then: bun harness/turn-line-handover-proof.ts [report.json]
 */
import { writeFile } from 'node:fs/promises'
import { chromium } from '@playwright/test'

const origin = process.env.PODIUM_TURN_LINE_ORIGIN ?? 'http://127.0.0.1:55599'
const out = process.argv[2]

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
const results: unknown[] = []
try {
  for (const answer of [false, true])
    for (const position of ['follow', 'scrolled'] as const) {
      const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(`${origin}/harness/turn-line.html?state=handover`, {
        waitUntil: 'networkidle',
      })
      await page.waitForFunction(() =>
        (
          window as never as { handoverScroller?: HTMLElement }
        ).handoverScroller?.textContent?.includes('Reply 12.'),
      )
      const result = await page.evaluate(
        async ({ answer, position }) => {
          const w = window as never as {
            handover: {
              frame(frame: object): void
              deliver(items: object[]): void
            }
            handoverScroller: HTMLElement
          }
          const { handover, handoverScroller: scroller } = w
          const MARK = 'Hand-over marker'
          const END = 'END-OF-REPLY'
          const text = `${MARK}: the checks ran on a lane VM and the branch is ready for review.\n\nThe second paragraph names what changed: the conversation draws a held row until its finished item lands, and never beside it.\n\nThe last paragraph closes the reply. ${END}`
          const nextFrame = () => new Promise((done) => requestAnimationFrame(() => done(null)))
          const frames = async (count: number) => {
            for (let at = 0; at < count; at++) await nextFrame()
          }
          const count = () => (scroller.textContent ?? '').split(MARK).length - 1
          const lastLine = () => {
            const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT)
            let found: Text | null = null
            for (let node = walker.nextNode(); node; node = walker.nextNode())
              if (node.textContent?.includes(END)) found = node as Text
            if (!found) return null
            const range = document.createRange()
            range.selectNodeContents(found)
            return range.getBoundingClientRect().bottom
          }
          const rows = () => [
            ...scroller.querySelectorAll<HTMLElement>(
              '.transcript-row, [data-transcript-member-key]',
            ),
          ]
          const firstVisible = () => {
            const top = scroller.getBoundingClientRect().top
            return rows().find((row) => row.getBoundingClientRect().bottom > top + 1) ?? null
          }
          const reply = () => {
            const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT)
            for (let node = walker.nextNode(); node; node = walker.nextNode())
              if (node.textContent?.includes(MARK))
                return node.parentElement?.closest<HTMLElement>(
                  '[data-turn-preview], [data-transcript-member-key], .transcript-row',
                )
            return null
          }
          const samples: { drawn: number; lastLine: number | null; atEnd: number }[] = []
          let sampling = true
          const sample = () => {
            if (!sampling) return
            const bottom = lastLine()
            samples.push({
              drawn: count(),
              lastLine: bottom === null ? null : scroller.getBoundingClientRect().bottom - bottom,
              atEnd: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
            })
            requestAnimationFrame(sample)
          }
          const settled = async () => {
            await frames(2)
            await Promise.all(
              document.getAnimations().map((animation) => animation.finished.catch(() => null)),
            )
            await frames(2)
          }
          const row = (body: string) => ({ kind: 'text', itemId: 'msg-final', text: body })
          handover.frame({ turnEpoch: 1, seq: 1, items: [row(text.slice(0, 40))] })
          await frames(2)
          requestAnimationFrame(sample)
          handover.frame({ turnEpoch: 1, seq: 2, items: [row(text)] })
          await frames(2)
          scroller.scrollTop =
            position === 'follow'
              ? scroller.scrollHeight
              : scroller.scrollHeight - scroller.clientHeight - 60
          await settled()
          const measure = (anchor: HTMLElement | null) => {
            const box = scroller.getBoundingClientRect()
            const bottom = lastLine()
            const row = reply()
            const rowBox = row?.getBoundingClientRect()
            return {
              replyRow: row
                ? {
                    kind: row.hasAttribute('data-turn-preview') ? 'preview' : 'finished',
                    top: (rowBox?.top ?? 0) - box.top,
                    height: rowBox?.height ?? 0,
                    contentToRowBottom: (rowBox?.bottom ?? 0) - (bottom ?? 0),
                  }
                : null,
              drawn: count(),
              scrollTop: scroller.scrollTop,
              scrollHeight: scroller.scrollHeight,
              atEnd: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
              lastLineFromViewportBottom: bottom === null ? null : box.bottom - bottom,
              anchorTop: anchor?.isConnected ? anchor.getBoundingClientRect().top - box.top : null,
              anchorText: anchor?.textContent?.slice(0, 40) ?? null,
            }
          }
          const anchor = firstVisible()
          const streaming = measure(anchor)
          // The server retired the row before this client app had the item.
          handover.frame({ turnEpoch: 1, seq: 3, items: [] })
          await frames(2)
          const held = measure(anchor)
          await new Promise((done) => setTimeout(done, 150))
          handover.deliver([
            {
              id: 'uuid-final',
              streamId: 'msg-final',
              role: 'assistant',
              text,
              ts: new Date(Date.UTC(2026, 9, 31, 17, 15, 0)).toISOString(),
              answer,
            },
          ])
          const swapAt = samples.length
          await settled()
          const finished = measure(anchor)
          handover.frame({ turnEpoch: 1, seq: 4, items: [], done: true })
          await settled()
          const done = measure(anchor)
          sampling = false
          const lastLines = samples
            .slice(Math.max(0, swapAt - 2))
            .map((entry) => entry.lastLine)
            .filter((value): value is number => value !== null)
          return {
            samples: samples.length,
            drawnMin: Math.min(...samples.map((entry) => entry.drawn)),
            drawnMax: Math.max(...samples.map((entry) => entry.drawn)),
            lastLineAcrossSwapPerFrame: lastLines,
            atEndAcrossSwapPerFrame: samples
              .slice(Math.max(0, swapAt - 2))
              .map((entry) => entry.atEnd),
            streaming,
            held,
            finished,
            done,
            lastLineMovedPx:
              streaming.lastLineFromViewportBottom === null ||
              finished.lastLineFromViewportBottom === null
                ? null
                : finished.lastLineFromViewportBottom - streaming.lastLineFromViewportBottom,
            firstVisibleRowMovedPx:
              streaming.anchorTop === null || finished.anchorTop === null
                ? null
                : finished.anchorTop - streaming.anchorTop,
          }
        },
        { answer, position },
      )
      results.push({ finishedAs: answer ? 'answer' : 'narration', position, ...result, errors })
      await page.close()
    }
} finally {
  await browser.close()
}
const report = JSON.stringify(results, null, 2)
if (out) await writeFile(out, report)
console.log(report)
