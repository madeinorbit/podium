/**
 * THE LOG TAIL [POD-7288]: a saved change reaches every connected device, whichever process
 * wrote it, because every process that holds sockets of a workspace follows its log.
 *
 * "Another process" here is a second `Ledger`, `Authority` and serving edge over the same
 * store, as `feedTestPlumbing({ store })` builds it: its commits never reach this process's
 * Authority, so the only way they reach this process's sockets is the log. The wake-up is
 * fired by hand (`manualWakeUps`), so a test counts exactly the reads one wake-up causes;
 * the transports themselves (the in-process event, LISTEN/NOTIFY, the poll) are exercised
 * across real processes in `sync-delivery.core-process.bun.test.ts`.
 *
 * The visibility rule is a table the test holds (`readers`), standing for the grant rows
 * of the database: a grant or a revoke is written there and committed as a log row whose
 * visibility edge names the person and the session, as production's anchors do. The
 * receiving process recognises the change by reading that edge itself.
 */

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asUserId, type UserId, type WorkspaceId } from '@podium/model'
import { CLIENT_WIRE_VERSION, type FeedDeltaMessage, type ServerMessage } from '@podium/protocol'
import {
  type EntityRef,
  GrantEdgeVisibilityPolicy,
  NoDelegationsGranted,
  type VisibilityAnchorPort,
  type VisibilityStatePort,
} from '@podium/sync'
import { testLedgerWriter } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../store'
import type { DeltaCollapse } from '../sync/delta-collapse'
import type { GapCutoff } from '../sync/gap-cutoff'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { countStatements } from '../test-support/statement-count'
import { feedPrincipalOf } from './client-principal'
import { type FeedTestPlumbing, feedTestPlumbing } from './feed-test-plumbing'
import type { EdgePeer } from './wire-feed-edge'

const ALICE = asUserId('user-alice')
const BOB = asUserId('user-bob')
const CAROL = asUserId('user-carol')
const DAN = asUserId('user-dan')

class Peer implements EdgePeer {
  readonly received: ServerMessage[] = []
  readonly acceptsDelta = true
  readonly wireVersion = CLIENT_WIRE_VERSION
  constructor(readonly id: string) {}
  send(message: ServerMessage): void {
    this.received.push(message)
  }
  deltas(): FeedDeltaMessage[] {
    return this.received.filter((m): m is FeedDeltaMessage => m.type === 'feedDelta')
  }
  /** Every row received, in arrival order. */
  rows(): Array<{ seq: number; entityId: string; op: string }> {
    return this.deltas().flatMap((frame) =>
      frame.changes.map((change) => ({
        seq: change.seq,
        entityId: change.entityId,
        op: change.op,
      })),
    )
  }
  /** The frames chain: each starts where the one before ended. */
  expectContiguous(): void {
    const frames = this.deltas()
    for (let i = 1; i < frames.length; i++) {
      expect(frames[i]?.fromSeq, `frame ${i} of ${this.id}`).toBe(frames[i - 1]?.seq)
    }
  }
}

/** A wake-up hub the test fires by hand, and that tells how many subscriptions it holds. */
function manualWakeUps() {
  const listeners = new Map<WorkspaceId, Set<() => void>>()
  return {
    subscribe(workspaceId: WorkspaceId, listener: () => void): () => void {
      const set = listeners.get(workspaceId) ?? new Set()
      set.add(listener)
      listeners.set(workspaceId, set)
      return () => {
        set.delete(listener)
        if (set.size === 0) listeners.delete(workspaceId)
      }
    },
    active(workspaceId: WorkspaceId): number {
      return listeners.get(workspaceId)?.size ?? 0
    },
    fire(workspaceId: WorkspaceId): void {
      for (const listener of [...(listeners.get(workspaceId) ?? [])]) listener()
    },
  }
}

/** Who may read which session: the test's grant table. Read when a batch is prepared. */
type Readers = Map<string, Set<UserId>>

/** A grant or revoke row names `grant-<user>-<session>` / `revoke-<user>-<session>`. */
function edgeOf(ref: EntityRef): { audience: UserId[]; subjects: EntityRef[] } | null {
  const match = /^(grant|revoke)-(user-[a-z]+)-(.+)$/.exec(ref.entityId)
  if (ref.entity !== 'session' || match === null) return null
  return {
    audience: [asUserId(match[2] as string)],
    subjects: [{ entity: 'session', entityId: match[3] as string }],
  }
}

function grantPolicy(readers: Readers, values: Map<string, unknown>) {
  const port: VisibilityStatePort = {
    classOf: (entity) => (entity === 'session' ? 'personal' : null),
    mayRead: (user, ref) => readers.get(ref.entityId)?.has(user as UserId) === true,
    keyedUserOf: () => null,
  }
  const anchors: VisibilityAnchorPort = {
    visibilityEdges: async (refs) => refs.map(edgeOf),
    currentValuesOf: async (refs) => refs.map((ref) => values.get(ref.entityId)),
  }
  return {
    visibility: new GrantEdgeVisibilityPolicy(port, new NoDelegationsGranted()),
    anchors,
  }
}

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

/**
 * Two processes over one database: `writer` holds no socket, `server` serves them. The
 * server's wake-up is fired by hand; the writer's is a hub nobody fires.
 */
async function twoProcesses(
  readers: Readers = new Map(),
  opts: {
    store?: SessionStore
    gapCutoff?: GapCutoff
    deltaCollapse?: DeltaCollapse
    accessAnswer?: 'recorded-mark' | 'durable-rows'
  } = {},
) {
  const values = new Map<string, unknown>()
  const writerHub = manualWakeUps()
  const hub = manualWakeUps()
  const writer = await feedTestPlumbing({
    ...grantPolicy(readers, values),
    wakeUps: writerHub,
    ...(opts.store === undefined ? {} : { store: opts.store }),
  })
  stores.push(writer.store)
  const server = await feedTestPlumbing({
    ...grantPolicy(readers, values),
    store: writer.store,
    wakeUps: hub,
    ...(opts.gapCutoff === undefined ? {} : { gapCutoff: opts.gapCutoff }),
    ...(opts.deltaCollapse === undefined ? {} : { deltaCollapse: opts.deltaCollapse }),
    ...(opts.accessAnswer === undefined ? {} : { accessAnswer: opts.accessAnswer }),
  })
  const workspace = writer.store.workspaceId
  /** Commit one session row through `p`, and wait for that process's own delivery pass. */
  const commit = async (p: FeedTestPlumbing, id: string, op: 'upsert' | 'remove' = 'upsert') => {
    const value = { sessionId: id, n: values.size }
    if (op === 'upsert') values.set(id, value)
    await testLedgerWriter(p.ledger).commit(
      p.ledger.modelOperation({
        write: async () => {},
        rows: () => [{ entity: 'session', id, op, value }],
      }),
    )
    await p.authority.settled()
  }
  /** Admit a socket of `user` on `p` (a new connection, no cursor). */
  const connect = async (p: FeedTestPlumbing, id: string, user: UserId) => {
    const peer = new Peer(id)
    const routing = p.routingPrincipal(id, user, user === ALICE ? 'admin' : 'member')
    p.serving.renegotiate(peer, feedPrincipalOf(routing), routing)
    await p.serving.admissionSettled()
    await delivered(p)
    return peer
  }
  /** Everything the process's log tail was woken for, published. */
  const delivered = async (p: FeedTestPlumbing) => {
    await p.serving.logTail().settled()
    await p.serving.flushPending()
  }
  /** Wake the serving process, as a signal of the writer's commit would. */
  const wake = async () => {
    hub.fire(workspace)
    await delivered(server)
  }
  return { writer, server, hub, writerHub, workspace, commit, connect, delivered, wake, values }
}

const everyone = (...sessions: string[]): Readers =>
  new Map(sessions.map((id) => [id, new Set([ALICE, BOB, CAROL, DAN])]))

describe('a write of another process reaches this process through the log', () => {
  it('arrives once, in sequence order, after the wake-up', async () => {
    const t = await twoProcesses(everyone('s1', 's2', 's3'))
    const bob = await t.connect(t.server, 'bob', BOB)
    await t.commit(t.writer, 's1')
    await t.commit(t.writer, 's2')
    await t.delivered(t.server)
    // Nothing reached the server's Authority: without a wake-up nothing moves.
    expect(bob.rows()).toEqual([])
    await t.wake()
    await t.commit(t.writer, 's3')
    await t.wake()
    // A repeated signal reads nothing new and sends nothing.
    await t.wake()
    expect(bob.rows().map((row) => row.entityId)).toEqual(['s1', 's2', 's3'])
    const seqs = bob.rows().map((row) => row.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect(new Set(seqs).size).toBe(seqs.length)
    bob.expectContiguous()
    expect(bob.deltas().at(-1)?.seq).toBe(await t.writer.authority.cursor())
  })
})

describe('one read per wake-up per workspace per process, not per socket (statement count)', () => {
  it('reads the log once for one socket and once for four, and the same statements', async () => {
    const rangeReads: number[] = []
    const totals: number[] = []
    for (const people of [[BOB], [ALICE, BOB, CAROL, DAN]]) {
      const t = await twoProcesses(everyone('s1', 's2'))
      const peers = []
      for (const [index, user] of people.entries())
        peers.push(await t.connect(t.server, `peer-${index}`, user))
      await t.commit(t.writer, 's1')
      await t.commit(t.writer, 's2')
      // The range read's statement, by its key: learn it from one call of the same read.
      const probe = await countStatements(t.writer.store, () =>
        t.server.authority.committedAfter(0, 1),
      )
      const [rangeKey] = [...probe.byQuery.keys()]
      expect(probe.statements).toBe(1)
      const reads = vi.spyOn(t.server.authority, 'committedAfter')
      const tally = await countStatements(t.writer.store, () => t.wake())
      expect(reads).toHaveBeenCalledTimes(1)
      rangeReads.push(tally.byQuery.get(rangeKey as string) ?? 0)
      totals.push(tally.statements)
      for (const peer of peers) expect(peer.rows().map((row) => row.entityId)).toEqual(['s1', 's2'])
    }
    expect(rangeReads).toEqual([1, 1])
    // Scoping is in memory: four sockets cost no more log statements than one. The
    // publication reads the retention floor once per principal, as it did before.
    expect((totals[1] as number) - (totals[0] as number)).toBeLessThanOrEqual(3)
  })

  // Postgres: a third process on its own connection to the same database. A self-hosted
  // SQLite install is one process, so there is no other one to stay quiet.
  it.skipIf(testStoreEngine() !== 'pg')(
    'a process with no socket of the workspace subscribes to nothing and reads nothing',
    async () => {
      const location = join(tmpdir(), `feed-tail-${Math.random().toString(36).slice(2)}.db`)
      const t = await twoProcesses(everyone('s1'), { store: await openTestStore(location) })
      const own = await openTestStore(location)
      stores.push(own)
      const idleHub = manualWakeUps()
      const idle = await feedTestPlumbing({ store: own, wakeUps: idleHub })
      await t.connect(t.server, 'bob', BOB)
      const tally = await countStatements(own, async () => {
        await t.commit(t.writer, 's1')
        idleHub.fire(t.workspace)
        await t.wake()
        await idle.serving.logTail().settled()
      })
      expect(idleHub.active(t.workspace)).toBe(0)
      expect(idle.serving.followsLog()).toBe(false)
      expect(idle.serving.logTail().reads).toBe(0)
      expect(tally.statements).toBe(0)
    },
  )
})

describe('subscriptions follow sockets', () => {
  it('holds no tail and no subscription once the last socket left', async () => {
    const t = await twoProcesses(everyone('s1', 's2'))
    expect(t.hub.active(t.workspace)).toBe(0)
    expect(t.server.serving.followsLog()).toBe(false)
    const bob = await t.connect(t.server, 'bob', BOB)
    const carol = await t.connect(t.server, 'carol', CAROL)
    expect(t.hub.active(t.workspace)).toBe(1)
    expect(t.server.serving.followsLog()).toBe(true)
    t.server.serving.detach(bob.id)
    expect(t.hub.active(t.workspace)).toBe(1)
    t.server.serving.detach(carol.id)
    expect(t.hub.active(t.workspace)).toBe(0)
    expect(t.server.serving.followsLog()).toBe(false)
    expect(t.server.serving.logTail().position()).toBeUndefined()
    // Neither another process's write nor this one's reaches a log read.
    const reads = vi.spyOn(t.server.authority, 'committedAfter')
    await t.commit(t.writer, 's1')
    await t.commit(t.server, 's2')
    await t.wake()
    expect(reads).not.toHaveBeenCalled()
  })
})

describe('a socket is never framed below what the tail handed on', () => {
  it('a socket that starts the tail is caught up from its own cursor by the tail itself', async () => {
    const t = await twoProcesses(everyone('s1', 's2', 's3'))
    const cold = await t.connect(t.server, 'cold', BOB)
    const held = (await t.server.serving.identity()) as { feedId: string; epoch: string }
    const at = await t.writer.authority.cursor()
    t.server.serving.detach(cold.id)
    await t.commit(t.writer, 's1')
    await t.commit(t.writer, 's2')
    const peer = new Peer('resumed')
    const routing = t.server.routingPrincipal(peer.id, BOB, 'member')
    t.server.serving.renegotiate(peer, feedPrincipalOf(routing), routing, { ...held, seq: at })
    await t.server.serving.admissionSettled()
    await t.delivered(t.server)
    expect(peer.received[0]?.type).toBe('feedResume')
    expect(peer.deltas()[0]?.fromSeq).toBe(at)
    expect(peer.rows().map((row) => row.entityId)).toEqual(['s1', 's2'])
  })

  it('a socket behind a running tail is framed from the tail, and told so by the gap', async () => {
    const t = await twoProcesses(everyone('s1', 's2', 's3'))
    await t.connect(t.server, 'carol', CAROL)
    const held = (await t.server.serving.identity()) as { feedId: string; epoch: string }
    const at = await t.writer.authority.cursor()
    await t.commit(t.writer, 's1')
    await t.commit(t.writer, 's2')
    await t.wake()
    const position = t.server.serving.logTail().position() as number
    expect(position).toBeGreaterThan(at)
    const peer = new Peer('behind')
    const routing = t.server.routingPrincipal(peer.id, BOB, 'member')
    t.server.serving.renegotiate(peer, feedPrincipalOf(routing), routing, { ...held, seq: at })
    await t.server.serving.admissionSettled()
    await t.commit(t.writer, 's3')
    await t.wake()
    // Never a frame from its cursor that would certify s1 and s2 without them: the first
    // frame starts at the tail's position, a gap the replica heals over HTTP by cursor.
    expect(peer.deltas()[0]?.fromSeq).toBe(position)
    expect(peer.rows().map((row) => row.entityId)).toEqual(['s3'])
  })

  it('a principal that arrives while a batch is scoped is scoped for that batch', async () => {
    const t = await twoProcesses(everyone('s1'))
    await t.connect(t.server, 'carol', CAROL)
    const held = (await t.server.serving.identity()) as { feedId: string; epoch: string }
    const before = t.server.serving.logTail().position() as number
    await t.commit(t.writer, 's1')
    const scopeEach = t.server.authority.scopeEach.bind(t.server.authority)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered: () => void = () => {}
    const scoping = new Promise<void>((resolve) => {
      entered = resolve
    })
    const spy = vi
      .spyOn(t.server.authority, 'scopeEach')
      .mockImplementationOnce(async (...args) => {
        entered()
        await gate
        return await scopeEach(...args)
      })
    t.hub.fire(t.workspace)
    await scoping
    // Bob's first socket here resumes at the position the batch starts from.
    const late = new Peer('late')
    const routing = t.server.routingPrincipal(late.id, BOB, 'member')
    t.server.serving.renegotiate(late, feedPrincipalOf(routing), routing, { ...held, seq: before })
    await t.server.serving.admissionSettled()
    release()
    await t.delivered(t.server)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(late.deltas()[0]?.fromSeq).toBe(before)
    expect(late.rows().map((row) => row.entityId)).toEqual(['s1'])
  })
})

describe('a hole after the position is a prune, not a number assigned to no row (POD-7944)', () => {
  it('a fresh workspace whose empty head was raised hands its first row on, no rescope', async () => {
    const t = await twoProcesses(everyone('s1', 's2'))
    const bob = await t.connect(t.server, 'bob', BOB)
    // The tail followed head 0; the boot raises an empty head to 1 with no row at 1.
    expect(t.server.serving.logTail().position()).toBe(0)
    await t.writer.store.sync.raiseEmptyHead()
    expect(await t.writer.store.sync.maxChangeSeq()).toBe(1)
    await t.commit(t.writer, 's1')
    await t.wake()
    expect(bob.received.some((m) => m.type === 'feedRescope')).toBe(false)
    expect(bob.rows()).toEqual([{ seq: 2, entityId: 's1', op: 'upsert' }])
    await t.commit(t.writer, 's2')
    await t.wake()
    expect(bob.rows().map((row) => row.entityId)).toEqual(['s1', 's2'])
    bob.expectContiguous()
  })

  it('rows pruned before the tail read them rescope every socket', async () => {
    const t = await twoProcesses(everyone('s1', 's2', 's3'))
    const bob = await t.connect(t.server, 'bob', BOB)
    const at = t.server.serving.logTail().position() as number
    await t.commit(t.writer, 's1')
    await t.commit(t.writer, 's2')
    await t.commit(t.writer, 's3')
    await t.writer.store.sync.pruneChangeBatch({ thresholdSeq: at + 2 })
    await t.wake()
    expect(bob.received.some((m) => m.type === 'feedRescope')).toBe(true)
    expect(bob.rows()).toEqual([])
  })
})

describe('a permission change of another process rescopes this process without a reconnect', () => {
  it('newly visible rows arrive, and rows no longer visible stop', async () => {
    const readers: Readers = new Map([['shared', new Set([ALICE])]])
    const t = await twoProcesses(readers)
    const alice = await t.connect(t.server, 'alice', ALICE)
    const bob = await t.connect(t.server, 'bob', BOB)
    await t.commit(t.writer, 'shared')
    await t.wake()
    expect(alice.rows().map((row) => row.entityId)).toEqual(['shared'])
    expect(bob.rows()).toEqual([])

    // GRANT, written by the other process: the grant table and its log row together.
    readers.get('shared')?.add(BOB)
    await t.commit(t.writer, `grant-${BOB}-shared`)
    await t.wake()
    const granted = bob.deltas().at(-1)
    expect(granted?.access).toBe(true)
    expect(bob.rows()).toEqual([expect.objectContaining({ entityId: 'shared', op: 'upsert' })])
    // From now on its changes reach Bob.
    await t.commit(t.writer, 'shared')
    await t.wake()
    expect(bob.rows().filter((row) => row.entityId === 'shared')).toHaveLength(2)

    // REVOKE, by the other process: Bob is told, and stops receiving it.
    readers.get('shared')?.delete(BOB)
    await t.commit(t.writer, `revoke-${BOB}-shared`)
    await t.wake()
    expect(bob.deltas().at(-1)?.access).toBe(true)
    expect(bob.rows().at(-1)).toEqual(expect.objectContaining({ entityId: 'shared', op: 'evict' }))
    const before = bob.rows().length
    await t.commit(t.writer, 'shared')
    await t.wake()
    const head = await t.writer.authority.cursor()
    expect(bob.rows()).toHaveLength(before)
    expect(alice.rows().at(-1)).toEqual(expect.objectContaining({ entityId: 'shared', seq: head }))
    bob.expectContiguous()
    alice.expectContiguous()
  })
})

/**
 * POD-7979 — THE GAP CUTOFF HOLDS ON THE SOCKET TOO. The first socket of a workspace in a
 * process starts the tail at its own cursor and is handed the whole gap over the socket (the
 * first case of the block above), so a cutoff on `/sync/delta` alone would be bypassed by
 * exactly the client it is for. The same threshold is therefore applied at resume admission:
 * past it the socket is answered as a resync, framed from the head, and reloads.
 */
describe('the delta gap cutoff at resume (POD-7979)', () => {
  /** A cutoff of `threshold` changes whose switch reads `on`; counts the switch reads. */
  const cutoff = (threshold: number, on: boolean) => {
    const enabled = vi.fn(async () => on)
    return { gate: { threshold: () => threshold, enabled } satisfies GapCutoff, enabled }
  }

  /**
   * A first socket of the server process resuming `gap` changes behind the head. The server
   * process answers access questions from the durable rows, as the Sync child does
   * (`sync-process.ts`); no access moves in the gap.
   */
  async function resumeFirst(
    gapCutoff: GapCutoff,
    accessAnswer: 'recorded-mark' | 'durable-rows' = 'durable-rows',
  ) {
    const t = await twoProcesses(everyone('s1', 's2', 's3'), { gapCutoff, accessAnswer })
    const cold = await t.connect(t.server, 'cold', BOB)
    const held = (await t.server.serving.identity()) as { feedId: string; epoch: string }
    const at = await t.writer.authority.cursor()
    t.server.serving.detach(cold.id)
    expect(t.server.serving.followsLog()).toBe(false)
    await t.commit(t.writer, 's1')
    await t.commit(t.writer, 's2')
    await t.commit(t.writer, 's3')
    const head = await t.writer.authority.cursor()
    const peer = new Peer('resumed')
    const routing = t.server.routingPrincipal(peer.id, BOB, 'member')
    t.server.serving.renegotiate(peer, feedPrincipalOf(routing), routing, { ...held, seq: at })
    await t.server.serving.admissionSettled()
    await t.delivered(t.server)
    return { t, peer, at, head, gap: head - at }
  }

  it('switch off: the first socket is handed the whole gap, whatever its size', async () => {
    const off = cutoff(1, false)
    const { peer, at, gap } = await resumeFirst(off.gate)
    expect(gap).toBe(3)
    expect(peer.received[0]?.type).toBe('feedResume')
    expect(peer.deltas()[0]?.fromSeq).toBe(at)
    expect(peer.rows().map((row) => row.entityId)).toEqual(['s1', 's2', 's3'])
    expect(off.enabled).toHaveBeenCalledTimes(1)
  })

  it('switch on, gap == threshold: resumes and is handed the gap; the switch is not read', async () => {
    const on = cutoff(3, true)
    const { peer, at, gap } = await resumeFirst(on.gate)
    expect(gap).toBe(3)
    expect(peer.received[0]?.type).toBe('feedResume')
    expect(peer.deltas()[0]?.fromSeq).toBe(at)
    expect(peer.rows().map((row) => row.entityId)).toEqual(['s1', 's2', 's3'])
    expect(on.enabled).not.toHaveBeenCalled()
  })

  it('switch on, gap == threshold + 1: a resync, framed from the head, with no row of the gap', async () => {
    const on = cutoff(2, true)
    const { t, peer, head, gap } = await resumeFirst(on.gate)
    expect(gap).toBe(3)
    expect(peer.received.map((m) => m.type)).toEqual(['feedResyncRequired'])
    expect(peer.received[0]).toMatchObject({
      type: 'feedResyncRequired',
      cause: 'authority-shed-load',
      reason: 'gap-too-large',
    })
    expect(peer.rows()).toEqual([])
    // The tail started at the head, not at the cursor: the gap is never read for it.
    expect(t.server.serving.logTail().position()).toBe(head)
    // Live delivery goes on from the head.
    await t.commit(t.writer, 's1')
    await t.wake()
    expect(peer.deltas()[0]?.fromSeq).toBe(head)
    expect(peer.rows().map((row) => row.entityId)).toEqual(['s1'])
  })

  // A process answering from its recorded-through mark (one that writes) cannot rule out a
  // move while the mark trails, so it answers as moved: a rescope, also a reload with no row
  // of the gap, as a refusal for retention is answered.
  it('switch on, past the threshold, a trailing recorded mark: a rescope, with no row of the gap', async () => {
    const on = cutoff(2, true)
    const { peer } = await resumeFirst(on.gate, 'recorded-mark')
    expect(peer.received.map((m) => m.type)).toEqual(['feedRescope'])
    expect(peer.rows()).toEqual([])
  })
})

/**
 * POD-7981 — WITH THE COLLAPSED DELTA ON, A RESUME PAST THE CUTOFF HEALS OVER HTTP. The
 * collapsed `/sync/delta` serves any gap up to its scan bound, so a socket resume behind by
 * more than the cutoff's threshold is neither handed the gap uncollapsed nor told to reload:
 * it is resumed at its own cursor and framed from the head, as a socket that joins a tail
 * already past its cursor is, and the client heals the gap over the collapsed delta. Past the
 * scan bound it is `gap-too-large`, as that delta would be; an access move in the gap
 * rescopes. Pinned at both edges of both bounds; with collapse off, POD-7979's block above
 * holds unchanged.
 */
describe('the collapsed delta at resume (POD-7981)', () => {
  const cutoff = (threshold: number, on: boolean) => {
    const enabled = vi.fn(async () => on)
    return { gate: { threshold: () => threshold, enabled } satisfies GapCutoff, enabled }
  }
  const collapse = (scanBound: number, on: boolean) => {
    const enabled = vi.fn(async () => on)
    return { gate: { scanBound: () => scanBound, enabled } satisfies DeltaCollapse, enabled }
  }

  /** A first socket of the server process resuming three changes behind the head. */
  async function resumeFirst(
    gapCutoff: GapCutoff,
    deltaCollapse: DeltaCollapse,
    accessAnswer: 'recorded-mark' | 'durable-rows' = 'durable-rows',
  ) {
    const t = await twoProcesses(everyone('s1', 's2', 's3'), {
      gapCutoff,
      deltaCollapse,
      accessAnswer,
    })
    const cold = await t.connect(t.server, 'cold', BOB)
    const held = (await t.server.serving.identity()) as { feedId: string; epoch: string }
    const at = await t.writer.authority.cursor()
    t.server.serving.detach(cold.id)
    await t.commit(t.writer, 's1')
    await t.commit(t.writer, 's2')
    await t.commit(t.writer, 's3')
    const head = await t.writer.authority.cursor()
    const peer = new Peer('resumed')
    const routing = t.server.routingPrincipal(peer.id, BOB, 'member')
    t.server.serving.renegotiate(peer, feedPrincipalOf(routing), routing, { ...held, seq: at })
    await t.server.serving.admissionSettled()
    await t.delivered(t.server)
    return { t, peer, at, head, gap: head - at }
  }

  it('gap == threshold: resumed and handed the gap as before; neither switch is read', async () => {
    const off = cutoff(3, true)
    const on = collapse(10, true)
    const { peer, at, gap } = await resumeFirst(off.gate, on.gate)
    expect(gap).toBe(3)
    expect(peer.received[0]).toMatchObject({ type: 'feedResume', seq: at })
    expect(peer.deltas()[0]?.fromSeq).toBe(at)
    expect(peer.rows().map((row) => row.entityId)).toEqual(['s1', 's2', 's3'])
    expect(on.enabled).not.toHaveBeenCalled()
    expect(off.enabled).not.toHaveBeenCalled()
  })

  it.each([
    ['on', true],
    ['off', false],
  ])('gap == threshold + 1 == scan bound, cutoff switch %s: resumed at its cursor, framed from the head, no row of the gap', async (_label, cutoffOn) => {
    const gate = cutoff(2, cutoffOn)
    const on = collapse(3, true)
    const { t, peer, at, head, gap } = await resumeFirst(gate.gate, on.gate)
    expect(gap).toBe(3)
    // Resumed, not refused: the client keeps its rows and heals `(at, head]` by cursor.
    expect(peer.received.map((m) => m.type)).toEqual(['feedResume'])
    expect(peer.received[0]).toMatchObject({ type: 'feedResume', seq: at })
    expect(peer.rows()).toEqual([])
    // The tail started at the head: the gap is never read for the socket.
    expect(t.server.serving.logTail().position()).toBe(head)
    expect(on.enabled).toHaveBeenCalledTimes(1)
    // The cutoff's own switch is not asked: the collapse decides.
    expect(gate.enabled).not.toHaveBeenCalled()
    // Live delivery goes on from the head: the first frame starts above the cursor.
    await t.commit(t.writer, 's1')
    await t.wake()
    expect(peer.deltas()[0]?.fromSeq).toBe(head)
    expect(peer.rows().map((row) => row.entityId)).toEqual(['s1'])
  })

  it('gap == scan bound + 1: gap-too-large, as the collapsed delta would answer', async () => {
    const gate = cutoff(1, false)
    const on = collapse(2, true)
    const { peer, gap } = await resumeFirst(gate.gate, on.gate)
    expect(gap).toBe(3)
    expect(peer.received.map((m) => m.type)).toEqual(['feedResyncRequired'])
    expect(peer.received[0]).toMatchObject({ reason: 'gap-too-large' })
    expect(peer.rows()).toEqual([])
  })

  it('past the threshold, an access move in the gap (a trailing mark answers moved): a rescope', async () => {
    const on = collapse(10, true)
    const { peer } = await resumeFirst(cutoff(2, true).gate, on.gate, 'recorded-mark')
    expect(peer.received.map((m) => m.type)).toEqual(['feedRescope'])
    expect(peer.rows()).toEqual([])
  })

  it('collapse off: the cutoff alone decides, exactly as POD-7979 left it', async () => {
    const off = collapse(10, false)
    const on = cutoff(2, true)
    const { peer } = await resumeFirst(on.gate, off.gate)
    expect(peer.received.map((m) => m.type)).toEqual(['feedResyncRequired'])
    expect(peer.received[0]).toMatchObject({ reason: 'gap-too-large' })
    expect(off.enabled).toHaveBeenCalledTimes(1)
  })
})
