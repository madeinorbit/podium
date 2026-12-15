/**
 * THE WORKSPACE WAKE-UP, ONE SUITE FOR BOTH ADAPTERS [POD-7292, POD-6954 design 4.2 and 4.13;
 * POD-7704].
 *
 * A SQLite file on the store lane (the local socket, `workspace-wake-up-local.ts`), Postgres on
 * `server-store-pg` (LISTEN/NOTIFY, `workspace-wake-up-pg.ts`). No case below knows which one it
 * runs on: what differs is the {@link Adapter} at the top of the file, which names the transport
 * kind, builds a further writer's hub on the same database, and drops the listener connections.
 *
 * The cases: a change-log append publishes after its commit and never before, and a rolled-back
 * one never; a dropped signal is healed by the poll; a listener that joins a subscription the
 * process already holds is woken by the next poll; the poll reads every subscribed workspace's
 * head in one statement; a further writer's subscriber is woken by a commit, and a commit of that
 * writer wakes the store's subscriber; a listener whose connection is dropped reconnects, polls
 * once and loses nothing; several workspaces of one tick go out in one send.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asMachineId,
  asUserId,
  asWorkspaceId,
  type CredentialId,
  type UserId,
  type WorkspaceId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { MachineNudges } from '../modules/machine-nudges'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { connectPgTest, testStoreEngine } from '../test-support/pg-test-database'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { fleetDb } from './executor/sync-drizzle'
import { wakeUpPollOf } from './wake-up-reads'
import {
  WakeUpHub,
  type WakeUpKey,
  type WakeUpSignal,
  type WakeUpTransport,
} from './workspace-wake-up'
import { localWakeUpSocketPath, localWakeUpTransport } from './workspace-wake-up-local'
import { pgWakeUpTransport, WAKE_UP_LISTENER_APPLICATION } from './workspace-wake-up-pg'

const engine = testStoreEngine()
const opened: Array<{ close(): Promise<void> }> = []
const directory = mkdtempSync(join(tmpdir(), 'wake-up-'))
let files = 0

afterEach(async () => {
  for (const item of opened.splice(0).reverse()) await item.close()
})
afterAll(() => rmSync(directory, { recursive: true, force: true }))

/** What the suite needs of an adapter; the only place that names one. */
interface Adapter {
  readonly kind: WakeUpTransport['kind']
  /** A further writer's transport on `store`'s database: the store's own reconnect delay. */
  furtherWriter(store: SessionStore, reconnectMs: number): WakeUpTransport
  /** Drop every listener connection a further writer holds; returns how many. */
  dropListeners(store: SessionStore): Promise<number>
}

const ADAPTER: Adapter =
  engine === 'pg'
    ? {
        kind: 'postgres',
        furtherWriter: (store, reconnectMs) =>
          pgWakeUpTransport({
            listenUrl: store.database.location,
            notifyUrl: store.database.location,
            reconnectDelayMs: { initial: reconnectMs, max: reconnectMs },
          }),
        async dropListeners(store) {
          const admin = connectPgTest(store.database.location)
          try {
            const killed = await admin.unsafe<{ pid: number }>(
              'SELECT pg_terminate_backend(pid) AS pid FROM pg_stat_activity ' +
                'WHERE application_name = $1 AND datname = current_database()',
              [WAKE_UP_LISTENER_APPLICATION],
            )
            return killed.length
          } finally {
            await admin.close()
          }
        },
      }
    : {
        kind: 'local-socket',
        furtherWriter: (store, reconnectMs) =>
          localWakeUpTransport({
            path: localWakeUpSocketPath(store.database.location),
            role: 'connect',
            reconnectDelayMs: { initial: reconnectMs, max: reconnectMs },
          }),
        async dropListeners(store) {
          const local = store.database.localWakeUps
          if (local === undefined) throw new Error('the store serves no local wake-up socket')
          return local.disconnectWriters()
        },
      }

/** A store on a database of its own: a file on SQLite, a fresh database on Postgres. */
async function storeWith(pollIntervalMs: number): Promise<SessionStore> {
  const store = await openTestStore(join(directory, `store-${++files}.db`), undefined, {
    wakeUp: { pollIntervalMs },
  })
  opened.push(store)
  return store
}

/** A further writer's hub on the same database: its own transport, no periodic poll. */
function furtherWriter(store: SessionStore, reconnectMs = 100): WakeUpHub {
  const hub = new WakeUpHub({
    transport: ADAPTER.furtherWriter(store, reconnectMs),
    read: async (ids, machines) =>
      await wakeUpPollOf(fleetDb(store.database.queries), ids, machines),
    pollIntervalMs: 0,
  })
  opened.push(hub)
  return hub
}

/** One change-log append in its own write transaction: what every synced write ends in. */
async function appendOne(store: SessionStore, entityId: string): Promise<void> {
  await store.transact(async () => {
    await store.sync.appendChanges(
      [{ entity: 'agentProfile', entityId, op: 'upsert', payload: '{}' }],
      Date.now(),
    )
  })
}

/** A listener that counts its wake-ups. */
function counter() {
  let count = 0
  return {
    listener: () => {
      count++
    },
    count: () => count,
    reach: async (target: number, timeout = 5_000) =>
      await vi.waitFor(() => expect(count).toBeGreaterThanOrEqual(target), {
        timeout,
        interval: 10,
      }),
  }
}

it('cancels the pending flush on close without publishing or leaving an armed handle', async () => {
  vi.useFakeTimers()
  const send = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  const hub = new WakeUpHub({
    transport: { kind: ADAPTER.kind, listen() {}, send, close },
    read: async () => ({ heads: new Map<WorkspaceId, number>(), nudges: [] }),
    pollIntervalMs: 0,
  })
  try {
    const workspace = asWorkspaceId('boot-workspace')
    const member = asUserId('member')
    hub.publish(workspace)
    hub.publishMachineNudge(workspace)
    hub.publishMemberAccess(workspace, member)
    hub.publishVisibility(workspace, member)
    hub.publishJob(workspace)
    hub.publishEffects(workspace, ['effect'])
    expect(vi.getTimerCount()).toBe(1)
    await hub.close()
    expect(vi.getTimerCount()).toBe(0)
    await vi.runAllTimersAsync()
    await hub.settled()
    expect(send).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
  } finally {
    await hub.close()
    vi.useRealTimers()
  }
})

it('drains an in-flight send on close and drops the queued successor', async () => {
  vi.useFakeTimers()
  let release = () => {}
  const sending = new Promise<void>((resolve) => {
    release = resolve
  })
  const send = vi.fn(async () => await sending)
  const close = vi.fn(async () => {})
  const hub = new WakeUpHub({
    transport: { kind: ADAPTER.kind, listen() {}, send, close },
    read: async () => ({ heads: new Map<WorkspaceId, number>(), nudges: [] }),
    pollIntervalMs: 0,
  })
  try {
    hub.publishJob('first')
    await vi.advanceTimersByTimeAsync(0)
    expect(send).toHaveBeenCalledExactlyOnceWith(['first'], 'job')
    hub.publishJob('second')
    const closing = hub.close()
    expect(close).not.toHaveBeenCalled()
    release()
    await closing
    await vi.runAllTimersAsync()
    expect(send).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    release()
    await hub.close()
    vi.useRealTimers()
  }
})

// 30dc2fa3d9 seeded job wake-ups during boot. Fake timers witness the store's
// immediate before it can flush; Postgres connection setup needs real timers,
// so the actual-boot witness is SQLite-only (the hub tests above run on both).
it.runIf(engine === 'sqlite')(
  'closes immediately after boot with no timer or publication',
  async () => {
    vi.useFakeTimers()
    let store: SessionStore | undefined
    try {
      store = await openTestStore(':memory:')
      const hub = store.database.wakeUps
      const send = vi.spyOn(
        (hub as unknown as { options: { transport: { send: () => unknown } } }).options.transport,
        'send',
      )
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      await store.close()
      expect(vi.getTimerCount()).toBe(0)
      await vi.runAllTimersAsync()
      expect(send).not.toHaveBeenCalled()
    } finally {
      await store?.close()
      vi.useRealTimers()
    }
  },
)

const SIGNALS: readonly WakeUpSignal[] = [
  'log',
  'machine-nudge',
  'member-access',
  'visibility',
  'job',
  'workspace-state',
  'effect',
  'credential',
  'saved-reading',
  'machine-link',
  'client-log-level',
]

/** A database peer can forge any signal, including a different named id every time. */
function noticeKey(signal: WakeUpSignal, workspace: WorkspaceId, id: number): WakeUpKey {
  return ['log', 'machine-nudge', 'job', 'workspace-state'].includes(signal)
    ? workspace
    : JSON.stringify([workspace, `row-${id}`])
}

function noticePeer() {
  let deliver: (key: WakeUpKey, signal: WakeUpSignal) => void = () => {}
  let ready = () => {}
  const heads = new Map<WorkspaceId, number>()
  const hub = new WakeUpHub({
    transport: {
      kind: 'postgres',
      listen(receive, onReady) {
        deliver = receive
        ready = onReady
      },
      async send() {},
      async close() {},
    },
    read: async () => ({ heads, nudges: [] }),
    pollIntervalMs: 0,
  })
  return {
    hub,
    heads,
    deliver: (key: WakeUpKey, signal: WakeUpSignal) => deliver(key, signal),
    ready: () => ready(),
  }
}

async function withNoticePeer(work: (peer: ReturnType<typeof noticePeer>) => Promise<void>) {
  vi.useFakeTimers()
  const peer = noticePeer()
  try {
    await work(peer)
  } finally {
    await peer.hub.close()
    vi.useRealTimers()
  }
}

function subscribeToEverySignal(hub: WakeUpHub, workspace: WorkspaceId, reread: () => void) {
  return [
    hub.subscribe(workspace, reread),
    hub.subscribeMachineNudges(workspace, reread),
    hub.subscribeMemberAccess(workspace, reread),
    hub.subscribeVisibility(workspace, reread),
    hub.subscribeJobs(reread),
    hub.subscribeWorkspaceState(reread),
    hub.subscribeEffects(workspace, reread),
    hub.subscribeCredentials(workspace, reread),
    hub.subscribeSavedReadings(workspace, reread),
    hub.subscribeMachineLinks(workspace, reread),
    hub.subscribeClientLogLevels(workspace, reread),
  ]
}

it.each(SIGNALS)('bounds 10,000 forged %s notices in one second (POD-8751)', async (signal) => {
  await withNoticePeer(async ({ hub, deliver }) => {
    const workspace = asWorkspaceId('ws_notice_flood')
    // Each callback stands for the subscriber's durable re-read. No ready/poll callbacks
    // enter the count: these are only the database peer's notices, through transport.listen.
    const reread = vi.fn()
    subscribeToEverySignal(hub, workspace, reread)
    for (let second = 0; second < 2; second++) {
      const before = reread.mock.calls.length
      for (let tick = 0; tick < 10; tick++) {
        for (let i = 0; i < 1_000; i++)
          deliver(noticeKey(signal, workspace, tick * 1_000 + i), signal)
        await vi.advanceTimersByTimeAsync(100)
      }
      expect(reread.mock.calls.length - before).toBeGreaterThan(0)
      expect(reread.mock.calls.length - before).toBeLessThanOrEqual(32)
      if (signal === 'log') expect(reread).toHaveBeenLastCalledWith('signal')
      else if (signal === 'machine-nudge') expect(reread).toHaveBeenLastCalledWith()
      else expect(reread).toHaveBeenLastCalledWith(undefined)
    }
  })
})

it('shares a workspace budget across signal kinds and changing named ids', async () => {
  await withNoticePeer(async ({ hub, deliver }) => {
    const workspace = asWorkspaceId('ws_mixed_flood')
    const reread = vi.fn()
    subscribeToEverySignal(hub, workspace, reread)
    for (let i = 0; i < 10_000; i++) {
      const signal = SIGNALS[i % SIGNALS.length] ?? 'log'
      deliver(noticeKey(signal, workspace, i), signal)
    }
    await vi.advanceTimersByTimeAsync(1_000)
    // At most 20 precise workspace hints + 20 process-wide hints + 11 broad refreshes.
    expect(reread.mock.calls.length).toBeLessThanOrEqual(51)
  })
})

it.each([
  'job',
  'workspace-state',
] as const)('bounds %s floods even when every notice invents a different workspace', async (signal) => {
  await withNoticePeer(async ({ hub, deliver }) => {
    const reread = vi.fn()
    hub.subscribeJobs(reread)
    hub.subscribeWorkspaceState(reread)
    for (let i = 0; i < 10_000; i++) deliver(`ws_invented_${i}`, signal)
    expect(hub.sizes().receiveWindows).toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(reread.mock.calls.length).toBeLessThanOrEqual(32)
    expect(reread).toHaveBeenLastCalledWith(undefined)
    expect(hub.sizes().receiveWindows).toBe(0)
  })
})

it('re-reads a real access change whose hint arrived last during a flood, without polling', async () => {
  await withNoticePeer(async ({ hub, deliver }) => {
    const workspace = asWorkspaceId('ws_access_flood')
    let disabled = false
    const seen: boolean[] = []
    hub.subscribeMemberAccess(workspace, (member) => {
      if (member === undefined || member === 'held-member') seen.push(disabled)
    })
    for (let i = 0; i < 10_000; i++)
      deliver(noticeKey('member-access', workspace, i), 'member-access')
    disabled = true
    deliver(JSON.stringify([workspace, 'held-member']), 'member-access')
    await vi.advanceTimersByTimeAsync(999)
    expect(seen).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(seen).toEqual([true])
  })
})

it('keeps another workspace immediate and lets polls and reconnects bypass a flood', async () => {
  await withNoticePeer(async ({ hub, deliver, ready, heads }) => {
    const a = asWorkspaceId('ws_flooded')
    const b = asWorkspaceId('ws_unflooded')
    const seenA = vi.fn()
    const seenB = vi.fn()
    const access = vi.fn()
    hub.subscribe(a, seenA)
    hub.subscribe(b, seenB)
    hub.subscribeMemberAccess(a, access)
    for (let i = 0; i < 10_000; i++) deliver(a, 'log')
    deliver(b, 'log')
    expect(seenB).toHaveBeenCalledTimes(1)
    seenA.mockClear()
    heads.set(a, 1)
    await hub.poll()
    expect(seenA).toHaveBeenCalledWith('poll')
    ready()
    expect(access).toHaveBeenCalledWith(undefined)
    await hub.poll()
  })
})

it('retains no invented workspace or malformed named key in receiver memory', async () => {
  await withNoticePeer(async ({ hub, deliver }) => {
    const held = asWorkspaceId('ws_held')
    const reread = vi.fn()
    hub.subscribeMemberAccess(held, reread)
    for (let i = 0; i < 10_000; i++) {
      deliver(noticeKey('member-access', asWorkspaceId(`ws_invented_${i}`), i), 'member-access')
      deliver(JSON.stringify([held, i]), 'member-access')
    }
    expect(reread).not.toHaveBeenCalled()
    expect(hub.sizes().receiveWindows).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

it('cancels receiver windows with the last listener and on close', async () => {
  await withNoticePeer(async ({ hub, deliver }) => {
    const workspace = asWorkspaceId('ws_receiver_cleanup')
    const reread = vi.fn()
    const leave = subscribeToEverySignal(hub, workspace, reread)
    for (let i = 0; i < 10_000; i++) {
      deliver(workspace, 'log')
      deliver(workspace, 'job')
    }
    for (const unsubscribe of leave) unsubscribe()
    expect(hub.sizes().receiveWindows).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    subscribeToEverySignal(hub, workspace, reread)
    for (let i = 0; i < 10_000; i++) deliver(workspace, 'log')
    await hub.close()
    reread.mockClear()
    await vi.advanceTimersByTimeAsync(2_000)
    deliver(workspace, 'log')
    expect(reread).not.toHaveBeenCalled()
    expect(hub.sizes().receiveWindows).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe(`workspace wake-up (${ADAPTER.kind})`, () => {
  it('publishes a change-log append after its commit, never before', async () => {
    const store = await storeWith(0)
    const hub = store.database.wakeUps
    expect(hub.transportKind).toBe(ADAPTER.kind)
    const publish = vi.spyOn(hub, 'publish')
    const woken = counter()
    hub.subscribe(store.workspaceId, woken.listener)
    // The first (re)connect polls once and wakes the new subscriber; let it pass.
    await woken.reach(1)

    let publishedInside = -1
    await store.transact(async () => {
      await store.sync.appendChanges(
        [{ entity: 'agentProfile', entityId: 'p1', op: 'upsert', payload: '{}' }],
        Date.now(),
      )
      // Give a premature publish every chance to happen while the transaction is open.
      await new Promise((resolve) => setTimeout(resolve, 50))
      publishedInside = publish.mock.calls.length
    })
    expect(publishedInside).toBe(0)
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith(store.workspaceId))
    await woken.reach(2)
  })

  it('signals off-feed effect ids after commit across processes, never on rollback or to another workspace', async () => {
    const store = await storeWith(0)
    const other = furtherWriter(store)
    const received: string[] = []
    const foreign: string[] = []
    other.subscribeEffects(store.workspaceId, (ids) => received.push(...(ids ?? [])))
    other.subscribeEffects(asWorkspaceId('ws_other_effects'), (ids) => foreign.push(...(ids ?? [])))
    const ready = counter()
    other.subscribe(store.workspaceId, ready.listener)
    await ready.reach(1)
    const publish = vi.spyOn(store.database.wakeUps, 'publishEffects')
    const insert = async (id: string, createdBy: UserId | null = null) =>
      await store.effects.insert(
        fixtureWriteScope(),
        {
          id,
          kind: 'machine.scan',
          target: { kind: 'machine', id: 'mac_scan' },
          input: {},
          deadlineAt: undefined,
          createdBy,
        },
        Date.now(),
      )
    await store.transact(async () => {
      await insert('eff_committed')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(publish).not.toHaveBeenCalled()
    })
    expect(publish).toHaveBeenCalledWith(store.workspaceId, ['eff_committed'])
    await vi.waitFor(() => expect(received).toEqual(['eff_committed']))
    await expect(
      store.transact(async () => {
        await insert('eff_rolled_back')
        throw new Error('roll back')
      }),
    ).rejects.toThrow('roll back')
    await insert('eff_person_scan', asUserId('usr_scan'))
    await store.database.wakeUps.settled()
    expect(publish).toHaveBeenCalledTimes(1)
    expect(foreign).toEqual([])
  })

  it('signals a credential id after its commit across processes, never on rollback or to another workspace (POD-8106)', async () => {
    const store = await storeWith(0)
    const other = furtherWriter(store)
    const received: string[] = []
    const foreign: string[] = []
    other.subscribeCredentials(store.workspaceId, (ids) => received.push(...(ids ?? [])))
    other.subscribeCredentials(asWorkspaceId('ws_other_credentials'), (ids) =>
      foreign.push(...(ids ?? [])),
    )
    const ready = counter()
    other.subscribe(store.workspaceId, ready.listener)
    await ready.reach(1)
    const publish = vi.spyOn(store.database.wakeUps, 'publishCredentials')
    const committed = 'cred_committed' as CredentialId
    await store.transact(async () => {
      await store.credentials.setStatus(committed, 'attention', 'Marked.')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(publish).not.toHaveBeenCalled()
    })
    expect(publish).toHaveBeenCalledWith(store.workspaceId, [committed])
    await vi.waitFor(() => expect(received).toEqual([committed]))
    await expect(
      store.transact(async () => {
        await store.credentials.setStatus('cred_rolled_back' as CredentialId, 'attention', 'No.')
        throw new Error('roll back')
      }),
    ).rejects.toThrow('roll back')
    await store.database.wakeUps.settled()
    expect(publish).toHaveBeenCalledTimes(1)
    expect(foreign).toEqual([])
  })

  it("carries a workspace's state change to another process after its commit (POD-8490)", async () => {
    const store = await storeWith(0)
    const other = furtherWriter(store)
    const received: Array<string | undefined> = []
    other.subscribeWorkspaceState((id) => received.push(id))
    const ready = counter()
    other.subscribe(store.workspaceId, ready.listener)
    await ready.reach(1)
    received.length = 0
    const lifecycle = store.database.workspaceLifecycle
    await lifecycle.provision(store.workspaceId)
    await lifecycle.suspend(store.workspaceId, {
      kind: 'abuse',
      level: 'suspended',
      reason: 'wake-up test',
      by: 'test',
    })
    await vi.waitFor(() => expect(received).toContain(store.workspaceId))
    received.length = 0
    await lifecycle.lift(store.workspaceId, 'abuse', 'test')
    await vi.waitFor(() => expect(received).toContain(store.workspaceId))
  })

  it('does not publish an append whose transaction rolled back', async () => {
    const store = await storeWith(0)
    const publish = vi.spyOn(store.database.wakeUps, 'publish')
    await expect(
      store.transact(async () => {
        await store.sync.appendChanges(
          [{ entity: 'agentProfile', entityId: 'p1', op: 'upsert', payload: '{}' }],
          Date.now(),
        )
        throw new Error('roll back')
      }),
    ).rejects.toThrow('roll back')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(publish).not.toHaveBeenCalled()
  })

  it('heals a dropped signal at the next poll', async () => {
    const store = await storeWith(100)
    const hub = store.database.wakeUps
    const woken = counter()
    hub.subscribe(store.workspaceId, woken.listener)
    await woken.reach(1)
    // Let any wake-up of the first poll and the connect poll settle before counting.
    await hub.poll()
    const before = woken.count()

    let dropped = 0
    hub.receive = () => {
      dropped++
    }
    await appendOne(store, 'p1')
    await hub.settled()
    await woken.reach(before + 1, 3_000)
    await vi.waitFor(() => expect(dropped).toBeGreaterThan(0))
  })

  it('wakes a listener that joins a held subscription at the next poll, once', async () => {
    // The periodic poll off: every poll below is one this test asks for.
    const store = await storeWith(0)
    const hub = store.database.wakeUps
    // Signals dropped: only the polls below wake anyone, so the counts cannot race a signal.
    hub.receive = () => undefined
    const first = counter()
    hub.subscribe(store.workspaceId, first.listener)
    await appendOne(store, 'p1')
    await hub.settled()
    await hub.poll()
    // The hub has now seen the head. A listener that joins here may have missed the signal
    // of that write between its own read and subscribing; the next poll wakes it.
    const firstBefore = first.count()
    const late = counter()
    hub.subscribe(store.workspaceId, late.listener)
    await hub.poll()
    expect(late.count()).toBe(1)
    expect(first.count()).toBe(firstBefore)
    // Once, not on every poll: the head has not moved since.
    await hub.poll()
    expect(late.count()).toBe(1)
  })

  it('reads the heads of every subscribed workspace in one read', async () => {
    const [a, b, c] = await openWorkspaceStores(['ws-a', 'ws-b', 'ws-c'], {
      path: join(directory, `store-${++files}.db`),
    })
    opened.push(a)
    await appendOne(b, 'p1')
    await appendOne(b, 'p2')
    const missing = asWorkspaceId('ws-missing')
    const { heads } = await wakeUpPollOf(fleetDb(a.database.queries), [
      a.workspaceId,
      b.workspaceId,
      c.workspaceId,
      missing,
    ])
    const headA = (await a.sync.readFeedState()).headSeq
    const headB = (await b.sync.readFeedState()).headSeq
    expect(Object.fromEntries(heads)).toEqual({
      [a.workspaceId]: headA,
      [b.workspaceId]: headB,
      [c.workspaceId]: (await c.sync.readFeedState()).headSeq,
    })
    expect(headB).toBeGreaterThan(headA)

    // The hub asks for all of them at once.
    const asked: WorkspaceId[][] = []
    const hub = new WakeUpHub({
      transport: { kind: ADAPTER.kind, listen() {}, async send() {}, async close() {} },
      read: async (ids, machines) => {
        asked.push([...ids])
        return await wakeUpPollOf(fleetDb(a.database.queries), ids, machines)
      },
      pollIntervalMs: 0,
    })
    opened.push(hub)
    for (const store of [a, b, c]) hub.subscribe(store.workspaceId, () => {})
    await hub.poll()
    expect(asked).toEqual([[a.workspaceId, b.workspaceId, c.workspaceId]])
  })

  it("reads every polled machine's nudge counters with the heads, and hands each workspace its own (POD-8303)", async () => {
    const [a, b] = await openWorkspaceStores(['ws-nudge-a', 'ws-nudge-b'], {
      path: join(directory, `store-${++files}.db`),
    })
    opened.push(a)
    const [m1, m2] = [asMachineId('m-1'), asMachineId('m-2')]
    await a.transact(async () => await a.machineNudges.raise(m1, 'settings', 1))
    await b.transact(async () => {
      await b.machineNudges.raise(m1, 'settings', 1)
      await b.machineNudges.raise(m2, 'commands', 1)
      await b.machineNudges.raise(m2, 'commands', 2)
    })
    const own = async (store: SessionStore, machineId: typeof m1) =>
      (await store.machineNudges.ofMachines([machineId])).map((row) => ({
        workspaceId: store.workspaceId,
        ...row,
      }))
    const rowA = await own(a, m1)
    const rowB = await own(b, m2)
    expect(rowA).toHaveLength(1)
    expect(rowB).toEqual([expect.objectContaining({ topic: 'commands' })])

    // One statement: a's head, and the counters of a's m1 and b's m2 only (not b's m1).
    const fleet = fleetDb(a.database.queries)
    const read = await wakeUpPollOf(
      fleet,
      [a.workspaceId],
      [
        [a.workspaceId, m1],
        [b.workspaceId, m2],
      ],
    )
    expect([...read.heads.keys()]).toEqual([a.workspaceId])
    expect([...read.nudges].sort((x, y) => x.workspaceId.localeCompare(y.workspaceId))).toEqual([
      ...rowA,
      ...rowB,
    ])

    // The hub asks once for every nudge hub's machines, and hands each its own workspace's.
    const asked: unknown[] = []
    const hub = new WakeUpHub({
      transport: { kind: ADAPTER.kind, listen() {}, async send() {}, async close() {} },
      read: async (ids, machines) => {
        asked.push({ ids: [...ids], machines: [...machines] })
        return await wakeUpPollOf(fleet, ids, machines)
      },
      pollIntervalMs: 0,
    })
    opened.push(hub)
    const got = { a: [] as unknown[], b: [] as unknown[] }
    hub.subscribeMachineNudges(a.workspaceId, () => {}, {
      machines: () => [m1],
      counters: (rows) => got.a.push(rows),
    })
    hub.subscribeMachineNudges(b.workspaceId, () => {}, {
      machines: () => [m2],
      counters: (rows) => got.b.push(rows),
    })
    // A signal-only listener names no machine.
    hub.subscribeMachineNudges(b.workspaceId, () => {})
    await hub.poll()
    expect(asked).toEqual([
      {
        ids: [],
        machines: [
          [a.workspaceId, m1],
          [b.workspaceId, m2],
        ],
      },
    ])
    expect(got).toEqual({ a: [rowA], b: [rowB] })
  })

  it("heals a nudge whose signal was lost on the hub's poll, with no timer of its own (POD-8303)", async () => {
    const store = await storeWith(20)
    const otherId = asWorkspaceId('ws-nudge-other')
    await store.database.provisionWorkspace(otherId)
    const other = await store.database.workspace(otherId)
    const machine = asMachineId('m-healed')
    const handled = { own: counter(), other: counter() }
    const nudgesOf = (target: SessionStore, count: ReturnType<typeof counter>) => {
      const nudges = new MachineNudges({ store: target, connectedHere: () => [machine] })
      nudges.on('settings', count.listener)
      nudges.start()
      opened.push(nudges)
      return nudges
    }
    const own = nudgesOf(store, handled.own)
    nudgesOf(other, handled.other)
    // Raised with no signal: only the poll can deliver them.
    const raise = async (target: SessionStore) =>
      await target.transact(
        async () => await target.machineNudges.raise(machine, 'settings', Date.now()),
      )
    await raise(store)
    await raise(other)
    await handled.own.reach(1)
    await handled.other.reach(1)

    // A hub left out of the poll hears nothing more from it; the other one still does.
    own.stopPolling()
    await raise(store)
    await raise(other)
    await handled.other.reach(2)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(handled.own.count()).toBe(1)
  })

  it("wakes a further writer's subscriber by a notice, and the store's by that writer's", async () => {
    const store = await storeWith(0)
    const other = furtherWriter(store)
    const woken = counter()
    other.subscribe(store.workspaceId, woken.listener)
    await woken.reach(1)
    // No periodic poll on either side: only the notice can wake it.
    await appendOne(store, 'p1')
    await woken.reach(2)
    await appendOne(store, 'p2')
    await woken.reach(3)

    // The other direction: the further writer's notice wakes the store's subscriber.
    const own = counter()
    store.database.wakeUps.subscribe(store.workspaceId, own.listener)
    await own.reach(1)
    other.publish(store.workspaceId)
    await other.settled()
    await own.reach(2)
  })

  it('loses nothing across a listener reconnect', async () => {
    const store = await storeWith(0)
    const other = furtherWriter(store, 500)
    const woken = counter()
    other.subscribe(store.workspaceId, woken.listener)
    await woken.reach(1)

    expect(await ADAPTER.dropListeners(store)).toBe(1)
    // Written while nobody listens: its notice is gone, and the reconnect's poll is what
    // must deliver it.
    await appendOne(store, 'gap')
    await store.database.wakeUps.settled()
    expect(woken.count()).toBe(1)
    await woken.reach(2)
    // And the listener listens again.
    await appendOne(store, 'after')
    await woken.reach(3)
  })

  it("carries a member's access change both ways, and wakes its listeners with no member on reconnect", async () => {
    const store = await storeWith(0)
    const other = furtherWriter(store, 100)
    const seen: Array<UserId | undefined> = []
    const anyMember = () => seen.filter((member) => member === undefined).length
    const waitFor = async (check: () => void) =>
      await vi.waitFor(check, { timeout: 5_000, interval: 10 })
    other.subscribeMemberAccess(store.workspaceId, (member) => seen.push(member))
    // Its transport's first connect wakes it with no member: read every member you hold.
    await waitFor(() => expect(anyMember()).toBeGreaterThanOrEqual(1))

    // The store's commit names the member; it reaches the further writer's listener.
    store.database.wakeUps.publishMemberAccess(store.workspaceId, asUserId('member-a'))
    await store.database.wakeUps.settled()
    await waitFor(() => expect(seen).toContain('member-a'))

    // A reconnect may have lost a signal: its listeners are woken with no member again.
    const before = anyMember()
    expect(await ADAPTER.dropListeners(store)).toBeGreaterThanOrEqual(1)
    await waitFor(() => expect(anyMember()).toBeGreaterThan(before))

    // The other direction: the further writer's signal reaches the store's listener.
    const own: Array<UserId | undefined> = []
    store.database.wakeUps.subscribeMemberAccess(store.workspaceId, (member) => own.push(member))
    other.publishMemberAccess(store.workspaceId, asUserId('member-b'))
    await other.settled()
    await waitFor(() => expect(own).toContain('member-b'))
  })

  it('carries saved-reading names and machine-link ids to their own listeners only, each in its workspace (POD-8050)', async () => {
    const store = await storeWith(0)
    const other = furtherWriter(store, 100)
    const names: Array<readonly string[] | undefined> = []
    const links: Array<readonly string[] | undefined> = []
    const foreign: string[] = []
    const waitFor = async (check: () => void) =>
      await vi.waitFor(check, { timeout: 5_000, interval: 10 })
    other.subscribeSavedReadings(store.workspaceId, (named) => names.push(named))
    other.subscribeMachineLinks(store.workspaceId, (ids) => links.push(ids))
    other.subscribeMachineLinks(asWorkspaceId('ws_other_links'), (ids) =>
      foreign.push(...(ids ?? [])),
    )
    // The transport's first connect wakes each with no names: read everything you hold.
    await waitFor(() => {
      expect(names).toContain(undefined)
      expect(links).toContain(undefined)
    })

    store.database.wakeUps.publishSavedReadings(store.workspaceId, ['session.activity s-1'])
    store.database.wakeUps.publishMachineLinks(store.workspaceId, ['m-1', 'm-1', 'm-2'])
    await store.database.wakeUps.settled()
    await waitFor(() => {
      expect(names.flatMap((named) => named ?? [])).toEqual(['session.activity s-1'])
      expect(links.flatMap((ids) => ids ?? []).sort()).toEqual(['m-1', 'm-2'])
    })
    expect(foreign).toEqual([])
  })

  it('carries several workspaces in one send, one notice each', async () => {
    const [a, b] = await openWorkspaceStores(['ws-a', 'ws-b'], {
      path: join(directory, `store-${++files}.db`),
    })
    opened.push(a)
    const other = furtherWriter(a)
    const wokenA = counter()
    const wokenB = counter()
    other.subscribe(a.workspaceId, wokenA.listener)
    other.subscribe(b.workspaceId, wokenB.listener)
    await wokenA.reach(1)
    await wokenB.reach(1)
    const send = vi.spyOn(
      (a.database.wakeUps as unknown as { options: { transport: { send: () => unknown } } }).options
        .transport,
      'send',
    )
    // Both in the same turn: one batch.
    a.database.wakeUps.publish(a.workspaceId)
    a.database.wakeUps.publish(b.workspaceId)
    await a.database.wakeUps.settled()
    expect(send.mock.calls).toEqual([[[a.workspaceId, b.workspaceId], 'log']])
    await wokenA.reach(2)
    await wokenB.reach(2)
  })
})
