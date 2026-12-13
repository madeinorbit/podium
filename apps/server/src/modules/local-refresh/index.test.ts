import type { WorkspaceId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { type LocalRefreshChange, LocalRefreshFeed, type LocalRefreshRef } from './index'

const WORKSPACE = 'ws_local_refresh' as WorkspaceId

/** A change without its log refs (POD-8153), which these cases do not assert on. */
function named(change: LocalRefreshChange): LocalRefreshChange {
  if (!('ids' in change)) return change
  const { refs: _refs, ...rest } = change
  return rest
}

/** A log of names, a head, and a wake-up the test fires by hand. */
function harness(options: { head?: number; pageSize?: number } = {}) {
  const log: LocalRefreshRef[] = []
  let head = options.head ?? 0
  let floor = 1
  const wakeListeners = new Set<() => void>()
  const effectListeners = new Set<(ids: readonly string[] | undefined) => void>()
  const credentialListeners = new Set<(ids: readonly string[] | undefined) => void>()
  const reads: Array<{ from: number; limit: number }> = []
  let floorReads = 0
  let failNext = false
  const feed = new LocalRefreshFeed({
    workspaceId: WORKSPACE,
    wakeUps: {
      subscribeEffects: (_workspaceId, listener) => {
        effectListeners.add(listener)
        return () => {
          effectListeners.delete(listener)
        }
      },
      subscribeCredentials: (_workspaceId, listener) => {
        credentialListeners.add(listener)
        return () => {
          credentialListeners.delete(listener)
        }
      },
      subscribe: (_workspaceId, listener) => {
        wakeListeners.add(listener)
        return () => wakeListeners.delete(listener)
      },
    },
    readHead: async () => head,
    readFloor: async () => {
      floorReads += 1
      return floor
    },
    readNames: async (from, through, limit) => {
      reads.push({ from, limit })
      if (failNext) {
        failNext = false
        throw new Error('database unavailable')
      }
      return log.filter((r) => r.seq > from && r.seq <= through && r.seq >= floor).slice(0, limit)
    },
    ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
    retryMs: 5,
  })
  return {
    feed,
    reads,
    floorReads: () => floorReads,
    wakeListeners,
    /** Commit rows (entity, id) at the next log numbers. */
    commit(...rows: Array<[string, string]>) {
      for (const [entity, entityId] of rows) log.push({ seq: ++head, entity, entityId })
    },
    /** Assign the next log number to no row, as `raiseEmptyHead` does to an empty log. */
    skip() {
      head += 1
    },
    prune(through: number) {
      floor = through + 1
    },
    failNextRead() {
      failNext = true
    },
    async effect(ids: readonly string[] | undefined) {
      for (const listener of [...effectListeners]) listener(ids)
      await feed.settled()
    },
    async credential(ids: readonly string[] | undefined) {
      for (const listener of [...credentialListeners]) listener(ids)
      await feed.settled()
    },
    async wake() {
      for (const listener of [...wakeListeners]) listener()
      await feed.settled()
    },
  }
}

describe('LocalRefreshFeed (POD-7843)', () => {
  it('starts at the head: a listener is told only of what changed after it registered', async () => {
    const h = harness()
    h.commit(['session', 's0'])
    const seen: LocalRefreshChange[] = []
    h.feed.on(['session'], (change) => {
      seen.push(named(change))
    })
    await h.feed.settled()
    h.commit(['session', 's1'])
    await h.wake()
    expect(seen).toEqual([{ kind: 'session', ids: ['s1'] }])
  })

  it('refreshes off-feed effect ids through the same listeners, and rescans on reconnect', async () => {
    const h = harness()
    const effects = vi.fn()
    const sessions = vi.fn()
    const off = h.feed.on(['effect'], effects)
    h.feed.on(['session'], sessions)
    await h.feed.settled()
    await h.effect(['eff_off_feed'])
    expect(effects).toHaveBeenCalledWith({ kind: 'effect', ids: ['eff_off_feed'] })
    expect(sessions).not.toHaveBeenCalled()
    await h.effect(undefined)
    expect(effects).toHaveBeenLastCalledWith({ kind: 'effect', all: true })
    off()
    await h.effect(['eff_unsubscribed'])
    expect(effects).toHaveBeenCalledTimes(2)
  })

  it('refreshes credential ids (no client records) the same way, and asks for all on reconnect (POD-8106)', async () => {
    const h = harness()
    const credentials = vi.fn()
    const effects = vi.fn()
    const off = h.feed.on(['credential'], credentials)
    h.feed.on(['effect'], effects)
    await h.feed.settled()
    await h.credential(['cred_renewed'])
    expect(credentials).toHaveBeenCalledWith({ kind: 'credential', ids: ['cred_renewed'] })
    expect(effects).not.toHaveBeenCalled()
    await h.credential(undefined)
    expect(credentials).toHaveBeenLastCalledWith({ kind: 'credential', all: true })
    off()
    await h.credential(['cred_unsubscribed'])
    expect(credentials).toHaveBeenCalledTimes(2)
  })

  it('groups ids by kind, once each, and tells only the kinds a listener asked for', async () => {
    const h = harness()
    const sessions: LocalRefreshChange[] = []
    const both: LocalRefreshChange[] = []
    h.feed.on(['session'], (change) => {
      sessions.push(named(change))
    })
    h.feed.on(['session', 'issueProjection'], (change) => {
      both.push(named(change))
    })
    await h.feed.settled()
    h.commit(['issueProjection', 'i1'], ['session', 's1'], ['machine', 'm1'], ['session', 's1'])
    h.commit(['session', 's2'])
    await h.wake()
    expect(sessions).toEqual([{ kind: 'session', ids: ['s1', 's2'] }])
    // In the order the listener named its kinds: sessions first.
    expect(both).toEqual([
      { kind: 'session', ids: ['s1', 's2'] },
      { kind: 'issueProjection', ids: ['i1'] },
    ])
  })

  it('reads once per wake-up for every listener, and nothing while it has no listener', async () => {
    const h = harness()
    const off = [h.feed.on(['session'], () => {}), h.feed.on(['issueProjection'], () => {})]
    await h.feed.settled()
    h.commit(['session', 's1'], ['issueProjection', 'i1'])
    await h.wake()
    expect(h.reads).toHaveLength(1)
    for (const unsubscribe of off) unsubscribe()
    expect(h.wakeListeners.size).toBe(0)
    h.commit(['session', 's2'])
    await h.wake()
    expect(h.reads).toHaveLength(1)
  })

  it('moves its position, so a change is told once', async () => {
    const h = harness()
    const listener = vi.fn()
    h.feed.on(['session'], listener)
    await h.feed.settled()
    h.commit(['session', 's1'])
    await h.wake()
    await h.wake()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(h.reads.at(-1)?.from).toBe(1)
  })

  it('reads page after page until the page is not full', async () => {
    const h = harness({ pageSize: 2 })
    const seen: LocalRefreshChange[] = []
    h.feed.on(['session'], (change) => {
      seen.push(named(change))
    })
    await h.feed.settled()
    h.commit(['session', 's1'], ['session', 's2'], ['session', 's3'])
    await h.wake()
    expect(seen).toEqual([
      { kind: 'session', ids: ['s1', 's2'] },
      { kind: 'session', ids: ['s3'] },
    ])
  })

  it('a wake-up during a pass causes exactly one more pass', async () => {
    const h = harness()
    let release!: () => void
    const parked = new Promise<void>((resolve) => {
      release = resolve
    })
    const seen: string[][] = []
    h.feed.on(['session'], async (change) => {
      if ('ids' in change) seen.push([...change.ids])
      if (seen.length === 1) await parked
    })
    await h.feed.settled()
    h.commit(['session', 's1'])
    for (const listener of h.wakeListeners) listener()
    // While the first pass waits in its listener, two more changes and three wake-ups.
    await Promise.resolve()
    h.commit(['session', 's2'], ['session', 's3'])
    for (let i = 0; i < 3; i++) for (const listener of h.wakeListeners) listener()
    release()
    await h.feed.settled()
    expect(seen).toEqual([['s1'], ['s2', 's3']])
    expect(h.reads).toHaveLength(2)
  })

  it('positioned waits for the head read and no longer: later commits are told after it', async () => {
    const h = harness()
    h.commit(['session', 's0'])
    expect(h.feed.positioned()).toBeInstanceOf(Promise)
    const seen: LocalRefreshChange[] = []
    h.feed.on(['session'], (change) => {
      seen.push(named(change))
    })
    await h.feed.positioned()
    h.commit(['session', 's1'])
    await h.wake()
    expect(seen).toEqual([{ kind: 'session', ids: ['s1'] }])
  })

  it('positioned resolves while a steady stream of commits keeps the passes going (POD-8771)', async () => {
    const h = harness()
    let streaming = true
    // Each pass's listener yields, and another process commits and wakes the feed meanwhile:
    // every pass ends with one more asked for, as under a steady rename load.
    h.feed.on(['session'], async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (!streaming) return
      h.commit(['session', 'renamed'])
      for (const listener of [...h.wakeListeners]) listener()
    })
    await h.feed.positioned()
    h.commit(['session', 'renamed'])
    for (const listener of [...h.wakeListeners]) listener()
    // A listener that registers now, as the session follower at a live load, and waits.
    h.feed.on(['session'], () => {})
    const busy = () => new Promise<string>((resolve) => setTimeout(() => resolve('busy'), 50))
    expect(await Promise.race([h.feed.settled().then(() => 'settled'), busy()])).toBe('busy')
    expect(await Promise.race([h.feed.positioned().then(() => 'positioned'), busy()])).toBe(
      'positioned',
    )
    expect(h.reads.length).toBeGreaterThan(3)
    streaming = false
    await h.feed.settled()
  })

  it('positioned resolves at once without a listener, and when the feed stops before the head read', async () => {
    const h = harness()
    await h.feed.positioned()
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const slow = new LocalRefreshFeed({
      workspaceId: WORKSPACE,
      wakeUps: { subscribe: () => () => undefined },
      readHead: async () => {
        await held
        return 0
      },
      readFloor: async () => 1,
      readNames: async () => [],
    })
    const off = slow.on(['session'], () => {})
    const waiting = slow.positioned()
    off()
    await waiting
    release()
    await slow.settled()
  })

  it('tells every listener `all` and jumps to the head when its position was pruned', async () => {
    const h = harness()
    const seen: LocalRefreshChange[] = []
    h.feed.on(['session', 'issueProjection'], (change) => {
      seen.push(named(change))
    })
    await h.feed.settled()
    h.commit(['session', 's1'], ['session', 's2'], ['session', 's3'])
    h.prune(2)
    await h.wake()
    expect(seen).toEqual([
      { kind: 'session', all: true },
      { kind: 'issueProjection', all: true },
    ])
    seen.length = 0
    h.commit(['session', 's4'])
    await h.wake()
    expect(seen).toEqual([{ kind: 'session', ids: ['s4'] }])
  })

  it('a log number assigned to no row is not a lost track (POD-7944)', async () => {
    // A fresh workspace: the feed reads head 0, the boot raises the empty head to 1 with no row
    // at 1 (`raiseEmptyHead`), and the first change is 2.
    const h = harness()
    const seen: LocalRefreshChange[] = []
    h.feed.on(['session', 'issueProjection'], (change) => {
      seen.push(named(change))
    })
    await h.feed.settled()
    h.skip()
    h.commit(['session', 's1'])
    await h.wake()
    expect(seen).toEqual([{ kind: 'session', ids: ['s1'] }])
    expect(h.floorReads()).toBe(1)
    seen.length = 0
    h.commit(['session', 's2'])
    await h.wake()
    expect(seen).toEqual([{ kind: 'session', ids: ['s2'] }])
    // A contiguous page reads no floor.
    expect(h.floorReads()).toBe(1)
  })

  it('a listener that throws stops neither the others nor the position', async () => {
    const h = harness()
    const after = vi.fn()
    h.feed.on(['session'], () => {
      throw new Error('listener failed')
    })
    h.feed.on(['session'], after)
    await h.feed.settled()
    h.commit(['session', 's1'])
    await h.wake()
    expect(after).toHaveBeenCalledWith(expect.objectContaining({ kind: 'session', ids: ['s1'] }))
    h.commit(['session', 's2'])
    await h.wake()
    expect(after).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'session', ids: ['s2'] }),
    )
  })

  it('retries a failed read from the same position', async () => {
    const h = harness()
    const seen: LocalRefreshChange[] = []
    h.feed.on(['session'], (change) => {
      seen.push(named(change))
    })
    await h.feed.settled()
    h.commit(['session', 's1'])
    h.failNextRead()
    await h.wake()
    expect(seen).toEqual([])
    await vi.waitFor(() => expect(seen).toEqual([{ kind: 'session', ids: ['s1'] }]))
  })

  it('a listener that leaves is not called again, and close stops the feed', async () => {
    const h = harness()
    const kept = vi.fn()
    const gone = vi.fn()
    h.feed.on(['session'], kept)
    const off = h.feed.on(['session'], gone)
    await h.feed.settled()
    off()
    h.commit(['session', 's1'])
    await h.wake()
    expect(gone).not.toHaveBeenCalled()
    expect(kept).toHaveBeenCalledTimes(1)
    h.feed.close()
    expect(h.wakeListeners.size).toBe(0)
    expect(() => h.feed.on(['session'], kept)).toThrow('closed')
  })

  it('stopReading keeps the listeners and reads nothing until one registers again', async () => {
    const h = harness()
    const listener = vi.fn()
    h.feed.on(['session'], listener)
    await h.feed.settled()
    await h.feed.stopReading()
    expect(h.wakeListeners.size).toBe(0)
    h.commit(['session', 's1'])
    await h.wake()
    expect(h.reads).toHaveLength(0)
    h.feed.on(['issueProjection'], () => {})
    await h.feed.settled()
    h.commit(['session', 's2'])
    await h.wake()
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ kind: 'session', ids: ['s2'] }))
  })
})
