/**
 * CACHED READINGS ARE TIMES, NEVER FLAGS (POD-8047).
 *
 * The disk cache of saved readings fills the LiveStore at a cold start with last-known values
 * (`LiveStore.seedCachedReadings`). Lists order by their times and "active x ago" reads them;
 * `busy` and every other flag read only a known reading; the first live value replaces a cached
 * one, even an older one.
 *
 * The world: one task with three running sessions A, B and C whose records stand at their turn
 * starts (A oldest), on a machine whose condition is not known (the app is offline).
 */

import '@podium/client-graph/synced-models'
import type { CachedLiveReading } from '@podium/client-core/live'
import { sessionActivityAt } from '@podium/client-core/session-values'
import { autorun, runInAction } from 'mobx'
import { describe, expect, it } from 'vitest'
import { fullDevice } from './full-device-fixture'
import { liveFixture } from './live-fixture'
import type { SessionModel } from './models'
import { MobxPool } from './pool'
import { worklistView } from './worklist/view-model'

const T0 = Date.parse('2026-12-11T09:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const NOW = T0 + 60 * 60_000
const RECORD = { A: iso(T0), B: iso(T0 + 1_000), C: iso(T0 + 2_000) } as const
type Id = keyof typeof RECORD

const issue = {
  id: 'task',
  seq: 1,
  title: 'task',
  stage: 'in_progress',
  audience: 'human',
  repoPath: '/repo',
  worktreePath: '/repo',
  createdAt: iso(T0 - 60_000),
  updatedAt: iso(T0 - 60_000),
  readAt: iso(T0 + 3_000),
}
const session = (id: Id) => ({
  sessionId: id,
  issueId: 'task',
  title: id,
  cwd: '/repo',
  machineId: 'm-a',
  agentKind: 'claude-code',
  status: 'live',
  archived: false,
  createdAt: RECORD[id],
  lastActiveAt: RECORD[id],
  readAt: iso(T0 + 3_000),
  agentState: { phase: 'working', since: RECORD[id] },
})

/** A cached `session.activity` value at `ms`, every flag set to `flag`. */
const cached = (id: Id, ms: number, flag = true): CachedLiveReading => ({
  topic: 'session.activity',
  id,
  value: Object.freeze({
    busy: flag,
    active: flag,
    lastInputAt: iso(ms - 1_000),
    lastOutputAt: iso(ms),
    activityAt: iso(ms),
  }),
  observedAt: ms,
})

function world(rows: readonly CachedLiveReading[]) {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: NOW })
  fullDevice(pool)
  pool.apply({
    type: 'replace',
    rows: [
      { kind: 'issue', id: 'task', value: issue as never },
      ...(['A', 'B', 'C'] as const).map((id) => ({
        kind: 'session' as const,
        id,
        value: session(id) as never,
      })),
    ],
  })
  const live = liveFixture(pool, () => NOW)
  // What the runtime does once, in its constructor, before any screen reads the LiveStore.
  runInAction(() => live.live.seedCachedReadings(rows))
  const model = (id: Id) => pool.sessionObject(id) as SessionModel
  return { pool, live, model }
}

function watch<T>(read: () => T) {
  let value: T | undefined
  const stop = autorun(() => {
    value = read()
  })
  return { get: () => value as T, stop }
}

describe('a cold start offline shows the cached readings as last known', () => {
  it('orders lists by the cached times, shows their ages, and has no busy and no known reading', () => {
    // B was last seen 40 minutes after its turn start, A 30, C never cached (sparse).
    const { pool, live, model } = world([
      cached('A', T0 + 30 * 60_000),
      cached('B', T0 + 40 * 60_000),
    ])
    try {
      const row = worklistView(pool).row(pool.issueObject('task'))
      const order = watch(() => [...row.visibleSessionIds])
      expect(order.get()).toEqual(['B', 'A', 'C'])
      // The age reads the observation time, not when this client app read the cache.
      expect(sessionActivityAt(model('B'))).toBe(iso(T0 + 40 * 60_000))
      expect(model('C').activityTimeMs).toBe(T0 + 2_000)
      for (const id of ['A', 'B', 'C'] as const) {
        expect(model(id).busy).toBeUndefined()
        expect(model(id).activityReading?.known ?? false).toBe(false)
      }
      const reading = live.live.readingsOf('session.activity').get('A')
      expect(reading).toMatchObject({ known: false, lastAt: T0 + 30 * 60_000 })
      order.stop()
    } finally {
      pool.dispose()
    }
  })
})

describe('times, not flags', () => {
  /**
   * Every getter of a session model that answers a plain value (a flag, a time, a label)
   * answers the same whether the cached values say every flag is set or none: a getter that
   * read a flag from `lastValue` would differ. The two worlds carry the same times, so a getter
   * derived from a time agrees in both. Getters answering objects (the readings themselves)
   * are not compared.
   */
  it('no flag getter reads a cached value', () => {
    const flagsSet = world(['A', 'B', 'C'].map((id, i) => cached(id as Id, T0 + (i + 5) * 60_000)))
    const flagsClear = world(
      ['A', 'B', 'C'].map((id, i) => cached(id as Id, T0 + (i + 5) * 60_000, false)),
    )
    try {
      const compared = new Set<string>()
      for (const id of ['A', 'B', 'C'] as const) {
        const set = flagsSet.model(id)
        const clear = flagsClear.model(id)
        for (const name of getterNames(set)) {
          const a = read(set, name)
          const b = read(clear, name)
          if (!isPlain(a) || !isPlain(b)) continue
          compared.add(name)
          expect({ name, value: a }).toEqual({ name, value: b })
        }
        // A cached busy flag is never busy.
        expect(set.busy).toBeUndefined()
      }
      // The comparison reached the flags and times it exists for.
      for (const name of ['busy', 'activityTimeMs', 'activityAt', 'lastInputAt'])
        expect(compared).toContain(name)
    } finally {
      flagsSet.pool.dispose()
      flagsClear.pool.dispose()
    }
  })
})

const isPlain = (value: unknown): boolean =>
  value === null || (typeof value !== 'object' && typeof value !== 'function')

describe('live always wins', () => {
  it('the first live value replaces a cached one even when older; a snapshot without a session clears it', () => {
    const { pool, live, model } = world([
      cached('A', T0 + 30 * 60_000),
      cached('B', T0 + 40 * 60_000),
    ])
    try {
      const row = worklistView(pool).row(pool.issueObject('task'))
      const order = watch(() => [...row.visibleSessionIds])
      expect(order.get()).toEqual(['B', 'A', 'C'])
      // The feed's snapshot: A is running with an OLDER time than its cached one; B is not in it.
      runInAction(() =>
        live.live.applyActivityFeed([
          {
            kind: 'snapshot',
            entries: [
              { id: 'A', activityAt: iso(T0 + 10 * 60_000), busy: true, live: true, agent: null },
            ],
          },
        ]),
      )
      // A's time stepped back to the live value, once; never the maximum of the two.
      expect(model('A').activityTimeMs).toBe(T0 + 10 * 60_000)
      expect(model('A').busy).toBe(true)
      // B's cached reading is gone: it orders by its record's time again.
      expect(live.live.readingsOf('session.activity').get('B')).toBeUndefined()
      expect(model('B').activityTimeMs).toBe(T0 + 1_000)
      expect(order.get()).toEqual(['A', 'C', 'B'])
      order.stop()
    } finally {
      pool.dispose()
    }
  })
})

/** Every getter on the model's prototype chain. */
function getterNames(model: object): string[] {
  const names = new Set<string>()
  for (let proto = Object.getPrototypeOf(model); proto && proto !== Object.prototype; ) {
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(proto)))
      if (descriptor.get) names.add(name)
    proto = Object.getPrototypeOf(proto)
  }
  return [...names]
}

function read(model: object, name: string): unknown {
  try {
    return (model as Record<string, unknown>)[name]
  } catch {
    return undefined
  }
}
