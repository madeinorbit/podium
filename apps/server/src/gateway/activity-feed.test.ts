/**
 * THE ACTIVITY FEED (POD-8049), one process, with the running set and visibility as fakes: what
 * each subscriber is sent, frame by frame, and how many reads it costs. The read and the
 * visibility of the real composition are the store's (`store/saved-readings.test.ts`) and the
 * relay's (`activity-feed.socket.test.ts`).
 */
import { SessionAgentStateLive, savedOfAgentState } from '@podium/model'
import {
  type ActivityFeedEntry,
  type ActivityFeedServerMessage,
  type Principal,
  type ServerMessage,
  SubscriptionRegistry,
} from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import type { RunningActivity } from '../modules/live-readings'
import {
  ACTIVITY_FEED_BATCH_MS,
  ACTIVITY_FEED_KEY,
  ACTIVITY_FEED_SAVED_OVERLAP_MS,
  ACTIVITY_FEED_WINDOW_BATCHES,
  ActivityFeed,
  type ActivityFeedInputs,
} from './activity-feed'
import type { ClientConn } from './client-registry'
import { TOPIC_RESEND_LIMIT, type TopicTimers } from './topic-routing'

const at = (minute: number, second = 0) =>
  `2026-12-10T12:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}.000Z`

const working = SessionAgentStateLive.parse(
  savedOfAgentState(
    {
      state: 'working',
      since: at(3),
      turnStartedAt: at(3),
      turnFinishedAt: at(2),
      workingMsTotal: 12_000,
    },
    at(3),
  ),
)

/** The running set as the database holds it, and who may see what. */
class World {
  readonly rows = new Map<string, RunningActivity>()
  /** user → the sessions they may see. */
  readonly access = new Map<string, Set<string>>()
  reads = 0
  readIds: (readonly string[] | undefined)[] = []
  savedClock = 1_000

  run(
    id: string,
    input: Partial<RunningActivity> & { activityAt?: string | null } = {},
    seenBy: readonly string[] = ['alice'],
  ): void {
    this.rows.set(id, {
      sessionId: id as RunningActivity['sessionId'],
      machineId: 'm1' as RunningActivity['machineId'],
      activityAt: null,
      busy: false,
      live: true,
      agent: null,
      savedAt: undefined,
      ...input,
    })
    for (const user of seenBy) this.grant(user, id)
  }

  /** A report saved a new value: the database's clock moves. */
  report(
    id: string,
    value: Partial<Pick<RunningActivity, 'busy' | 'activityAt' | 'live' | 'agent'>>,
  ): void {
    const row = this.rows.get(id)
    if (!row) throw new Error(`no running ${id}`)
    this.savedClock += 1
    this.rows.set(id, { ...row, ...value, savedAt: this.savedClock })
  }

  stop(id: string): void {
    this.rows.delete(id)
  }

  grant(user: string, id: string): void {
    const set = this.access.get(user) ?? new Set()
    set.add(id)
    this.access.set(user, set)
  }

  withdraw(user: string, id: string): void {
    this.access.get(user)?.delete(id)
  }

  read = async (ids?: readonly string[]): Promise<readonly RunningActivity[]> => {
    this.reads += 1
    this.readIds.push(ids)
    const all = [...this.rows.values()]
    return ids === undefined ? all : all.filter((row) => ids.includes(row.sessionId))
  }

  prepareVisibility = async (_ids: readonly string[]) => {
    const snapshot = new Map([...this.access].map(([user, ids]) => [user, new Set(ids)]))
    return (principal: Principal, id: string) =>
      principal.kind === 'user' && snapshot.get(String(principal.user))?.has(id) === true
  }
}

class Timers implements TopicTimers {
  private next = 1
  readonly pending = new Map<number, { fn: () => void; ms: number }>()
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++
    this.pending.set(id, { fn, ms })
    return id
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number)
  }
  /** Fire every armed timer (the batch interval passed). */
  fire(): void {
    const due = [...this.pending.values()]
    this.pending.clear()
    for (const { fn } of due) fn()
  }
}

interface FakeConn {
  readonly conn: ClientConn
  readonly frames: ActivityFeedServerMessage[]
  refuse: boolean
}

function setup(options: { snapshotMax?: number; epoch?: string } = {}) {
  const world = new World()
  const timers = new Timers()
  const subscriptions = new SubscriptionRegistry()
  const conns = new Map<string, FakeConn>()
  let inputs: ActivityFeedInputs | undefined
  let listening = 0
  const feed = new ActivityFeed({
    subscriptions,
    clients: {
      get: (id) => conns.get(id)?.conn,
      deliver: (conn, msg) => conns.get(conn.id)?.frames.push(msg as ActivityFeedServerMessage),
      deliverStream: (id, msg: ServerMessage) => {
        const fake = conns.get(id)
        if (!fake || fake.refuse) return false
        fake.frames.push(msg as ActivityFeedServerMessage)
        return true
      },
    },
    read: world.read,
    prepareVisibility: world.prepareVisibility,
    listen: (given) => {
      inputs = given
      listening += 1
      return () => {
        listening -= 1
        inputs = undefined
      }
    },
    timers,
    epoch: options.epoch ?? 'boot',
    ...(options.snapshotMax !== undefined ? { snapshotMax: options.snapshotMax } : {}),
  })
  let nextConn = 1
  const connect = (user: string): FakeConn => {
    const id = `c${nextConn++}`
    const fake: FakeConn = {
      conn: {
        id,
        principal: { kind: 'user', user, role: 'member' } as unknown as Principal,
      } as unknown as ClientConn,
      frames: [],
      refuse: false,
    }
    conns.set(id, fake)
    return fake
  }
  const subscribe = async (fake: FakeConn, from?: { epoch: string; seq: number }) => {
    await feed.route(fake.conn, { type: 'activityFeedSubscribe', ...(from ? { from } : {}) })
  }
  const disconnect = (fake: FakeConn) => {
    feed.disconnect(fake.conn)
    conns.delete(fake.conn.id)
  }
  /** The batch interval passed: the batch runs (its timer is spent); wait for it. */
  const tick = async () => {
    await feed.flush()
  }
  const input = (): ActivityFeedInputs => {
    if (!inputs) throw new Error('the feed is not listening')
    return inputs
  }
  return {
    world,
    timers,
    subscriptions,
    feed,
    connect,
    subscribe,
    disconnect,
    tick,
    input,
    listening: () => listening,
  }
}

const ids = (entries: readonly ActivityFeedEntry[]) => entries.map((entry) => entry.id).sort()
const last = (fake: FakeConn) => fake.frames.at(-1)
const updates = (fake: FakeConn) =>
  fake.frames.filter(
    (frame): frame is Extract<ActivityFeedServerMessage, { type: 'activityFeedUpdate' }> =>
      frame.type === 'activityFeedUpdate',
  )
const named = (fake: FakeConn): Set<string> =>
  new Set(
    fake.frames.flatMap((frame) =>
      frame.type === 'activityFeedSnapshot'
        ? frame.entries.map((entry) => entry.id)
        : frame.type === 'activityFeedUpdate'
          ? [...frame.changed.map((entry) => entry.id), ...frame.removed]
          : [],
    ),
  )

describe('the snapshot (1)', () => {
  it('sends each subscriber exactly the running sessions it may see, with the saved values', async () => {
    const t = setup()
    t.world.run('shared', { activityAt: at(1), busy: true, savedAt: 5 }, ['alice', 'bob'])
    t.world.run('alice-only', { activityAt: at(2), live: false, savedAt: 6, agent: working }, [
      'alice',
    ])
    t.world.run('nobodys', {}, [])
    const alice = t.connect('alice')
    const bob = t.connect('bob')
    await t.subscribe(alice)
    await t.subscribe(bob)
    expect(alice.frames).toEqual([
      {
        type: 'activityFeedSnapshot',
        position: { epoch: 'boot.1', seq: 0 },
        entries: [
          { id: 'shared', activityAt: at(1), busy: true, live: true, agent: null },
          { id: 'alice-only', activityAt: at(2), busy: false, live: false, agent: working },
        ],
      },
    ])
    expect(bob.frames).toEqual([
      {
        type: 'activityFeedSnapshot',
        position: { epoch: 'boot.1', seq: 0 },
        entries: [{ id: 'shared', activityAt: at(1), busy: true, live: true, agent: null }],
      },
    ])
    // One read of the whole running set per subscribe, on the gateway's one registry.
    expect(t.world.reads).toBe(2)
    expect(t.subscriptions.subscribers(ACTIVITY_FEED_KEY)).toHaveLength(2)
  })

  it('(14) a snapshot over the cap carries the newest by activity time and says cut', async () => {
    const t = setup({ snapshotMax: 3 })
    for (let n = 1; n <= 5; n++) t.world.run(`s${n}`, { activityAt: at(n) })
    t.world.run('no-time')
    const alice = t.connect('alice')
    await t.subscribe(alice)
    const frame = last(alice)
    expect(frame).toMatchObject({ type: 'activityFeedSnapshot', cut: true })
    expect(frame?.type === 'activityFeedSnapshot' && ids(frame.entries)).toEqual(['s3', 's4', 's5'])
  })

  it('(14) the size of one entry and of a snapshot of 222 sessions', async () => {
    const t = setup()
    // Session ids as the server makes them: a UUID.
    for (let n = 0; n < 222; n++) {
      t.world.run(`0a1b2c3d-4e5f-4a6b-8c7d-${String(n).padStart(12, '0')}`, {
        activityAt: '2026-12-10T12:34:56.789Z',
        busy: n % 3 === 0,
        agent: working,
      })
    }
    const alice = t.connect('alice')
    await t.subscribe(alice)
    const snapshot = last(alice)
    if (snapshot?.type !== 'activityFeedSnapshot') throw new Error('no snapshot')
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
    const before = snapshot.entries.map(({ agent: _agent, ...entry }) => entry)
    const entryBytes = bytes(snapshot.entries[0])
    const snapshotBytes = bytes(snapshot)
    const update = {
      type: 'activityFeedUpdate',
      position: { epoch: `${'f'.repeat(36)}.1`, seq: 1234 },
      changed: [snapshot.entries[0]],
      removed: [],
    }
    console.log(
      `activity feed bytes: entry before ${bytes(before[0])}, with agent ${entryBytes}, with null ${bytes({ ...before[0], agent: null })}, update of one entry ${bytes(update)}, snapshot of 222 ${snapshotBytes}`,
    )
    // Keep the original bounds on the activity fields and budget the agent separately.
    const beforeBytes = bytes({ ...snapshot, entries: before })
    expect(bytes(before[0])).toBeLessThanOrEqual(110)
    expect(beforeBytes).toBeLessThanOrEqual(222 * (110 + 1) + 100)
    // 330, not 300: whether an error can be retried and its text, which the chat needs while the
    // session runs (POD-9451).
    expect(entryBytes - bytes(before[0])).toBeLessThanOrEqual(330)
    expect(snapshotBytes - beforeBytes).toBe(222 * (entryBytes - bytes(before[0])))
  })
})

describe('changes (2)', () => {
  it('sends an agent-only change in one batch and ten more as one frame with the last value', async () => {
    const t = setup()
    t.world.run('s1')
    const alice = t.connect('alice')
    const bob = t.connect('bob')
    await t.subscribe(alice)
    await t.subscribe(bob)
    const report = (agent: SessionAgentStateLive) => {
      t.world.report('s1', { agent })
      t.input().activityChanged(['s1'])
    }
    report(working)
    expect([...t.timers.pending.values()].map(({ ms }) => ms)).toEqual([1_000])
    await t.tick()
    const entry = { id: 's1', activityAt: null, busy: false, live: true, agent: working }
    expect(updates(alice).map((frame) => frame.changed)).toEqual([[entry]])
    for (let n = 1; n <= 10; n++) report({ ...working, workingMsTotal: 12_000 + n })
    expect(t.timers.pending.size).toBe(1)
    expect(updates(alice)).toHaveLength(1)
    await t.tick()
    expect(updates(alice).map((frame) => frame.changed)).toEqual([
      [entry],
      [{ ...entry, agent: { ...working, workingMsTotal: 12_010 } }],
    ])
    expect(named(bob)).toEqual(new Set())
  })

  it('50 sessions reporting inside one second are one update with 50 entries per subscriber', async () => {
    const t = setup()
    for (let n = 0; n < 50; n++) t.world.run(`s${n}`, {}, ['alice', 'bob'])
    const alice = t.connect('alice')
    const bob = t.connect('bob')
    await t.subscribe(alice)
    await t.subscribe(bob)
    const readsBefore = t.world.reads
    for (let n = 0; n < 50; n++) {
      t.world.report(`s${n}`, { busy: true, activityAt: at(3, n) })
      t.input().activityChanged([`s${n}`])
    }
    // One timer for the whole second.
    expect(t.timers.pending.size).toBe(1)
    expect([...t.timers.pending.values()][0]?.ms).toBe(ACTIVITY_FEED_BATCH_MS)
    await t.tick()
    for (const fake of [alice, bob]) {
      expect(updates(fake)).toHaveLength(1)
      expect(updates(fake)[0]?.changed).toHaveLength(50)
      expect(updates(fake)[0]?.removed).toEqual([])
    }
    // One statement for the batch, for every subscriber.
    expect(t.world.reads - readsBefore).toBe(1)
  })

  it('a session reporting ten times in one second appears once, with its newest value', async () => {
    const t = setup()
    t.world.run('s1')
    const alice = t.connect('alice')
    await t.subscribe(alice)
    for (let n = 1; n <= 10; n++) {
      t.world.report('s1', { activityAt: at(4, n), busy: n % 2 === 0 })
      t.input().activityChanged(['s1'])
    }
    await t.tick()
    expect(updates(alice)).toEqual([
      {
        type: 'activityFeedUpdate',
        position: { epoch: 'boot.1', seq: 1 },
        changed: [{ id: 's1', activityAt: at(4, 10), busy: true, live: true, agent: null }],
        removed: [],
      },
    ])
  })

  it('a subscriber with nothing to learn gets no frame', async () => {
    const t = setup()
    t.world.run('alices', {}, ['alice'])
    t.world.run('bobs', {}, ['bob'])
    const alice = t.connect('alice')
    const bob = t.connect('bob')
    await t.subscribe(alice)
    await t.subscribe(bob)
    t.world.report('alices', { busy: true })
    t.input().activityChanged(['alices'])
    // A record change of a session bob already holds sends him nothing.
    t.input().sessionsChanged(['bobs'])
    await t.tick()
    expect(updates(alice)).toHaveLength(1)
    expect(updates(bob)).toEqual([])
  })
})

describe('explicit removal (3)', () => {
  it('a session that stops is removed within one batch, and no later frame carries it', async () => {
    const t = setup()
    t.world.run('s1', { busy: true })
    t.world.run('s2')
    const alice = t.connect('alice')
    await t.subscribe(alice)
    t.world.stop('s1')
    t.input().sessionsChanged(['s1'])
    await t.tick()
    expect(updates(alice)).toEqual([
      {
        type: 'activityFeedUpdate',
        position: { epoch: 'boot.1', seq: 1 },
        changed: [],
        removed: ['s1'],
      },
    ])
    // A late value of the stopped session (its report raced the stop) sends nothing.
    t.input().activityChanged(['s1'])
    t.world.report('s2', { busy: true })
    t.input().activityChanged(['s2'])
    await t.tick()
    expect(updates(alice).at(-1)).toMatchObject({ changed: [{ id: 's2' }], removed: [] })
    // An unknown id that never ran is never sent, as an entry or a removal.
    t.input().sessionsChanged(['never-ran'])
    await t.tick()
    expect(named(alice).has('never-ran')).toBe(false)
  })

  it('a session that starts is sent to who may see it, once', async () => {
    const t = setup()
    const alice = t.connect('alice')
    await t.subscribe(alice)
    t.world.run('fresh', { activityAt: at(5) })
    t.input().sessionsChanged(['fresh'])
    await t.tick()
    // Its next record change (a title, a phase) sends nothing: alice holds it.
    t.input().sessionsChanged(['fresh'])
    await t.tick()
    expect(updates(alice)).toEqual([
      {
        type: 'activityFeedUpdate',
        position: { epoch: 'boot.1', seq: 1 },
        changed: [{ id: 'fresh', activityAt: at(5), busy: false, live: true, agent: null }],
        removed: [],
      },
    ])
  })

  it('local refresh losing its position reads the whole set and recomputes every member', async () => {
    const t = setup()
    t.world.run('stays')
    t.world.run('goes')
    const alice = t.connect('alice')
    await t.subscribe(alice)
    t.world.stop('goes')
    t.world.run('comes')
    t.input().sessionsChanged('all')
    await t.tick()
    expect(updates(alice)).toEqual([
      {
        type: 'activityFeedUpdate',
        position: { epoch: 'boot.1', seq: 1 },
        changed: [{ id: 'comes', activityAt: null, busy: false, live: true, agent: null }],
        removed: ['goes'],
      },
    ])
  })
})

describe('access moved during a subscription (4, 4b)', () => {
  it('(4) a withdrawn share is removed after the revalidation, and granted back it returns', async () => {
    const t = setup()
    t.world.run('shared', { busy: true }, ['alice', 'bob'])
    const alice = t.connect('alice')
    const bob = t.connect('bob')
    await t.subscribe(alice)
    await t.subscribe(bob)
    t.world.withdraw('bob', 'shared')
    await t.feed.revalidateSubscribers([bob.conn.id as never])
    expect(updates(bob)).toEqual([
      {
        type: 'activityFeedUpdate',
        position: { epoch: 'boot.1', seq: 1 },
        changed: [],
        removed: ['shared'],
      },
    ])
    expect(updates(alice)).toEqual([])
    // No later frame names it.
    t.world.report('shared', { busy: false })
    t.input().activityChanged(['shared'])
    await t.tick()
    expect(updates(bob)).toHaveLength(1)
    expect(updates(alice)).toHaveLength(1)
    // Granted back: its entry comes.
    t.world.grant('bob', 'shared')
    await t.feed.revalidateSubscribers([bob.conn.id as never])
    expect(updates(bob).at(-1)).toMatchObject({
      changed: [{ id: 'shared', busy: false }],
      removed: [],
    })
  })

  it('(4b) a new owner the subscriber may not see removes it after the change-log wake-up; back, it returns', async () => {
    const t = setup()
    t.world.run('moved', {}, ['alice', 'bob'])
    const bob = t.connect('bob')
    await t.subscribe(bob)
    t.world.withdraw('bob', 'moved')
    t.input().sessionsChanged(['moved'])
    await t.tick()
    expect(updates(bob).at(-1)).toMatchObject({ changed: [], removed: ['moved'] })
    t.world.grant('bob', 'moved')
    t.input().sessionsChanged(['moved'])
    await t.tick()
    expect(updates(bob).at(-1)).toMatchObject({ changed: [{ id: 'moved' }], removed: [] })
  })
})

describe('positions (5)', () => {
  it('a reconnect within the window gets one update with only what changed since', async () => {
    const t = setup()
    for (let n = 0; n < 20; n++) t.world.run(`s${n}`)
    const first = t.connect('alice')
    await t.subscribe(first)
    // A second holder keeps the feed listening while the first one's socket is away.
    const other = t.connect('bob')
    await t.subscribe(other)
    t.world.report('s1', { busy: true })
    t.input().activityChanged(['s1'])
    await t.tick()
    const position = updates(first).at(-1)?.position
    if (!position) throw new Error('no update')
    t.disconnect(first)
    t.world.report('s2', { busy: true })
    t.input().activityChanged(['s2'])
    await t.tick()
    t.world.stop('s3')
    t.input().sessionsChanged(['s3'])
    await t.tick()
    const again = t.connect('alice')
    await t.subscribe(again, position)
    expect(again.frames).toEqual([
      {
        type: 'activityFeedUpdate',
        position: { epoch: 'boot.1', seq: 3 },
        changed: [{ id: 's2', activityAt: null, busy: true, live: true, agent: null }],
        removed: ['s3'],
      },
    ])
    // It is a subscriber like any other from here on.
    t.world.report('s4', { busy: true })
    t.input().activityChanged(['s4'])
    await t.tick()
    expect(updates(again).at(-1)).toMatchObject({ changed: [{ id: 's4' }] })
  })

  it('an unknown epoch, a seq out of the window or an access move answer with a snapshot', async () => {
    const t = setup()
    t.world.run('s1')
    const keeper = t.connect('bob')
    await t.subscribe(keeper)
    const alice = t.connect('alice')
    await t.subscribe(alice, { epoch: 'another-process.1', seq: 3 })
    expect(last(alice)?.type).toBe('activityFeedSnapshot')
    for (let n = 0; n <= ACTIVITY_FEED_WINDOW_BATCHES; n++) {
      t.world.report('s1', { activityAt: at(10, n % 60) })
      t.input().activityChanged(['s1'])
      await t.tick()
    }
    const late = t.connect('alice')
    await t.subscribe(late, { epoch: 'boot.1', seq: 0 })
    expect(last(late)?.type).toBe('activityFeedSnapshot')
    const position = updates(alice).at(-1)?.position
    t.input().accessMoved()
    await t.tick()
    const moved = t.connect('alice')
    await t.subscribe(moved, position)
    expect(last(moved)?.type).toBe('activityFeedSnapshot')
  })

  it('the last subscriber leaving ends the epoch: a later resume gets a snapshot', async () => {
    const t = setup()
    t.world.run('s1')
    const alice = t.connect('alice')
    await t.subscribe(alice)
    expect(t.listening()).toBe(1)
    t.disconnect(alice)
    expect(t.listening()).toBe(0)
    expect(t.subscriptions.subscribers(ACTIVITY_FEED_KEY)).toEqual([])
    const again = t.connect('alice')
    await t.subscribe(again, { epoch: 'boot.1', seq: 0 })
    expect(again.frames).toEqual([
      {
        type: 'activityFeedSnapshot',
        position: { epoch: 'boot.2', seq: 0 },
        entries: [{ id: 's1', activityAt: null, busy: false, live: true, agent: null }],
      },
    ])
  })

  it('a refused send is repaired by the next frame, without a snapshot', async () => {
    const t = setup()
    t.world.run('s1')
    t.world.run('s2')
    const alice = t.connect('alice')
    await t.subscribe(alice)
    alice.refuse = true
    t.world.report('s1', { busy: true })
    t.input().activityChanged(['s1'])
    await t.tick()
    alice.refuse = false
    t.world.report('s2', { busy: true })
    t.input().activityChanged(['s2'])
    await t.tick()
    expect(alice.frames.map((frame) => frame.type)).toEqual([
      'activityFeedSnapshot',
      'activityFeedUpdate',
    ])
    expect(ids(updates(alice)[0]?.changed ?? [])).toEqual(['s1', 's2'])
    // A refusal with nothing new still repairs at the next batch.
    alice.refuse = true
    t.world.report('s1', { busy: false })
    t.input().activityChanged(['s1'])
    await t.tick()
    alice.refuse = false
    await t.tick()
    expect(updates(alice).at(-1)).toMatchObject({ changed: [{ id: 's1', busy: false }] })
  })

  it(`closes the feed with overflow after ${TOPIC_RESEND_LIMIT} refusals in a row`, async () => {
    const t = setup()
    t.world.run('s1')
    const alice = t.connect('alice')
    await t.subscribe(alice)
    alice.refuse = true
    for (let n = 0; n < TOPIC_RESEND_LIMIT; n++) {
      t.world.report('s1', { activityAt: at(20, n) })
      t.input().activityChanged(['s1'])
      await t.tick()
    }
    expect(last(alice)).toEqual({ type: 'activityFeedClosed', reason: 'overflow' })
    expect(t.feed.holds(alice.conn)).toBe(false)
    expect(t.subscriptions.subscribers(ACTIVITY_FEED_KEY)).toEqual([])
  })
})

describe('signals between processes (6)', () => {
  it('a reconnected signal heals by saved_at, with the overlap, whatever the machine clock says', async () => {
    const t = setup()
    t.world.savedClock = 100_000
    t.world.run('old', {
      activityAt: at(30),
      savedAt: 100_000 - 5 * ACTIVITY_FEED_SAVED_OVERLAP_MS,
    })
    t.world.run('early')
    t.world.run('behind-clock')
    const alice = t.connect('alice')
    await t.subscribe(alice)
    t.world.report('early', { busy: true, activityAt: at(31) })
    t.input().activityChanged(['early'])
    await t.tick()
    // Saved while the signal was lost. Its machine's clock is five minutes behind, so its
    // activity time is older than anything seen; the database's saved_at is the newest.
    t.world.report('behind-clock', { busy: true, activityAt: at(26) })
    t.input().activityChanged(undefined)
    await t.tick()
    // The rows saved since the newest seen, less the overlap: not the old one.
    expect(ids(updates(alice).at(-1)?.changed ?? [])).toEqual(['behind-clock', 'early'])
  })
})

describe('machine links (8)', () => {
  it('sends each subscriber one frame with the machine’s sessions last known, and live again later', async () => {
    const t = setup()
    t.world.run('on-m1', { busy: true, agent: working }, ['alice', 'bob'])
    t.world.run('also-m1', {}, ['alice'])
    t.world.run('on-m2', { machineId: 'm2' as RunningActivity['machineId'] }, ['alice'])
    const alice = t.connect('alice')
    const bob = t.connect('bob')
    await t.subscribe(alice)
    await t.subscribe(bob)
    t.world.report('on-m1', { live: false })
    t.world.report('also-m1', { live: false })
    t.input().machinesChanged(['m1'])
    await t.tick()
    expect(updates(alice)).toHaveLength(1)
    expect(updates(alice)[0]?.changed).toEqual([
      { id: 'on-m1', activityAt: null, busy: true, live: false, agent: working },
      { id: 'also-m1', activityAt: null, busy: false, live: false, agent: null },
    ])
    // Bob may see the session (not necessarily its machine): the same frame for it.
    expect(updates(bob)[0]?.changed).toEqual([
      { id: 'on-m1', activityAt: null, busy: true, live: false, agent: working },
    ])
    t.world.report('on-m1', { live: true })
    t.world.report('also-m1', { live: true })
    t.input().machinesChanged(['m1'])
    await t.tick()
    expect(
      updates(alice)
        .at(-1)
        ?.changed.map((entry) => entry.live),
    ).toEqual([true, true])
  })
})
