/**
 * THE LIVE HOLDER AND THE OWNER FENCE (POD-8469), on the run's engine: the store shard runs this
 * file on SQLite, the `server-store-pg` leg on Postgres. Two stores opened on one database stand
 * for two processes.
 *
 * - the take is one compare-and-set from the holder read: of two takes from the same reading,
 *   one wins; the owner number only grows;
 * - a clean close clears only its own holder at its own number;
 * - a write of a process whose workspace another process took over is refused before any of it
 *   commits, and every later write there is refused without asking the database;
 * - a live write of a suspended workspace is still refused with the suspension, and one after
 *   losing the workspace with the ownership error (review change, acceptance 10);
 * - the fence adds no statement to a write.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'
import { storeSql } from '../test-support/store-sql'
import { WorkspaceOwnershipLost, WorkspaceSuspendedError } from './executor/errors'

const opened: SessionStore[] = []
const directory = mkdtempSync(join(tmpdir(), 'live-holder-'))
let files = 0

afterEach(async () => {
  for (const store of opened.splice(0).reverse()) await store.close()
})
afterAll(() => rmSync(directory, { recursive: true, force: true }))

/** `count` stores on one new database: one per process. */
async function processes(count: number): Promise<SessionStore[]> {
  const path = join(directory, `processes-${++files}.db`)
  const stores: SessionStore[] = []
  for (let i = 0; i < count; i++) {
    const store = await openTestStore(path)
    opened.push(store)
    stores.push(store)
  }
  return stores
}

let entities = 0

/** One synced write of `store`'s workspace in its own write transaction; its entity id. */
async function write(store: SessionStore): Promise<string> {
  const entityId = `ap_fence_${++entities}`
  await store.transact(async () => {
    await store.sync.appendChanges(
      [{ entity: 'agentProfile', entityId, op: 'upsert', payload: '{}' }],
      Date.now(),
    )
  })
  return entityId
}

/** Whether a change row of `entityId` exists. */
async function committed(store: SessionStore, entityId: string): Promise<boolean> {
  const row = await storeSql(store).get<{ n: number | string }>(
    sql`SELECT COUNT(*) AS n FROM changes WHERE entity_id = ${entityId}`,
  )
  return Number(row?.n) > 0
}

/** `store`'s process takes the workspace live, as the live load does; its owner number. */
async function takeLive(store: SessionStore, holder: string): Promise<number> {
  const seen = (await store.liveHolder.read())?.holder ?? null
  const epoch = await store.liveHolder.take(holder, `unix:/run/${holder}.sock`, seen)
  if (epoch === undefined) throw new Error(`${holder} could not take the workspace`)
  store.liveOwnership.take(epoch, () => undefined)
  return epoch
}

describe('the live holder', () => {
  it('none at first; a take raises the owner number; a take from a stale reading changes nothing', async () => {
    const [store] = (await processes(1)) as [SessionStore]
    expect(await store.liveHolder.read()).toEqual({ holder: null, address: null, epoch: 0 })
    expect(await store.liveHolder.take('a', 'unix:/run/a.sock', null)).toBe(1)
    // Read before `a` took it: no row changes.
    expect(await store.liveHolder.take('b', 'unix:/run/b.sock', null)).toBeUndefined()
    expect(await store.liveHolder.take('b', 'unix:/run/b.sock', 'a')).toBe(2)
    expect(await store.liveHolder.read()).toEqual({
      holder: 'b',
      address: 'unix:/run/b.sock',
      epoch: 2,
    })
  })

  it('two first takes from the same reading in two processes: exactly one wins', async () => {
    const [one, two] = (await processes(2)) as [SessionStore, SessionStore]
    const results = await Promise.all([
      one.liveHolder.take('one', 'unix:/run/one.sock', null),
      two.liveHolder.take('two', 'unix:/run/two.sock', null),
    ])
    expect(results.filter((epoch) => epoch !== undefined)).toEqual([1])
    const winner = results[0] === undefined ? 'two' : 'one'
    expect(await one.liveHolder.read()).toMatchObject({ holder: winner, epoch: 1 })
  })

  it('a clean close clears only its own holder at its own number, and keeps the number', async () => {
    const [store] = (await processes(1)) as [SessionStore]
    const first = (await store.liveHolder.take('a', 'unix:/run/a.sock', null)) as number
    const second = (await store.liveHolder.take('b', 'unix:/run/b.sock', 'a')) as number
    // `a` lost it before its close ran: its clear changes nothing.
    expect(await store.liveHolder.clear('a', first)).toBe(false)
    expect((await store.liveHolder.read())?.holder).toBe('b')
    expect(await store.liveHolder.clear('b', second)).toBe(true)
    expect(await store.liveHolder.read()).toEqual({ holder: null, address: null, epoch: second })
  })

  it('is outside the synced data: a take or a clear adds no change-log row', async () => {
    const [store] = (await processes(1)) as [SessionStore]
    await store.attachChangeLog()
    const changes = async () =>
      Number(
        (await storeSql(store).get<{ n: number | string }>(sql`SELECT COUNT(*) AS n FROM changes`))
          ?.n,
      )
    const before = await changes()
    const epoch = (await store.liveHolder.take('a', 'unix:/run/a.sock', null)) as number
    await store.liveHolder.clear('a', epoch)
    expect(await changes()).toBe(before)
  })
})

describe('the owner fence', () => {
  it('a write after losing the workspace is refused and nothing of it commits; later ones without asking', async () => {
    const [old, next] = (await processes(2)) as [SessionStore, SessionStore]
    const epoch = await takeLive(old, 'old')
    // While it holds the workspace, its writes go through.
    expect(await committed(old, await write(old))).toBe(true)
    // Another process takes it over (the old one stalled past the take-over time).
    expect(await takeLive(next, 'next')).toBe(epoch + 1)

    const entityId = `ap_fence_${++entities}`
    const refused = await old
      .transact(async () => {
        await old.sync.appendChanges(
          [{ entity: 'agentProfile', entityId, op: 'upsert', payload: '{}' }],
          Date.now(),
        )
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    expect(refused).toBeInstanceOf(WorkspaceOwnershipLost)
    expect(refused).toMatchObject({ epoch })
    expect(await committed(next, entityId)).toBe(false)
    expect(old.liveOwnership.lost).toBe(true)

    // Every later write of the workspace there is refused before it reaches the database.
    const later = await countStatements(old, async () => await write(old).catch((e) => e))
    expect(later.result).toBeInstanceOf(WorkspaceOwnershipLost)
    expect(later.statements).toBe(0)
    // The new holder writes.
    expect(await committed(next, await write(next))).toBe(true)
    // Its close released the fence: the old process's store writes as an api process does.
    old.liveOwnership.release()
    expect(await committed(old, await write(old))).toBe(true)
  })

  it('a live write of a suspended workspace is refused with the suspension; after losing it, with the ownership error', async () => {
    const [store, next] = (await processes(2)) as [SessionStore, SessionStore]
    const lifecycle = store.database.workspaceLifecycle
    await lifecycle.provision(store.workspaceId)
    await takeLive(store, 'holder')
    await lifecycle.suspend(store.workspaceId, {
      kind: 'billing',
      level: 'suspended',
      reason: 'fence test',
      by: 'test',
    })
    await expect(write(store)).rejects.toBeInstanceOf(WorkspaceSuspendedError)
    expect(store.liveOwnership.lost).toBe(false)
    expect(await lifecycle.lift(store.workspaceId, 'billing', 'test')).toBe(true)
    expect(await committed(store, await write(store))).toBe(true)

    await takeLive(next, 'next')
    await expect(write(store)).rejects.toBeInstanceOf(WorkspaceOwnershipLost)
  })

  it('the fence adds no statement to a write', async () => {
    const [store] = (await processes(1)) as [SessionStore]
    const unfenced = await countStatements(store, async () => await write(store))
    await takeLive(store, 'holder')
    const fenced = await countStatements(store, async () => await write(store))
    expect(fenced.statements).toBe(unfenced.statements)
  })
})
