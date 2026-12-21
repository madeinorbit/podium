/**
 * THE SERVER'S HALF OF THE CONTRACT (POD-1761 W3): the inbound runtime event
 * stream, paced and committed through the durable gate. A turn reaches a machine
 * as a `session.deliver` machine command (POD-8062), never through this gateway.
 */

import type { MachineId, SessionId } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { SessionRuntimeGateway, type SessionRuntimeGatewayPorts } from './runtime-gateway'

const SESSION = 'session-1' as SessionId
const MACHINE = 'machine-1' as MachineId

function makeGateway(overrides: { events?: Partial<SessionRuntimeGatewayPorts['events']> } = {}): {
  gateway: SessionRuntimeGateway
} {
  const durableEvents: import('@podium/protocol/daemon').RuntimeEvent[] = []
  return {
    gateway: new SessionRuntimeGateway({
      events: {
        record: async (_sessionId, event) => {
          durableEvents.push(event)
          if (durableEvents.length > 64) durableEvents.splice(0, durableEvents.length - 64)
          return { kind: 'accepted', eventId: durableEvents.length }
        },
        ready: () => durableEvents.length > 0,
        recent: async () => durableEvents,
        replayBoardProjection: async () => {},
        ...overrides.events,
      },
    }),
  }
}

describe('paced runtime ingress', () => {
  const event = (seq: number): RuntimeEvent => ({
    t: 'item',
    item: {
      kind: 'complete',
      item: {
        id: `item-${seq}`,
        cursor: `item:${seq}`,
        role: 'assistant',
        text: `Message ${seq}`,
      },
    },
    at: '2026-08-14T00:00:00.000Z',
    provenance: 'live',
    cursor: { segmentId: 'seg', components: { seq } },
    observerGeneration: 1,
    turnEpoch: 1,
  })

  it.each([
    false,
    true,
  ])('yields after 32 items, including sequential callers (concurrent=%s)', async (concurrent) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const { gateway } = makeGateway()
    const folded: number[] = []
    gateway.onEvent(async (_sessionId, value) => {
      folded.push(Number(value.cursor.components.seq))
    })
    let atHeartbeat = -1
    const heartbeat = setTimeout(() => {
      atHeartbeat = folded.length
    }, 0)
    try {
      const record = (n: number) => gateway.record(MACHINE, { sessionId: SESSION, event: event(n) })
      if (concurrent) await Promise.all(Array.from({ length: 70 }, (_, n) => record(n)))
      else for (let n = 0; n < 70; n++) await record(n)
      expect(atHeartbeat).toBe(32)
      expect(folded).toEqual(Array.from({ length: 70 }, (_, n) => n))
    } finally {
      clearTimeout(heartbeat)
      clock.mockRestore()
    }
  })

  it('yields after 8 ms, counting both the commit and transcript listener', async () => {
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const { gateway } = makeGateway({
      events: {
        record: async () => {
          now += 1
          return { kind: 'accepted', eventId: 1 }
        },
      },
    })
    let folded = 0
    gateway.onEvent(async () => {
      now += 3
      folded++
    })
    let atHeartbeat = -1
    const heartbeat = setTimeout(() => {
      atHeartbeat = folded
    }, 0)
    try {
      await Promise.all(
        Array.from({ length: 5 }, (_, n) =>
          gateway.record(MACHINE, {
            sessionId: SESSION,
            event: event(n),
          }),
        ),
      )
      expect(atHeartbeat).toBe(2)
      expect(folded).toBe(5)
    } finally {
      clearTimeout(heartbeat)
      clock.mockRestore()
    }
  })

  it('does not count quiet time: an event after a quiet gap waits for no timer (POD-7892)', async () => {
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const { gateway } = makeGateway()
    try {
      for (let n = 0; n < 3; n++) {
        // The event loop turns while the session is quiet, and quiet lasts
        // far past the 8 ms slice.
        await new Promise((resolve) => setTimeout(resolve, 0))
        now += 100
        let timerRan = false
        const timer = setTimeout(() => {
          timerRan = true
        }, 0)
        await gateway.record(MACHINE, { sessionId: SESSION, event: event(n) })
        clearTimeout(timer)
        expect(timerRan).toBe(false)
      }
    } finally {
      clock.mockRestore()
    }
  })

  it('still yields after 32 items in a burst that follows a quiet gap (POD-7892)', async () => {
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const { gateway } = makeGateway()
    const folded: number[] = []
    gateway.onEvent(async (_sessionId, value) => {
      folded.push(Number(value.cursor.components.seq))
    })
    let heartbeat: ReturnType<typeof setTimeout> | undefined
    try {
      await gateway.record(MACHINE, { sessionId: SESSION, event: event(0) })
      await new Promise((resolve) => setTimeout(resolve, 0))
      now += 100
      let atHeartbeat = -1
      heartbeat = setTimeout(() => {
        atHeartbeat = folded.length
      }, 0)
      await Promise.all(
        Array.from({ length: 70 }, (_, n) =>
          gateway.record(MACHINE, { sessionId: SESSION, event: event(n + 1) }),
        ),
      )
      // The quiet event's slice ended with the loop turn; the burst gets a
      // fresh budget of 32, no more.
      expect(atHeartbeat).toBe(33)
      expect(folded).toEqual(Array.from({ length: 71 }, (_, n) => n))
    } finally {
      clearTimeout(heartbeat)
      clock.mockRestore()
    }
  })

  it('waits for commit and folding in order, propagates failure, then accepts a retry', async () => {
    const pending = () => {
      let resolve = () => {}
      const promise = new Promise<void>((yes) => {
        resolve = yes
      })
      return { promise, resolve: () => resolve() }
    }
    const commit = pending()
    const fold = pending()
    const failed = new Error('commit failed')
    const called: number[] = []
    let fail = true
    const { gateway } = makeGateway({
      events: {
        record: async (_sessionId, value) => {
          const seq = Number(value.cursor.components.seq)
          called.push(seq)
          if (seq === 1) await commit.promise
          if (seq === 2 && fail) throw failed
          return { kind: 'accepted', eventId: seq }
        },
      },
    })
    const folded: number[] = []
    gateway.onEvent(async (_sessionId, value) => {
      const seq = Number(value.cursor.components.seq)
      if (seq === 1) await fold.promise
      folded.push(seq)
    })
    const first = gateway.record(MACHINE, { sessionId: SESSION, event: event(1) })
    const second = gateway.record(MACHINE, { sessionId: SESSION, event: event(2) })
    const rejected = expect(second).rejects.toBe(failed)
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(called).toEqual([1])
      commit.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(called).toEqual([1])
      expect(folded).toEqual([])
    } finally {
      commit.resolve()
      fold.resolve()
      await first
      await rejected
    }
    fail = false
    await gateway.record(MACHINE, { sessionId: SESSION, event: event(2) })
    expect(called).toEqual([1, 2, 2])
    expect(folded).toEqual([1, 2])
  })
  it('commits and folds a queued run of complete items as slices of at most 32 (POD-7429)', async () => {
    const batches: number[][] = []
    const { gateway } = makeGateway({
      events: {
        recordBatch: async (_sessionId, values) => {
          batches.push(values.map((value) => Number(value.cursor.components.seq)))
          return values.map((value) => ({
            kind: 'accepted' as const,
            eventId: Number(value.cursor.components.seq),
          }))
        },
      },
    })
    const folds: number[][] = []
    const each: number[] = []
    gateway.onEvents(async (_sessionId, values) => {
      folds.push(values.map((value) => Number(value.cursor.components.seq)))
    })
    gateway.onEvent(async (_sessionId, value) => {
      each.push(Number(value.cursor.components.seq))
    })
    const results = await Promise.all(
      Array.from({ length: 70 }, (_, n) =>
        gateway.record(MACHINE, { sessionId: SESSION, event: event(n) }),
      ),
    )
    expect(results.map((result) => result.kind === 'accepted' && result.eventId)).toEqual(
      Array.from({ length: 70 }, (_, n) => n),
    )
    // Every frame queued before the first slice started: 32, 32, then 6.
    expect(batches.map((batch) => batch.length)).toEqual([32, 32, 6])
    expect(batches.flat()).toEqual(Array.from({ length: 70 }, (_, n) => n))
    expect(folds).toEqual(batches)
    expect(each).toEqual(Array.from({ length: 70 }, (_, n) => n))
  })

  it('fans an item-stored result out with its store positions only when the store took it', async () => {
    let stored: { key: string; seq: number; rev: number; change: 'new' | 'same' } = {
      key: 'earlier',
      seq: 2,
      rev: 2,
      change: 'new',
    }
    const { gateway } = makeGateway({
      events: {
        record: async () => ({ kind: 'item-stored', chatItems: [stored], publish: true }),
      },
    })
    const folds: {
      seq: number | undefined
      positions: readonly unknown[]
    }[] = []
    gateway.onEvents(async (_sessionId, values, positions) => {
      folds.push({
        seq: values[0]?.cursor.components.seq,
        positions: [...positions],
      })
    })
    const result = await gateway.record(MACHINE, { sessionId: SESSION, event: event(4) })
    expect(result).toEqual({ kind: 'item-stored', chatItems: [stored], publish: true })
    expect(folds).toEqual([{ seq: 4, positions: [[stored]] }])
    stored = { key: 'earlier', seq: 2, rev: 2, change: 'same' }
    await gateway.record(MACHINE, { sessionId: SESSION, event: event(4) })
    expect(folds).toHaveLength(1)
  })

  it('retries a failed slice one event at a time, so one bad event fails alone', async () => {
    const bad = new Error('bad event')
    const { gateway } = makeGateway({
      events: {
        record: async (_sessionId, value) => {
          if (Number(value.cursor.components.seq) === 5) throw bad
          return { kind: 'accepted', eventId: Number(value.cursor.components.seq) }
        },
        recordBatch: async () => {
          throw bad
        },
      },
    })
    const settled = await Promise.allSettled(
      Array.from({ length: 10 }, (_, n) =>
        gateway.record(MACHINE, { sessionId: SESSION, event: event(n) }),
      ),
    )
    expect(settled.map((outcome) => outcome.status)).toEqual(
      Array.from({ length: 10 }, (_, n) => (n === 5 ? 'rejected' : 'fulfilled')),
    )
  })
})

describe('the event sink', () => {
  it('waits for an accepted event projection before reporting completion', async () => {
    const { gateway } = makeGateway()
    let release!: () => void
    let entered!: () => void
    const commit = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const order: string[] = []
    gateway.onEvent(async () => {
      entered()
      await commit
      order.push('projected')
    })
    const pending = gateway
      .record(MACHINE, {
        sessionId: SESSION,
        event: {
          t: 'state',
          change: { kind: 'activity' },
          at: '2026-08-14T00:00:00.000Z',
          provenance: 'live',
          cursor: { segmentId: 'seg', components: { seq: 1 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
      .then(() => {
        order.push('returned')
      })
    await started
    release()
    await pending
    expect(order).toEqual(['projected', 'returned'])
  })

  it('fans out to subscribers and lets them leave', async () => {
    const { gateway } = makeGateway()
    const seen: string[] = []
    const stop = gateway.onEvent(async (_sessionId, event) => {
      seen.push(event.t)
    })
    const event = {
      t: 'state' as const,
      change: { kind: 'activity' },
      at: '2026-08-14T00:00:00.000Z',
      provenance: 'live' as const,
      cursor: { segmentId: 'seg', components: { seq: 1 } },
      observerGeneration: 1,
      turnEpoch: 1,
    }
    await gateway.record(MACHINE, { sessionId: SESSION, event })
    stop()
    await gateway.record(MACHINE, { sessionId: SESSION, event })
    // A consumer that went away must not keep receiving into the next one's
    // fan-out.
    expect(seen).toEqual(['state'])
    expect(await gateway.recentEvents(SESSION)).toHaveLength(2)
  })

  it('reads the bounded diagnostic window from the durable event port', async () => {
    const { gateway } = makeGateway()
    for (let i = 0; i < 200; i++) {
      await gateway.record(MACHINE, {
        sessionId: SESSION,
        event: {
          t: 'state',
          change: { kind: 'activity' },
          at: '2026-08-14T00:00:00.000Z',
          provenance: 'live',
          cursor: { segmentId: 'seg', components: { seq: i } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
    }
    // The gateway owns no memory tail; this window is supplied by the durable
    // repository port and remains available to a replacement gateway process.
    expect(await gateway.recentEvents(SESSION)).toHaveLength(64)
    expect((await gateway.recentEvents(SESSION)).at(-1)?.cursor.components.seq).toBe(199)
  })

  it('declares fine delivery wired, and names the policy rather than a promise', () => {
    const { gateway } = makeGateway()
    expect(gateway.fineWatchAvailability()).toEqual({
      kind: 'wired',
      since: 'POD-2293',
      activation: 'subscriber-driven',
      plane: 'turn-preview',
    })
  })
})
