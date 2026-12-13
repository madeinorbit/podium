import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { expect, it } from 'vitest'
import { rowKeyOf } from '../../replica/disk-index'
import { type IdbObjectStoreLike, requestAsPromise } from './idb'
import { readStoredEntities } from './read-rows'
import type { StoredEntity } from './schema'

const id = (n: number) => String(n).padStart(6, '0')
const row = (n: number, principal = 'alice', entity = 'issueProjection'): StoredEntity => ({
  principal,
  entity,
  entityId: id(n),
  value: { title: `Task ${n}` },
})

async function fixture(rows: StoredEntity[]) {
  const factory = new IDBFactory()
  const open = factory.open('bounded-reads', 1)
  open.onupgradeneeded = () => {
    open.result.createObjectStore('entities', { keyPath: ['principal', 'entity', 'entityId'] })
  }
  const db = await requestAsPromise(open)
  const tx = db.transaction('entities', 'readwrite')
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
  })
  for (const row of rows) tx.objectStore('entities').put(row)
  await done
  const counts = { points: 0, ranges: [] as number[] }
  const read = (keys: string[], ranges = true) => {
    const store = db.transaction('entities', 'readonly').objectStore('entities')
    const counted: IdbObjectStoreLike = {
      get(key) {
        counts.points++
        return store.get(key as Parameters<typeof store.get>[0])
      },
      getAll(query, count) {
        counts.ranges.push(count!)
        return store.getAll(query as IDBKeyRange, count)
      },
      put: (value) => store.put(value),
      delete: (key) => store.delete(key as Parameters<typeof store.delete>[0]),
      clear: () => store.clear(),
    }
    return readStoredEntities(counted, 'alice', keys, ranges ? IDBKeyRange : undefined)
  }
  return { db, counts, read }
}

it('restores a dense working set with bounded native requests, preserving order, duplicates and gaps', async () => {
  const rows = Array.from({ length: 512 }, (_, n) => row(n))
  const f = await fixture(rows)
  try {
    const keys = rows.map((r) => rowKeyOf(r.entity, r.entityId)).reverse()
    keys.splice(100, 0, keys[0]!, rowKeyOf('issueProjection', id(999)))
    const restored = await f.read(keys)
    const expected = new Map(rows.map((r) => [rowKeyOf(r.entity, r.entityId), r]))
    expect(restored).toEqual(keys.map((key) => expected.get(key)))
    expect(f.counts.ranges).toEqual([256, 256, 256, 256])
    expect(f.counts.points).toBe(1)
  } finally {
    f.db.close()
  }
})

it('never returns neighbouring unrequested rows, entities or principals', async () => {
  const rows = ['alice', 'bob'].flatMap((principal) =>
    ['issueProjection', 'issueUserState'].flatMap((entity) =>
      Array.from({ length: 256 }, (_, n) => row(n, principal, entity)),
    ),
  )
  const f = await fixture(rows)
  try {
    const wanted = rows.filter((r) => r.principal === 'alice' && Number(r.entityId) % 2 === 0)
    const keys = wanted.map((r) => rowKeyOf(r.entity, r.entityId)).reverse()
    expect(await f.read(keys)).toEqual([...wanted].reverse())
    expect(f.counts.ranges).toEqual([256, 256])
    expect(f.counts.points).toBe(0)
  } finally {
    f.db.close()
  }
})

it('caps sparse range reads and enqueues missing keys before the readonly transaction closes', async () => {
  const rows = Array.from({ length: 2000 }, (_, n) => row(n))
  const wanted = rows
    .filter((_, n) => n % 100 === 0)
    .slice(0, 16)
    .reverse()
  const f = await fixture(rows)
  try {
    expect(await f.read(wanted.map((r) => rowKeyOf(r.entity, r.entityId)))).toEqual(wanted)
    expect(f.counts.ranges).toEqual([32])
    expect(f.counts.points).toBe(15)
  } finally {
    f.db.close()
  }
})

it('keeps keyed reads for a small request or a factory without key ranges', async () => {
  const rows = Array.from({ length: 20 }, (_, n) => row(n))
  const f = await fixture(rows)
  try {
    const keys = rows.map((r) => rowKeyOf(r.entity, r.entityId))
    expect(await f.read(keys.slice(0, 2))).toEqual(rows.slice(0, 2))
    expect(await f.read(keys, false)).toEqual(rows)
    expect(f.counts.ranges).toEqual([])
    expect(f.counts.points).toBe(22)
  } finally {
    f.db.close()
  }
})
