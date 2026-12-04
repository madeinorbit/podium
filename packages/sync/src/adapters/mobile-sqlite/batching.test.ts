import { afterEach, describe, expect, it } from 'vitest'
import type { CacheOperation } from '../../replica/ports'
import { fromExpoSqlite, type SqlValue } from './sql'
import { SqliteSyncStore } from './store'
import { FaultySqlDatabase, freshDatabaseFile, readDurable, sqliteEngine } from './test-support'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})
const cursor = (seq: number) => ({ feedId: 'feed', epoch: 'epoch', seq })
const upsert = (id: string, seq: number, text = id): CacheOperation => ({
  kind: 'upsert',
  entity: 'sessionUserState',
  entityId: id,
  value: { text },
  provenance: { seq },
})

async function open() {
  const { file, cleanup } = freshDatabaseFile()
  cleanups.push(cleanup)
  const native = new FaultySqlDatabase(sqliteEngine.open(file))
  const calls: { sql: string; params: SqlValue[] }[] = []
  let finalized = 0
  let prepared = 0
  const store = await SqliteSyncStore.open({
    openDatabase: () =>
      fromExpoSqlite({
        prepareSync(sql) {
          prepared += 1
          const statement = native.prepare(sql)
          return {
            executeSync(params) {
              calls.push({ sql, params })
              // FaultySqlDatabase's write seam is run(), so drive it for mutations.
              if (!/^\s*(SELECT|PRAGMA)/i.test(sql)) {
                statement.run(...params)
                return { getAllSync: () => [], getFirstSync: () => undefined }
              }
              return {
                getAllSync: () => statement.all(...params),
                getFirstSync: () => statement.get(...params),
              }
            },
            finalizeSync() {
              finalized += 1
            },
          }
        },
        execSync: (sql) => native.exec(sql),
        closeSync: () => native.close(),
      }),
    deleteDatabase() {
      throw new Error('test must not clear the file')
    },
    onDegraded() {},
  })
  cleanups.push(() => store.close())
  return { file, native, calls, store, handles: () => ({ prepared, finalized }) }
}

describe('bounded mobile entity SQL batches', () => {
  it('reduces native statements while keeping operation order, cursor durability and principal isolation', async () => {
    const fixture = await open()
    const a = fixture.store.viewFor('profile-a').cache
    const b = fixture.store.viewFor('profile-b').cache
    b.applyAtomic({ operations: [upsert('m0', 1, 'other profile')], cursor: cursor(1) })
    fixture.calls.length = 0
    const operations = Array.from({ length: 257 }, (_, i) => upsert(`m${i}`, 1))
    a.applyAtomic({
      operations: [
        ...operations,
        { kind: 'remove', entity: 'sessionUserState', entityId: 'm10' },
        upsert('m10', 2, 'last write'),
      ],
      cursor: cursor(2),
    })
    // No settle/close/flush occurs before reading the other connection.
    const durable = readDurable(fixture.file)
    expect(durable.entities.filter((row) => row.principal === 'profile-a')).toHaveLength(257)
    expect(
      durable.entities.find((row) => row.principal === 'profile-a' && row.entityId === 'm10')
        ?.value,
    ).toEqual({ text: 'last write' })
    expect(durable.entities.find((row) => row.principal === 'profile-b')?.value).toEqual({
      text: 'other profile',
    })
    expect(durable.cursors.find((row) => row.principal === 'profile-a')?.cursor).toEqual(cursor(2))
    expect(a.read('sessionUserState', 'm10')?.value).toEqual({ text: 'last write' })
    const inserts = fixture.calls.filter((call) => call.sql.startsWith('INSERT INTO entities'))
    expect(inserts).toHaveLength(6) // 5 bounded inserts, then the upsert after the remove.
    expect(Math.max(...inserts.map((call) => call.params.length))).toBeLessThanOrEqual(512)
    expect(fixture.handles().finalized).toBe(fixture.handles().prepared)
  })

  it('bounds native payloads by text size as well as row count and retains an oversized single row', async () => {
    const fixture = await open()
    fixture.calls.length = 0
    const rows = Array.from({ length: 20 }, (_, i) => upsert(`m${i}`, 1, 'x'.repeat(10_000)))
    rows.push(upsert('large', 1, 'x'.repeat(150_000)))
    fixture.store.viewFor('profile').cache.applyAtomic({ operations: rows, cursor: cursor(1) })
    const inserts = fixture.calls.filter((call) => call.sql.startsWith('INSERT INTO entities'))
    expect(inserts.length).toBeGreaterThan(1)
    for (const insert of inserts) {
      const bytes = insert.params.reduce<number>(
        (total, value) => total + (typeof value === 'string' ? value.length * 3 : 8),
        0,
      )
      expect(bytes <= 128 * 1024 || insert.params.length === 8).toBe(true)
    }
    expect(
      readDurable(fixture.file).entities.find((row) => row.entityId === 'large')?.value,
    ).toEqual({ text: 'x'.repeat(150_000) })
  })

  it.each([
    'deny',
    'crash',
  ] as const)('rolls back earlier native batches and their cursor after a %s, then recovers on reopen', async (mode) => {
    const fixture = await open()
    const cache = fixture.store.viewFor('profile').cache
    cache.applyAtomic({ operations: [upsert('old', 1)], cursor: cursor(1) })
    const before = readDurable(fixture.file)
    fixture.native.denyWriteAt({ at: 1, mode, error: new Error('injected I/O loss') })
    expect(() =>
      cache.applyAtomic({
        operations: Array.from({ length: 130 }, (_, i) => upsert(`m${i}`, 2)),
        cursor: cursor(2),
      }),
    ).toThrow('injected I/O loss')
    expect(fixture.native.denials).toBe(1)
    expect(readDurable(fixture.file)).toEqual(before)
    fixture.store.close()
    const reopened = await SqliteSyncStore.open({
      openDatabase: () => sqliteEngine.open(fixture.file),
      deleteDatabase() {},
      onDegraded() {},
    })
    cleanups.push(() => reopened.close())
    expect(reopened.viewFor('profile').cache.readCursor()).toEqual(cursor(1))
    reopened.viewFor('profile').cache.applyAtomic({
      operations: Array.from({ length: 130 }, (_, i) => upsert(`m${i}`, 2)),
      cursor: cursor(2),
    })
    expect(readDurable(fixture.file).entities).toHaveLength(131)
    expect(readDurable(fixture.file).cursors[0]?.cursor).toEqual(cursor(2))
  })
})
