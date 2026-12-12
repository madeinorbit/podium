/** Durable budgets and single-statement pins, run unchanged on SQLite and Postgres. */
import { type CountedAttempt, type CountedLimits, createCountedLimits } from '@podium/identity'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { signInBudget } from '../../../../../packages/identity/src/sign-in'
import { COUNTED_LIMIT_EXPIRY_KIND } from '../migrations/counted-limit-expiry'
import { createJobKinds } from '../modules/jobs/kinds'
import { defineCountedLimitExpiry } from '../modules/limits/expiry-job'
import type { SessionStore } from '../store'
import { runJobNow, runJobTwice } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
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
  it('pins counting, both sign-in layers and lock checks to one statement each', async () => {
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
    expect((await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, ''))?.dueAt).toBe(
      NOW + 300_000,
    )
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

  it('never expires identifier failures before success or lock, and success clears no source failures', async () => {
    const budget = signInBudget(limits)
    for (let n = 0; n < 7; n++) await budget.failed('a@example.com', '198.51.100.1', NOW)
    await budget.failed('a@example.com', null, NOW + 86_400_000)
    expect(await budget.lockedFor('a@example.com', null, NOW + 86_400_000)).toBe(300)
    await budget.succeeded('a@example.com')
    expect(await budget.lockedFor('a@example.com', null, NOW + 86_400_000)).toBe(0)
    for (let n = 0; n < 23; n++) await budget.failed(`other-${n}@example.com`, '198.51.100.1', NOW)
    expect(await budget.lockedFor('fresh@example.com', '198.51.100.1', NOW)).toBe(300)
    expect(await budget.lockedFor('fresh@example.com', '198.51.100.2', NOW)).toBe(0)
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
    expect(await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, '')).toBeUndefined()
    await limits.count([attempt()], NOW)
    const held = await store.database.jobs.claim({
      workspace: '',
      kind: COUNTED_LIMIT_EXPIRY_KIND,
      key: '',
      lane: 'worker',
      holder: 'test',
      holdMs: 60_000,
    })
    expect(held).toBeDefined()
    await limits.count([attempt('other')], NOW + 1)
    expect((await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, ''))?.pendingDueAt).toBe(
      NOW + 60_001,
    )
  })
})

describe('counter expiry job', () => {
  it('removes at most 100 expired rows, preserves live windows and reschedules without a timer', async () => {
    for (let n = 0; n < 102; n++) await limits.count([attempt(`expired-${n}`)], NOW - 120_000)
    await limits.count([attempt('live')], NOW)
    await limits.count([{ ...attempt('identifier'), windowMs: null }], NOW - 120_000)
    const kinds = createJobKinds()
    defineCountedLimitExpiry(kinds, () => NOW)
    expect(
      (await runJobNow(store.database, kinds, { kind: COUNTED_LIMIT_EXPIRY_KIND }))?.outcome,
    ).toBe('again')
    expect(await rows()).toHaveLength(4)
    expect(
      (await runJobNow(store.database, kinds, { kind: COUNTED_LIMIT_EXPIRY_KIND }))?.outcome,
    ).toBe('again')
    expect((await rows()).map((row) => row.key)).toEqual(['identifier', 'live'])
    expect((await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, ''))?.dueAt).toBe(
      NOW + 60_000,
    )
    const later = createJobKinds()
    defineCountedLimitExpiry(later, () => NOW + 60_000)
    expect(
      (await runJobTwice(store.database, later, { kind: COUNTED_LIMIT_EXPIRY_KIND })).map(
        (r) => r?.outcome,
      ),
    ).toEqual(['done', 'done'])
    expect((await rows()).map((row) => row.key)).toEqual(['identifier'])
    expect(await store.database.jobs.get('', COUNTED_LIMIT_EXPIRY_KIND, '')).toBeUndefined()
  })
})
