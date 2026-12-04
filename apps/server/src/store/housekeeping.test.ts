import { afterEach, expect, it } from 'vitest'
import { composedLedgerOf, recordWritingStores } from '../ledger-composition'
import { defineHousekeepingJobs } from '../modules/housekeeping/jobs'
import { housekeepingJob, scheduleHousekeeping } from '../modules/housekeeping/schedule'
import { createJobKinds } from '../modules/jobs/kinds'
import { JobRunner } from '../modules/jobs/runner'
import type { SessionStore } from '../store'
import {
  expiryMessage,
  housekeepingRemaining,
  seedHousekeepingBacklog,
  seedHousekeepingMessage,
} from '../test-support/housekeeping'
import { runJobTwice } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { openWorkspaceStores } from '../test-support/workspace-stores'

let store: SessionStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})
const kinds = createJobKinds()
defineHousekeepingJobs(kinds)
const compositionOptions = { now: Date.now, effectExecutors: { get: () => undefined } }
function runner(s: SessionStore) {
  return new JobRunner({
    database: s.database,
    kinds,
    lane: 'worker',
    workspaceStore: recordWritingStores(s.database, compositionOptions).store,
  })
}

it("provisions sparse retention jobs for every workspace and keeps one workspace's effects in that workspace", async () => {
  const [a, b] = await openWorkspaceStores(['housekeeping-a', 'housekeeping-b'])
  store = a
  for (const ws of [a, b]) {
    expect(
      await ws.database.jobs.get(ws.workspaceId, housekeepingJob('event-log-prune').kind, ''),
    ).toBeDefined()
    await seedHousekeepingMessage(ws, 'same-id')
    await seedHousekeepingBacklog(ws, 1_003)
  }
  const run = runner(a)
  try {
    const job = housekeepingJob('message-expiry').kind
    expect((await run.runNow(job, a.workspaceId, 'same-id'))?.outcome).toBe('done')
    expect((await a.messages.getMessage('same-id'))?.deliveryStatus).toBe('expired')
    expect((await b.messages.getMessage('same-id'))?.deliveryStatus).toBe('stored')
    expect((await run.runNow(job, b.workspaceId, 'same-id'))?.outcome).toBe('done')
    for (const ws of [a, b]) {
      let batches = 0
      while (await housekeepingRemaining(ws)) {
        const result = await run.runNow(housekeepingJob('event-log-prune').kind, ws.workspaceId)
        expect(result?.error).toBeUndefined()
        expect(++batches).toBeLessThan(5)
        if (ws === a) expect(await housekeepingRemaining(b)).toBe(1_003)
      }
      expect(batches).toBe(3)
    }
  } finally {
    await run.close(0)
  }
})

it('expires once on replay, re-arms a future deadline and never expires a handed-on message', async () => {
  store = await openTestStore(':memory:')
  await seedHousekeepingMessage(store, 'once')
  const run = runner(store)
  try {
    await recordWritingStores(store.database, compositionOptions).store(store.workspaceId)
    const result = await runJobTwice(store.database, kinds, {
      kind: housekeepingJob('message-expiry').kind,
      workspace: store.workspaceId,
      key: 'once',
    })
    expect(result.map((r) => r?.outcome)).toEqual(['done', 'done'])
    const expired = (await store.events.listEventsSince(0)).filter(
      (e) => e.kind === 'message.expired' && e.subject === 'once',
    )
    expect(expired).toHaveLength(1)
    const future = Date.now() + 60_000
    await composedLedgerOf(store)!
      .writes.system('housekeeping')
      .commit({
        write: async (scope) => {
          await store!.messages.addMessage(
            scope,
            expiryMessage('later', new Date(future).toISOString()),
          )
          await scheduleHousekeeping(store!.database, store!.workspaceId, 'message-expiry', 'later')
        },
      })
    expect(
      (await run.runNow(housekeepingJob('message-expiry').kind, store.workspaceId, 'later'))
        ?.outcome,
    ).toBe('again')
    expect(
      (
        await store.database.jobs.get(
          store.workspaceId,
          housekeepingJob('message-expiry').kind,
          'later',
        )
      )?.dueAt,
    ).toBe(future)
    expect((await store.messages.getMessage('later'))?.deliveryStatus).toBe('stored')
  } finally {
    await run.close(0)
  }
})

it('retains and prunes outside-effect receipts in bounded oldest-first batches', async () => {
  store = await openTestStore(':memory:')
  for (let i = 0; i < 7; i++)
    await store.maintenance.recordCommand(
      { status: 'applied', jobKind: 'worktree-gc', runKey: String(i) },
      `2000-01-0${i + 1}T00:00:00.000Z`,
    )
  expect(await store.maintenance.pruneCommandsBatch('2000-01-05T00:00:00.000Z', 2)).toBe(2)
  expect(await store.maintenance.getCommand('worktree-gc', '0')).toBeUndefined()
  expect(await store.maintenance.getCommand('worktree-gc', '2')).toBeDefined()
  expect(await store.maintenance.pruneCommandsBatch('2000-01-05T00:00:00.000Z', 100)).toBe(2)
  expect(await store.maintenance.getCommand('worktree-gc', '4')).toBeDefined()
})
