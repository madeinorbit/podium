import { describe, expect, it } from 'vitest'
import { runMetrics } from '../harness/chat-scroll-metrics'
import type { RecordedFrame, Timeline } from './chat-scroll-recorder'

function frame(i: number, patch: Partial<RecordedFrame>): RecordedFrame {
  return {
    i,
    t: i * 16.7,
    raf: i * 16.7,
    scrollTop: 1000,
    scrollHeight: 50_000,
    clientHeight: 600,
    key: 'a',
    top: 200,
    height: 40,
    prevTop: 200,
    mounted: 20,
    total: 600,
    blank: 0,
    phase: 'rest',
    cost: 0,
    ...patch,
  }
}

function timeline(frames: RecordedFrame[]): Timeline {
  return {
    probe: 0.4,
    anchoring: false,
    frames,
    inputs: [],
    events: [],
    marks: [],
    longTasks: null,
    fontLoads: [],
  }
}

describe('reader row lost', () => {
  it('counts a different row under the reader when nothing resized', () => {
    const metrics = runMetrics(
      timeline([frame(0, { prevTop: null }), frame(1, { key: 'b', top: 240, prevTop: 160 })]),
    )
    expect(metrics.readerRowLost).toBe(1)
  })

  it('does not count the probe line moving onto the next row when the viewport grows', () => {
    // POD-9025 finding H: after a pane is shown the scroller is 24 px shorter for
    // one frame; the reader's row stays at 202 px while the probe line moves.
    const metrics = runMetrics(
      timeline([
        frame(0, { prevTop: null, clientHeight: 586, key: 'r-1', top: 202 }),
        frame(1, { clientHeight: 610, key: 'turn:r-1:work', top: 241, prevTop: 202 }),
      ]),
    )
    expect(metrics.readerRowLost).toBe(0)
  })
})

describe('rows on screen (POD-9198)', () => {
  it('counts frames with rows missing between two rows on screen', () => {
    const metrics = runMetrics(
      timeline([
        frame(0, {}),
        frame(1, { holes: 148, holeAt: 'r-444 (444) above r-592 (592): 148 missing' }),
        frame(2, { holes: 3 }),
        frame(3, {}),
      ]),
    )
    expect(metrics.holeFrames).toBe(2)
    expect(metrics.holeMaxRows).toBe(148)
    expect(metrics.firstHole?.at).toContain('r-592')
  })

  it('reports the largest gap change between rows next to each other on screen', () => {
    const metrics = runMetrics(
      timeline([
        frame(0, {}),
        frame(1, { apart: 46, apartAt: 'r-1 / r-2: 46 px' }),
        frame(2, { apart: 58 }),
        frame(3, { apart: 12, clientHeight: 0 }),
      ]),
    )
    expect(metrics.apartFrames).toBe(2)
    expect(metrics.apartMaxPx).toBe(58)
  })
})

describe('controller writes with a slowed CPU (POD-9198)', () => {
  const write = (t: number, from: number, to: number, delta: number, reason: string) => ({
    t,
    event: 'write',
    fields: { reason, from, to, delta },
  })
  const anchored = (frames: RecordedFrame[], extra: Partial<Timeline>): Timeline => ({
    ...timeline(frames),
    anchoring: true,
    ...extra,
  })

  it('reads a hold at the top edge that keeps the row still as no movement, and a moved row as one', () => {
    const run = (prevTop: number) =>
      runMetrics(
        anchored(
          [
            frame(0, { t: 100, scrollTop: 0, prevTop: null, phase: 'input' }),
            frame(1, { t: 200, scrollTop: 328, prevTop, phase: 'input' }),
          ],
          {
            inputs: [{ t: 150, type: 'wheel', dy: -400 }],
            events: [write(180, 0, 328, 328, 'reconcile: hold at top edge')],
          },
        ),
      ).unexplainedMaxPx
    expect(run(200)).toBe(0)
    expect(run(528)).toBe(328)
  })

  it('attributes growth the browser held after a hold took the offset off the top edge', () => {
    // In one long frame the top-edge hold writes 0 -> 1790; 360 px more enter
    // above and the browser, anchoring again, holds them: the row stays.
    const run = (prevTop: number) =>
      runMetrics(
        anchored(
          [
            frame(0, { t: 100, scrollTop: 0, top: 240.75, prevTop: null, phase: 'input' }),
            frame(1, { t: 650, scrollTop: 2150, prevTop, phase: 'input' }),
          ],
          {
            inputs: [{ t: 120, type: 'wheel', dy: -4 }],
            events: [write(400, 0, 1790, 1790, 'reconcile: hold at top edge')],
          },
        ),
      ).unexplainedMaxPx
    expect(run(240.75)).toBeLessThan(1)
    expect(run(600.75)).toBeGreaterThan(300)
  })

  it('attributes a browser hold to the browser after an input that scrolls nothing', () => {
    // Escape closed Find; 369 px enter above and the browser holds them.
    const run = (prevTop: number) =>
      runMetrics(
        anchored(
          [
            frame(0, { t: 100, scrollTop: 2671, top: -4.56, prevTop: null, phase: 'rest' }),
            frame(1, { t: 300, scrollTop: 3040, prevTop, phase: 'rest' }),
          ],
          {
            inputs: [{ t: 50, type: 'keydown', key: 'Escape' }],
            events: [write(250, 3041, 3040, -0.75, 'reconcile: hold anchor')],
          },
        ),
      ).unexplainedMaxPx
    expect(run(-4.31)).toBe(0)
    expect(run(364.69)).toBeGreaterThan(300)
  })

  it('credits a hold with the drift it measured, not its write rounded to a pixel', () => {
    // 999.44 px enter above; the browser holds 1000, the reader scrolls 47 up and
    // the controller writes the -0.56 px drift back as -1 px.
    const run = (delta: number) =>
      runMetrics(
        anchored(
          [
            frame(0, { t: 100, scrollTop: 1000, top: 200, prevTop: null, phase: 'input' }),
            frame(1, { t: 200, scrollTop: 1952, prevTop: 247.4375, phase: 'input' }),
          ],
          {
            inputs: [{ t: 150, type: 'wheel', dy: -47 }],
            events: [write(180, 1953, 1952, delta, 'reconcile: hold anchor')],
          },
        ),
      ).unexplainedMaxPx
    expect(run(-0.5625)).toBe(0)
    // A hold that measured no drift moved the row by its whole write.
    expect(run(0)).toBe(1)
  })

  it('reads a browser hold against the input as the browser, the rest as the reader', () => {
    // The reader spends 300 of 302 px, then 1068 px enter above in a frame the
    // compositor scrolls 51 px more of the wheel input the page counted spent.
    const run = (prevTop: number) =>
      runMetrics(
        anchored(
          [
            frame(0, { t: 100, scrollTop: 1500, prevTop: null, phase: 'input' }),
            frame(1, { t: 200, scrollTop: 1200, top: 500, prevTop: 500, phase: 'input' }),
            frame(2, { t: 300, scrollTop: 2217, top: 551, prevTop, phase: 'input' }),
          ],
          {
            inputs: [
              { t: 150, type: 'wheel', dy: -300 },
              { t: 190, type: 'wheel', dy: -2 },
            ],
          },
        ),
      ).unexplainedMaxPx
    expect(run(551)).toBe(0)
    // More than the gesture scrolled is no reader's scroll.
    expect(run(1000)).toBeGreaterThan(400)
  })
})

describe('reader row on the probe line (POD-9198)', () => {
  it('does not count a key change when the reader row moved less than a pixel', () => {
    const metrics = runMetrics(
      timeline([
        frame(0, { prevTop: null, key: 'a', top: 243.8 }),
        frame(1, { key: 'b', top: 186.3, prevTop: 244.3 }),
      ]),
    )
    expect(metrics.readerRowLost).toBe(0)
  })
})
