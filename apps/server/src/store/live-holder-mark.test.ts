/**
 * The live-holder mark (POD-8124): one key of `workspace_meta` naming the process that has the
 * workspace live. The latest write wins, a delete only where the mark is still the one named, a
 * text it did not write reads as a mark with no holder, and it is outside the synced data.
 */
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { storeSql } from '../test-support/store-sql'
import { LIVE_HOLDER_KEY } from './live-holder-mark'

let store: SessionStore
beforeEach(async () => {
  store = await openTestStore(':memory:')
})
afterEach(async () => {
  await store.close()
})

describe('the live-holder mark', () => {
  it('none until a holder writes one; the latest write replaces it', async () => {
    expect(await store.liveHolderMark.read()).toBeUndefined()
    await store.liveHolderMark.write('a', 'unix:/run/a.sock')
    await store.liveHolderMark.write('b', 'unix:/run/b.sock')
    expect(await store.liveHolderMark.read()).toEqual({
      holder: 'b',
      address: 'unix:/run/b.sock',
      stored: JSON.stringify({ holder: 'b', address: 'unix:/run/b.sock' }),
    })
  })

  it("a clear deletes only the mark it names: a later holder's mark stays", async () => {
    const first = await store.liveHolderMark.write('a', 'unix:/run/a.sock')
    // Another process loaded the workspace before the first one's close ran.
    const second = await store.liveHolderMark.write('b', 'unix:/run/b.sock')
    await store.liveHolderMark.clear(first)
    expect((await store.liveHolderMark.read())?.holder).toBe('b')
    await store.liveHolderMark.clear(second)
    expect(await store.liveHolderMark.read()).toBeUndefined()
  })

  it('a text it did not write reads as a mark with no holder, and a clear of it deletes it', async () => {
    const raw = storeSql(store)
    await raw.run(
      sql`INSERT INTO workspace_meta (workspace_id, key, value) VALUES (${store.workspaceId}, ${LIVE_HOLDER_KEY}, ${'not json'})`,
    )
    const mark = await store.liveHolderMark.read()
    expect(mark).toEqual({ holder: undefined, address: undefined, stored: 'not json' })
    if (mark) await store.liveHolderMark.clear(mark)
    expect(await store.liveHolderMark.read()).toBeUndefined()
  })

  it('is outside the synced data: a write or a delete adds no change-log row', async () => {
    await store.attachChangeLog()
    const raw = storeSql(store)
    const changes = async () =>
      Number((await raw.get<{ n: number | string }>(sql`SELECT COUNT(*) AS n FROM changes`))?.n)
    const before = await changes()
    await store.liveHolderMark.write('a', 'unix:/run/a.sock')
    const mark = await store.liveHolderMark.write('b', 'unix:/run/b.sock')
    await store.liveHolderMark.clear(mark)
    expect(await changes()).toBe(before)
  })
})
