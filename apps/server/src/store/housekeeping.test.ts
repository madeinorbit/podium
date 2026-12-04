import { asMachineId, asSessionId } from '@podium/model'
import { afterEach, expect, it, vi } from 'vitest'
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
import { seedMessage } from '../test-support/seed-message'
import { seedRows } from '../test-support/seed-rows'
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
    expect((await run.runNow(job, a.workspaceId))?.outcome).toBe('done')
    expect((await a.messages.getMessage('same-id'))?.deliveryStatus).toBe('expired')
    expect((await b.messages.getMessage('same-id'))?.deliveryStatus).toBe('stored')
    // One workspace's backlog yields after one batch, so the other's due job runs now.
    expect(
      (await run.runNow(housekeepingJob('event-log-prune').kind, a.workspaceId))?.outcome,
    ).toBe('again')
    expect(await housekeepingRemaining(a)).toBe(503)
    expect((await run.runNow(job, b.workspaceId))?.outcome).toBe('done')
    expect(await housekeepingRemaining(a)).toBe(503)
    for (const ws of [a, b]) {
      let batches = 0
      while (await housekeepingRemaining(ws)) {
        const result = await run.runNow(housekeepingJob('event-log-prune').kind, ws.workspaceId)
        expect(result?.error).toBeUndefined()
        expect(++batches).toBeLessThan(5)
        if (ws === a) expect(await housekeepingRemaining(b)).toBe(1_003)
      }
      expect(batches).toBe(ws === a ? 2 : 3)
    }
  } finally {
    await run.close(0)
  }
})

it('expires once on replay, re-arms a future deadline and never expires a handed-on message', async () => {
  store = await openTestStore(':memory:')
  await seedHousekeepingMessage(store, 'once')
  await seedRows(
    store,
    async () =>
      await seedMessage(store!.messages, {
        ...expiryMessage('handed'),
        deliveryStatus: 'dispatched',
      }),
  )
  const run = runner(store)
  try {
    await recordWritingStores(store.database, compositionOptions).store(store.workspaceId)
    const result = await runJobTwice(store.database, kinds, {
      kind: housekeepingJob('message-expiry').kind,
      workspace: store.workspaceId,
    })
    expect(result.map((r) => r?.outcome)).toEqual(['done', 'done'])
    const expired = (await store.events.listEventsSince(0)).filter(
      (e) => e.kind === 'message.expired' && e.subject === 'once',
    )
    expect(expired).toHaveLength(1)
    expect((await store.messages.getMessage('handed'))?.deliveryStatus).toBe('dispatched')
    const future = Date.now() + 60_000
    await composedLedgerOf(store)!
      .writes.system('housekeeping')
      .commit({
        write: async (scope) => {
          await store!.messages.addMessage(
            scope,
            expiryMessage('later', new Date(future).toISOString()),
          )
        },
      })
    expect(
      (await run.runNow(housekeepingJob('message-expiry').kind, store.workspaceId))?.outcome,
    ).toBeUndefined()
    expect(
      (await store.database.jobs.get(store.workspaceId, housekeepingJob('message-expiry').kind, ''))
        ?.dueAt,
    ).toBe(future)
    expect((await store.messages.getMessage('later'))?.deliveryStatus).toBe('stored')
  } finally {
    await run.close(0)
  }
})

it('coalesces expiry to one row and does not rewrite it for equal or later deadlines', async () => {
  store = await openTestStore(':memory:')
  const s = store
  const kind = housekeepingJob('message-expiry').kind
  await scheduleHousekeeping(s.database, s.workspaceId, 'message-expiry', '', 10_000)
  const first = await s.database.jobs.get(s.workspaceId, kind, '')
  for (let n = 0; n < 200; n++)
    await scheduleHousekeeping(s.database, s.workspaceId, 'message-expiry', '', 10_000 + n)
  expect(await s.database.jobs.get(s.workspaceId, kind, '')).toEqual(first)
  await scheduleHousekeeping(s.database, s.workspaceId, 'message-expiry', '', 5_000)
  expect((await s.database.jobs.get(s.workspaceId, kind, ''))?.dueAt).toBe(5_000)
  expect((await s.database.jobs.ofKind(s.workspaceId, kind)).length).toBe(1)
})

it('commits connect scans with enrollment and reconnect, including when no device record changed', async () => {
  store = await openTestStore(':memory:')
  const s = store
  const machine = {
    id: asMachineId('hook-machine'),
    name: 'Machine',
    hostname: 'machine',
    tokenHash: 'a'.repeat(64),
    ownerUserId: null,
    podiumManaged: false,
    assignment: { server: false, agentExecution: true },
    assignmentEvidence: { version: 1 as const, source: 'test', requestId: 'connect' },
  }
  const kind = housekeepingJob('connect-scans').kind
  const job = () => s.database.jobs.get(s.workspaceId, kind, machine.id)
  await expect(
    s.transact(async () => {
      await s.machines.enrollMachine(machine)
      throw new Error('rollback connect')
    }),
  ).rejects.toThrow('rollback connect')
  expect(await job()).toBeUndefined()
  expect(await s.machines.enrollMachine(machine)).toBe(true)
  expect((await job())?.dueAt).toBe(0)
  const held = await s.database.jobs.claim({
    workspace: s.workspaceId,
    kind,
    key: machine.id,
    lane: 'machine-link',
    holder: 'connect-test',
    holdMs: 60_000,
  })
  expect(held).toBeDefined()
  await s.database.jobs.finish({ ...held!, holder: 'connect-test' }, { kind: 'done' })
  await expect(
    s.transact(async () => {
      await s.machines.touchMachine(machine.id, machine.hostname)
      throw new Error('rollback reconnect')
    }),
  ).rejects.toThrow('rollback reconnect')
  expect(await job()).toBeUndefined()
  await s.machines.touchMachine(machine.id, machine.hostname)
  const first = await job()
  expect(first?.dueAt).toBe(0)
  await scheduleHousekeeping(s.database, s.workspaceId, 'connect-scans', machine.id, 60_000)
  expect(await job()).toEqual(first)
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

it('coalesces producer writes within the transaction and forgets rolled-back savepoint deadlines', async () => {
  store = await openTestStore(':memory:')
  const s = store
  const schedule = (at: number) =>
    scheduleHousekeeping(s.database, s.workspaceId, 'steward-poll', '', at)
  const spy = vi.spyOn(s.database.jobs, 'schedule')
  try {
    await s.transact(async () => {
      await schedule(1_000)
      await schedule(2_000)
      await expect(
        s.transact(async () => {
          await schedule(500)
          throw new Error('rollback deadline')
        }),
      ).rejects.toThrow('rollback deadline')
      await schedule(750)
      await schedule(900)
      await s.transact(async () => {
        await schedule(100)
      })
      await schedule(200)
    })
    expect(spy).toHaveBeenCalledTimes(4)
    expect(
      (await s.database.jobs.get(s.workspaceId, housekeepingJob('steward-poll').kind, ''))?.dueAt,
    ).toBe(100)
    await s.transact(async () => {
      await schedule(1_000)
    })
    expect(spy).toHaveBeenCalledTimes(5)
  } finally {
    spy.mockRestore()
  }
})

it('schedules orphan queue retention in its insert transaction and drains at most 100 rows per run', async () => {
  store = await openTestStore(':memory:')
  const s = store
  const sessionId = asSessionId('orphan-queue')
  const kind = housekeepingJob('queued-messages-expiry').kind
  await expect(
    s.transact(async () => {
      await s.sync.enqueueMessage({ id: 'rolled-back', sessionId, text: 'rollback', queuedAt: 0 })
      throw new Error('rollback reason')
    }),
  ).rejects.toThrow('rollback reason')
  expect(await s.database.jobs.get(s.workspaceId, kind, sessionId)).toBeUndefined()
  await s.transact(async () => {
    for (let n = 0; n < 253; n++)
      await s.sync.enqueueMessage({ id: `queue-${n}`, sessionId, text: 'old', queuedAt: n })
  })
  expect(await s.database.jobs.get(s.workspaceId, kind, sessionId)).toBeDefined()
  const run = runner(s)
  try {
    for (const remaining of [153, 53, 0]) {
      const result = await run.runNow(kind, s.workspaceId, sessionId)
      expect(result?.error).toBeUndefined()
      expect((await s.sync.listQueuedMessages(sessionId)).length).toBe(remaining)
    }
    expect(await s.database.jobs.get(s.workspaceId, kind, sessionId)).toBeUndefined()
  } finally {
    await run.close(0)
  }
})
