/**
 * ONE FEED SOCKET PER BROWSER PROFILE (POD-7889), over two real kernel
 * assemblies on one IndexedDB: the first tab leads and dials `/feed`, the second
 * follows and its replica lives off the relay alone.
 */
import {
  type FeedBroadcastChannel,
  type FeedLockManager,
  type FeedSharePort,
  SharedFeedLink,
} from '@podium/client-core/live-connection'
import { asClientPrincipal } from '@podium/client-core/principal'
import {
  type FeedSinkPort,
  FeedSocket,
  type WebSocketLike,
} from '@podium/client-core/socket-transport'
import { actorUser, asUserId, IssueProjection } from '@podium/model'
import { CLIENT_WIRE_VERSION, encode, type ServerMessage, wireSchemaDigest } from '@podium/protocol'
import { IndexedDbSyncStore } from '@podium/sync/adapters/indexeddb'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type KernelAssembly, openKernelAssembly } from './kernelReplica'
import { makeIssue } from './test-issue'

const trpc = {} as unknown as Parameters<typeof openKernelAssembly>[0]['trpc']
const PRINCIPAL = JSON.stringify(['installation-a', 'alice'])

class FakeBroadcastChannel implements FeedBroadcastChannel {
  static readonly groups = new Map<string, Set<FakeBroadcastChannel>>()
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null
  readonly posted: unknown[] = []

  constructor(private readonly name: string) {
    const group = FakeBroadcastChannel.groups.get(name) ?? new Set()
    group.add(this)
    FakeBroadcastChannel.groups.set(name, group)
  }

  postMessage(message: unknown): void {
    this.posted.push(message)
    const data = structuredClone(message)
    for (const peer of FakeBroadcastChannel.groups.get(this.name) ?? []) {
      if (peer !== this) setTimeout(() => peer.onmessage?.({ data } as MessageEvent), 0)
    }
  }

  close(): void {
    FakeBroadcastChannel.groups.get(this.name)?.delete(this)
  }
}

/** First come leads; later tabs wait for good (enough for two tabs). */
function fakeLocks(): FeedLockManager {
  let held = false
  return {
    request: (_name, _options, callback) => {
      if (held) return new Promise<void>(() => {})
      held = true
      return Promise.resolve().then(() => callback({}))
    },
  }
}

class FakeSocket implements WebSocketLike {
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  send(): void {}
  close(): void {}
  recv(message: ServerMessage | Record<string, unknown>): void {
    this.onmessage?.({ data: encode(message as ServerMessage) })
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

describe('kernel replica cross-tab feed share', () => {
  let first: KernelAssembly | undefined
  let second: KernelAssembly | undefined
  const links: SharedFeedLink[] = []

  beforeEach(() => {
    localStorage.clear()
    FakeBroadcastChannel.groups.clear()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const request = new URL(url, 'http://localhost')
        if (request.pathname !== '/sync/delta') return syncResponse(0, [])
        return syncResponse(Number(request.searchParams.get('from') ?? 0), [], 'delta')
      }),
    )
  })

  afterEach(async () => {
    for (const link of links.splice(0)) link.dispose()
    await first?.dispose()
    await second?.dispose()
    vi.unstubAllGlobals()
  })

  /** Two tabs of one browser: a leader with a fake `/feed` socket, a follower without. */
  async function twoTabs(databaseName: string, factory: IDBFactory) {
    const options = {
      trpc,
      factory: factory as never,
      databaseName,
      evidence: { kind: 'single-account', principal: 'default' } as const,
      principal: PRINCIPAL,
      feedShare: null,
    }
    first = await openKernelAssembly(options)
    second = await openKernelAssembly(options)
    const locks = fakeLocks()
    const sockets: FakeSocket[] = []
    const share: FeedSharePort = {
      key: `${databaseName}:${PRINCIPAL}`,
      locks,
      createChannel: (name) => new FakeBroadcastChannel(name),
    }
    const linkFor = (feed: FeedSinkPort) => {
      const link = new SharedFeedLink({
        share,
        sink: feed,
        reports: { link: () => {}, skew: () => {} },
        onHealth: () => {},
        url: 'ws://podium.test/feed',
        createSocket: (sink, onHealth) =>
          new FeedSocket({
            url: 'ws://podium.test/feed',
            sink,
            onHealth,
            scheduleFeedTask: (task) => task(),
            makeSocket: () => {
              const socket = new FakeSocket()
              sockets.push(socket)
              return socket
            },
          }),
      })
      links.push(link)
      return link
    }
    const leader = linkFor(first.feed)
    leader.connect()
    await settle()
    const follower = linkFor(second.feed)
    follower.connect()
    await settle()
    expect(leader.role).toBe('leader')
    expect(follower.role).toBe('follower')
    expect(sockets).toHaveLength(1)
    const socket = sockets[0] as FakeSocket
    socket.onopen?.({})
    // No kind tokens: an advertisement would start a kind reload in both tabs.
    socket.recv({ type: 'welcome', clientId: 'feed' })
    await settle()
    expect(follower.connected).toBe(true)
    return { socket, sockets }
  }

  it('relays the leader socket frames into the follower replica', async () => {
    const factory = new IDBFactory()
    const databaseName = `kernel-cross-tab-${Date.now()}`
    const seeded = await IndexedDbSyncStore.open({
      factory: factory as never,
      databaseName,
      onDegraded: () => {},
    })
    seeded.viewFor(PRINCIPAL).cache.applyAtomic({
      operations: [],
      cursor: { feedId: 'feed-1', epoch: 'epoch-1', seq: 0 },
    })
    await seeded.settled()
    seeded.close()

    const { socket, sockets } = await twoTabs(databaseName, factory)
    if (first === undefined || second === undefined) throw new Error('tabs not open')
    const observer = second.createReplicaFn(asClientPrincipal(asUserId('alice'), 'installation-a'))
    const changed = vi.fn()
    const unsubscribe = observer.subscribeRows('issueProjections', changed)

    socket.recv({
      type: 'feedDelta',
      feedId: 'feed-1',
      epoch: 'epoch-1',
      fromSeq: 0,
      seq: 1,
      minAvailableSeq: 0,
      changes: [
        {
          seq: 1,
          entity: 'issueProjection',
          entityId: 'issue-1',
          op: 'upsert',
          // A row the socket's parser accepts: it quarantines a malformed one.
          value: issueRow('issue-1', 'from the first tab'),
        },
      ],
    })
    await vi.waitFor(() => {
      expect(observer.rows('issueProjections')).toEqual([
        expect.objectContaining({ id: 'issue-1', title: 'from the first tab' }),
      ])
    })
    await Promise.all([first.store.settled(), second.store.settled()])

    expect(changed).toHaveBeenCalled()
    // The follower never dialled.
    expect(sockets).toHaveLength(1)
    unsubscribe()
  })

  it('never applies a relayed frame above the follower cursor while it heals', async () => {
    const factory = new IDBFactory()
    const databaseName = `kernel-cross-tab-heal-${Date.now()}`
    // Once armed, each heal waits for the test to answer it, so relayed frames
    // land mid-heal. Before that a catch-up read answers at once with nothing.
    let armed = false
    const heals: string[] = []
    const gates = new Map<number, () => void>()
    const opened = (from: number) =>
      new Promise<void>((resolve) => {
        gates.set(from, resolve)
      })
    const waiting = new Map<number, Promise<void>>([
      [0, opened(0)],
      [4, opened(4)],
    ])
    const answers: Record<number, [number, string[]]> = {
      0: [3, ['heal-a', 'heal-b', 'heal-c']],
      4: [6, ['heal-e', 'heal-f']],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const request = new URL(url, 'http://localhost')
        if (request.pathname !== '/sync/delta') return syncResponse(0, [])
        const from = Number(request.searchParams.get('from'))
        if (!armed) return deltaResponse(from, from, [])
        heals.push(`from ${from}`)
        await waiting.get(from)
        const [to, ids] = answers[from] ?? [from, []]
        return deltaResponse(from, to, ids)
      }),
    )
    const { socket } = await twoTabs(databaseName, factory)
    if (first === undefined || second === undefined) throw new Error('tabs not open')
    const observer = second.createReplicaFn(asClientPrincipal(asUserId('alice'), 'installation-a'))
    const ids = () =>
      observer
        .rows('issueProjections')
        .map((row) => (row as { id: string }).id)
        .sort()
    await vi.waitFor(() => {
      expect(second?.progress.getSnapshot()).toMatchObject({ phase: 'ready', failure: null })
    })

    armed = true
    // Both tabs stand at 0. A frame from 2 is a gap: each heals from 0, and the
    // frames after it arrive while that heal is open.
    socket.recv(liveDelta(3, 'live-c'))
    await vi.waitFor(() => expect(heals.filter((h) => h === 'from 0')).toHaveLength(2))
    socket.recv(liveDelta(4, 'live-d'))
    socket.recv(liveDelta(6, 'live-f'))
    await settle()
    expect(ids()).toEqual([])

    // The heal reaches 3: the buffered frame from 3 applies, the one from 5 does
    // not (its fromSeq is not the cursor), and a second heal reads from 4.
    gates.get(0)?.()
    await vi.waitFor(() => {
      expect(ids()).toEqual(['heal-a', 'heal-b', 'heal-c', 'live-d'])
      expect(heals).toContain('from 4')
    })
    expect(ids()).not.toContain('live-f')

    gates.get(4)?.()
    await vi.waitFor(() => {
      expect(ids()).toEqual(['heal-a', 'heal-b', 'heal-c', 'heal-e', 'heal-f', 'live-d'])
    })
    await Promise.all([first.store.settled(), second.store.settled()])
  })

  it('relays a rescope eviction into the follower replica', async () => {
    const factory = new IDBFactory()
    const databaseName = `kernel-cross-tab-rescope-${Date.now()}`
    const initiallyVisible = [
      {
        seq: 1,
        entity: 'issueProjection',
        entityId: 'revoked-issue',
        op: 'upsert' as const,
        value: issueRow('revoked-issue', 'visible before rescope'),
      },
    ]
    // The server's answer before and after the rights change, whichever tab asks.
    let revoked = false
    let snapshotsAfter = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const request = new URL(url, 'http://localhost')
        if (request.pathname === '/sync/delta')
          return syncResponse(Number(request.searchParams.get('from')), [], 'delta')
        if (!revoked) return syncResponse(1, initiallyVisible)
        snapshotsAfter += 1
        return syncResponse(2, [])
      }),
    )
    const { socket } = await twoTabs(databaseName, factory)
    if (first === undefined || second === undefined) throw new Error('tabs not open')

    const firstObserver = first.createReplicaFn(
      asClientPrincipal(asUserId('alice'), 'installation-a'),
    )
    const secondObserver = second.createReplicaFn(
      asClientPrincipal(asUserId('alice'), 'installation-a'),
    )
    await vi.waitFor(() => {
      expect(firstObserver.rows('issueProjections')).toHaveLength(1)
      expect(secondObserver.rows('issueProjections')).toHaveLength(1)
      expect(first?.progress.getSnapshot()).toMatchObject({ phase: 'ready', failure: null })
      expect(second?.progress.getSnapshot()).toMatchObject({ phase: 'ready', failure: null })
    })

    revoked = true
    socket.recv({
      type: 'feedRescope',
      feedId: 'feed-1',
      epoch: 'epoch-1',
      seq: 2,
      cause: 'rights-changed',
    })
    await vi.waitFor(() => {
      // Each tab pulled its own replacement: the follower's came off the relay.
      expect(snapshotsAfter).toBeGreaterThanOrEqual(2)
      expect(
        first?.store.viewFor(PRINCIPAL).cache.readRow('issueProjection', 'revoked-issue'),
      ).toBeUndefined()
      expect(
        second?.store.viewFor(PRINCIPAL).cache.readRow('issueProjection', 'revoked-issue'),
      ).toBeUndefined()
      expect(firstObserver.rows('issueProjections')).toEqual([])
      expect(secondObserver.rows('issueProjections')).toEqual([])
      expect(first?.progress.getSnapshot()).toMatchObject({ phase: 'ready', failure: null })
      expect(second?.progress.getSnapshot()).toMatchObject({ phase: 'ready', failure: null })
    })
  })
})

function issueRow(id: string, title: string) {
  return IssueProjection.parse({
    ...makeIssue({ id, title }),
    repoId: 'repo-a',
    createdBy: { actor: actorUser(asUserId('alice')), onBehalfOf: asUserId('alice') },
    owner: 'alice',
    visibility: 'personal',
    description: { value: '' },
  })
}

function change(seq: number, id: string) {
  return {
    seq,
    entity: 'issueProjection',
    entityId: id,
    op: 'upsert' as const,
    value: issueRow(id, id),
  }
}

/** One live frame ending at `seq` (from `seq - 1`), as the feed socket carries it. */
function liveDelta(seq: number, id: string) {
  return {
    type: 'feedDelta' as const,
    feedId: 'feed-1',
    epoch: 'epoch-1',
    fromSeq: seq - 1,
    seq,
    minAvailableSeq: 0,
    changes: [change(seq, id)],
  }
}

/** An HTTP heal from `fromSeq` to `seq`, one row per step. */
function deltaResponse(fromSeq: number, seq: number, ids: string[]): Response {
  const values = [
    {
      type: 'syncMeta',
      kindTokens: {},
      formatVersion: 1,
      mode: 'delta',
      transferId: 'heal',
      feedId: 'feed-1',
      epoch: 'epoch-1',
      fromSeq,
      seq,
      minAvailableSeq: 0,
      wireVersion: CLIENT_WIRE_VERSION,
      wireSchemaDigest: wireSchemaDigest(),
    },
    ...ids.map((id, i) => ({
      type: 'feedDelta',
      feedId: 'feed-1',
      epoch: 'epoch-1',
      fromSeq: fromSeq + i,
      seq: fromSeq + i + 1,
      minAvailableSeq: 0,
      changes: [change(fromSeq + i + 1, id)],
    })),
    { type: 'syncComplete', transferId: 'heal', seq, records: ids.length, rows: ids.length },
  ]
  return new Response(values.map((v) => `${JSON.stringify(v)}\n`).join(''), {
    headers: { 'content-type': 'application/x-ndjson' },
  })
}

function syncResponse(
  seq: number,
  changes: unknown[],
  mode: 'snapshot' | 'delta' = 'snapshot',
): Response {
  const values = [
    {
      type: 'syncMeta',
      kindTokens: {},
      formatVersion: 1,
      mode,
      transferId: 'test',
      feedId: 'feed-1',
      epoch: 'epoch-1',
      seq,
      minAvailableSeq: 0,
      wireVersion: CLIENT_WIRE_VERSION,
      wireSchemaDigest: wireSchemaDigest(),
      ...(mode === 'snapshot' ? { totalRows: changes.length } : { fromSeq: seq }),
    },
    ...(mode === 'snapshot'
      ? [
          {
            type: 'feedBootstrap',
            feedId: 'feed-1',
            epoch: 'epoch-1',
            fromSeq: 0,
            seq,
            minAvailableSeq: 0,
            changes,
            last: true,
          },
        ]
      : []),
    {
      type: 'syncComplete',
      transferId: 'test',
      seq,
      records: mode === 'snapshot' ? 1 : 0,
      rows: changes.length,
    },
  ]
  return new Response(values.map((v) => JSON.stringify(v) + '\n').join(''), {
    headers: { 'content-type': 'application/x-ndjson' },
  })
}
