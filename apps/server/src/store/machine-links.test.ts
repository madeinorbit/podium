/**
 * `machine_links` (POD-8030): which server process holds a machine's link. One row per machine,
 * the latest attach wins, a delete only where the holder is the one named, and outside the
 * synced data: a write or a delete adds no change-log row.
 */
import { asMachineId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { storeSql } from '../test-support/store-sql'

const LAPTOP = asMachineId('laptop')
const DESKTOP = asMachineId('desktop')

let store: SessionStore
beforeEach(async () => {
  store = await openTestStore(':memory:')
})
afterEach(async () => {
  await store.close()
})

describe('machine_links', () => {
  it('one row per machine: the latest attach replaces whoever held it', async () => {
    await store.machineLinks.hold(LAPTOP, 'a', 'unix:/run/a.sock', 1)
    await store.machineLinks.hold(LAPTOP, 'b', 'unix:/run/b.sock', 2)
    expect(await store.machineLinks.of(LAPTOP)).toEqual({
      machineId: LAPTOP,
      holder: 'b',
      address: 'unix:/run/b.sock',
      attachedAt: 2,
    })
    expect(await store.machineLinks.of(DESKTOP)).toBeUndefined()
  })

  it('deletes a row only where its holder is the one named: a row replaced in between stays', async () => {
    await store.machineLinks.hold(LAPTOP, 'a', 'unix:/run/a.sock', 1)
    // Another process took the link before the first one's delete ran.
    await store.machineLinks.hold(LAPTOP, 'b', 'unix:/run/b.sock', 2)
    await store.machineLinks.release(LAPTOP, 'a')
    expect((await store.machineLinks.of(LAPTOP))?.holder).toBe('b')
    await store.machineLinks.release(LAPTOP, 'b')
    expect(await store.machineLinks.of(LAPTOP)).toBeUndefined()
  })

  it("a clean stop deletes every row of its holder and no other's", async () => {
    await store.machineLinks.hold(LAPTOP, 'a', 'unix:/run/a.sock', 1)
    await store.machineLinks.hold(DESKTOP, 'b', 'unix:/run/b.sock', 1)
    // It answers the machines it released, which the holder announces (POD-8050).
    expect(await store.machineLinks.releaseAll('a')).toEqual([LAPTOP])
    expect(await store.machineLinks.of(LAPTOP)).toBeUndefined()
    expect((await store.machineLinks.of(DESKTOP))?.holder).toBe('b')
  })

  it("names every other holder of the workspace once, with its pipe's address (POD-8180)", async () => {
    expect(await store.machineLinks.otherHolders('me')).toEqual([])
    await store.machineLinks.hold(LAPTOP, 'a', 'unix:/run/a.sock', 1)
    await store.machineLinks.hold(DESKTOP, 'a', 'unix:/run/a.sock', 2)
    await store.machineLinks.hold(asMachineId('phone-dock'), 'me', 'unix:/run/me.sock', 3)
    expect(await store.machineLinks.otherHolders('me')).toEqual([
      { holder: 'a', address: 'unix:/run/a.sock' },
    ])
    expect(await store.machineLinks.otherHolders('a')).toEqual([
      { holder: 'me', address: 'unix:/run/me.sock' },
    ])
  })

  it('is outside the synced data: a write or a delete adds no change-log row', async () => {
    await store.attachChangeLog()
    const raw = storeSql(store)
    const changes = async () =>
      Number((await raw.get<{ n: number | string }>(sql`SELECT COUNT(*) AS n FROM changes`))?.n)
    const before = await changes()
    await store.machineLinks.hold(LAPTOP, 'a', 'unix:/run/a.sock', 1)
    await store.machineLinks.hold(LAPTOP, 'b', 'unix:/run/b.sock', 2)
    await store.machineLinks.release(LAPTOP, 'b')
    await store.machineLinks.hold(DESKTOP, 'a', 'unix:/run/a.sock', 3)
    await store.machineLinks.releaseAll('a')
    expect(await changes()).toBe(before)
  })
})
