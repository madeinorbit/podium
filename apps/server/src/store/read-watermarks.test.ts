import { asSessionId, type SessionId } from '@podium/model'
import { and, count, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ReaderRef } from '../modules/sessions/read-toolkit'
import { openSliceStore, type SliceStore } from '../test-support/pg-slice-tables'
import { storeTables } from './executor/sync-drizzle'
import { ReadWatermarksRepository } from './read-watermarks'

const ALPHA: SessionId = asSessionId('sess_alpha')
const BETA: SessionId = asSessionId('sess_beta')
const READER: ReaderRef = asSessionId('sess_reader')
const OTHER_READER: ReaderRef = asSessionId('sess_other')

const T1 = '2026-09-04T09:00:00.000Z'
const T2 = '2026-09-04T10:30:00.000Z'

let slice: SliceStore
let watermarks: ReadWatermarksRepository

/**
 * Read the stored row directly: `updated_at` has no repository reader. Through the
 * builder on the store's own tables, so on Postgres the value comes back through the
 * driver's `timestamptz` handler and must equal SQLite's text byte for byte
 * [POD-6995]. Prepared, because only a prepared query has SQLite's `get` on both
 * engines (`pg-drizzle.ts`).
 */
async function storedRow(
  reader: ReaderRef,
  sessionId: SessionId,
): Promise<{ watermark: string; updated_at: string } | undefined> {
  const db = slice.queries.db.drizzle
  const t = storeTables(db)
  return await db
    .select({ watermark: t.recapWatermarks.watermark, updated_at: t.recapWatermarks.updatedAt })
    .from(t.recapWatermarks)
    .where(and(eq(t.recapWatermarks.reader, reader), eq(t.recapWatermarks.sessionId, sessionId)))
    .prepare()
    .get()
}

async function rowCount(): Promise<number> {
  const db = slice.queries.db.drizzle
  const t = storeTables(db)
  const row = await db.select({ n: count() }).from(t.recapWatermarks).prepare().get()
  return row?.n ?? 0
}

beforeEach(async () => {
  slice = await openSliceStore()
  watermarks = new ReadWatermarksRepository(slice.queries)
})

afterEach(async () => {
  await slice.close()
})

describe('ReadWatermarksRepository', () => {
  it('a watermark never set is null, not undefined', async () => {
    const absent = await watermarks.getRecapWatermark(READER, ALPHA)

    expect(absent).toBeNull()
    // Distinguishing the two is the whole assertion: `toBeUndefined()` and
    // `toBeNull()` both pass `toBeFalsy()`, and the caller coerces one to the
    // other on the way out.
    expect(absent).not.toBeUndefined()
  })

  it('a set watermark reads back', async () => {
    await watermarks.setRecapWatermark(READER, ALPHA, 'evt_120', T1)

    expect(await watermarks.getRecapWatermark(READER, ALPHA)).toBe('evt_120')
  })

  it('two readers of one session hold independent watermarks', async () => {
    await watermarks.setRecapWatermark(READER, ALPHA, 'evt_120', T1)
    await watermarks.setRecapWatermark(OTHER_READER, ALPHA, 'evt_7', T1)

    expect(await watermarks.getRecapWatermark(READER, ALPHA)).toBe('evt_120')
    expect(await watermarks.getRecapWatermark(OTHER_READER, ALPHA)).toBe('evt_7')
  })

  it('one reader of two sessions holds independent watermarks', async () => {
    await watermarks.setRecapWatermark(READER, ALPHA, 'evt_120', T1)
    await watermarks.setRecapWatermark(READER, BETA, 'evt_3', T1)

    expect(await watermarks.getRecapWatermark(READER, ALPHA)).toBe('evt_120')
    expect(await watermarks.getRecapWatermark(READER, BETA)).toBe('evt_3')
  })

  it('a non-session reader is an ordinary key', async () => {
    // the value as it arrives.
    await watermarks.setRecapWatermark('operator', ALPHA, 'evt_9', T1)

    expect(await watermarks.getRecapWatermark('operator', ALPHA)).toBe('evt_9')
    expect(await watermarks.getRecapWatermark(READER, ALPHA)).toBeNull()
  })

  it('setting the same pair twice UPDATES the one row, watermark and timestamp both', async () => {
    await watermarks.setRecapWatermark(READER, ALPHA, 'evt_120', T1)
    await watermarks.setRecapWatermark(READER, ALPHA, 'evt_450', T2)

    // One row, not two: the conflict target is the (reader, session_id) pair.
    expect(await rowCount()).toBe(1)
    expect(await watermarks.getRecapWatermark(READER, ALPHA)).toBe('evt_450')
    // `updated_at` is in the `DO UPDATE SET` list and has no repository reader,
    // so a conversion that dropped it would pass every assertion above.
    expect(await storedRow(READER, ALPHA)).toEqual({ watermark: 'evt_450', updated_at: T2 })
  })

  it('a second write moves only its own pair', async () => {
    await watermarks.setRecapWatermark(READER, ALPHA, 'evt_120', T1)
    await watermarks.setRecapWatermark(OTHER_READER, ALPHA, 'evt_7', T1)

    await watermarks.setRecapWatermark(READER, ALPHA, 'evt_450', T2)

    expect(await rowCount()).toBe(2)
    expect(await storedRow(OTHER_READER, ALPHA)).toEqual({ watermark: 'evt_7', updated_at: T1 })
  })

  it('a watermark may move backwards — the repository stores, it does not decide', async () => {
    // repository has no monotonicity rule. `recap` recomputes the cursor from
    // what it just read, and a caller re-reading an earlier range writes the
    // earlier value back. A conversion that "improved" this into a MAX() would
    // be a behaviour change.
    await watermarks.setRecapWatermark(READER, ALPHA, 'evt_450', T1)
    await watermarks.setRecapWatermark(READER, ALPHA, 'evt_120', T2)

    expect(await watermarks.getRecapWatermark(READER, ALPHA)).toBe('evt_120')
  })
})
