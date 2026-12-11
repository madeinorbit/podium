/**
 * POD-8047 — THE READING CACHE, against every storage instantiation.
 *
 * The cached saved readings belong to their records: written only while the
 * record's row is there and only over an older observation, deleted IN THE SAME
 * TRANSACTION as the record's `remove` or `evict` (a prune slice's removals are
 * `remove`s), and cleared by every whole-cache replacement. A record that only
 * leaves memory keeps them. The load-time delete of an orphan row in the client
 * is a backstop for a path missed here, never the mechanism.
 *
 * "In the same transaction" is proved with the crash window: a commit failed
 * between enrolment and publication leaves the record AND its readings, so a
 * reading delete issued apart from the record's transaction fails the case.
 */

import { beforeEach, describe, expect, it } from 'vitest'
import { instanceKey } from '../replica/cache-state'
import { rowKeyOf } from '../replica/disk-index'
import type { CachedReading, CacheOperation, ReplicaCacheStore } from '../replica/ports'
import type { Cursor } from '../replica/types'
import type { ConformanceStorage, SyncInstantiation } from './instantiation'
import { commitPruneSlice, PRUNE_WORLD_KEYS, planPruneSlice, seedPruneWorld } from './prune-crash'

const SESSION = 'session'
const TOPIC = 'session.activity'
const CURSOR: Cursor = { feedId: 'feed', epoch: 'e1', seq: 1 }

const upsert = (entityId: string, seq = 1, entity = SESSION): CacheOperation => ({
  kind: 'upsert',
  entity,
  entityId,
  value: { id: entityId, status: 'live' },
  provenance: { seq },
  asOf: seq,
})

const reading = (
  entityId: string,
  observedAt: number,
  topic = TOPIC,
  entity = SESSION,
): CachedReading => ({
  entity,
  entityId,
  topic,
  value: { activityAt: new Date(observedAt).toISOString(), busy: false },
  observedAt,
  writtenAt: observedAt + 1,
})

/** What the cache holds, as `entityId/topic@observedAt`, sorted: order is not part of the port. */
async function held(cache: ReplicaCacheStore): Promise<string[]> {
  return (await cache.readReadingCache())
    .map((row) => `${row.entityId}/${row.topic}@${row.observedAt}`)
    .sort()
}

export function describeReadingCacheConformance(instantiation: SyncInstantiation): void {
  describe(`reading cache conformance [${instantiation.name}] (POD-8047)`, () => {
    let storage: ConformanceStorage
    let cache: ReplicaCacheStore

    beforeEach(async () => {
      storage = await instantiation.open()
      cache = storage.viewFor('ada').cache
    })

    /** Two sessions on the device, each with a cached reading on two topics. */
    const seedTwo = async (): Promise<void> => {
      cache.applyAtomic({ operations: [upsert('S1'), upsert('S2')], cursor: CURSOR })
      await cache.writeReadingCache(
        [
          reading('S1', 100),
          reading('S1', 100, 'session.contextUse'),
          reading('S2', 200),
          reading('S2', 200, 'session.contextUse'),
        ],
        [],
      )
      expect(await held(cache)).toEqual([
        'S1/session.activity@100',
        'S1/session.contextUse@100',
        'S2/session.activity@200',
        'S2/session.contextUse@200',
      ])
    }

    it('writes a reading only while its record is on the device', async () => {
      await cache.writeReadingCache([reading('S1', 100)], [])
      expect(await held(cache)).toEqual([])
      cache.applyAtomic({ operations: [upsert('S1')], cursor: CURSOR })
      await cache.writeReadingCache([reading('S1', 100)], [])
      expect(await held(cache)).toEqual(['S1/session.activity@100'])
      const [row] = await cache.readReadingCache()
      expect(row).toEqual(reading('S1', 100))
    })

    it('replaces a stored reading only with a newer observation', async () => {
      cache.applyAtomic({ operations: [upsert('S1')], cursor: CURSOR })
      await cache.writeReadingCache([reading('S1', 100)], [])
      await cache.writeReadingCache([reading('S1', 50)], [])
      expect(await held(cache)).toEqual(['S1/session.activity@100'])
      await cache.writeReadingCache([reading('S1', 100)], [])
      expect(await held(cache)).toEqual(['S1/session.activity@100'])
      await cache.writeReadingCache([reading('S1', 300)], [])
      expect(await held(cache)).toEqual(['S1/session.activity@300'])
    })

    it('deletes a removed key and leaves the record’s other topics', async () => {
      await seedTwo()
      await cache.writeReadingCache([], [{ entity: SESSION, entityId: 'S1', topic: TOPIC }])
      expect(await held(cache)).toEqual([
        'S1/session.contextUse@100',
        'S2/session.activity@200',
        'S2/session.contextUse@200',
      ])
    })

    for (const kind of ['remove', 'evict'] as const) {
      it(`a ${kind} deletes the record's readings in the record's own transaction`, async () => {
        await seedTwo()
        const gone = { operations: [{ kind, entity: SESSION, entityId: 'S1' }] }
        // The crash window: the commit fails after every participant enrolled.
        // The record stays, so its readings must stay too.
        storage.failNextCommit(new Error('killed before commit'))
        await expect(
          storage.unitOfWork.transact(async (span) => {
            cache.applyAtomic(gone, span)
          }),
        ).rejects.toThrow('killed before commit')
        expect(cache.readDiskIndex().record(rowKeyOf(SESSION, 'S1'))).toBeDefined()
        expect(await held(cache)).toHaveLength(4)

        const before = storage.unitOfWorkTransactions()
        await storage.unitOfWork.transact(async (span) => {
          cache.applyAtomic(gone, span)
        })
        expect(storage.unitOfWorkTransactions()).toBe(before + 1)
        expect(cache.readDiskIndex().record(rowKeyOf(SESSION, 'S1'))).toBeUndefined()
        expect(await held(cache)).toEqual(['S2/session.activity@200', 'S2/session.contextUse@200'])
      })

      it(`an autocommitted ${kind} deletes the record's readings too`, async () => {
        await seedTwo()
        cache.applyAtomic({ operations: [{ kind, entity: SESSION, entityId: 'S2' }] })
        expect(await held(cache)).toEqual(['S1/session.activity@100', 'S1/session.contextUse@100'])
        // The record is gone: a late write for it is refused.
        await cache.writeReadingCache([reading('S2', 900)], [])
        expect(await held(cache)).toHaveLength(2)
      })
    }

    it('keeps the readings of a record that only becomes disk-only', async () => {
      await seedTwo()
      cache.applyAtomic({
        operations: [{ ...upsert('S1', 2), diskOnly: true } as CacheOperation],
        cursor: { ...CURSOR, seq: 2 },
      })
      expect(cache.readDiskIndex().record(rowKeyOf(SESSION, 'S1'))).toBeDefined()
      expect(await held(cache)).toHaveLength(4)
    })

    it('a prune slice deletes the readings of the records it removes, in its commit', async () => {
      seedPruneWorld(cache)
      const keys = PRUNE_WORLD_KEYS.map((key) => {
        const [entity = '', entityId = ''] = key.split('\u0000')
        return { entity, entityId }
      })
      await cache.writeReadingCache(
        keys.map(({ entity, entityId }) => reading(entityId, 100, TOPIC, entity)),
        [],
      )
      expect((await cache.readReadingCache()).length).toBe(keys.length)
      // The trees leave memory, so the prune may take them off the device.
      cache.unload(
        ['A', 'B', 'C'].map((root) =>
          instanceKey({
            collection: 'issueProjection.tree',
            args: { root: `${root}0` },
            part: 'main',
          }),
        ),
      )
      const plan = planPruneSlice(cache, 1_000)
      // Canary: the slice removes records, or this case proves nothing.
      expect(plan.remove.length).toBeGreaterThan(0)
      commitPruneSlice(cache, plan)
      const left = new Set(
        (await cache.readReadingCache()).map((row) => rowKeyOf(row.entity, row.entityId)),
      )
      for (const key of plan.remove) {
        expect(cache.readDiskIndex().record(key), `${key} removed`).toBeUndefined()
        expect(left.has(key), `${key} has no reading left`).toBe(false)
      }
      for (const key of left) expect(cache.readDiskIndex().record(key)).toBeDefined()
    })

    it('installSnapshot leaves the reading cache empty', async () => {
      await seedTwo()
      cache.installSnapshot(
        [
          {
            entity: SESSION,
            entityId: 'S1',
            value: { id: 'S1', status: 'live' },
            provenance: { seq: 5 },
          },
        ],
        { ...CURSOR, seq: 5 },
        [],
      )
      expect(await held(cache)).toEqual([])
    })

    it('discardCache leaves the reading cache empty', async () => {
      await seedTwo()
      cache.discardCache()
      expect(await held(cache)).toEqual([])
    })

    it('dropAll leaves the reading cache empty and the rows in place', async () => {
      await seedTwo()
      cache.applyAtomic({ operations: [], instances: [{ kind: 'dropAll' }] })
      expect(cache.readDiskIndex().record(rowKeyOf(SESSION, 'S1'))).toBeDefined()
      expect(await held(cache)).toEqual([])
    })

    it('one principal’s cache is not another’s', async () => {
      await seedTwo()
      const grace = storage.viewFor('grace').cache
      expect(await held(grace)).toEqual([])
      grace.applyAtomic({ operations: [upsert('S1')], cursor: CURSOR })
      await grace.writeReadingCache([reading('S1', 700)], [])
      cache.discardCache()
      expect(await held(cache)).toEqual([])
      expect(await held(grace)).toEqual(['S1/session.activity@700'])
    })
  })
}
