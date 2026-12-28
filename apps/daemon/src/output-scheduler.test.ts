import { asSessionId } from '@podium/model'
import type { DaemonPtyOutputBatch } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { OutputScheduler } from './output-scheduler.js'

function harness() {
  const flushed: DaemonPtyOutputBatch[] = []
  const bytes = (value: string): Uint8Array => Buffer.from(value)
  const decoded = () =>
    flushed.map((batch) => {
      if (batch.type === 'ptyPicture') throw new Error('data fixture received a picture')
      return {
        sid: batch.sessionId,
        sourceFrames: batch.sourceFrames,
        bytes: Buffer.from(batch.bytes).toString(),
      }
    })
  let immediate: (() => void) | null = null
  const timers = new Map<number, () => void>()
  let timerId = 0
  const s = new OutputScheduler({
    flush: (batch) => flushed.push(batch),
    scheduleImmediate: (fn) => {
      immediate = fn
    },
    setTimer: (fn, _ms) => {
      const id = ++timerId
      timers.set(id, fn)
      return id
    },
    clearTimer: (h) => {
      timers.delete(h as number)
    },
    coalesceMs: 75,
    coalesceMaxBytes: 10,
  })
  return {
    s,
    flushed,
    bytes,
    decoded,
    timers,
    immediatePending: () => immediate !== null,
    runImmediate: () => {
      const f = immediate
      immediate = null
      f?.()
    },
    fireTimer: (id = timerId) => timers.get(id)?.(),
  }
}

describe('OutputScheduler', () => {
  it('P0/P1: frames within a tick flush as ONE batch on the immediate', () => {
    const h = harness()
    h.s.setPriority(asSessionId('s'), 0, true)
    h.s.enqueue(asSessionId('s'), h.bytes('a'))
    h.s.enqueue(asSessionId('s'), h.bytes('b'))
    h.s.enqueue(asSessionId('s'), h.bytes('c'))
    expect(h.flushed).toEqual([]) // nothing sent synchronously
    h.runImmediate()
    expect(h.decoded()).toEqual([{ sid: 's', sourceFrames: 3, bytes: 'abc' }])
  })

  it('preserves exact arbitrary bytes when coalescing multiple source frames', () => {
    const h = harness()
    h.s.setPriority(asSessionId('s'), 1, true)
    h.s.enqueue(asSessionId('s'), Uint8Array.from([0x00, 0xff, 0x80]))
    h.s.enqueue(asSessionId('s'), Uint8Array.from([0x7f, 0x01]))
    h.runImmediate()

    expect(h.flushed[0]).toMatchObject({ sessionId: 's', sourceFrames: 2 })
    expect(Array.from(h.flushed[0]!.bytes)).toEqual([0x00, 0xff, 0x80, 0x7f, 0x01])
  })

  it('preserves the byte object identity for a one-frame batch', () => {
    const h = harness()
    h.s.setPriority(asSessionId('s'), 1, true)
    const frame = Uint8Array.from([0x00, 0xff, 0x80])
    h.s.enqueue(asSessionId('s'), frame)
    h.runImmediate()

    expect(h.flushed[0]).toMatchObject({ sessionId: 's', sourceFrames: 1 })
    expect(h.flushed[0]!.bytes).toBe(frame)
  })

  it('P3: frames coalesce until the timer fires', () => {
    const h = harness()
    h.s.setPriority(asSessionId('s'), 3, true)
    h.s.enqueue(asSessionId('s'), h.bytes('a'))
    h.s.enqueue(asSessionId('s'), h.bytes('b'))
    expect(h.flushed).toEqual([])
    h.fireTimer()
    expect(h.decoded()).toEqual([{ sid: 's', sourceFrames: 2, bytes: 'ab' }])
  })

  it('a P3 flood does not delay a P0 session and leaves as one batch', () => {
    const h = harness()
    const flood = '1234567' // below coalesceMaxBytes, so only the timer can flush it
    h.s.setPriority(asSessionId('bg'), 3, true)
    h.s.setPriority(asSessionId('fg'), 0, true)
    for (const byte of flood) h.s.enqueue(asSessionId('bg'), h.bytes(byte))
    h.s.enqueue(asSessionId('fg'), h.bytes('k'))
    h.runImmediate()
    expect(h.decoded()).toEqual([{ sid: 'fg', sourceFrames: 1, bytes: 'k' }])
    expect(h.timers.size).toBe(1)
    h.fireTimer()
    expect(h.decoded().slice(1)).toEqual([{ sid: 'bg', sourceFrames: 7, bytes: flood }])
  })

  it('P3: a size-cap burst flushes immediately', () => {
    const h = harness() // coalesceMaxBytes=10
    h.s.setPriority(asSessionId('s'), 3, true)
    h.s.enqueue(asSessionId('s'), h.bytes('12345'))
    h.s.enqueue(asSessionId('s'), h.bytes('67890')) // 10 bytes → cap hit
    expect(h.decoded()).toEqual([{ sid: 's', sourceFrames: 2, bytes: '1234567890' }])
  })

  it('reports the current relay priority for focused-first reseed pacing', () => {
    const h = harness()
    expect(h.s.priorityOf(asSessionId('s'))).toBe(1)
    h.s.setPriority(asSessionId('s'), 0, true)
    expect(h.s.priorityOf(asSessionId('s'))).toBe(0)
  })

  it('promoting priority flushes pending right away', () => {
    const h = harness()
    h.s.setPriority(asSessionId('s'), 3, true)
    h.s.enqueue(asSessionId('s'), h.bytes('a'))
    h.s.setPriority(asSessionId('s'), 0, true) // promote
    expect(h.decoded()).toEqual([{ sid: 's', sourceFrames: 1, bytes: 'a' }])
  })

  it('a picture flushes the data held before it, then leaves at once, in stream order (POD-4912)', () => {
    const h = harness()
    const sid = asSessionId('s')
    h.s.setPriority(sid, 3, true)
    h.s.enqueue(sid, h.bytes('before'))
    h.s.enqueuePicture(sid, { reason: 'reset', cols: 100, rows: 30, bytes: h.bytes('<PIC>') })
    h.s.enqueue(sid, h.bytes('after'))
    // The picture was not coalesced into data or held for the P3 timer.
    expect(h.flushed.map((b) => b.type ?? 'ptyOutput')).toEqual(['ptyOutput', 'ptyPicture'])
    expect(h.flushed[1]).toMatchObject({
      type: 'ptyPicture',
      sessionId: 's',
      reason: 'reset',
      cols: 100,
      rows: 30,
    })
    const text = (i: number) => Buffer.from(h.flushed[i]?.bytes ?? []).toString()
    expect(text(1)).toBe('<PIC>')
    h.fireTimer()
    expect(text(2)).toBe('after')
  })

  it('a picture with nothing held before it leaves alone, on a focused session too', () => {
    const h = harness()
    const sid = asSessionId('s')
    h.s.setPriority(sid, 0, true)
    h.s.enqueue(sid, h.bytes('a'))
    h.s.enqueuePicture(sid, { reason: 'cut', cols: 80, rows: 24, bytes: h.bytes('<P>') })
    // The pending immediate flush of 'a' ran first, synchronously.
    expect(h.flushed.map((b) => b.type ?? 'ptyOutput')).toEqual(['ptyOutput', 'ptyPicture'])
    h.runImmediate()
    expect(h.flushed).toHaveLength(2)
  })

  it('remove flushes then drops state', () => {
    const h = harness()
    h.s.setPriority(asSessionId('s'), 3, true)
    h.s.enqueue(asSessionId('s'), h.bytes('a'))
    h.s.remove(asSessionId('s'))
    expect(h.decoded()).toEqual([{ sid: 's', sourceFrames: 1, bytes: 'a' }])
  })

  describe('only a watched session sends (POD-7760)', () => {
    it('10,000 frames of an unwatched session send nothing, hold nothing and start no timer', () => {
      const h = harness()
      const sid = asSessionId('s')
      h.s.setPriority(sid, 3, false)
      for (let i = 0; i < 10_000; i++) h.s.enqueue(sid, h.bytes('x'))
      expect(h.flushed).toEqual([])
      expect(h.timers.size).toBe(0)
      expect(h.immediatePending()).toBe(false)
      // Nothing was held either: becoming watched sends none of it.
      h.s.setPriority(sid, 0, true)
      h.runImmediate()
      expect(h.flushed).toEqual([])
    })

    it('a chat-only viewer (tier 1, not attached) is not watched', () => {
      const h = harness()
      const sid = asSessionId('s')
      h.s.setPriority(sid, 1, false)
      h.s.enqueue(sid, h.bytes('a'))
      h.runImmediate()
      expect(h.flushed).toEqual([])
      expect(h.s.isWatched(sid)).toBe(false)
    })

    it('a session it was never told about is not watched: its output is not sent', () => {
      const h = harness()
      const sid = asSessionId('never-told')
      expect(h.s.isWatched(sid)).toBe(false)
      h.s.enqueue(sid, h.bytes('early'))
      h.s.enqueuePicture(sid, { reason: 'reset', cols: 80, rows: 24, bytes: h.bytes('<P>') })
      h.runImmediate()
      h.fireTimer()
      expect(h.flushed).toEqual([])
      expect(h.timers.size).toBe(0)
    })

    it('output held when the session stops being watched is dropped, not sent', () => {
      const h = harness()
      const sid = asSessionId('s')
      h.s.setPriority(sid, 2, true)
      h.s.enqueue(sid, h.bytes('held'))
      expect(h.timers.size).toBe(1)
      h.s.setPriority(sid, 3, false)
      expect(h.timers.size).toBe(0)
      h.fireTimer()
      h.runImmediate()
      expect(h.flushed).toEqual([])
      // Watched again: only what comes after is sent.
      h.s.setPriority(sid, 0, true)
      h.s.enqueue(sid, h.bytes('after'))
      h.runImmediate()
      expect(h.decoded()).toEqual([{ sid: 's', sourceFrames: 1, bytes: 'after' }])
    })

    it('a focused frame held for the next tick is dropped when the watch ends before it', () => {
      const h = harness()
      const sid = asSessionId('s')
      h.s.setPriority(sid, 0, true)
      h.s.enqueue(sid, h.bytes('a'))
      h.s.setPriority(sid, 0, false)
      h.runImmediate()
      expect(h.flushed).toEqual([])
    })

    it('a picture of an unwatched session is dropped; a watched one leaves', () => {
      const h = harness()
      const sid = asSessionId('s')
      h.s.setPriority(sid, 3, false)
      h.s.enqueuePicture(sid, { reason: 'cut', cols: 80, rows: 24, bytes: h.bytes('<P>') })
      expect(h.flushed).toEqual([])
      h.s.setPriority(sid, 2, true)
      h.s.enqueuePicture(sid, { reason: 'reset', cols: 80, rows: 24, bytes: h.bytes('<P>') })
      expect(h.flushed).toHaveLength(1)
      expect(h.flushed[0]).toMatchObject({ type: 'ptyPicture', reason: 'reset' })
    })

    it('the end picture leaves for an unwatched session, once', () => {
      const h = harness()
      const sid = asSessionId('s')
      h.s.setPriority(sid, 3, false)
      h.s.sendEndPicture(sid, { cols: 80, rows: 24, bytes: h.bytes('<LAST>') })
      expect(h.flushed).toHaveLength(1)
      expect(h.flushed[0]).toMatchObject({ type: 'ptyPicture', reason: 'end', cols: 80, rows: 24 })
    })

    it('remove forgets the watch: the next terminal is silent until told again', () => {
      const h = harness()
      const sid = asSessionId('s')
      h.s.setPriority(sid, 0, true)
      h.s.remove(sid)
      h.s.enqueue(sid, h.bytes('next terminal'))
      h.runImmediate()
      expect(h.flushed).toEqual([])
      h.s.setPriority(sid, 0, true)
      h.s.enqueue(sid, h.bytes('told'))
      h.runImmediate()
      expect(h.decoded()).toEqual([{ sid: 's', sourceFrames: 1, bytes: 'told' }])
    })
  })
})
