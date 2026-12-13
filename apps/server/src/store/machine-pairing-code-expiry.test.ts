/**
 * THE EXPIRY JOB OF MACHINE PAIRING CODES (POD-7998), and with it the shared expiry kind
 * (`modules/jobs/expiry-kind.ts`): a run deletes one bounded batch of expired codes in its
 * finishing transaction and answers `done` or `again` at the earliest remaining expiry. An idle
 * workspace has no job row and costs only the due scan.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXPIRY_JOB_BATCH } from '../modules/jobs/expiry-kind'
import { createJobKinds, jobKinds } from '../modules/jobs/kinds'
import { loadServerJobKinds } from '../modules/jobs/server-kinds'
import { definePairingCodeExpiryJob } from '../modules/machines/pairing-code-expiry-job'
import { MACHINE_PAIRING_CODE_EXPIRY } from '../modules/machines/pairing-code-expiry-refs'
import type { SessionStore } from '../store'
import {
  crashBetweenEffectAndFinish,
  expectWithinLoopBudget,
  runJobNow,
  runJobTwice,
  testJobRunner,
} from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'
import { workspaceRows } from '../test-support/store-sql'
import { openWorkspaceStores } from '../test-support/workspace-stores'

// In the past of the database's clock, so a row scheduled at an expiry is due.
const NOW = Date.parse('2026-12-01T12:00:00.000Z')
const EXPIRED = NOW - 60_000
const LIVE = NOW + 5 * 60_000
const KIND = MACHINE_PAIRING_CODE_EXPIRY.kind

let store: SessionStore
let kinds: ReturnType<typeof createJobKinds>
const row = () => store.database.jobs.get(store.workspaceId, KIND, '')
const target = () => ({ kind: KIND, workspace: store.workspaceId })
const codes = async (s = store) => await workspaceRows(s, 'machine_pairing_codes', s.workspaceId)
async function seed(s: SessionStore, expiries: readonly number[], prefix = 'CODE') {
  for (const [i, at] of expiries.entries())
    await s.machinePairingCodes.issue(`${prefix}-${i}`, '{}', at - 10 * 60_000, at)
}

beforeEach(async () => {
  store = await openTestStore(':memory:')
  kinds = createJobKinds()
  definePairingCodeExpiryJob(kinds, () => NOW)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await store.close()
})

it('loads a worker kind with a batch of 100, the default hold, retry and park policy', async () => {
  await loadServerJobKinds()
  const kind = jobKinds.get(KIND)
  expect(kind).toMatchObject({ lane: 'worker', maxItems: EXPIRY_JOB_BATCH, atLimit: 'park' })
  expect(EXPIRY_JOB_BATCH).toBe(100)
  expect(kind?.recurring).toBeUndefined()
  expect(kind?.needsMachineLink).toBeUndefined()
  expect(kind?.payload.safeParse(undefined).success).toBe(true)
})

describe('one run', () => {
  it('deletes the expired codes and answers again at the earliest live expiry', async () => {
    await seed(store, [EXPIRED, LIVE])
    const result = await runJobNow(store.database, kinds, target())
    expect(result).toMatchObject({ outcome: 'again' })
    expectWithinLoopBudget(result)
    expect((await codes()).map((c) => Number(c.expires_at))).toEqual([LIVE])
    expect(await row()).toMatchObject({ dueAt: LIVE, holder: null })
  })

  it('answers done and leaves no job row when the last code goes', async () => {
    await seed(store, [EXPIRED, EXPIRED - 1])
    const result = await runJobNow(store.database, kinds, target())
    expect(result).toMatchObject({ outcome: 'done' })
    expectWithinLoopBudget(result)
    expect(await codes()).toEqual([])
    expect(await row()).toBeUndefined()
  })

  it('deletes at most 100 a run and comes due again at once while expired codes are left', async () => {
    await seed(
      store,
      Array.from({ length: EXPIRY_JOB_BATCH + 20 }, (_, i) => EXPIRED - i),
    )
    await seed(store, [LIVE], 'LIVE')
    const runner = testJobRunner(store.database, kinds)
    try {
      const first = await runner.runNow(KIND, store.workspaceId)
      expect(first).toMatchObject({ outcome: 'again' })
      expectWithinLoopBudget(first)
      expect(await codes()).toHaveLength(21)
      // The earliest left is expired, so the row is due already.
      expect((await row())?.dueAt).toBeLessThanOrEqual(NOW)
      const second = await runner.runNow(KIND, store.workspaceId)
      expect(second).toMatchObject({ outcome: 'again' })
      expect((await codes()).map((c) => Number(c.expires_at))).toEqual([LIVE])
      expect(await row()).toMatchObject({ dueAt: LIVE })
    } finally {
      await runner.close(0)
    }
  })

  it('runs twice without deleting a code twice or moving the next expiry', async () => {
    await seed(store, [EXPIRED, LIVE])
    const remove = vi.spyOn(store.machinePairingCodes, 'removeExpired')
    const results = await runJobTwice(store.database, kinds, target())
    expect(results.map((result) => result?.outcome)).toEqual(['again', 'again'])
    for (const result of results) expectWithinLoopBudget(result)
    expect(await Promise.all(remove.mock.results.map((result) => result.value))).toEqual([1, 0])
    expect(await codes()).toHaveLength(1)
    expect(await row()).toMatchObject({ dueAt: LIVE })
  })

  it('rolls a batch back on a crash before the finish; the next holder completes it', async () => {
    const crashKinds = createJobKinds()
    const kind = kinds.get(KIND)
    if (!kind) throw new Error('the pairing code expiry kind is missing')
    crashKinds.define({ ...kind, holdMs: 100 })
    await seed(store, [EXPIRED, LIVE])
    const remove = vi.spyOn(store.machinePairingCodes, 'removeExpired')
    expect(await crashBetweenEffectAndFinish(store.database, crashKinds, target())).toMatchObject({
      outcome: 'again',
    })
    expect(await Promise.all(remove.mock.results.map((result) => result.value))).toEqual([1, 1])
    expect(await codes()).toHaveLength(1)
  })

  it("keeps another workspace's codes and job row untouched", async () => {
    await store.close()
    const [first, second] = await openWorkspaceStores(['ws_pair_a', 'ws_pair_b'], {
      path: ':memory:',
    })
    store = first
    await seed(first, [EXPIRED, LIVE])
    await seed(second, [EXPIRED, LIVE])
    const otherRow = await second.database.jobs.get(second.workspaceId, KIND, '')
    await runJobNow(store.database, kinds, target())
    expect(await codes(first)).toHaveLength(1)
    expect(await codes(second)).toHaveLength(2)
    expect(await second.database.jobs.get(second.workspaceId, KIND, '')).toEqual(otherRow)
  })
})

describe('idle cost', () => {
  it('no code row means no job row, and an idle poll is only the shared due scan', async () => {
    expect(await row()).toBeUndefined()
    // Provisioning schedules other kinds; isolate this kind's idle cost.
    for (const due of await store.database.jobs.due('worker', 100)) {
      await store.database.jobs.cancel(due.workspaceId, due.kind, due.key)
    }
    const runner = testJobRunner(store.database, kinds)
    try {
      const idle = await countStatements(store, () => runner.pollOnce())
      expect(idle.statements).toBe(1)
      for (const query of idle.byQuery.keys()) {
        expect(query).not.toContain(KIND)
        expect(query).not.toContain('machine_pairing_codes')
      }
      expect(await row()).toBeUndefined()
    } finally {
      await runner.close(0)
    }
  })

  it('a run is the batch select, its delete and the earliest-expiry read, plus the finish', async () => {
    await seed(store, [EXPIRED, LIVE])
    const runner = testJobRunner(store.database, kinds)
    try {
      const run = await countStatements(store, () => runner.runNow(KIND, store.workspaceId))
      const own = [...run.byQuery.keys()].filter((q) => q.includes('machine_pairing_codes'))
      expect(own).toHaveLength(3)
      expectWithinLoopBudget(run.result)
    } finally {
      await runner.close(0)
    }
  })
})
