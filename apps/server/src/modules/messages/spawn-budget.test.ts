import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asIssueId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { legacyWorkspaceQueries } from '../../store/executor/sync-drizzle'
import { NotificationArbiter } from '../../store/notification-facts'
import {
  type EffectOnceCase,
  expectEffectOnceAcrossRestart,
  expectEffectOnceTwice,
  TransactionFaultError,
} from '../../test-support/effect-once'
import {
  SPAWN_AT,
  SPAWN_ISSUE,
  spawnedSessionCount,
  spawnFixture,
  spawnMessage,
} from '../../test-support/message-spawn'
import { openTestStore } from '../../test-support/open-test-store'
import {
  countStatements,
  expectArmed,
  expectConstantStatements,
  type StatementPin,
} from '../../test-support/statement-count'
import { DeliveryBrakes, SPAWN_BUDGET_PER_DAY, WAKE_COOLDOWN_MS } from './brakes'
import { type MessageDeliveryDeps, SPAWN_CLAIM_TTL_MS } from './service'

const dirs: string[] = []
const FACT_KEY = `message.spawn:${spawnMessage().id}`

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function savedDatabase(): string {
  const dir = mkdtempSync(join(tmpdir(), 'podium-spawn-budget-'))
  dirs.push(dir)
  return join(dir, 'podium.db')
}

async function open(
  path = ':memory:',
  now: () => string = () => SPAWN_AT,
  wrap: (transact: MessageDeliveryDeps['transact']) => MessageDeliveryDeps['transact'] = (t) => t,
) {
  const store = await openTestStore(path)
  await store.machines.upsertMachine({
    id: 'spawn-test-machine',
    name: 'Spawn test',
    hostname: 'spawn.example.test',
    tokenHash: 'spawn-test-token',
    ownerUserId: null,
  })
  const fixture = await spawnFixture(store, { now, transact: wrap(store.transact.bind(store)) })
  return {
    ...fixture,
    store,
    arbiter: new NotificationArbiter(store.notificationFacts, now),
    close: async () => {
      fixture.service.dispose()
      await store.close()
    },
  }
}
type Instance = Awaited<ReturnType<typeof open>>

async function spawnCase(): Promise<EffectOnceCase<Instance>> {
  const path = savedDatabase()
  const seed = await open(path)
  await seed.seed()
  await seed.close()
  return {
    open: async (fault) => await open(path, undefined, (transact) => fault.wrap(transact)),
    trigger: async (h) => {
      await h.trigger()
    },
    count: async (h) => {
      const count = await spawnedSessionCount(h.store)
      expect(await h.arbiter.isClaimed(FACT_KEY, 'spawn')).toBe(count > 0)
      expect(await budgetRows(h.store)).toEqual(
        count === 0 ? [] : [{ issue_key: SPAWN_ISSUE, day: SPAWN_AT.slice(0, 10), count: 1 }],
      )
      return count
    },
    close: async (h) => await h.close(),
  }
}

async function budgetRows(store: SessionStore) {
  const queries = legacyWorkspaceQueries(store.database.queries, store.workspaceId)
  return await store.transact(
    async () =>
      await queries.rootDb.all<{ issue_key: string; day: string; count: number }>(sql`
      SELECT issue_key, day, count FROM message_spawn_budgets
      WHERE workspace_id = ${store.workspaceId} ORDER BY issue_key, day
    `),
  )
}

describe('the spawn budget and message claim are durable', () => {
  it('starts one saved session for two attempts at the same message', async () => {
    await expectEffectOnceTwice(await spawnCase())
  })

  it('rolls both marks back before commit and starts once across restarted services', async () => {
    await expectEffectOnceAcrossRestart(await spawnCase())
  })

  it.each([
    'refused',
    'throwing',
  ] as const)('a %s spawn releases its claim and spends both retries', async (failure) => {
    const h = await open()
    try {
      await h.seed()
      const failed = new Error('machine unavailable')
      const spawn = vi.spyOn(h.spawnOnWake, 'spawn')
      if (failure === 'refused') spawn.mockResolvedValueOnce({ ok: false, reason: failed.message })
      else spawn.mockRejectedValueOnce(failed)
      if (failure === 'refused') expect(await h.trigger()).toMatchObject({ disposition: 'held' })
      else await expect(h.trigger()).rejects.toBe(failed)
      expect(await h.arbiter.isClaimed(FACT_KEY, 'spawn')).toBe(false)
      expect(await spawnedSessionCount(h.store)).toBe(0)
      expect(await h.trigger()).toMatchObject({ disposition: 'spawning' })
      expect(await spawnedSessionCount(h.store)).toBe(1)
      expect(await budgetRows(h.store)).toEqual([
        { issue_key: SPAWN_ISSUE, day: SPAWN_AT.slice(0, 10), count: 2 },
      ])
    } finally {
      await h.close()
    }
  })

  it('keeps a charged unit after a crash before spawn, holding the message until ten minutes pass', async () => {
    const path = savedDatabase()
    let clock = Date.parse(SPAWN_AT)
    const now = () => new Date(clock).toISOString()
    let crash = true
    const h = await open(path, now, (transact) => async (fn) => {
      const result = await transact(fn)
      if (crash) {
        crash = false
        throw new TransactionFaultError()
      }
      return result
    })
    await h.seed()
    await expect(h.trigger()).rejects.toBeInstanceOf(TransactionFaultError)
    expect(await h.arbiter.isClaimed(FACT_KEY, 'spawn')).toBe(true)
    expect(await spawnedSessionCount(h.store)).toBe(0)
    expect(await budgetRows(h.store)).toEqual([
      { issue_key: SPAWN_ISSUE, day: SPAWN_AT.slice(0, 10), count: 1 },
    ])
    await h.close()
    const restarted = await open(path, now)
    try {
      expect(await restarted.trigger()).toMatchObject({ reason: 'spawn in progress' })
      clock += SPAWN_CLAIM_TTL_MS - 1
      expect(await restarted.trigger()).toMatchObject({ reason: 'spawn in progress' })
      clock += 2 // NotificationArbiter's existing expiry comparison is strict.
      expect(await restarted.trigger()).toMatchObject({ disposition: 'spawning' })
      expect(await spawnedSessionCount(restarted.store)).toBe(1)
      expect(await budgetRows(restarted.store)).toEqual([
        { issue_key: SPAWN_ISSUE, day: SPAWN_AT.slice(0, 10), count: 2 },
      ])
    } finally {
      await restarted.close()
    }
  })

  it('retires the message claim on exhaustion, allowing the same message on the next UTC day', async () => {
    let clock = '2026-12-04T23:59:00.000Z'
    const h = await open(undefined, () => clock)
    try {
      await h.seed()
      for (let i = 0; i < SPAWN_BUDGET_PER_DAY; i++) await h.service.takeSpawnBudget(SPAWN_ISSUE)
      expect(await h.trigger()).toMatchObject({ reason: 'spawn budget exhausted' })
      expect(await h.arbiter.isClaimed(FACT_KEY, 'spawn')).toBe(false)
      expect(await spawnedSessionCount(h.store)).toBe(0)
      clock = '2026-12-05T00:00:00.000Z'
      expect(await h.trigger()).toMatchObject({ disposition: 'spawning' })
      expect(await budgetRows(h.store)).toEqual([
        { issue_key: SPAWN_ISSUE, day: '2026-12-05', count: 1 },
      ])
    } finally {
      await h.close()
    }
  })

  it('retains the claim if recording the successful spawn fails, since its session already exists', async () => {
    const h = await open()
    try {
      await h.seed()
      const failed = new Error('audit write failed')
      vi.spyOn(h.store.events, 'appendEvent').mockRejectedValueOnce(failed)
      expect(await h.trigger()).toMatchObject({ disposition: 'spawning' })
      expect(await h.arbiter.isClaimed(FACT_KEY, 'spawn')).toBe(true)
      expect(await spawnedSessionCount(h.store)).toBe(1)
      expect(await h.trigger()).toMatchObject({ reason: 'spawn in progress' })
      expect(await spawnedSessionCount(h.store)).toBe(1)
    } finally {
      await h.close()
    }
  })

  it('releases the spawn claim when the wake claim loses, retaining the charged unit', async () => {
    let clock = Date.parse(SPAWN_AT)
    const h = await open(undefined, () => new Date(clock).toISOString())
    try {
      const message = { ...spawnMessage(), fromKind: 'superagent' as const }
      const key = `superagent|${SPAWN_ISSUE}`
      await h.seed(message)
      expect(
        await h.store.messages.claimWakeCooldown(key, SPAWN_AT, '2026-12-03T00:00:00.000Z'),
      ).toBe(true)
      expect(await h.trigger(message)).toMatchObject({
        reason: 'wake cooldown',
        disposition: 'held',
      })
      expect(await h.arbiter.isClaimed(FACT_KEY, 'spawn')).toBe(false)
      expect(await spawnedSessionCount(h.store)).toBe(0)
      expect(await budgetRows(h.store)).toEqual([
        { issue_key: SPAWN_ISSUE, day: SPAWN_AT.slice(0, 10), count: 1 },
      ])
      clock += WAKE_COOLDOWN_MS + 1
      expect(await h.trigger(message)).toMatchObject({ disposition: 'spawning' })
      expect(await spawnedSessionCount(h.store)).toBe(1)
      expect(await budgetRows(h.store)).toEqual([
        { issue_key: SPAWN_ISSUE, day: SPAWN_AT.slice(0, 10), count: 2 },
      ])
    } finally {
      await h.close()
    }
  })

  it('keeps the existing claim metadata and ten-minute expiry', async () => {
    const h = await open()
    try {
      await h.seed()
      const claim = vi.spyOn(h.store.notificationFacts, 'claim')
      await h.trigger()
      expect(claim).toHaveBeenCalledWith({
        factKey: FACT_KEY,
        target: 'spawn',
        source: 'message.spawn',
        issueId: null,
        createdAt: SPAWN_AT,
        expiresAt: '2026-12-04T00:10:00.000Z',
      })
    } finally {
      await h.close()
    }
  })

  it('takes exactly two statements for a unit, regardless of earlier days or other issues', async () => {
    const pin: StatementPin<Instance & { brakes: DeliveryBrakes }> = {
      name: 'DeliveryBrakes.takeSpawnBudget',
      setup: async (size) => {
        const h = await open()
        for (let i = 0; i < size; i++) {
          await h.store.messages.takeSpawnBudget(`other-${i}`, '2026-12-03', 10)
          const day = new Date(Date.UTC(2025, 0, size - i)).toISOString().slice(0, 10)
          await h.store.messages.takeSpawnBudget(SPAWN_ISSUE, day, 10)
        }
        const brakes = new DeliveryBrakes({
          messages: h.store.messages,
          now: () => SPAWN_AT,
          onCooldownElapsed: () => {},
        })
        return { ...h, brakes }
      },
      target: (h) => h.store,
      run: (h) => h.brakes.takeSpawnBudget(SPAWN_ISSUE),
      check: async (result, h) => {
        expect(result).toEqual({ ok: true, count: 1 })
        const rows = await budgetRows(h.store)
        expect(rows.filter((row) => row.issue_key === SPAWN_ISSUE)).toEqual([
          { issue_key: SPAWN_ISSUE, day: SPAWN_AT.slice(0, 10), count: 1 },
        ])
      },
      teardown: async (h) => {
        h.brakes.dispose()
        await h.close()
      },
    }
    await expectConstantStatements(pin, 2)
    await expectArmed(pin, 2, (h, size) => {
      const take = h.store.messages.takeSpawnBudget.bind(h.store.messages)
      const spy = vi
        .spyOn(h.store.messages, 'takeSpawnBudget')
        .mockImplementation(async (...args) => {
          for (let i = 0; i < size; i++) await h.store.messages.getWakeCooldown(`other-${i}`)
          return await take(...args)
        })
      return () => spy.mockRestore()
    })
  })

  it('reads no spawn event rows when admitting a spawn and does no counter work for a losing claim', async () => {
    const h = await open()
    try {
      await h.seed()
      const log = vi
        .spyOn(h.store.events, 'listEventsSince')
        .mockRejectedValue(new Error('no log read'))
      const byDay = vi
        .spyOn(h.store.events, 'listSpawnEventsOfDay')
        .mockRejectedValue(new Error('no event count'))
      const budget = vi.spyOn(h.store.messages, 'takeSpawnBudget')
      await h.trigger()
      const repeat = await countStatements(h.store, async () => await h.trigger())
      expect(repeat.result).toMatchObject({ reason: 'spawn in progress' })
      expect(repeat.statements).toBe(1)
      expect(budget).toHaveBeenCalledTimes(1)
      expect(log).not.toHaveBeenCalled()
      expect(byDay).not.toHaveBeenCalled()
      expect(await h.service.takeSpawnBudget(asIssueId('another-issue'))).toEqual({
        ok: true,
        count: 1,
      })
    } finally {
      await h.close()
    }
  })
})
