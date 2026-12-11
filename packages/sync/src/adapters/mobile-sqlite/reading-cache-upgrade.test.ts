/**
 * POD-8047 — schema version 3 to 4: a file written by the build before the reading cache opens
 * with its replica intact and an empty reading cache, which then takes writes.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { READING_TABLE, REPLICA_SCHEMA_VERSION, SCHEMA_VERSION_TABLE } from './schema'
import type { SqlDatabaseLike } from './sql'
import { SqliteSyncStore } from './store'
import { freshDatabaseFile, sqliteEngine } from './test-support'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const open = (connect: () => SqlDatabaseLike) =>
  SqliteSyncStore.open({
    openDatabase: connect,
    deleteDatabase: () => {
      throw new Error('no delete in this test')
    },
    onDegraded: () => {},
  })

describe('SQLite reading cache (POD-8047)', () => {
  it('upgrades schema 3 with the replica intact and an empty cache', async () => {
    const fresh = freshDatabaseFile()
    cleanups.push(fresh.cleanup)
    const before = await open(() => sqliteEngine.open(fresh.file))
    before
      .viewFor('ada')
      .cache.installSnapshot(
        [{ entity: 'session', entityId: 'S1', value: { sessionId: 'S1' }, provenance: { seq: 1 } }],
        { feedId: 'feed', epoch: 'epoch', seq: 1 },
        [],
      )
    await before.settled()
    before.close()
    // The version-3 layout: every table but the reading cache.
    const raw = sqliteEngine.open(fresh.file)
    try {
      raw.exec(`DROP TABLE ${READING_TABLE}`)
      raw.prepare(`UPDATE ${SCHEMA_VERSION_TABLE} SET version = 3`).run()
    } finally {
      raw.close()
    }

    const store = await open(() => sqliteEngine.open(fresh.file))
    try {
      const cache = store.viewFor('ada').cache
      expect(cache.readCursor()).toMatchObject({ seq: 1 })
      expect(cache.read('session', 'S1')).toBeDefined()
      expect(await cache.readReadingCache()).toEqual([])
      await cache.writeReadingCache(
        [
          {
            entity: 'session',
            entityId: 'S1',
            topic: 'session.activity',
            value: { at: 1 },
            observedAt: 1_000,
            writtenAt: 1_000,
          },
        ],
        [],
      )
      expect((await cache.readReadingCache()).map((row) => row.observedAt)).toEqual([1_000])
    } finally {
      store.close()
    }
    const check = sqliteEngine.open(fresh.file)
    try {
      expect(
        check.prepare(`SELECT version FROM ${SCHEMA_VERSION_TABLE}`).get() as { version: number },
      ).toEqual({ version: REPLICA_SCHEMA_VERSION })
    } finally {
      check.close()
    }
  })
})
