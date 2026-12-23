import { readFileSync } from 'node:fs'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  type DrainReason,
  type HostClock,
  type Hosted,
  HostRefusal,
  type WorkspaceHold,
  WorkspaceHost,
  type WorkspaceHostOptions,
} from './workspace-host'

/** Let every promise chain and immediate the host started run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

/** A clock the test moves: timers fire only in {@link advance}, in time order. */
class ManualClock implements HostClock {
  at = 0
  private nextId = 1
  private readonly timers = new Map<number, { at: number; run: () => void }>()

  now(): number {
    return this.at
  }

  setTimeout(run: () => void, ms: number): unknown {
    const id = this.nextId++
    this.timers.set(id, { at: this.at + ms, run })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number)
  }

  async advance(ms: number): Promise<void> {
    const target = this.at + ms
    for (;;) {
      await settle()
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
      if (due === undefined) break
      this.timers.delete(due[0])
      this.at = due[1].at
      due[1].run()
    }
    this.at = target
    await settle()
  }
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

interface Fake extends Hosted {
  readonly serial: number
  closed: boolean
}

/** A fake composition factory recording every step in `sequence`. */
function fakeWorld(clock: ManualClock) {
  const sequence: string[] = []
  let serial = 0
  const composed: WorkspaceId[] = []
  const known = new Set<string>(['a', 'b', 'c'])
  let failNext = 0
  let closeGate: Promise<void> | undefined
  const options: WorkspaceHostOptions<Fake> = {
    clock,
    exists: async (id) => known.has(id) || id.startsWith('w'),
    compose: async (id) => {
      composed.push(id)
      if (failNext > 0) {
        failNext--
        throw new Error(`compose of ${id} failed`)
      }
      const me = ++serial
      const fake: Fake = {
        id,
        serial: me,
        closed: false,
        close: async () => {
          sequence.push(`close:start:${id}#${me}`)
          if (closeGate !== undefined) await closeGate
          fake.closed = true
          sequence.push(`close:end:${id}#${me}`)
        },
        endSockets: (reason: DrainReason) => {
          sequence.push(`endSockets:${id}#${me}:${reason}`)
        },
      }
      return fake
    },
  }
  return {
    options,
    sequence,
    composed,
    failNext: (n: number) => {
      failNext = n
    },
    gateCloses: (gate: Promise<void> | undefined) => {
      closeGate = gate
    },
  }
}

const A = asWorkspaceId('a')
const B = asWorkspaceId('b')

describe('WorkspaceHost: loading and holds', () => {
  it('counts holds and drops a composition idleDropMs after its last release', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost({ ...world.options, idleDropMs: 60_000 })
    const dropped: Array<[WorkspaceId, string]> = []
    host.onDropped((id, reason) => dropped.push([id, reason]))

    const first = await host.acquire(A, 'request')
    const second = await host.acquire(A, 'client-socket')
    expect(first.workspace).toBe(second.workspace)
    expect(host.counts()).toMatchObject({ loaded: 1, loads: 1 })
    expect(host.loadedIds()).toEqual([A])

    first.release()
    first.release() // idempotent: the second release does not end the other hold
    await clock.advance(120_000)
    expect(host.loaded(A)).toBe(second.workspace)

    second.release()
    await clock.advance(59_999)
    expect(host.loaded(A)).toBe(second.workspace)
    await clock.advance(1)
    expect(host.loaded(A)).toBeUndefined()
    expect(second.workspace.closed).toBe(true)
    expect(dropped).toEqual([[A, 'idle']])
    expect(host.counts()).toMatchObject({ loaded: 0, loading: 0, draining: 0, drops: 1 })
    // An idle composition has no socket to end.
    expect(world.sequence.some((step) => step.startsWith('endSockets'))).toBe(false)
  })

  it('a new hold cancels the idle time', async () => {
    const clock = new ManualClock()
    const host = new WorkspaceHost({ ...fakeWorld(clock).options, idleDropMs: 1_000 })
    ;(await host.acquire(A, 'request')).release()
    await clock.advance(900)
    const again = await host.acquire(A, 'request')
    await clock.advance(5_000)
    expect(host.loaded(A)).toBe(again.workspace)
    again.release()
    await clock.advance(1_000)
    expect(host.loaded(A)).toBeUndefined()
  })

  it('runs one load for concurrent acquires', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost(world.options)
    const loaded: Fake[] = []
    host.onLoaded((composition) => loaded.push(composition))
    const holds = await Promise.all(
      Array.from({ length: 6 }, (_, i) => host.acquire(A, i % 2 === 0 ? 'request' : 'job')),
    )
    expect(world.composed).toEqual([A])
    expect(new Set(holds.map((hold) => hold.workspace)).size).toBe(1)
    expect(loaded).toHaveLength(1)
    expect(host.counts()).toMatchObject({ loaded: 1, loads: 1 })
  })

  it('removes a failed load, refuses it workspace_unavailable and does not retry inside the backoff', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost({ ...world.options, failedLoadBackoffMs: 5_000 })
    world.failNext(1)
    const waiting = [host.acquire(A, 'request'), host.acquire(A, 'request')]
    for (const attempt of waiting) {
      const refusal = await attempt.catch((error: unknown) => error)
      expect(refusal).toBeInstanceOf(HostRefusal)
      expect((refusal as HostRefusal).code).toBe('workspace_unavailable')
    }
    expect(world.composed).toEqual([A])
    expect(host.counts()).toMatchObject({ loaded: 0, loading: 0, loads: 0 })

    await clock.advance(4_999)
    await expect(host.acquire(A, 'request')).rejects.toMatchObject({
      code: 'workspace_unavailable',
    })
    expect(world.composed).toEqual([A])
    // Another workspace is not held back by A's failure.
    await host.acquire(B, 'request')

    await clock.advance(1)
    const hold = await host.acquire(A, 'request')
    expect(world.composed).toEqual([A, B, A])
    expect(hold.workspace.id).toBe(A)
  })

  it('composes nothing for a workspace that does not exist', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost(world.options)
    await expect(host.acquire(asWorkspaceId('nobody'), 'request')).rejects.toMatchObject({
      code: 'workspace_not_served',
    })
    expect(world.composed).toEqual([])
    expect(host.counts()).toMatchObject({ loaded: 0, loading: 0, loads: 0 })
  })

  it('drops at once a composition whose every hold ended with linger: false', async () => {
    const clock = new ManualClock()
    const host = new WorkspaceHost(fakeWorld(clock).options)
    const dropped: string[] = []
    host.onDropped((id, reason) => dropped.push(`${id}:${reason}`))
    const one = await host.acquire(A, 'client-socket')
    const two = await host.acquire(A, 'client-socket')
    one.release({ linger: false })
    await settle()
    expect(host.loaded(A)).toBeDefined()
    two.release({ linger: false })
    await settle()
    expect(host.loaded(A)).toBeUndefined()
    expect(dropped).toEqual(['a:idle'])
  })

  it('a linger: false release does not move the idle time of a composition that admitted somebody', async () => {
    const clock = new ManualClock()
    const host = new WorkspaceHost({ ...fakeWorld(clock).options, idleDropMs: 60_000 })
    ;(await host.acquire(A, 'request')).release() // admitted: the idle time starts at 0
    await clock.advance(30_000)
    const refused = await host.acquire(A, 'client-socket')
    await clock.advance(10_000)
    refused.release({ linger: false }) // at 40 s: neither drops now nor restarts the time
    await settle()
    expect(host.loaded(A)).toBeDefined()
    await clock.advance(19_999)
    expect(host.loaded(A)).toBeDefined()
    await clock.advance(1) // 60 s after the admitted release
    expect(host.loaded(A)).toBeUndefined()
  })

  it('an acquire during a drain waits for the close and gets a NEW composition', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost(world.options)
    const old = await host.acquire(A, 'client-socket')
    const gate = deferred()
    world.gateCloses(gate.promise)
    const draining = host.drain(A, 'failed')
    await settle()
    expect(host.loaded(A)).toBeUndefined()
    expect(host.counts()).toMatchObject({ draining: 1 })
    let fresh: WorkspaceHold<Fake> | undefined
    const acquiring = host.acquire(A, 'request').then((hold) => {
      fresh = hold
    })
    await settle()
    expect(fresh).toBeUndefined()
    expect(world.composed).toEqual([A])
    world.gateCloses(undefined)
    gate.resolve()
    await draining
    await acquiring
    expect(fresh?.workspace).not.toBe(old.workspace)
    expect(old.workspace.closed).toBe(true)
    expect(fresh?.workspace.closed).toBe(false)
    expect(world.composed).toEqual([A, A])
    old.release() // after the close: nothing happens to the new composition
    await clock.advance(120_000)
    expect(host.loaded(A)).toBe(fresh?.workspace)
  })

  it('keeps a permanent hold until close()', async () => {
    const clock = new ManualClock()
    const host = new WorkspaceHost({ ...fakeWorld(clock).options, idleDropMs: 1_000 })
    const permanent = await host.acquire(A, 'permanent')
    ;(await host.acquire(A, 'request')).release()
    permanent.release()
    permanent.release({ linger: false })
    await clock.advance(10 * 60_000)
    expect(host.loaded(A)).toBe(permanent.workspace)
    await host.close()
    expect(host.loaded(A)).toBeUndefined()
    expect(permanent.workspace.closed).toBe(true)
    await expect(host.acquire(A, 'request')).rejects.toMatchObject({ code: 'workspace_moving' })
  })
})

describe('WorkspaceHost: the drain', () => {
  it('waits for request holds, closes, and ends the sockets only after the close settled', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost(world.options)
    const socket = await host.acquire(A, 'client-socket')
    const request = await host.acquire(A, 'request')
    const gate = deferred()
    world.gateCloses(gate.promise)

    const draining = host.drain(A, 'moved').then(() => world.sequence.push('drained'))
    await settle()
    // No new hold: an acquire now waits for the drain.
    let late = false
    void host.acquire(A, 'request').then(() => {
      late = true
    })
    await settle()
    expect(late).toBe(false)
    expect(world.sequence).toEqual([])

    world.sequence.push('request released')
    request.release()
    await settle()
    expect(world.sequence).toEqual(['request released', 'close:start:a#1'])
    gate.resolve()
    await draining
    expect(world.sequence).toEqual([
      'request released',
      'close:start:a#1',
      'close:end:a#1',
      'endSockets:a#1:moved',
      'drained',
    ])
    socket.release() // after the close: a no-op
    await settle()
    expect(late).toBe(true)
  })

  it('a request hold that outlives drainWaitMs does not block the drain', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost({ ...world.options, drainWaitMs: 10_000 })
    const stuck = await host.acquire(A, 'request')
    let done = false
    const draining = host.drain(A, 'stopping').then(() => {
      done = true
    })
    await clock.advance(9_999)
    expect(done).toBe(false)
    await clock.advance(1)
    await draining
    expect(world.sequence).toEqual(['close:start:a#1', 'close:end:a#1', 'endSockets:a#1:stopping'])
    stuck.release()
  })

  it('goes on after closeWaitMs when the close hangs', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost({ ...world.options, closeWaitMs: 10_000 })
    await host.acquire(A, 'daemon-socket')
    world.gateCloses(new Promise<void>(() => undefined))
    let done = false
    const draining = host.drain(A, 'limit').then(() => {
      done = true
    })
    await clock.advance(9_999)
    expect(done).toBe(false)
    await clock.advance(1)
    await draining
    expect(world.sequence).toEqual(['close:start:a#1', 'endSockets:a#1:limit'])
  })

  it("refuses to drain an entry with a 'live' hold, then drains it once the holder released it", async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost(world.options)
    const live = await host.acquire(A, 'live')
    await expect(host.drain(A, 'failed')).rejects.toMatchObject({ code: 'workspace_held_live' })
    expect(host.loaded(A)).toBe(live.workspace)
    expect(world.sequence).toEqual([])
    const still = await host.acquire(A, 'request')
    expect(still.workspace).toBe(live.workspace)
    still.release()

    live.release()
    await host.drain(A, 'failed')
    expect(host.loaded(A)).toBeUndefined()
    expect(world.sequence).toEqual(['close:start:a#1', 'close:end:a#1', 'endSockets:a#1:failed'])
  })

  it('close() with 20 entries never runs more than closeConcurrency closes at once', async () => {
    const clock = new ManualClock()
    let running = 0
    let most = 0
    const host = new WorkspaceHost<Fake>({
      clock,
      exists: async () => true,
      compose: async (id) => {
        const fake: Fake = {
          id,
          serial: 0,
          closed: false,
          close: async () => {
            running++
            most = Math.max(most, running)
            await settle()
            running--
            fake.closed = true
          },
        }
        return fake
      },
    })
    const holds = await Promise.all(
      Array.from({ length: 20 }, (_, i) => host.acquire(asWorkspaceId(`w${i}`), 'client-socket')),
    )
    await host.close()
    expect(most).toBe(8)
    expect(holds.every((hold) => hold.workspace.closed)).toBe(true)
    expect(host.counts()).toMatchObject({ loaded: 0, draining: 0, drops: 20 })
  })
})

describe('WorkspaceHost: a live host over a data host', () => {
  interface LiveFake extends Hosted {
    readonly data: Fake
  }

  it("keeps the data composition loaded exactly as long as the live one holds it with 'live'", async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const data = new WorkspaceHost<Fake>({ ...world.options, idleDropMs: 60_000 })
    const live = new WorkspaceHost<LiveFake>({
      clock,
      idleDropMs: 60_000,
      exists: async () => true,
      compose: async (id) => {
        const hold = await data.acquire(id, 'live')
        return {
          id,
          data: hold.workspace,
          // The live composition admitted nothing on the data host itself.
          close: async () => hold.release({ linger: false }),
        }
      },
    })
    const socket = await live.acquire(A, 'daemon-socket')
    expect(data.loaded(A)).toBe(socket.workspace.data)

    // The data host's own idle time passes; the live hold keeps it loaded.
    await clock.advance(10 * 60_000)
    expect(data.loaded(A)).toBe(socket.workspace.data)
    // A drain of the data entry is refused while the live one holds it.
    await expect(data.drain(A, 'failed')).rejects.toMatchObject({ code: 'workspace_held_live' })

    socket.release()
    await clock.advance(59_999)
    expect(live.loaded(A)).toBeDefined()
    expect(data.loaded(A)).toBeDefined()
    await clock.advance(1)
    expect(live.loaded(A)).toBeUndefined()
    expect(data.loaded(A)).toBeUndefined()
    expect(socket.workspace.data.closed).toBe(true)

    // A request on the data host alone loads only the data composition.
    const request = await data.acquire(B, 'request')
    expect(live.loaded(B)).toBeUndefined()
    request.release()
  })

  it.each([
    true,
    false,
  ])('waits for an evicted live composition to release its data hold (linger=%s)', async (linger) => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const closing = deferred()
    const data = new WorkspaceHost<Fake>({ ...world.options, maxLoaded: 1 })
    const live = new WorkspaceHost<LiveFake>({
      clock,
      maxLoaded: 1,
      loadWaitMs: 40,
      exists: async () => true,
      compose: async (id) => {
        const hold = await data.acquire(id, 'live')
        return {
          id,
          data: hold.workspace,
          close: async () => {
            if (id === A) await closing.promise
            hold.release()
          },
        }
      },
    })
    const first = await live.acquire(A, 'client-socket')
    first.release({ linger })
    const waiting = live.acquire(B, 'client-socket').catch((error: unknown) => error)
    try {
      await settle()
      // The replacement reserves its place while the old live hold still fills the data host.
      expect(data.loaded(A)).toBe(first.workspace.data)
      expect(data.loaded(B)).toBeUndefined()
      expect(live.counts()).toMatchObject({ loading: 1, draining: 1 })
      await expect(live.acquire(asWorkspaceId('c'), 'client-socket')).rejects.toMatchObject({
        code: 'server_at_capacity',
      })
      await clock.advance(40)
      expect(await waiting).toMatchObject({ code: 'workspace_loading' })
      // A timed-out caller leaves the same replacement queued, with no failed-load backoff.
      closing.resolve()
      await settle()
      const next = await live.acquire(B, 'client-socket')
      expect(live.loaded(A)).toBeUndefined()
      expect(data.loaded(A)).toBeUndefined()
      expect(live.loadedIds()).toEqual([B])
      expect(data.loadedIds()).toEqual([B])
      expect(world.composed).toEqual([A, B])
      expect(live.counts().loads).toBe(2)
      next.release({ linger: false })
    } finally {
      closing.resolve()
      await live.close()
      await data.close()
    }
  })

  it('keeps a live load running when its data load outlasts the caller wait', async () => {
    const clock = new ManualClock()
    const world = timedWorld(clock, 100)
    const data = new WorkspaceHost<Fake>({ ...world.options, loadWaitMs: 40 })
    const live = new WorkspaceHost<LiveFake>({
      clock,
      loadWaitMs: 40,
      exists: async () => true,
      compose: async (id) => {
        const hold = await data.acquire(id, 'live')
        return {
          id,
          data: hold.workspace,
          close: async () => hold.release({ linger: false }),
        }
      },
    })
    const waiting = live.acquire(A, 'client-socket').catch((error: unknown) => error)
    try {
      await clock.advance(40)
      expect(await waiting).toMatchObject({ code: 'workspace_loading' })
      expect(live.counts()).toMatchObject({ loading: 1, loads: 0 })
      await clock.advance(60)
      const retry = await live.acquire(A, 'client-socket')
      expect(retry.workspace.data.id).toBe(A)
      expect(world.composedTimes.get(A)).toBe(1)
      expect(live.counts()).toMatchObject({ loading: 0, loaded: 1, loads: 1 })
      expect(data.counts().refusals.workspace_loading).toBeUndefined()
      retry.release({ linger: false })
    } finally {
      await clock.advance(100)
      await live.close()
      await data.close()
    }
  })

  it('knows nothing of roles, the registry or the store (its imports)', () => {
    const source = readFileSync(new URL('./workspace-host.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1])
    // `@podium/logger/node`: its loads and closes run in the workspace's log context (POD-8104).
    expect(imports.sort()).toEqual(['@podium/logger', '@podium/logger/node', '@podium/model'])
    expect(source).toMatch(/^import type \{ WorkspaceId \} from '@podium\/model'$/m)
  })
})

/** Compositions whose load takes `loadMs` on the clock; counts loads running at once. */
function timedWorld(clock: ManualClock, loadMs: number) {
  let running = 0
  let maxRunning = 0
  const composedTimes = new Map<WorkspaceId, number>()
  const options: WorkspaceHostOptions<Fake> = {
    clock,
    exists: async () => true,
    compose: async (id) => {
      running += 1
      maxRunning = Math.max(maxRunning, running)
      composedTimes.set(id, (composedTimes.get(id) ?? 0) + 1)
      await new Promise<void>((resolve) => clock.setTimeout(resolve, loadMs))
      running -= 1
      return { id, serial: 0, closed: false, close: async () => undefined }
    },
  }
  return {
    options,
    composedTimes,
    maxRunning: () => maxRunning,
    running: () => running,
  }
}

const ids = (n: number, prefix = 'w'): WorkspaceId[] =>
  Array.from({ length: n }, (_, i) => asWorkspaceId(`${prefix}${i}`))

describe('WorkspaceHost: the load gate (POD-8093)', () => {
  it('50 workspaces at the same instant: never more than loadConcurrency loads at once, every one served', async () => {
    const clock = new ManualClock()
    const world = timedWorld(clock, 300)
    const host = new WorkspaceHost({ ...world.options, loadConcurrency: 4, loadWaitMs: 15_000 })
    const served = new Set<WorkspaceId>()
    const pending = ids(50).map((id) =>
      host.acquire(id, 'client-socket').then((hold) => served.add(hold.workspace.id)),
    )
    await settle()
    expect(host.counts()).toMatchObject({ loadsRunning: 4, loadsQueued: 46, loading: 50 })
    await clock.advance(50 * 300)
    await Promise.all(pending)
    expect(world.maxRunning()).toBe(4)
    expect(served.size).toBe(50)
    expect(host.counts()).toMatchObject({ loadsRunning: 0, loadsQueued: 0, loaded: 50 })
  })

  it('400 workspaces, L = 300 ms, c = 4: late callers get workspace_loading, retry, and all are live within 2 × N × L / c; no load runs twice', async () => {
    const clock = new ManualClock()
    const loadMs = 300
    const world = timedWorld(clock, loadMs)
    const host = new WorkspaceHost({
      ...world.options,
      loadConcurrency: 4,
      loadWaitMs: 15_000,
      idleDropMs: 60_000,
    })
    const n = 400
    const liveAt = new Map<WorkspaceId, number>()
    let loadingRefusals = 0
    /** A client app: dials, and on `workspace_loading` redials after its Retry-After (2 s). */
    const dial = async (id: WorkspaceId): Promise<void> => {
      for (;;) {
        try {
          await host.acquire(id, 'client-socket')
          liveAt.set(id, clock.now())
          return
        } catch (error) {
          expect(error).toMatchObject({ code: 'workspace_loading' })
          loadingRefusals += 1
          await new Promise<void>((resolve) => clock.setTimeout(resolve, 2_000))
        }
      }
    }
    const dials = ids(n).map(dial)
    const bound = (2 * n * loadMs) / 4
    while (liveAt.size < n && clock.now() <= bound) await clock.advance(250)
    await Promise.all(dials)
    expect(liveAt.size).toBe(n)
    expect(Math.max(...liveAt.values())).toBeLessThanOrEqual(bound)
    expect(loadingRefusals).toBeGreaterThan(0)
    expect(world.maxRunning()).toBe(4)
    expect([...world.composedTimes.values()].every((times) => times === 1)).toBe(true)
    expect(world.composedTimes.size).toBe(n)
    expect(host.counts().refusals.workspace_loading).toBe(loadingRefusals)
  })

  it('a permanent hold waits for its load however long it takes', async () => {
    const clock = new ManualClock()
    const world = timedWorld(clock, 40_000)
    const host = new WorkspaceHost({ ...world.options, loadWaitMs: 15_000 })
    // The process's own start: a refusal here ends the process and the load starts over.
    const boot = host.acquire(A, 'permanent')
    const settled = boot.then(
      () => 'loaded',
      (error: unknown) => error,
    )
    await clock.advance(40_000)
    await expect(settled).resolves.toBe('loaded')
    expect(world.composedTimes.get(A)).toBe(1)
    expect(host.counts().refusals.workspace_loading).toBeUndefined()
  })

  it('a queued load whose every caller gave up runs in its turn and stays loaded for the idle time', async () => {
    const clock = new ManualClock()
    const world = timedWorld(clock, 10_000)
    const host = new WorkspaceHost({
      ...world.options,
      loadConcurrency: 1,
      loadWaitMs: 15_000,
      idleDropMs: 60_000,
    })
    const first = host.acquire(A, 'request')
    const second = host.acquire(B, 'request')
    const refusal = second.catch((error: unknown) => error)
    await clock.advance(15_000)
    await expect(refusal).resolves.toMatchObject({ code: 'workspace_loading' })
    expect((await first).workspace.id).toBe(A)
    // B's load runs in its turn (10 s to 20 s) although nobody waits for it any more.
    await clock.advance(5_000)
    expect(host.loaded(B)).toBeDefined()
    await clock.advance(59_000)
    expect(host.loaded(B)).toBeDefined()
    // The retry finds it, with no second load.
    const retry = await host.acquire(B, 'request')
    expect(world.composedTimes.get(B)).toBe(1)
    retry.release()
    await clock.advance(60_000)
    expect(host.loaded(B)).toBeUndefined()
  })

  it('the wait for a close in progress counts against the same loadWaitMs', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const gate = deferred()
    world.gateCloses(gate.promise)
    const host = new WorkspaceHost({
      ...world.options,
      loadConcurrency: 4,
      loadWaitMs: 15_000,
      closeWaitMs: 60_000,
    })
    const hold = await host.acquire(A, 'request')
    const drain = host.drain(A, 'failed')
    hold.release()
    await settle()
    const waiting = host.acquire(A, 'request').catch((error: unknown) => error)
    await clock.advance(14_999)
    await settle()
    expect(host.counts().refusals.workspace_loading ?? 0).toBe(0)
    await clock.advance(1)
    await expect(waiting).resolves.toMatchObject({ code: 'workspace_loading' })
    gate.resolve()
    await drain
  })

  it('a host without the options has no gate and no wait limit', async () => {
    const clock = new ManualClock()
    const world = timedWorld(clock, 300)
    const host = new WorkspaceHost(world.options)
    const pending = ids(20).map((id) => host.acquire(id, 'request'))
    await settle()
    expect(host.counts()).toMatchObject({ loadsRunning: 20, loadsQueued: 0 })
    await clock.advance(60_000)
    await Promise.all(pending)
    expect(world.maxRunning()).toBe(20)
  })
})

describe('WorkspaceHost: the capacity (POD-8093)', () => {
  it('refuses a new workspace past maxLoaded while every loaded one is held; the held ones keep serving', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost({ ...world.options, maxLoaded: 3 })
    const holds = await Promise.all(ids(3).map((id) => host.acquire(id, 'client-socket')))
    await expect(host.acquire(asWorkspaceId('w9'), 'client-socket')).rejects.toMatchObject({
      code: 'server_at_capacity',
    })
    expect(world.composed).not.toContain(asWorkspaceId('w9'))
    // The loaded ones still take holds.
    const again = await host.acquire(asWorkspaceId('w0'), 'request')
    expect(again.workspace).toBe(holds[0]?.workspace)
    expect(host.counts().refusals.server_at_capacity).toBe(1)
    // One ends; its idle composition gives its place to the next new workspace.
    again.release()
    holds[1]?.release()
    await settle()
    const next = await host.acquire(asWorkspaceId('w9'), 'client-socket')
    expect(next.workspace.id).toBe(asWorkspaceId('w9'))
    expect(host.loaded(asWorkspaceId('w1'))).toBeUndefined()
    expect(host.loaded(asWorkspaceId('w0'))).toBeDefined()
  })

  it('a permanent hold is never refused and does not count', async () => {
    const clock = new ManualClock()
    const world = fakeWorld(clock)
    const host = new WorkspaceHost({ ...world.options, maxLoaded: 1 })
    await host.acquire(A, 'permanent')
    await host.acquire(B, 'permanent')
    expect(host.permanent(A)).toBe(true)
    const held = await host.acquire(asWorkspaceId('w1'), 'client-socket')
    expect(held.workspace.id).toBe(asWorkspaceId('w1'))
    await expect(host.acquire(asWorkspaceId('w2'), 'client-socket')).rejects.toMatchObject({
      code: 'server_at_capacity',
    })
    expect(host.permanent(asWorkspaceId('w1'))).toBe(false)
  })

  it('a queued load counts against the capacity', async () => {
    const clock = new ManualClock()
    const world = timedWorld(clock, 1_000)
    const host = new WorkspaceHost({ ...world.options, loadConcurrency: 1, maxLoaded: 2 })
    const first = host.acquire(asWorkspaceId('w0'), 'request')
    const second = host.acquire(asWorkspaceId('w1'), 'request')
    await settle()
    await expect(host.acquire(asWorkspaceId('w2'), 'request')).rejects.toMatchObject({
      code: 'server_at_capacity',
    })
    await clock.advance(2_000)
    await Promise.all([first, second])
  })
})
