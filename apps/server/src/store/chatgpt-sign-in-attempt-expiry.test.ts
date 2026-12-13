/**
 * THE EXPIRY JOB OF CHATGPT SIGN-IN ATTEMPTS (POD-7999), built with the shared expiry kind
 * (`modules/jobs/expiry-kind.ts`): a run deletes one bounded batch of attempts whose `delete_at`
 * has passed, in its finishing transaction, and answers `done` or `again` at the earliest
 * remaining `delete_at`. An idle workspace has no job row and costs only the due scan.
 */

import { asUserId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineChatgptAttemptExpiryJob } from '../modules/credentials/chatgpt-plan/attempt-expiry-job'
import { CHATGPT_ATTEMPT_EXPIRY } from '../modules/credentials/chatgpt-plan/attempt-expiry-refs'
import { EXPIRY_JOB_BATCH } from '../modules/jobs/expiry-kind'
import { createJobKinds, jobKinds } from '../modules/jobs/kinds'
import { loadServerJobKinds } from '../modules/jobs/server-kinds'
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

// In the past of the database's clock, so a row scheduled at a delete time is due.
const NOW = Date.parse('2026-12-01T12:00:00.000Z')
const EXPIRED = NOW - 60_000
const LIVE = NOW + 5 * 60_000
const KIND = CHATGPT_ATTEMPT_EXPIRY.kind

let store: SessionStore
let kinds: ReturnType<typeof createJobKinds>
const row = () => store.database.jobs.get(store.workspaceId, KIND, '')
const target = () => ({ kind: KIND, workspace: store.workspaceId })
const codes = async (s = store) => await workspaceRows(s, 'chatgpt_sign_in_attempts', s.workspaceId)
/** Attempts whose rows are due for deletion at `deletes`; the sealed value is a stand-in. */
async function seed(s: SessionStore, deletes: readonly number[], prefix = 'chatgpt_seed') {
  for (const [i, at] of deletes.entries())
    await s.chatgptSignInAttempts.insert({
      id: `${prefix}-${i}`,
      ownerUserId: asUserId('user:chatgpt-expiry'),
      label: undefined,
      state: `${prefix}-state-${i}`,
      redirectUri: 'http://127.0.0.1:1455/auth/callback',
      returningJson: undefined,
      sealed: { ciphertext: Buffer.from('sealed'), nonce: Buffer.from('nonce'), keyId: 'key' },
      createdAt: at - 20 * 60_000,
      expiresAt: at - 10 * 60_000,
      deleteAt: at,
    })
}

beforeEach(async () => {
  store = await openTestStore(':memory:')
  kinds = createJobKinds()
  defineChatgptAttemptExpiryJob(kinds, () => NOW)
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
  it('deletes the due attempts and answers again at the earliest remaining delete time', async () => {
    await seed(store, [EXPIRED, LIVE])
    const result = await runJobNow(store.database, kinds, target())
    expect(result).toMatchObject({ outcome: 'again' })
    expectWithinLoopBudget(result)
    expect((await codes()).map((c) => Number(c.delete_at))).toEqual([LIVE])
    expect(await row()).toMatchObject({ dueAt: LIVE, holder: null })
  })

  it('answers done and leaves no job row when the last attempt goes', async () => {
    await seed(store, [EXPIRED, EXPIRED - 1])
    const result = await runJobNow(store.database, kinds, target())
    expect(result).toMatchObject({ outcome: 'done' })
    expectWithinLoopBudget(result)
    expect(await codes()).toEqual([])
    expect(await row()).toBeUndefined()
  })

  it('deletes at most 100 a run and comes due again at once while due attempts are left', async () => {
    await seed(
      store,
      Array.from({ length: EXPIRY_JOB_BATCH + 20 }, (_, i) => EXPIRED - i),
    )
    await seed(store, [LIVE], 'chatgpt_live')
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
      expect((await codes()).map((c) => Number(c.delete_at))).toEqual([LIVE])
      expect(await row()).toMatchObject({ dueAt: LIVE })
    } finally {
      await runner.close(0)
    }
  })

  it('runs twice without deleting an attempt twice or moving the next delete time', async () => {
    await seed(store, [EXPIRED, LIVE])
    const remove = vi.spyOn(store.chatgptSignInAttempts, 'removeExpired')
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
    if (!kind) throw new Error('the attempt expiry kind is missing')
    crashKinds.define({ ...kind, holdMs: 100 })
    await seed(store, [EXPIRED, LIVE])
    const remove = vi.spyOn(store.chatgptSignInAttempts, 'removeExpired')
    expect(await crashBetweenEffectAndFinish(store.database, crashKinds, target())).toMatchObject({
      outcome: 'again',
    })
    expect(await Promise.all(remove.mock.results.map((result) => result.value))).toEqual([1, 1])
    expect(await codes()).toHaveLength(1)
  })

  it("keeps another workspace's attempts and job row untouched", async () => {
    await store.close()
    const [first, second] = await openWorkspaceStores(['ws_chatgpt_a', 'ws_chatgpt_b'], {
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
  it('no attempt row means no job row, and an idle poll is only the shared due scan', async () => {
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
        expect(query).not.toContain('chatgpt_sign_in_attempts')
      }
      expect(await row()).toBeUndefined()
    } finally {
      await runner.close(0)
    }
  })

  it('a run is the batch select, its delete and the earliest delete-time read, plus the finish', async () => {
    await seed(store, [EXPIRED, LIVE])
    const runner = testJobRunner(store.database, kinds)
    try {
      const run = await countStatements(store, () => runner.runNow(KIND, store.workspaceId))
      const own = [...run.byQuery.keys()].filter((q) => q.includes('chatgpt_sign_in_attempts'))
      expect(own).toHaveLength(3)
      expectWithinLoopBudget(run.result)
    } finally {
      await runner.close(0)
    }
  })
})
