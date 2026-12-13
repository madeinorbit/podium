import { knownReading, unknownReading } from '@podium/client-core/live'
import { describe, expect, it } from 'vitest'
import { contextSample, contextStamp, sessionContextFixture } from './session-context.test.fixture'

const value = { usedTokens: 42_000, capacityTokens: 100_000, percent: 42, measuredAt: contextStamp }
const at = Date.parse(contextStamp)
describe('saved context use in the client', () => {
  it('shows the first snapshot as last known with its age, and a rich measurement wins', () => {
    const f = sessionContextFixture()
    try {
      expect(f.model.contextPercent).toBeUndefined()
      // Received a minute after it was measured: the age reads the observation time.
      f.live.live.applyTopic('session.contextUse', 's1', knownReading(value, at + 60_000, at))
      expect(f.model.contextPercent).toBe(42)
      expect(f.model.contextUsagePercent).toBe(42)
      expect(f.model.contextState).toBe('stale')
      expect(f.model.contextProvenance).toBe('saved-measurement')
      expect(f.model.contextLastAt).toBe(at)
      expect(f.model.contextMeasuredAt).toBe(contextStamp)
      expect(f.model.contextDetailLevel).toBe('none')
      f.publish(contextSample)
      expect(f.model.contextPercent).toBe(10)
      expect(f.model.contextState).toBe('available')
      expect(f.model.contextLastAt).toBeUndefined()
      f.live.live.applyTopic('session.contextUse', 's1', unknownReading(at + 1, value, at))
      f.live.lost(at + 2)
      expect(f.model.contextPercent).toBe(42)
      expect(f.model.contextState).toBe('stale')
      expect(f.model.contextLastAt).toBe(at)
      expect(f.model.contextDetailLevel).toBe('none')
    } finally {
      f.pool.dispose()
    }
  })
  it('an offline cold start has no saved value before the disk cache lands', () => {
    const f = sessionContextFixture()
    try {
      f.live.online('m1', false)
      expect(f.model.contextPercent).toBeUndefined()
      expect(f.model.contextLastAt).toBeUndefined()
    } finally {
      f.pool.dispose()
    }
  })
  it('a known value that goes pending keeps its observation time as lastAt (POD-8047)', () => {
    const f = sessionContextFixture()
    try {
      f.live.live.applyTopic('session.contextUse', 's1', knownReading(value, at + 60_000, at))
      // The subscription restarts: pending, no value of its own; the store carries the held one.
      f.live.live.applyTopic('session.contextUse', 's1', unknownReading(at + 70_000))
      expect(f.live.live.readingsOf('session.contextUse').get('s1')).toMatchObject({
        known: false,
        last: value,
        lastAt: at,
      })
      expect(f.model.contextLastAt).toBe(at)
    } finally {
      f.pool.dispose()
    }
  })
  it('an offline cold start shows the cached value as last known with its observation time (POD-8047)', () => {
    const f = sessionContextFixture()
    try {
      f.live.online('m1', false)
      f.live.live.seedCachedReadings([
        { topic: 'session.contextUse', id: 's1', value, observedAt: at },
      ])
      expect(f.model.contextPercent).toBe(42)
      expect(f.model.contextProvenance).toBe('saved-measurement')
      expect(f.model.contextLastAt).toBe(at)
      expect(f.live.live.readingsOf('session.contextUse').get('s1')?.known).toBe(false)
    } finally {
      f.pool.dispose()
    }
  })
})
