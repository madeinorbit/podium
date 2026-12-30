/**
 * THE ACTIVITY FEED'S SUBSCRIPTION ON A HUB (POD-8049): when it asks, from which position, and
 * what its holders hear.
 */
import type { ActivityFeedEntry } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { type ActivityFeedListener, ActivityFeedSubscription } from './activity-feed-subscription'

const entry = (id: string, busy = false): ActivityFeedEntry => ({
  id,
  activityAt: '2026-12-10T12:00:00.000Z',
  busy,
  live: true,
  agent: null,
})

function holder() {
  const heard: unknown[] = []
  const listener: ActivityFeedListener = {
    onSnapshot: (entries) => heard.push(['snapshot', entries.map((e) => e.id)]),
    onUpdate: (changed, removed) => heard.push(['update', changed.map((e) => e.id), [...removed]]),
    onUnknown: () => heard.push(['unknown']),
  }
  return { heard, listener }
}

describe('ActivityFeedSubscription', () => {
  it('asks once per socket while held; the last release forgets where it stood', () => {
    const feed = new ActivityFeedSubscription()
    const a = holder()
    const b = holder()
    const first = {}
    expect(feed.toAsk(first)).toBeUndefined()
    expect(feed.acquire(a.listener)).toBe(true)
    expect(feed.acquire(b.listener)).toBe(false)
    expect(feed.toAsk(first)).toEqual({ type: 'activityFeedSubscribe' })
    expect(feed.toAsk(first)).toBeUndefined()
    feed.apply({
      type: 'activityFeedSnapshot',
      position: { epoch: 'e', seq: 0 },
      entries: [entry('s1')],
    })
    expect(a.heard).toEqual([['snapshot', ['s1']]])
    expect(b.heard).toEqual([['snapshot', ['s1']]])
    expect(feed.release(a.listener)).toBe(false)
    expect(feed.release(b.listener)).toBe(true)
    expect(feed.held).toBe(false)
    // A later holder starts from a snapshot, on the same socket too.
    feed.acquire(a.listener)
    expect(feed.toAsk(first)).toEqual({ type: 'activityFeedSubscribe' })
  })

  it('(5) a new socket resumes from the last position applied; a declared loss asks a snapshot', () => {
    const feed = new ActivityFeedSubscription()
    const h = holder()
    feed.acquire(h.listener)
    feed.toAsk({})
    feed.apply({ type: 'activityFeedSnapshot', position: { epoch: 'e', seq: 0 }, entries: [] })
    feed.apply({
      type: 'activityFeedUpdate',
      position: { epoch: 'e', seq: 4 },
      changed: [entry('s1')],
      removed: [],
    })
    // An older or other-epoch update is not applied.
    feed.apply({
      type: 'activityFeedUpdate',
      position: { epoch: 'e', seq: 3 },
      changed: [entry('s2')],
      removed: [],
    })
    feed.apply({
      type: 'activityFeedUpdate',
      position: { epoch: 'x', seq: 9 },
      changed: [entry('s3')],
      removed: [],
    })
    expect(h.heard).toEqual([
      ['snapshot', []],
      ['update', ['s1'], []],
    ])
    expect(feed.toAsk({})).toEqual({
      type: 'activityFeedSubscribe',
      from: { epoch: 'e', seq: 4 },
    })
    feed.lost()
    expect(h.heard.at(-1)).toEqual(['unknown'])
    expect(feed.toAsk({})).toEqual({ type: 'activityFeedSubscribe' })
  })

  it('an update before any snapshot is not applied', () => {
    const feed = new ActivityFeedSubscription()
    const h = holder()
    feed.acquire(h.listener)
    feed.apply({
      type: 'activityFeedUpdate',
      position: { epoch: 'e', seq: 1 },
      changed: [entry('s1')],
      removed: [],
    })
    expect(h.heard).toEqual([])
  })

  it('a close makes everything unknown: overflow is asked again, revoked only after an access move', () => {
    const feed = new ActivityFeedSubscription()
    const h = holder()
    const socket = {}
    feed.acquire(h.listener)
    feed.toAsk(socket)
    feed.apply({
      type: 'activityFeedSnapshot',
      position: { epoch: 'e', seq: 0 },
      entries: [entry('s1')],
    })
    feed.apply({ type: 'activityFeedClosed', reason: 'overflow' })
    expect(h.heard.at(-1)).toEqual(['unknown'])
    expect(feed.toAsk(socket)).toEqual({ type: 'activityFeedSubscribe' })
    feed.apply({ type: 'activityFeedClosed', reason: 'revoked' })
    expect(feed.toAsk(socket)).toBeUndefined()
    expect(feed.toAsk({})).toBeUndefined()
    feed.accessMoved()
    expect(feed.toAsk(socket)).toEqual({ type: 'activityFeedSubscribe' })
  })
})
