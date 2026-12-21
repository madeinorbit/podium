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
