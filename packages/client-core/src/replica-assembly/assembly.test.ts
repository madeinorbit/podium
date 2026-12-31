import { actorUser, asMutationId, asSessionId, asUserId, type MutationId } from '@podium/model'
import { CLIENT_WIRE_VERSION, type FeedDeltaMessage, SYNC_CONTENT_TYPE } from '@podium/protocol'
import { IndexedDbBusyError, IndexedDbSyncStore } from '@podium/sync/adapters/indexeddb'
import { Outbox as KernelOutbox, type OutboxSubmitOutcome } from '@podium/sync/outbox'
import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'
import { createAccountEraser, createSingleServerAccounts } from '../accounts'
import { asClientPrincipal } from '../principal'
import { preparePrincipalNamespace, principalKeyPrefix, type StorageApi } from '../replica'
import { outboxCommandFor } from '../runtime-root/outbox/wiring'
import { createMemoryTranscriptBackend } from '../transcript-store'
import type { DeviceStorage } from '../ui/device-storage'
import { openLegacyDeviceKeys } from '../ui/draft-storage'
import { UiPersistence } from '../ui/persistence'
import { UiStore } from '../ui/ui-store'
import { createMemoryRouterWindow, createRouter } from '../ui-state'
import { emptyWorkspace, openTab } from '../values'
import { openReplicaAssembly, type ReplicaAssembly } from './assembly'
import { SyncProgressStore } from './progress'

const principal = JSON.stringify(['installation-a', 'alice'])
const prefix = 'test.replica'
function device(): StorageApi & { keys(): string[] } {
  const data = new Map<string, string>()
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
    keys: () => [...data.keys()],
  }
}
const openStore = () =>
  IndexedDbSyncStore.open({ factory: new IDBFactory() as never, onDegraded: () => {} })
const httpSync = {
  origin: 'https://sync.test',
  streamingFetch: { fetch: async () => new Response(null, { status: 500 }) },
}

const cursor = { feedId: 'feed-1', epoch: 'epoch-1', seq: 10 }
function syncResponse(records: unknown[]): Response {
  return new Response(records.map((record) => JSON.stringify(record) + '\n').join(''), {
    headers: { 'content-type': SYNC_CONTENT_TYPE },
  })
}
const syncMeta = {
  type: 'syncMeta',
  kindTokens: {},
  formatVersion: 1,
  wireVersion: CLIENT_WIRE_VERSION,
  wireSchemaDigest: '0123456789abcdef',
  transferId: 'transfer-1',
  minAvailableSeq: 0,
  ...cursor,
}

it('keeps diagnostic failures outside replica admission and durable cleanup', async () => {
  const storage = device()
  const phases: string[] = []
  const assembly = await openReplicaAssembly({
    api: {} as never,
    principal,
    openStore,
    settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
    httpSync,
    onBootPhase(phase) {
      phases.push(phase)
      throw new Error('unavailable diagnostic sink')
    },
  })
  try {
    expect(assembly.principal).toEqual({ userId: 'alice', syncBoundaryId: 'installation-a' })
    expect(phases).toContain('store-open.end')
    expect(phases).toContain('kernel-create.end')
    await expect(assembly.settled()).resolves.toBeUndefined()
  } finally {
    await assembly.dispose()
  }
})

describe('shared replica reconnect recovery', () => {
  it('removes browser connectivity listeners if opening the assembly fails', async () => {
    const storage = device()
    const dom = new EventTarget()
    const added = vi.spyOn(dom, 'addEventListener')
    const removed = vi.spyOn(dom, 'removeEventListener')
    const progress = new SyncProgressStore()
    vi.spyOn(progress, 'begin').mockImplementation(() => {
      throw new Error('assembly initialization failed')
    })
    vi.stubGlobal('window', dom)
    try {
      await expect(
        openReplicaAssembly({
          api: {} as never,
          principal,
          openStore,
          settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
          httpSync,
          createProgress: () => progress,
        }),
      ).rejects.toThrow('assembly initialization failed')
      const listeners = added.mock.calls.filter(([type]) => type === 'online' || type === 'offline')
      expect(listeners).toHaveLength(2)
      for (const [type, listener] of listeners) expect(removed).toHaveBeenCalledWith(type, listener)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    new TypeError('NetworkError when attempting to fetch resource. (NS_ERROR_OFFLINE)'),
    new DOMException('NS_ERROR_OFFLINE', 'AbortError'),
  ])('settles a Firefox fetch failure offline before its offline event: %s', async (failure) => {
    const storage = device()
    const dom = new EventTarget()
    let online = true
    vi.stubGlobal('window', dom)
    vi.stubGlobal('navigator', {
      get onLine() {
        return online
      },
    })
    const instance = {
      collection: 'issueDescription.ofIssue',
      args: { issueId: 'unopened' },
      part: 'main' as const,
    }
    let failCollection = true
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const collection = url.endsWith('/sync/collections')
      if (collection && failCollection) {
        expect(init.signal?.aborted).toBe(false)
        // Firefox can fail the request while the feed still appears live and
        // before the browser has delivered the offline event.
        online = false
        throw failure
      }
      return syncResponse([
        { ...syncMeta, mode: 'snapshot', totalRows: 0 },
        ...(collection
          ? [{ type: 'collectionComplete', ...cursor, instances: [instance] }]
          : [
              {
                type: 'feedBootstrap',
                ...cursor,
                fromSeq: 0,
                minAvailableSeq: 0,
                changes: [],
                last: true,
              },
            ]),
        { type: 'syncComplete', transferId: syncMeta.transferId, seq: 10, records: 1, rows: 0 },
      ])
    })
    let assembly: ReplicaAssembly | undefined
    try {
      assembly = await openReplicaAssembly({
        api: {} as never,
        principal,
        openStore,
        settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
        httpSync: { origin: 'https://sync.test', streamingFetch: { fetch } },
      })
      assembly.feed.connected(false)
      const progress = assembly.progress
      await vi.waitFor(() => expect(progress.getSnapshot().phase).toBe('ready'))
      const loader = assembly.replica.loader?.()
      if (!loader) throw new Error('assembly did not attach its collection loader')
      const connections: boolean[] = []
      loader.subscribe((change) => {
        if (change === 'connection') connections.push(loader.online)
      })
      loader.request([instance], 'visible')
      await loader.flush()
      expect(loader.online).toBe(false)
      expect(loader.status(instance)).toBe('offline')
      expect(loader.wasRefused(instance)).toBe(false)
      expect(connections).toEqual([false])
      await loader.flush()
      expect(fetch).toHaveBeenCalledTimes(2)

      failCollection = false
      online = true
      dom.dispatchEvent(new Event('online'))
      await loader.flush()
      // A failed fetch waits one retry interval before asking again.
      await vi.waitFor(() => expect(loader.status(instance)).toBe('complete'), { timeout: 3_000 })
      expect(fetch).toHaveBeenCalledTimes(3)
      expect(connections).toEqual([false, true])

      dom.dispatchEvent(new Event('offline'))
      expect(loader.online).toBe(true) // The event alone is not connectivity evidence.
      online = false
      dom.dispatchEvent(new Event('offline'))
      expect(loader.online).toBe(false)
      expect(connections.at(-1)).toBe(false)
      await assembly.dispose()
      const count = connections.length
      online = true
      dom.dispatchEvent(new Event('online'))
      expect(connections).toHaveLength(count)
    } finally {
      await assembly?.dispose()
      vi.unstubAllGlobals()
    }
  })

  it.each([
    'read-failed',
    'compressor-failed',
    'deadline',
    'server-shutdown',
    'missing-complete',
  ])('recovers from %s without leaving a connected replica offline', async (reason) => {
    const storage = device()
    const delta: FeedDeltaMessage = {
      type: 'feedDelta',
      ...cursor,
      fromSeq: 10,
      seq: 11,
      minAvailableSeq: 0,
      changes: [],
    }
    const replies = [
      syncResponse([
        { ...syncMeta, mode: 'snapshot', totalRows: 0 },
        {
          type: 'feedBootstrap',
          ...cursor,
          fromSeq: 0,
          minAvailableSeq: 0,
          changes: [],
          last: true,
        },
        { type: 'syncComplete', transferId: syncMeta.transferId, seq: 10, records: 1, rows: 0 },
      ]),
      syncResponse([
        { ...syncMeta, mode: 'delta', fromSeq: 10, seq: 11 },
        delta,
        ...(reason === 'missing-complete'
          ? []
          : [{ type: 'syncError', transferId: syncMeta.transferId, reason }]),
      ]),
      syncResponse([
        { ...syncMeta, mode: 'delta', fromSeq: 11, seq: 11 },
        { type: 'syncComplete', transferId: syncMeta.transferId, seq: 11, records: 0, rows: 0 },
      ]),
    ]
    const fetch = vi.fn(async () => {
      const reply = replies.shift()
      if (!reply) throw new Error('unexpected sync request')
      return reply
    })
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore,
      settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
      httpSync: { origin: 'https://sync.test', streamingFetch: { fetch } },
    })
    try {
      assembly.feed.connected(false)
      await vi.waitFor(() => expect(assembly.progress.getSnapshot().phase).toBe('ready'))
      assembly.feed.disconnected()
      expect(assembly.progress.getSnapshot().phase).toBe('offline')
      assembly.feed.connected(false)
      await vi.waitFor(() => expect(assembly.progress.getSnapshot().failure).toBe(reason))
      // The failed range's durable prefix remains resumable. Socket recovery
      // must start a new walk instead of keeping the feed permanently stopped.
      expect(assembly.feed.helloFields()).toEqual({ feedCursor: { ...cursor, seq: 11 } })
      assembly.feed.disconnected()
      assembly.feed.connected(false)
      await vi.waitFor(() =>
        expect(assembly.progress.getSnapshot()).toMatchObject({
          phase: 'ready',
          blocking: false,
          error: null,
          failure: null,
        }),
      )
      expect(fetch).toHaveBeenCalledTimes(3)
      assembly.feed.frame({ ...delta, fromSeq: 11, seq: 12 })
      await vi.waitFor(() =>
        expect(assembly.feed.helloFields()).toEqual({
          feedCursor: { ...cursor, seq: 12 },
        }),
      )
      expect(assembly.progress.getSnapshot().phase).toBe('ready')
    } finally {
      await assembly.dispose()
    }
  })

  it('loads afresh when the catch-up holds a record it cannot read (POD-9552)', async () => {
    // A device away since before a record's shape changed: the log still holds the old shape.
    const storage = device()
    const load = (seq: number) =>
      syncResponse([
        { ...syncMeta, mode: 'snapshot', seq, totalRows: 0 },
        {
          type: 'feedBootstrap',
          ...cursor,
          fromSeq: 0,
          seq,
          minAvailableSeq: 0,
          changes: [],
          last: true,
        },
        { type: 'syncComplete', transferId: syncMeta.transferId, seq, records: 1, rows: 0 },
      ])
    const old = { seq: 11, entity: 'session', entityId: 's', op: 'upsert', value: { title: 'old' } }
    const fetch = vi.fn(async (url: string) => {
      if (!url.includes('/sync/delta')) return load(fetch.mock.calls.length === 1 ? 10 : 12)
      return syncResponse([
        { ...syncMeta, mode: 'delta', fromSeq: 10, seq: 12 },
        { type: 'feedDelta', ...cursor, fromSeq: 10, seq: 12, minAvailableSeq: 0, changes: [old] },
        { type: 'syncComplete', transferId: syncMeta.transferId, seq: 12, records: 1, rows: 1 },
      ])
    })
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore,
      settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
      httpSync: { origin: 'https://sync.test', streamingFetch: { fetch } },
    })
    try {
      assembly.feed.connected(false)
      await vi.waitFor(() => expect(assembly.progress.getSnapshot().phase).toBe('ready'))
      assembly.feed.disconnected()
      assembly.feed.connected(false)
      await vi.waitFor(() =>
        expect(assembly.feed.helloFields()).toEqual({ feedCursor: { ...cursor, seq: 12 } }),
      )
      await vi.waitFor(() =>
        expect(assembly.progress.getSnapshot()).toMatchObject({ phase: 'ready', error: null }),
      )
      expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        '/sync/bootstrap',
        '/sync/delta',
        '/sync/bootstrap',
      ])
    } finally {
      await assembly.dispose()
    }
  })

  it.each([
    ['expired credentials', 401, 'auth', 'http-401'],
    ['malformed content', 200, 'format', 'invalid-json'],
  ] as const)('keeps %s stopped across reconnects', async (_label, status, error, failure) => {
    const storage = device()
    const fetch = vi.fn(
      async () =>
        new Response(status === 200 ? 'bad-json\n' : null, {
          status,
          headers: { 'content-type': SYNC_CONTENT_TYPE },
        }),
    )
    const expired = vi.fn()
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore,
      settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
      httpSync: { origin: 'https://sync.test', streamingFetch: { fetch } },
      onAuthExpired: expired,
    })
    try {
      assembly.feed.connected(false)
      await vi.waitFor(() =>
        expect(assembly.progress.getSnapshot()).toMatchObject({
          phase: 'error',
          blocking: true,
          error,
          failure,
        }),
      )
      assembly.feed.disconnected()
      assembly.feed.connected(false)
      assembly.feed.frame({
        type: 'feedResyncRequired',
        feedId: cursor.feedId,
        epoch: cursor.epoch,
        cause: 'authority-shed-load',
      })
      expect(fetch).toHaveBeenCalledOnce()
      expect(expired).toHaveBeenCalledTimes(error === 'auth' ? 1 : 0)
      expect(assembly.progress.getSnapshot()).toMatchObject({ phase: 'error', error, failure })
    } finally {
      await assembly.dispose()
    }
  })
})

describe('shared replica storage lifecycle', () => {
  it('says that another page holds the storage, not that the browser refuses it (POD-9596)', async () => {
    const storage = device()
    const store = await openStore()
    vi.spyOn(store, 'durability').mockReturnValue('unavailable')
    await expect(
      openReplicaAssembly({
        api: {} as never,
        principal,
        openStore: async (onDegraded) => {
          onDegraded({
            mode: 'unavailable',
            cause: 'unavailable',
            error: new IndexedDbBusyError(20_000),
          })
          return store
        },
        settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
        evidence: { kind: 'single-account', principal },
        httpSync,
      }),
    ).rejects.toMatchObject({ failure: { kind: 'replica-busy' } })
  })

  it('refuses unavailable private storage and closes the opened store', async () => {
    const storage = device()
    const store = await openStore()
    vi.spyOn(store, 'durability').mockReturnValue('degraded-memory')
    const close = vi.spyOn(store, 'close')
    await expect(
      openReplicaAssembly({
        api: {} as never,
        principal,
        openStore: async () => store,
        settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
        evidence: { kind: 'single-account', principal },
        httpSync,
      }),
    ).rejects.toMatchObject({ failure: { kind: 'replica-blocked' } })
    expect(close).toHaveBeenCalledOnce()
  })

  it('keeps cleanup pending if the namespace cannot actually be erased', async () => {
    const storage = device()
    const stale = JSON.stringify(['installation-a', 'bob'])
    storage.setItem(`${principalKeyPrefix(prefix, stale)}.ui-state.v1`, 'private data')
    vi.spyOn(storage, 'removeItem').mockImplementation(() => {
      throw new Error('remove denied')
    })
    const complete = vi.fn(async () => {})
    await expect(
      openReplicaAssembly({
        api: {} as never,
        principal,
        openStore,
        settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
        httpSync,
        pendingPrincipalCleanups: [{ principal: stale, complete }],
      }),
    ).rejects.toMatchObject({ failure: { kind: 'replica-blocked' } })
    expect(complete).not.toHaveBeenCalled()
  })

  it('erases only the acting principal and prevents a delayed feed or retry from restoring it', async () => {
    const storage = device()
    const other = `${principalKeyPrefix(prefix, 'bob')}.ui-state.v1`
    storage.setItem(other, 'other account')
    const fetch = vi.fn(async () => new Response(null, { status: 500 }))
    const flush = vi.fn(async () => {})
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore,
      settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix, flush },
      httpSync: { origin: 'https://sync.test', streamingFetch: { fetch } },
    })
    try {
      storage.setItem(`${principalKeyPrefix(prefix, principal)}.ui-state.v1`, 'private data')
      await assembly.erasePrincipalData()
      assembly.feed.connected(false)
      assembly.progress.retry()
      expect(fetch).not.toHaveBeenCalled()
      expect(storage.getItem(other)).toBe('other account')
      expect(
        storage.keys().some((key) => key.startsWith(principalKeyPrefix(prefix, principal))),
      ).toBe(false)
      expect(flush).toHaveBeenCalled()
    } finally {
      await assembly.dispose()
    }
  })
})

/**
 * CONFIRMATION ACROSS A RELOAD (POD-6277, ADR 12). The outbox and the replica
 * share one store; what the persisted cursor already covers retires when the
 * assembly opens, and what it does not keeps painting until the replica catches up.
 */
describe('shared replica write confirmation', () => {
  const LEGACY_CLEAR = asMutationId('mut-nulldisk-clear')
  const COVERED = asMutationId('mut-covered')
  const AHEAD = asMutationId('mut-ahead')
  const receipts: Record<string, number | undefined> = {
    [LEGACY_CLEAR]: undefined,
    [COVERED]: 9,
    [AHEAD]: 12,
  }

  /** One IndexedDB the "reload" reopens. */
  function persistentDevice() {
    const idb = new IDBFactory()
    return {
      storage: device(),
      openStore: () => IndexedDbSyncStore.open({ factory: idb as never, onDegraded: () => {} }),
    }
  }

  /** The first session: bootstrap the replica to seq 10, then close it. */
  async function bootstrapTo10(dev: ReturnType<typeof persistentDevice>): Promise<void> {
    const replies = [
      syncResponse([
        { ...syncMeta, mode: 'snapshot', totalRows: 0 },
        {
          type: 'feedBootstrap',
          ...cursor,
          fromSeq: 0,
          minAvailableSeq: 0,
          changes: [],
          last: true,
        },
        { type: 'syncComplete', transferId: syncMeta.transferId, seq: 10, records: 1, rows: 0 },
      ]),
    ]
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore: dev.openStore,
      settings: { storage: dev.storage, enumerateKeys: dev.storage.keys, basePrefix: prefix },
      httpSync: {
        origin: 'https://sync.test',
        streamingFetch: {
          fetch: async () => replies.shift() ?? new Response(null, { status: 500 }),
        },
      },
    })
    assembly.feed.connected(false)
    await vi.waitFor(() => expect(assembly.feed.helloFields()).toEqual({ feedCursor: cursor }))
    await assembly.dispose()
  }

  /**
   * Entries a previous build left `applied` in the durable outbox: the stranded
   * nulldisk clear (no receipt, as older builds wrote it), one whose receipt the
   * persisted cursor covers, and one ahead of it (the reply landed, the frame did not).
   */
  const legacyLayoutClear = (() => {
    const command = outboxCommandFor('layoutClear')
    if (command === undefined) throw new Error('layout.clear is no longer drained')
    return command
  })()

  async function leaveApplied(dev: ReturnType<typeof persistentDevice>): Promise<void> {
    const store = await dev.openStore()
    const kernel = await KernelOutbox.open({
      store: store.viewFor(principal).outbox,
      principal: 'alice',
      submit: {
        submit: async (envelope): Promise<OutboxSubmitOutcome> => {
          const seq = receipts[envelope.mutationId]
          return seq === undefined
            ? { kind: 'applied' }
            : { kind: 'applied', receipt: { feedId: cursor.feedId, epoch: cursor.epoch, seq } }
        },
      },
      now: () => 1_000,
      maxAgeMs: 14 * 24 * 60 * 60 * 1000,
      newMutationId: () => asMutationId('unused'),
      onStoreUnreadable: (error) => {
        throw error
      },
    })
    for (const mutationId of [LEGACY_CLEAR, COVERED, AHEAD]) {
      await kernel.enqueue({
        mutationId,
        // An older build's spelling: the retired `layout.clear` (LEGACY, POD-6404).
        command: legacyLayoutClear,
        input: { keys: ['folder.nulldisk'] },
        partitionKey: 'layout',
        attribution: { actor: actorUser(asUserId('alice')), onBehalfOf: asUserId('alice') },
      })
    }
    await kernel.drain()
    expect(kernel.all().map((record) => record.state)).toEqual(['applied', 'applied', 'applied'])
    await store.settled()
    store.close()
  }

  function awaitingIds(
    assembly: Awaited<ReturnType<typeof openReplicaAssembly>>,
  ): () => MutationId[] {
    const outbox = assembly.createOutboxFn({
      api: {} as never,
      replica: assembly.replica,
      notices: { error: () => {}, info: () => {} } as never,
      isOnline: () => false,
    })
    return () => outbox.awaiting().map((entry) => entry.mutationId)
  }

  it('reload: retires what the persisted cursor covers at open, the stranded nulldisk clear included', async () => {
    const dev = persistentDevice()
    await bootstrapTo10(dev)
    await leaveApplied(dev)

    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore: dev.openStore,
      settings: { storage: dev.storage, enumerateKeys: dev.storage.keys, basePrefix: prefix },
      httpSync,
    })
    try {
      // Before any network: the receipt at 9 and the receipt-less clear are covered
      // by the cursor at 10; the receipt at 12 keeps painting.
      expect(awaitingIds(assembly)()).toEqual([AHEAD])
    } finally {
      await assembly.dispose()
    }
  })

  it('reload between reply and frame: a receipt above the persisted cursor keeps painting and retires on catch-up', async () => {
    const dev = persistentDevice()
    await bootstrapTo10(dev)
    await leaveApplied(dev)

    const replies = [
      syncResponse([
        { ...syncMeta, mode: 'delta', fromSeq: 10, seq: 10 },
        { type: 'syncComplete', transferId: syncMeta.transferId, seq: 10, records: 0, rows: 0 },
      ]),
    ]
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore: dev.openStore,
      settings: { storage: dev.storage, enumerateKeys: dev.storage.keys, basePrefix: prefix },
      httpSync: {
        origin: 'https://sync.test',
        streamingFetch: {
          fetch: async () => replies.shift() ?? new Response(null, { status: 500 }),
        },
      },
    })
    try {
      const awaiting = awaitingIds(assembly)
      assembly.feed.connected(false)
      await vi.waitFor(() => expect(assembly.progress.getSnapshot().phase).toBe('ready'))
      // Seq 11 is still below the receipt.
      assembly.feed.frame({
        type: 'feedDelta',
        ...cursor,
        fromSeq: 10,
        seq: 11,
        minAvailableSeq: 0,
        changes: [],
      })
      await vi.waitFor(() =>
        expect(assembly.feed.helloFields()).toEqual({ feedCursor: { ...cursor, seq: 11 } }),
      )
      expect(awaiting()).toEqual([AHEAD])
      // The watermark at 12 reaches it: retired in that same commit.
      assembly.feed.frame({
        type: 'feedDelta',
        ...cursor,
        fromSeq: 11,
        seq: 12,
        minAvailableSeq: 0,
        changes: [],
      })
      await vi.waitFor(() => expect(awaiting()).toEqual([]))
      expect(assembly.feed.helloFields()).toEqual({ feedCursor: { ...cursor, seq: 12 } })
    } finally {
      await assembly.dispose()
    }
  })
})

describe('chat history database (POD-5801)', () => {
  it('releases the entity store and preserves the boot error when async transcript close fails', async () => {
    const storage = device()
    const store = await openStore()
    const close = vi.spyOn(store, 'close')
    const transcriptClose = vi.fn(async () => {
      throw new Error('native close failed')
    })
    await expect(
      openReplicaAssembly({
        api: {} as never,
        principal,
        openStore: async () => store,
        settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
        httpSync,
        transcripts: {
          open: async () => ({ ...createMemoryTranscriptBackend(), close: transcriptClose }),
          erase: async () => {},
          whenIdle: () => () => {},
        },
        createProgress() {
          throw new Error('boot failed')
        },
      }),
    ).rejects.toThrow('boot failed')
    expect(transcriptClose).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  function databases() {
    const opened = new Map<string, ReturnType<typeof createMemoryTranscriptBackend>>()
    const erased: string[] = []
    return {
      opened,
      erased,
      port: {
        open: async (who: string) => {
          const backend = createMemoryTranscriptBackend()
          opened.set(who, backend)
          return backend
        },
        erase: async (who: string) => void erased.push(who),
        whenIdle: () => () => {},
      },
    }
  }

  it('deletes the old chat keys unread, opens one database per user, and erases it on sign-out', async () => {
    const storage = device()
    const legacy = [
      `${principalKeyPrefix(prefix, principal)}.transcript-window.v2.s1`,
      `${principalKeyPrefix(prefix, principal)}.transcripts-index.v2`,
      `${principalKeyPrefix(prefix, 'bob')}.transcripts.v1`,
    ]
    for (const key of legacy) storage.setItem(key, '{"items":[]}')
    const kept = `${principalKeyPrefix(prefix, 'bob')}.ui-state.v1`
    storage.setItem(kept, 'bob settings')
    const transcripts = databases()
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore,
      settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
      httpSync,
      transcripts: transcripts.port,
    })
    try {
      expect(storage.keys().filter((key) => key.includes('.transcript'))).toEqual([])
      expect(storage.getItem(kept)).toBe('bob settings')
      expect([...transcripts.opened.keys()]).toEqual([principal])
      expect(assembly.replica.transcripts).toBeDefined()
      await assembly.transcripts!.put('s1', {
        upsert: [{ id: 'a', seq: 0, json: '{"id":"a","role":"user","text":"hi"}' }],
      })
      await assembly.erasePrincipalData()
      expect(transcripts.opened.get(principal)!.erased).toBe(true)
    } finally {
      await assembly.dispose()
    }
  })
})

/**
 * SIGN-OUT WHILE THE SCREEN IS STILL MOUNTED (POD-6908). Web sign-out starts the
 * erase before React has unmounted the app, so the app's own teardown runs while
 * the erase awaits IndexedDB: an open session pane leaves the screen document
 * dirty and the provider's unmount flushes it, and the drafts store writes its
 * blob. Both write under the principal's root, between the namespace removal and
 * the emptiness check — which then refused the sign-out ("principal settings
 * could not be erased"), or, landing after the check, left the person's data
 * behind.
 */
describe('sign-out with a live screen', () => {
  function mountedScreen(device: DeviceStorage) {
    const router = createRouter({ win: createMemoryRouterWindow() })
    const ui = new UiStore({
      api: {} as never,
      hub: { reportTabRelease: () => {} } as never,
      notices: { error: () => {}, info: () => {} },
      keys: { get: () => null, set: () => {}, subscribe: () => () => {} },
      router,
      repositories: () => [],
      isVisible: () => true,
    })
    const drafts = openLegacyDeviceKeys(device)
    const persistence = new UiPersistence(ui, device, drafts, {
      isVisible: () => true,
      subscribe: () => () => {},
    })
    return {
      ui,
      drafts,
      persistence,
      close() {
        persistence.stopSaving()
        router.dispose()
        ui.dispose()
      },
    }
  }

  it('erases everything although the unmounting screen writes during the erase', async () => {
    const storage = device()
    const store = await openStore()
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore: async () => store,
      settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
      httpSync,
    })
    const root = principalKeyPrefix(prefix, principal)
    const owned = () => storage.keys().filter((key) => key.startsWith(`${root}.`))
    const session = asSessionId('alp-1')
    const screen = mountedScreen(assembly.replica.deviceStorage())
    try {
      // The person's private session, open in a pane and persisted.
      screen.persistence.start()
      screen.ui.patch({
        workspaces: {
          'wt:/repo': openTab(emptyWorkspace('wt:/repo'), session, { permanent: true }),
        },
      })
      screen.ui.setDockVisibleSession(session)
      await screen.persistence.flush()
      expect(storage.getItem(`${root}.ui.v1`)).toContain('alp-1')
      // The app unmounts while IndexedDB is being erased: the pane lets go of
      // its session, the provider flushes the screen, the drafts store saves.
      const eraseRows = store.erasePrincipal.bind(store)
      vi.spyOn(store, 'erasePrincipal').mockImplementation(async (who) => {
        screen.ui.setDockVisibleSession(null)
        screen.persistence.stopSaving()
        screen.drafts.set('podium.drafts.v1', JSON.stringify({ [session]: { text: 'half' } }))
        return eraseRows(who)
      })

      await expect(assembly.erasePrincipalData()).resolves.toBeUndefined()
      expect(owned()).toEqual([])

      // A writer that is later still finds the namespace closed.
      screen.ui.setDockVisibleSession(session)
      screen.persistence.start()
      await screen.persistence.flush()
      screen.drafts.set('podium.drafts.v1', JSON.stringify({ [session]: { text: 'later' } }))
      expect(owned()).toEqual([])
    } finally {
      screen.close()
      await assembly.dispose()
    }
  })

  // POD-6910: the server ended this person's sign-in (they were removed, or this
  // device was signed out from elsewhere) while one of their sessions is open in
  // a pane. The client takes the refused-account route: the accounts layer
  // removes that principal through the account eraser, which seals the
  // namespace before the unmounting screen's last writes can land.
  it('a removal while a session pane is open erases cleanly through the refused-account route', async () => {
    const storage = device()
    const store = await openStore()
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore: async () => store,
      settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
      httpSync,
    })
    const eraser = createAccountEraser(async () => {
      throw new Error('the mounted replica must erase its own data')
    })
    eraser.register(principal, assembly)
    const metadata = new Map<string, string>()
    const accounts = createSingleServerAccounts({
      httpOrigin: 'https://team.example',
      metadataPrefix: 'browser',
      storage: {
        getItem: async (key) => metadata.get(key) ?? null,
        setItem: async (key, value) => void metadata.set(key, value),
      },
      erasePrincipal: eraser.erase,
    })
    await accounts.recordPrincipal(principal)
    const root = principalKeyPrefix(prefix, principal)
    const owned = () => storage.keys().filter((key) => key.startsWith(`${root}.`))
    const session = asSessionId('alp-1')
    const screen = mountedScreen(assembly.replica.deviceStorage())
    try {
      screen.persistence.start()
      screen.ui.patch({
        workspaces: {
          'wt:/repo': openTab(emptyWorkspace('wt:/repo'), session, { permanent: true }),
        },
      })
      screen.ui.setDockVisibleSession(session)
      await screen.persistence.flush()
      expect(storage.getItem(`${root}.ui.v1`)).toContain('alp-1')
      // The sign-in screen replaces the app while the rows are being erased:
      // the pane lets go, the provider flushes the screen, the drafts store saves.
      const eraseRows = store.erasePrincipal.bind(store)
      vi.spyOn(store, 'erasePrincipal').mockImplementation(async (who) => {
        screen.ui.setDockVisibleSession(null)
        screen.persistence.stopSaving()
        screen.drafts.set('podium.drafts.v1', JSON.stringify({ [session]: { text: 'half' } }))
        return eraseRows(who)
      })

      await expect(accounts.removePrincipal(principal)).resolves.toBeUndefined()
      expect(owned()).toEqual([])
      expect((await accounts.profiles.loadServerProfiles()).profiles).toEqual([])
      expect(await accounts.profiles.loadPendingProfileCleanups()).toEqual([])
    } finally {
      screen.close()
      await assembly.dispose()
    }
  })
})

/**
 * THE READING CACHE (POD-8047) lives in the replica's database: read once when the assembly
 * opens, sealed and erased with the person's replica at sign-out, and expired with it by the
 * namespace retention rule. It is replica data, never authored work.
 */
describe('reading cache in the replica database', () => {
  const DAY = 24 * 60 * 60 * 1_000
  const bob = JSON.stringify(['installation-a', 'bob'])
  const record = (entityId: string) => ({
    entity: 'session',
    entityId,
    value: { sessionId: entityId },
    provenance: { seq: 1 },
  })
  const reading = (entityId: string, observedAt: number) => ({
    entity: 'session',
    entityId,
    topic: 'session.activity',
    value: {
      busy: false,
      active: false,
      lastInputAt: null,
      lastOutputAt: null,
      activityAt: new Date(observedAt).toISOString(),
    },
    observedAt,
    writtenAt: observedAt,
  })
  const storeOn = (factory: IDBFactory) => () =>
    IndexedDbSyncStore.open({ factory: factory as never, onDegraded: () => {} })
  /** A person's replica region with one session and its cached reading. */
  async function seed(factory: IDBFactory, who: string): Promise<void> {
    const store = await storeOn(factory)()
    const cache = store.viewFor(who).cache
    cache.installSnapshot([record('S1')], cursor, [])
    await store.settled()
    await cache.writeReadingCache([reading('S1', 1_000)], [])
    await store.close()
  }
  async function readingsOf(factory: IDBFactory, who: string) {
    const store = await storeOn(factory)()
    try {
      return await store.viewFor(who).cache.readReadingCache()
    } finally {
      await store.close()
    }
  }

  it('is read once at open; the seal refuses writes and the sign-out erase empties it', async () => {
    const factory = new IDBFactory()
    const storage = device()
    await seed(factory, principal)
    await seed(factory, bob)
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore: storeOn(factory),
      settings: { storage, enumerateKeys: storage.keys, basePrefix: prefix },
      evidence: { kind: 'single-account', principal },
      httpSync,
    })
    try {
      const replica = assembly.createReplicaFn(
        asClientPrincipal(asUserId('alice'), 'installation-a'),
      )
      const cache = replica.readingCache
      expect(cache?.loaded.map((row) => row.entityId)).toEqual(['S1'])
      expect(cache?.holds('session', 'S1')).toBe(true)
      expect(cache?.holds('session', 'S2')).toBe(false)
      assembly.sealPrincipalData()
      await cache?.write([reading('S1', 9_000)], [])
      expect((await readingsOf(factory, principal)).map((row) => row.observedAt)).toEqual([1_000])
      await assembly.erasePrincipalData()
      expect(await readingsOf(factory, principal)).toEqual([])
      // Another person's cache is theirs: untouched, and never this person's.
      expect((await readingsOf(factory, bob)).map((row) => row.entityId)).toEqual(['S1'])
    } finally {
      await assembly.dispose()
    }
  })

  it('a namespace holding only replica data and cached readings is expired by the 30-day rule', async () => {
    const factory = new IDBFactory()
    const storage = device()
    const settings = { storage, enumerateKeys: storage.keys, basePrefix: prefix }
    preparePrincipalNamespace({ ...settings, principal: bob, now: () => 0, canEvict: () => true })
    await seed(factory, bob)
    const assembly = await openReplicaAssembly({
      api: {} as never,
      principal,
      openStore: storeOn(factory),
      settings,
      now: () => 31 * DAY,
      httpSync,
    })
    try {
      // The cached readings did not keep the namespace: they are not authored work.
      expect(await readingsOf(factory, bob)).toEqual([])
    } finally {
      await assembly.dispose()
    }
  })
})
