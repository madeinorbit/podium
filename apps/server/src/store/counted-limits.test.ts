/** Durable budgets and single-statement pins, run unchanged on SQLite and Postgres. */
import {
  type CountedAttempt,
  type CountedLimits,
  createCountedLimits,
  type PgDb,
} from '@podium/identity'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signInBudget } from '../../../../packages/identity/src/sign-in'
import { COUNTED_LIMIT_EXPIRY_KIND } from '../migrations/counted-limit-expiry'
import { createJobKinds } from '../modules/jobs/kinds'
import { defineCountedLimitExpiry } from '../modules/limits/expiry-job'
import type { SessionStore } from '../store'
import { runJobNow, runJobTwice } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { countStatements } from '../test-support/statement-count'
import { storeSql } from '../test-support/store-sql'
import { GLOBAL_CONTEXT } from './executor/transaction-context'

const NOW = Date.parse('2026-12-01T12:00:00Z')
let store: SessionStore
let limits: CountedLimits
beforeEach(async () => {
  store = await openTestStore(':memory:')
  limits = store.database.countedLimits
})
afterEach(async () => await store.close())
const attempt = (key = 'member'): CountedAttempt => ({
  scope: 'test',
  key,
  max: 2,
  windowMs: 60_000,
  lockMs: 60_000,
})
const rows = async () =>
  await storeSql(store).all<{ key: string; count: number }>(
    sql`SELECT key, count FROM counted_limits ORDER BY key`,
  )

describe('shared counted limits', () => {
  it.runIf(testStoreEngine() === 'pg')(
    'two concurrent failures keep counter and expiry-job locks in scope order',
    async () => {
      const identifier: CountedAttempt = {
        scope: 'sign-in.identifier',
        key: 'a',
        max: 8,
        windowMs: null,
        lockMs: 300_000,
      }
      const source: CountedAttempt = {
        scope: 'sign-in.source',
        key: 'peer',
        max: 30,
        windowMs: 300_000,
        lockMs: 300_000,
      }
      for (let n = 0; n < 7; n++) await limits.count([identifier], NOW)
      for (let n = 0; n < 29; n++) await limits.count([source], NOW)
      const clients = Array.from({ length: 3 }, () =>
        postgres(store.database.location, { max: 1, idle_timeout: 0, onnotice: () => {} }),
      )
      const [first, second, observer] = clients
      if (!first || !second || !observer) throw new Error('three test connections are required')
      const port = (db: PgDb) =>
        createCountedLimits({
          dialect: 'pg',
          db,
          transaction: async (fn) => await fn(db),
          membershipChanged: async () => {},
        })
      const firstDb = drizzle({ client: first }) as unknown as PgDb
      const secondDb = drizzle({ client: second })
      const [firstBackend] = await first<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
      if (!firstBackend) throw new Error('the first connection needs a backend')
      const firstPid = firstBackend.pid
      let secondPid = 0
      let sourceLocked: () => void = () => undefined
      const locked = new Promise<void>((resolve) => {
        sourceLocked = resolve
      })
      let continueSecond: () => void = () => undefined
      const proceed = new Promise<void>((resolve) => {
        continueSecond = resolve
      })
      const b = secondDb.transaction(async (tx) => {
        const [row] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)
        secondPid = row?.pid ?? 0
        await tx.execute(
          sql`SELECT key FROM counted_limits WHERE scope = ${source.scope} AND key = ${source.key} FOR UPDATE`,
        )
        sourceLocked()
        await proceed
        return await port(tx as unknown as PgDb).count([{ ...identifier, key: 'b' }, source], NOW)
      })
      let a: Promise<unknown> | undefined
      try {
        await locked
        a = port(firstDb).count([identifier, source], NOW)
        // The first failure has locked its identifier's expiry job, and now waits for B's
        // source row. With one shared expiry job, B's source-trigger write then waits for A:
        // the old lock cycle. Separate scope jobs let B commit and release the source.
        await vi.waitFor(
          async () => {
            const [row] = await observer`SELECT pg_blocking_pids(${firstPid}) AS blockers`
            expect(row?.blockers).toContain(secondPid)
          },
          { timeout: 5_000, interval: 10 },
        )
        continueSecond()
        await Promise.all([a, b])
        expect(await limits.lockedFor([identifier], NOW)).toBe(300)
        expect(await limits.lockedFor([source], NOW)).toBe(300)
        expect(
          await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, 'sign-in.identifier'),
        ).toBeDefined()
        expect(
          await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, 'sign-in.source'),
        ).toBeDefined()
      } finally {
        continueSecond()
        await Promise.allSettled([a, b])
        await Promise.all(clients.map((client) => client.end({ timeout: 1 })))
      }
    },
  )

  it('pins counting, all three sign-in layers and lock checks to one statement each', async () => {
    const budget = signInBudget(limits)
    for (let n = 0; n < 8; n++) {
      expect(
        (
          await countStatements(store, () =>
            budget.failed('member@example.com', '198.51.100.1', NOW),
          )
        ).statements,
      ).toBe(1)
    }
    const check = await countStatements(store, () =>
      budget.lockedFor('member@example.com', '198.51.100.1', NOW),
    )
    expect(check.statements).toBe(1)
    expect(check.result).toBe(300)
    expect(
      (await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, 'sign-in.source'))?.dueAt,
    ).toBe(NOW + 300_000)
  })

  it('shares failures with a new instance and preserves a live lock under concurrent failures', async () => {
    const other = createCountedLimits(store.database.identityCodesDatabase())
    await limits.count([attempt()], NOW)
    await other.count([attempt()], NOW + 1)
    expect(await limits.lockedFor([attempt()], NOW + 1)).toBe(60)
    await Promise.all(Array.from({ length: 10 }, () => other.count([attempt()], NOW + 10_000)))
    expect(await limits.lockedFor([attempt()], NOW + 10_001)).toBe(50)
    expect(await other.lockedFor([attempt()], NOW + 60_001)).toBe(0)
    expect((await limits.count([attempt()], NOW + 60_001))[0]?.count).toBe(1)
  })

  it('does not reset a budget when another process clock is slightly behind', async () => {
    const other = createCountedLimits(store.database.identityCodesDatabase())
    for (const policy of [
      { ...attempt('fixed'), lockMs: 0 },
      { ...attempt('identifier'), windowMs: null },
      { ...attempt('sliding'), sliding: true },
    ]) {
      await limits.count([policy], NOW + 10)
      expect((await other.count([policy], NOW))[0]?.count).toBe(2)
    }
  })

  it('keeps first-attempt windows and mobile pairing retention, with no clock-boundary reset', async () => {
    const fixed = { ...attempt('fixed'), lockMs: 0 }
    expect((await limits.count([fixed], NOW + 59_999))[0]?.count).toBe(1)
    expect((await limits.count([fixed], NOW + 60_001))[0]?.count).toBe(2)
    expect((await limits.count([fixed], NOW + 119_999))[0]?.count).toBe(1)
    const sliding = { ...attempt('sliding'), max: 3, sliding: true }
    await limits.count([sliding], NOW)
    await limits.count([sliding], NOW + 59_000)
    await limits.count([sliding], NOW + 61_000)
    expect(await limits.lockedFor([sliding], NOW + 61_000)).toBe(60)
  })

  it('eight failures lock only their identifier and source pair; success buys no source guesses', async () => {
    const budget = signInBudget(limits)
    for (let n = 0; n < 8; n++) await budget.failed('a@example.com', '198.51.100.1', NOW)
    expect(await budget.lockedFor('a@example.com', '198.51.100.1', NOW)).toBe(300)
    expect(await budget.lockedFor('a@example.com', '198.51.100.2', NOW)).toBe(0)
    expect(await budget.lockedFor('b@example.com', '198.51.100.1', NOW)).toBe(0)
    // Success elsewhere cannot reopen the attacking pair.
    await budget.succeeded('a@example.com', '198.51.100.2')
    expect(await budget.lockedFor('a@example.com', '198.51.100.1', NOW)).toBe(300)
    const cleared = await countStatements(store, () =>
      budget.succeeded('a@example.com', '198.51.100.1'),
    )
    expect(cleared.statements).toBe(2)
    expect(await budget.lockedFor('a@example.com', '198.51.100.1', NOW)).toBe(0)
    for (let n = 0; n < 22; n++) await budget.failed(`other-${n}@example.com`, '198.51.100.1', NOW)
    expect(await budget.lockedFor('fresh@example.com', '198.51.100.1', NOW)).toBe(300)
    expect(await budget.lockedFor('fresh@example.com', '198.51.100.2', NOW)).toBe(0)
  })

  it('expires sparse guesses and applies a higher global backstop to distributed or unknown sources', async () => {
    const budget = signInBudget(limits)
    for (let n = 0; n < 7; n++) await budget.failed('sparse@example.com', '198.51.100.1', NOW)
    await budget.failed('sparse@example.com', '198.51.100.1', NOW + 300_000)
    expect(await budget.lockedFor('sparse@example.com', '198.51.100.1', NOW + 300_000)).toBe(0)
    for (const identifier of ['distributed@example.com', 'unknown@example.com']) {
      for (let n = 0; n < 128; n++) {
        const source = identifier.startsWith('unknown') ? null : `198.51.100.${n + 1}`
        await budget.failed(identifier, source, NOW)
        if (n === 7) expect(await budget.lockedFor(identifier, null, NOW)).toBe(0)
      }
      expect(await budget.lockedFor(identifier, '203.0.113.1', NOW)).toBe(300)
      await budget.failed(identifier, null, NOW + 60_000)
      expect(await budget.lockedFor(identifier, null, NOW + 60_000)).toBe(240)
      expect(await budget.lockedFor(identifier, null, NOW + 300_000)).toBe(0)
    }
  })

  it('starts a finite window when the previous policy retained failures indefinitely', async () => {
    const old = { ...attempt('old'), windowMs: null, max: 8 }
    for (let n = 0; n < 7; n++) await limits.count([old], NOW)
    const changed = await limits.count([{ ...old, max: 128, windowMs: 300_000 }], NOW + 86_400_000)
    expect(changed[0]).toMatchObject({ count: 1, lockedUntil: 0, due: NOW + 86_700_000 })
  })

  it('ignores unknown and loopback sources and groups IPv6 sources by /64', async () => {
    const budget = signInBudget(limits)
    for (let n = 0; n < 30; n++) {
      await budget.failed(`a-${n}@example.com`, n % 2 ? null : '127.0.0.1', NOW)
      await budget.failed(`b-${n}@example.com`, '2001:db8:1:2::1', NOW)
    }
    expect(await budget.lockedFor('fresh@example.com', '127.0.0.1', NOW)).toBe(0)
    expect(await budget.lockedFor('fresh@example.com', '2001:db8:1:2:ffff::9', NOW)).toBe(300)
    expect(await budget.lockedFor('fresh@example.com', '2001:db8:1:3::1', NOW)).toBe(0)
    for (let n = 0; n < 8; n++)
      await budget.failed('victim@example.com', `2001:db8:2:1::${n + 1}`, NOW)
    expect(await budget.lockedFor('victim@example.com', '2001:db8:2:1:ffff::9', NOW)).toBe(300)
    expect(await budget.lockedFor('victim@example.com', '2001:db8:2:2::1', NOW)).toBe(0)
  })

  it('does not evict an existing lock when other keys churn', async () => {
    await limits.count([attempt('victim')], NOW)
    await limits.count([attempt('victim')], NOW)
    for (let n = 0; n < 25; n++) await limits.count([attempt(`other-${n}`)], NOW)
    expect(await limits.lockedFor([attempt('victim')], NOW)).toBe(60)
    expect(await limits.lockedFor([attempt('bystander')], NOW)).toBe(0)
  })

  it('rolls scheduling back with the counter and records a pending expiry during a held cleanup', async () => {
    await expect(
      store.database.transactFor(GLOBAL_CONTEXT, async () => {
        await limits.count([attempt()], NOW)
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    expect(await rows()).toEqual([])
    expect(await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, 'test')).toBeUndefined()
    await limits.count([attempt()], NOW)
    const held = await store.database.jobs.claim({
      workspace: '',
      kind: COUNTED_LIMIT_EXPIRY_KIND,
      key: 'test',
      lane: 'worker',
      holder: 'test',
      holdMs: 60_000,
    })
    expect(held).toBeDefined()
    await limits.count([attempt('other')], NOW + 1)
    expect(
      (await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, 'test'))?.pendingDueAt,
    ).toBe(NOW + 60_001)
  })
})

describe('counter expiry job', () => {
  it('sweeps only its own scope and leaves another scope deadline intact', async () => {
    await limits.count([attempt('one')], NOW - 120_000)
    await limits.count([{ ...attempt('two'), scope: 'other' }], NOW - 120_000)
    const other = await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, 'other')
    const kinds = createJobKinds()
    defineCountedLimitExpiry(kinds, () => NOW)
    await runJobNow(store.database, kinds, { kind: COUNTED_LIMIT_EXPIRY_KIND, key: 'test' })
    expect((await rows()).map((row) => row.key)).toEqual(['two'])
    expect(await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, 'other')).toEqual(other)
  })

  it('removes at most 100 expired rows, preserves live windows and reschedules without a timer', async () => {
    for (let n = 0; n < 102; n++) await limits.count([attempt(`expired-${n}`)], NOW - 120_000)
    await limits.count([attempt('live')], NOW)
    await limits.count([{ ...attempt('identifier'), windowMs: null }], NOW - 120_000)
    const kinds = createJobKinds()
    defineCountedLimitExpiry(kinds, () => NOW)
    expect(
      (await runJobNow(store.database, kinds, { kind: COUNTED_LIMIT_EXPIRY_KIND, key: 'test' }))
        ?.outcome,
    ).toBe('again')
    expect(await rows()).toHaveLength(4)
    expect(
      (await runJobNow(store.database, kinds, { kind: COUNTED_LIMIT_EXPIRY_KIND, key: 'test' }))
        ?.outcome,
    ).toBe('again')
    expect((await rows()).map((row) => row.key)).toEqual(['identifier', 'live'])
    expect((await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, 'test'))?.dueAt).toBe(
      NOW + 60_000,
    )
    const later = createJobKinds()
    defineCountedLimitExpiry(later, () => NOW + 60_000)
    expect(
      (
        await runJobTwice(store.database, later, { kind: COUNTED_LIMIT_EXPIRY_KIND, key: 'test' })
      ).map((r) => r?.outcome),
    ).toEqual(['done', 'done'])
    expect((await rows()).map((row) => row.key)).toEqual(['identifier'])
    expect(await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, 'test')).toBeUndefined()
  })
})
