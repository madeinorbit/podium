/**
 * POD-8047 — schema version 3 to 4: a database written by the build before the reading cache
 * opens with its replica intact and an empty reading cache, which then takes writes. Two tabs
 * over one database: an older observation never overwrites a newer one.
 */
import { describe, expect, it } from 'vitest'
import { requestAsPromise } from './idb'
import {
  ENTITY_STORE,
  INDEX_STORE,
  META_STORE,
  OUTBOX_STORE,
  READING_STORE,
  REPLICA_DB_NAME,
  REPLICA_SCHEMA_VERSION,
} from './schema'
import { IndexedDbSyncStore } from './store'
import { freshFactory } from './test-support'

const CURSOR = { feedId: 'feed', epoch: 'epoch', seq: 7, kindTokens: {} }
const reading = (observedAt: number) => ({
  entity: 'session',
  entityId: 'S1',
  topic: 'session.activity',
  value: { at: observedAt },
  observedAt,
  writtenAt: observedAt,
})

describe('IndexedDB reading cache (POD-8047)', () => {
  it('upgrades schema 3 with the replica intact and an empty cache', async () => {
    const factory = freshFactory()
    const request = factory.open(REPLICA_DB_NAME, 3)
    request.onupgradeneeded = () => {
      const db = request.result
      db.createObjectStore(ENTITY_STORE, { keyPath: ['principal', 'entity', 'entityId'] })
      db.createObjectStore(META_STORE, { keyPath: ['principal', 'key'] })
      db.createObjectStore(OUTBOX_STORE, { keyPath: ['principal', 'mutationId'] })
      db.createObjectStore(INDEX_STORE, { keyPath: ['principal', 'key'] })
    }
    const old = await requestAsPromise(request)
    const tx = old.transaction([ENTITY_STORE, META_STORE], 'readwrite')
    const written = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
    })
    tx.objectStore(ENTITY_STORE).put({
      principal: 'ada',
      entity: 'session',
      entityId: 'S1',
      value: { sessionId: 'S1' },
      provenance: { seq: 7 },
    })
    tx.objectStore(META_STORE).put({ principal: 'ada', key: 'cursor', value: CURSOR })
    tx.objectStore(META_STORE).put({
      principal: 'ada',
      key: 'policy',
      value: { clientType: 'browser', recentDays: 30, steps: [] },
    })
    await written
    old.close()

    const upgrades: unknown[] = []
    const store = await IndexedDbSyncStore.open({
      factory,
      onDegraded: () => {
        throw new Error('unexpected degradation')
      },
      onSchemaUpgrade: (event) => upgrades.push(event),
    })
    try {
      expect(upgrades).toEqual([{ from: 3, to: REPLICA_SCHEMA_VERSION, cachePrincipalsReset: 0 }])
      const cache = store.viewFor('ada').cache
      expect(cache.readCursor()).toMatchObject({ seq: 7 })
      expect(cache.read('session', 'S1')).toBeDefined()
      expect(await cache.readReadingCache()).toEqual([])
      await cache.writeReadingCache([reading(1_000)], [])
      expect((await cache.readReadingCache()).map((row) => row.observedAt)).toEqual([1_000])
    } finally {
      store.close()
    }
    const reopened = await requestAsPromise(factory.open(REPLICA_DB_NAME, REPLICA_SCHEMA_VERSION))
    expect(reopened.objectStoreNames.contains(READING_STORE)).toBe(true)
    reopened.close()
  })

  it('two tabs: an older observation never overwrites a newer one', async () => {
    const factory = freshFactory()
    const open = () => IndexedDbSyncStore.open({ factory, onDegraded: () => {} })
    const first = await open()
    const second = await open()
    try {
      const a = first.viewFor('ada').cache
      a.installSnapshot(
        [{ entity: 'session', entityId: 'S1', value: { sessionId: 'S1' }, provenance: { seq: 1 } }],
        { feedId: 'feed', epoch: 'epoch', seq: 1 },
        [],
      )
      await first.settled()
      const b = second.viewFor('ada').cache
      // The other tab wrote the newer value first; this tab's older one comes after.
      await a.writeReadingCache([reading(2_000)], [])
      await b.writeReadingCache([reading(1_000)], [])
      expect((await a.readReadingCache()).map((row) => row.observedAt)).toEqual([2_000])
      expect((await b.readReadingCache()).map((row) => row.observedAt)).toEqual([2_000])
    } finally {
      first.close()
      second.close()
    }
  })
})
