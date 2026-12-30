/**
 * THE READING CACHE SERVICE (POD-8047): fills the LiveStore from the disk cache once, writes
 * behind at most every 30 seconds, when the client goes to the background and at a clean stop.
 */

import type { AgentState } from '@podium/model'
import type { CachedReading, CachedReadingKey } from '@podium/sync/replica'
import { runInAction } from 'mobx'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { feedAgent } from '../../demo'
import { knownReading, LiveStore } from '../../live/live-store'
import type { ReadingCache } from '../../replica/contract'
import type { VisibilitySource } from '../connection/visibility'
import { ReadingCacheService, WRITE_INTERVAL_MS } from './reading-cache-service'

const T0 = Date.parse('2026-12-11T09:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

const activity = (ms: number, busy = true) => ({
  busy,
  active: true,
  lastInputAt: iso(ms - 1_000),
  lastOutputAt: iso(ms),
  activityAt: iso(ms),
})
const row = (entityId: string, ms: number, value: unknown = activity(ms)): CachedReading => ({
  entity: 'session',
  entityId,
  topic: 'session.activity',
  value,
  observedAt: ms,
  writtenAt: ms,
})

interface Write {
  readonly batch: readonly CachedReading[]
  readonly removed: readonly CachedReadingKey[]
}

function fakeCache(loaded: readonly CachedReading[], held: Set<string>) {
  const writes: Write[] = []
  const cache: ReadingCache = {
    loaded,
    holds: (_entity, id) => held.has(id),
    write: async (batch, removed) => {
      writes.push({ batch, removed })
    },
  }
  return { cache, writes }
}

function fakeVisibility() {
  let visible = true
  const listeners = new Set<() => void>()
  const source: VisibilitySource = {
    isVisible: () => visible,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  return {
    source,
    set(next: boolean) {
      visible = next
      for (const fn of listeners) fn()
    },
  }
}

function rig(loaded: readonly CachedReading[] = [], held = new Set(['S1', 'S2'])) {
  const live = new LiveStore({ now: () => Date.now() })
  const { cache, writes } = fakeCache(loaded, held)
  const visibility = fakeVisibility()
  const service = new ReadingCacheService({ live, cache, visibility: visibility.source })
  return { live, service, writes, visibility, held }
}

/** One frame of the feed and the per-session topic for S1 at `ms`. */
function frame(live: LiveStore, ms: number): void {
  runInAction(() => {
    live.applyActivityFeed([
      {
        kind: 'update',
        changed: [{ id: 'S1', activityAt: iso(ms), busy: true, live: true, agent: null }],
        removed: [],
      },
    ])
    live.applyTopic('session.activity', 'S1', knownReading(activity(ms), ms, ms))
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('loading (once, in the constructor)', () => {
  it('seeds valid rows as last known and deletes rows that do not stand, in one write', async () => {
    const loaded = [
      row('S1', T0 - 60_000),
      // Not in the replica.
      row('S9', T0 - 60_000),
      // The payload no longer parses.
      row('S2', T0 - 60_000, { busy: 'yes' }),
      // A topic that is not a declared saved reading.
      { ...row('S1', T0 - 60_000), topic: 'session.condition' },
    ]
    const { live, service, writes } = rig(loaded)
    const seeded = live.readingsOf('session.activity').get('S1')
    expect(seeded).toMatchObject({ known: false, lastAt: T0 - 60_000 })
    expect(live.readingsOf('session.activity').get('S2')).toBeUndefined()
    expect(live.sessionActivityOf('S1')).toMatchObject({ known: false, lastAt: T0 - 60_000 })
    await service.settled()
    expect(writes).toHaveLength(1)
    expect(writes[0]?.batch).toEqual([])
    expect(writes[0]?.removed.map((key) => `${key.entityId}/${key.topic}`).sort()).toEqual([
      'S1/session.condition',
      'S2/session.activity',
      'S9/session.activity',
    ])
    service.dispose()
  })
})

describe('writing behind', () => {
  it('300 frames over five minutes take at most 11 write transactions', async () => {
    const { live, service, writes } = rig()
    service.start()
    for (let i = 1; i <= 300; i++) {
      vi.advanceTimersByTime(1_000)
      frame(live, T0 + i * 1_000)
    }
    await service.settled()
    // One write per 30 s while values arrive: ten in five minutes, none per frame.
    expect(writes).toHaveLength(10)
    service.dispose()
    await service.settled()
    expect(writes.length).toBeLessThanOrEqual(11)
    // The last value is on disk after the clean stop.
    const last = writes.at(-1)?.batch.find((r) => r.entityId === 'S1')
    expect(last?.observedAt).toBe(T0 + 300 * 1_000)
  })

  it('going to the background writes once; nothing new writes nothing', async () => {
    const { live, service, writes, visibility } = rig()
    service.start()
    frame(live, T0 + 1_000)
    visibility.set(false)
    await service.settled()
    expect(writes).toHaveLength(1)
    visibility.set(true)
    visibility.set(false)
    await service.settled()
    expect(writes).toHaveLength(1)
    // Later, the same value again (a resubscription): nothing newer, nothing written.
    vi.advanceTimersByTime(WRITE_INTERVAL_MS * 2)
    frame(live, T0 + 1_000)
    await service.settled()
    expect(writes).toHaveLength(1)
    service.dispose()
  })

  it('a value for a record the replica does not hold yet waits in memory', async () => {
    const { live, service, writes, visibility, held } = rig([], new Set())
    service.start()
    frame(live, T0 + 1_000)
    visibility.set(false)
    await service.settled()
    expect(writes).toHaveLength(0)
    held.add('S1')
    visibility.set(true)
    visibility.set(false)
    await service.settled()
    expect(writes).toHaveLength(1)
    expect(writes[0]?.batch.map((r) => r.entityId)).toEqual(['S1'])
    service.dispose()
  })

  it("the feed's removed deletes the row at the next write; a snapshot without the session too", async () => {
    const { live, service, writes, visibility } = rig([
      row('S1', T0 - 60_000),
      row('S2', T0 - 60_000),
    ])
    service.start()
    runInAction(() => live.applyActivityFeed([{ kind: 'update', changed: [], removed: ['S1'] }]))
    runInAction(() => live.applyActivityFeed([{ kind: 'snapshot', entries: [] }]))
    visibility.set(false)
    await service.settled()
    expect(writes).toHaveLength(1)
    expect(writes[0]?.removed.map((key) => key.entityId).sort()).toEqual(['S1', 'S2'])
    // The cached readings are gone from the LiveStore too.
    expect(live.readingsOf('session.activity').get('S1')).toBeUndefined()
    expect(live.readingsOf('session.activity').get('S2')).toBeUndefined()
    service.dispose()
  })

  it('the first live value replaces the cached one on screen even when older; the disk keeps the newer', async () => {
    const { live, service, writes, visibility } = rig([row('S1', T0 + 60_000)])
    service.start()
    frame(live, T0 + 1_000)
    expect(live.sessionActivityOf('S1')).toMatchObject({
      known: true,
      value: { activityAt: iso(T0 + 1_000) },
    })
    expect(live.readingsOf('session.activity').get('S1')).toMatchObject({ known: true })
    visibility.set(false)
    await service.settled()
    // An older observation is never written over a newer one (the store refuses it too).
    expect(writes).toHaveLength(0)
    service.dispose()
  })

  it('a clean stop writes what is waiting; after dispose nothing is written', async () => {
    const { live, service, writes } = rig()
    service.start()
    frame(live, T0 + 1_000)
    service.stop()
    await service.settled()
    expect(writes).toHaveLength(1)
    service.dispose()
    frame(live, T0 + 2_000)
    vi.advanceTimersByTime(WRITE_INTERVAL_MS * 2)
    await service.settled()
    expect(writes).toHaveLength(1)
  })
})

describe("the agent's state (POD-9450)", () => {
  const agentRow = (entityId: string, state: AgentState, ms: number): CachedReading => ({
    ...row(entityId, ms, feedAgent(state)),
    topic: 'session.agentState',
  })
  const working: AgentState = { state: 'working', since: iso(T0 - 60_000) }
  const blocked: AgentState = {
    state: 'blocked',
    since: iso(T0 - 30_000),
    need: { kind: 'permission', summary: 'Bash wants permission' },
  }
  const feed = (live: LiveStore, agent: AgentState | null, ms: number) =>
    runInAction(() =>
      live.applyActivityFeed([
        {
          kind: 'update',
          changed: [
            {
              id: 'S1',
              activityAt: iso(ms),
              busy: false,
              live: true,
              agent: agent && feedAgent(agent),
            },
          ],
          removed: [],
        },
      ]),
    )

  it('fills the entry from both kept rows, in either order, never as known', () => {
    const rows = [row('S1', T0 - 60_000), agentRow('S1', working, T0 - 50_000)]
    for (const loaded of [rows, [...rows].reverse()]) {
      const { live, service } = rig(loaded)
      expect(live.sessionActivityOf('S1')).toMatchObject({
        known: false,
        last: { activityAt: iso(T0 - 60_000), agent: { state: 'working' } },
        lastAt: T0 - 60_000,
      })
      service.dispose()
    }
  })

  it('keeps the last state that differs and no text of a request; a tick writes no state', async () => {
    const { live, service, writes, visibility } = rig()
    service.start()
    feed(live, working, T0)
    feed(live, blocked, T0 + 1_000)
    visibility.set(false)
    await service.settled()
    const kept = () =>
      writes.map((write) => write.batch.filter((r) => r.topic === 'session.agentState'))
    expect(kept()).toHaveLength(1)
    expect(kept()[0]).toMatchObject([{ entityId: 'S1', value: { state: 'blocked' } }])
    expect(JSON.stringify(writes)).not.toContain('Bash wants permission')
    visibility.set(true)
    vi.advanceTimersByTime(1_000)
    feed(live, blocked, T0 + 2_000)
    visibility.set(false)
    await service.settled()
    expect(kept()).toHaveLength(2)
    expect(kept()[1]).toEqual([])
    service.dispose()
  })

  it('a changed state is newer on disk than the one it replaces, whatever its own times say', async () => {
    // Kept by an app whose clock was ahead.
    const { live, service, writes, visibility } = rig([agentRow('S1', working, T0 + 600_000)])
    service.start()
    feed(live, { ...blocked, since: iso(T0 - 90_000) }, T0)
    visibility.set(false)
    await service.settled()
    const written = writes.at(-1)?.batch.find((r) => r.topic === 'session.agentState')
    expect(written?.value).toMatchObject({ state: 'blocked' })
    expect(written?.observedAt).toBeGreaterThan(T0 + 600_000)
    service.dispose()
  })

  it('forgets the state of a session that stopped, in memory and on disk', async () => {
    const { live, service, writes, visibility } = rig([
      row('S1', T0 - 60_000),
      agentRow('S1', blocked, T0 - 60_000),
      row('S2', T0 - 60_000),
      agentRow('S2', working, T0 - 60_000),
    ])
    service.start()
    // S1 stopped while the app was closed: the first snapshot is without it. S2 stops now.
    runInAction(() =>
      live.applyActivityFeed([
        {
          kind: 'snapshot',
          entries: [
            { id: 'S2', activityAt: iso(T0), busy: false, live: true, agent: feedAgent(working) },
          ],
        },
        { kind: 'update', changed: [], removed: ['S2'] },
      ]),
    )
    for (const id of ['S1', 'S2']) {
      expect(live.sessionActivityOf(id)).toBeUndefined()
      expect(live.readingsOf('session.agentState').get(id)).toBeUndefined()
    }
    visibility.set(false)
    await service.settled()
    expect(
      writes
        .at(-1)
        ?.removed.map((key) => `${key.entityId}/${key.topic}`)
        .sort(),
    ).toEqual([
      'S1/session.activity',
      'S1/session.agentState',
      'S2/session.activity',
      'S2/session.agentState',
    ])
    service.dispose()
  })
})
