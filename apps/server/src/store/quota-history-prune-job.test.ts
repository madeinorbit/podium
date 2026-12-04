import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createJobKinds, jobKinds } from '../modules/jobs/kinds'
import { loadServerJobKinds } from '../modules/jobs/server-kinds'
import {
  defineQuotaHistoryPruneJob,
  pruneQuotaWindows,
  QUOTA_HISTORY_PRUNE_BATCH,
} from '../modules/quota-history/prune-job'
import {
  QUOTA_HISTORY_PRUNE_JOB,
  QUOTA_HISTORY_RETENTION_MS,
} from '../modules/quota-history/prune-job-refs'
import { QUOTA_SAMPLE_INTERVAL_MS, QuotaSampler } from '../modules/quota-history/service'
import type { SessionStore } from '../store'
import {
  crashBetweenEffectAndFinish,
  expectWithinLoopBudget,
  runJobNow,
  runJobTwice,
  testJobRunner,
} from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { quotaSample, seedQuotaWindows } from '../test-support/quota-history'
import { countStatements, expectConstantStatements } from '../test-support/statement-count'
import { openWorkspaceStores } from '../test-support/workspace-stores'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-01T00:00:00.000Z')
const EXPIRED = NOW - QUOTA_HISTORY_RETENTION_MS - DAY
const RETAINED = NOW - QUOTA_HISTORY_RETENTION_MS + DAY
const BATCH = QUOTA_HISTORY_PRUNE_BATCH

let store: SessionStore
let kinds: ReturnType<typeof createJobKinds>
const row = () => store.database.jobs.get(store.workspaceId, QUOTA_HISTORY_PRUNE_JOB.kind, '')
const target = () => ({ kind: QUOTA_HISTORY_PRUNE_JOB.kind, workspace: store.workspaceId })
const run = () => runJobNow(store.database, kinds, target())

beforeEach(async () => {
  store = await openTestStore(':memory:')
  kinds = createJobKinds()
  defineQuotaHistoryPruneJob(kinds, () => NOW)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await store.close()
})

it('loads a worker kind with the default hold, retry and park policy, without recurrence or machine links', async () => {
  await loadServerJobKinds()
  const kind = jobKinds.get(QUOTA_HISTORY_PRUNE_JOB.kind)
  expect(kind).toMatchObject({ lane: 'worker', maxItems: 500, atLimit: 'park' })
  expect(kind?.recurring).toBeUndefined()
  expect(kind?.needsMachineLink).toBeUndefined()
  expect(kind?.payload.safeParse(undefined).success).toBe(true)
})

describe('scheduled by the window write', () => {
  it('saves the window and its expiry together, and rolls both back', async () => {
    expect(await row()).toBeUndefined()
    await expect(
      store.transact(async () => {
        await store.quotaHistory.record(quotaSample(RETAINED), QUOTA_SAMPLE_INTERVAL_MS)
        expect(await row()).toMatchObject({ dueAt: RETAINED + QUOTA_HISTORY_RETENTION_MS })
        throw new Error('rollback the window')
      }),
    ).rejects.toThrow('rollback the window')
    expect(await row()).toBeUndefined()
    expect(await store.quotaHistory.countAll()).toBe(0)
    await store.quotaHistory.record(quotaSample(RETAINED), QUOTA_SAMPLE_INTERVAL_MS)
    expect(await row()).toMatchObject({
      dueAt: RETAINED + QUOTA_HISTORY_RETENTION_MS,
      key: '',
      lane: 'worker',
      payloadJson: null,
    })
  })

  it.each([
    true,
    false,
  ])('keeps the earlier expiry regardless of insertion order (%s)', async (olderFirst) => {
    const resets = olderFirst ? [EXPIRED, RETAINED] : [RETAINED, EXPIRED]
    for (const [i, reset] of resets.entries()) {
      await store.quotaHistory.record(
        quotaSample(reset, { windowKey: `window-${i}` }),
        QUOTA_SAMPLE_INTERVAL_MS,
      )
    }
    expect(await row()).toMatchObject({ dueAt: EXPIRED + QUOTA_HISTORY_RETENTION_MS })
  })

  it('adds one schedule statement on opening; folding keeps its two statements and issues no job SQL', async () => {
    const sample = quotaSample(RETAINED)
    const open = await countStatements(store, () =>
      store.quotaHistory.record(sample, QUOTA_SAMPLE_INTERVAL_MS),
    )
    expect(open.result).toEqual({ openedWindow: true })
    expect(open.statements).toBe(3) // Previously: newest window + insert = 2.
    const folded = await countStatements(store, () =>
      store.quotaHistory.record({ ...sample, atMs: sample.atMs + 1_000 }, QUOTA_SAMPLE_INTERVAL_MS),
    )
    expect(folded.result).toEqual({ openedWindow: false })
    expect(folded.statements).toBe(2) // Unchanged: newest window + update.
    expect([...folded.byQuery.keys()].filter((query) => /\bjobs\b/i.test(query))).toEqual([])
  })

  it('creates no quota job for an idle workspace and spends only the shared due scan on an idle poll', async () => {
    expect(await row()).toBeUndefined()
    // Provisioning schedules other retention kinds; isolate this kind's idle cost.
    for (const due of await store.database.jobs.due('worker', 100)) {
      await store.database.jobs.cancel(due.workspaceId, due.kind, due.key)
    }
    const runner = testJobRunner(store.database, kinds)
    try {
      const idle = await countStatements(store, () => runner.pollOnce())
      expect(idle.statements).toBe(1)
      for (const query of idle.byQuery.keys()) {
        expect(query).not.toContain(QUOTA_HISTORY_PRUNE_JOB.kind)
        expect(query).not.toContain('quota_windows')
      }
      expect(await row()).toBeUndefined()
    } finally {
      await runner.close(0)
    }
  })
})

describe('bounded retention', () => {
  it('removes the oldest batch, drains 3 batches without a wait, and preserves the exact cutoff', async () => {
    const cutoff = NOW - QUOTA_HISTORY_RETENTION_MS
    await seedQuotaWindows(store, [
      ...Array.from({ length: 3 * BATCH }, (_, i) => cutoff - (3 * BATCH - i) * 60_000),
      cutoff,
      RETAINED,
    ])
    const runner = testJobRunner(store.database, kinds)
    try {
      for (let batch = 0; batch < 3; batch++) {
        const result = await runner.runNow(QUOTA_HISTORY_PRUNE_JOB.kind, store.workspaceId)
        expect(result).toMatchObject({ outcome: 'again' })
        expectWithinLoopBudget(result)
        expect(await store.quotaHistory.countAll()).toBe((2 - batch) * BATCH + 2)
        expect(await store.quotaHistory.oldestReset()).toBe(cutoff - (2 - batch) * BATCH * 60_000)
        // 'more' releases a due row, so runNow takes the next batch without forcing it due.
        expect((await row())?.dueAt).toBeLessThanOrEqual(Date.now())
      }
      await runner.runNow(QUOTA_HISTORY_PRUNE_JOB.kind, store.workspaceId)
      expect(await row()).toMatchObject({ dueAt: NOW, holder: null })
      expect(await store.quotaHistory.countAll()).toBe(2)
    } finally {
      await runner.close(0)
    }
  })

  it('finishes and removes the job when the last window leaves', async () => {
    await seedQuotaWindows(store, [EXPIRED])
    expect(await run()).toMatchObject({ outcome: 'done' })
    expect(await row()).toBeUndefined()
    expect(await store.quotaHistory.countAll()).toBe(0)
  })

  it('runs twice without deleting a window twice or moving the next expiry', async () => {
    await seedQuotaWindows(store, [EXPIRED, RETAINED])
    const prune = vi.spyOn(store.quotaHistory, 'prune')
    const results = await runJobTwice(store.database, kinds, target())
    expect(results.map((result) => result?.outcome)).toEqual(['again', 'again'])
    expect(await Promise.all(prune.mock.results.map((result) => result.value))).toEqual([1, 0])
    expect(await store.quotaHistory.countAll()).toBe(1)
    expect(await row()).toMatchObject({ dueAt: RETAINED + QUOTA_HISTORY_RETENTION_MS })
  })

  it('rolls back a batch on a crash before finish and lets the next holder complete it', async () => {
    const crashKinds = createJobKinds()
    const kind = kinds.get(QUOTA_HISTORY_PRUNE_JOB.kind)
    if (!kind) throw new Error('quota history kind is missing')
    crashKinds.define({ ...kind, holdMs: 100 })
    await seedQuotaWindows(store, [EXPIRED, RETAINED])
    const prune = vi.spyOn(store.quotaHistory, 'prune')
    expect(await crashBetweenEffectAndFinish(store.database, crashKinds, target())).toMatchObject({
      outcome: 'again',
    })
    // Both attempts removed one: the first delete was rolled back with the failed finish.
    expect(await Promise.all(prune.mock.results.map((result) => result.value))).toEqual([1, 1])
    expect(await store.quotaHistory.countAll()).toBe(1)
    expect(await row()).toMatchObject({ dueAt: RETAINED + QUOTA_HISTORY_RETENTION_MS })
  })

  it('keeps another workspace and its queue untouched, including an idle workspace', async () => {
    await store.close()
    const [first, second, idle] = await openWorkspaceStores(
      ['ws_quota_a', 'ws_quota_b', 'ws_quota_idle'],
      { path: ':memory:' },
    )
    store = first
    await seedQuotaWindows(first, [EXPIRED, RETAINED])
    await seedQuotaWindows(second, [EXPIRED, RETAINED])
    const otherRow = await second.database.jobs.get(
      second.workspaceId,
      QUOTA_HISTORY_PRUNE_JOB.kind,
      '',
    )
    await run()
    expect(await first.quotaHistory.countAll()).toBe(1)
    expect(await second.quotaHistory.countAll()).toBe(2)
    expect(
      await second.database.jobs.get(second.workspaceId, QUOTA_HISTORY_PRUNE_JOB.kind, ''),
    ).toEqual(otherRow)
    expect(
      await idle.database.jobs.get(idle.workspaceId, QUOTA_HISTORY_PRUNE_JOB.kind, ''),
    ).toBeUndefined()
  })

  it('leaves expiry to the worker: a sampler pass issues no delete', async () => {
    await seedQuotaWindows(store, [EXPIRED])
    const sampler = new QuotaSampler(store.quotaHistory, async () => [])
    try {
      const pass = await countStatements(store, () => sampler.sampleNow())
      expect(pass.result).toEqual([])
      expect([...pass.byQuery.keys()].filter((query) => /\bdelete\b/i.test(query))).toEqual([])
      expect(await store.quotaHistory.countAll()).toBe(1)
      await run()
      expect(await store.quotaHistory.countAll()).toBe(0)
    } finally {
      sampler.dispose()
    }
  })
})

describe('fixed statement budgets on both engines', () => {
  it.each([
    false,
    true,
  ])('pins one run at 3 or 4 statements, regardless of history size (full batch: %s)', async (fullBatch) => {
    await expectConstantStatements(
      {
        name: `quota-history.prune (${fullBatch ? 'full' : 'partial'} batch)`,
        sizes: fullBatch ? [BATCH, 3 * BATCH] : [1, BATCH - 1],
        async setup(size) {
          const fixture = await openTestStore(':memory:')
          await seedQuotaWindows(
            fixture,
            Array.from({ length: size }, () => EXPIRED),
          )
          if (!fullBatch) await seedQuotaWindows(fixture, [RETAINED], true, 'retained')
          return { fixture, runner: testJobRunner(fixture.database, kinds) }
        },
        target: ({ fixture }) => fixture,
        run: async ({ fixture, runner }) => {
          const result = await runner.runNow(QUOTA_HISTORY_PRUNE_JOB.kind, fixture.workspaceId)
          expectWithinLoopBudget(result)
          return result
        },
        async check(result, { fixture }, size) {
          expect(result).toMatchObject({ outcome: 'again' })
          expect(await fixture.quotaHistory.countAll()).toBe(fullBatch ? size - BATCH : 1)
        },
        async teardown({ fixture, runner }) {
          await runner.close(0)
          await fixture.close()
        },
      },
      fullBatch ? 3 : 4,
    )
  })

  it('the non-full handler uses just one bounded delete and one indexed next-window read', async () => {
    await seedQuotaWindows(store, [EXPIRED, RETAINED])
    const result = await countStatements(store, () =>
      store.transact(() => pruneQuotaWindows(store, BATCH, NOW)),
    )
    expect(result.result).toEqual({ again: { at: RETAINED + QUOTA_HISTORY_RETENTION_MS } })
    expect(result.statements).toBe(2)
  })
})
