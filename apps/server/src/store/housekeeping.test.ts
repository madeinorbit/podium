import { asMachineId, asSessionId } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { afterEach, expect, it, vi } from 'vitest'
import { composedLedgerOf } from '../ledger-composition'
import { defineHousekeepingJobs } from '../modules/housekeeping/jobs'
import { housekeepingJob, scheduleHousekeeping } from '../modules/housekeeping/schedule'
import { createJobKinds } from '../modules/jobs/kinds'
import { heldJobStores, JobRunner } from '../modules/jobs/runner'
import type { SessionStore } from '../store'
import {
  expiryMessage,
  housekeepingRemaining,
  seedHousekeepingBacklog,
  seedHousekeepingMessage,
} from '../test-support/housekeeping'
import { runJobTwice } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { testRecordWritingStores } from '../test-support/record-writing-stores'
import { seedMessage } from '../test-support/seed-message'
import { seedRows } from '../test-support/seed-rows'
import { countStatements } from '../test-support/statement-count'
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
    workspaceStore: testRecordWritingStores(s.database, compositionOptions).workspaceStore,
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
    await testRecordWritingStores(store.database, compositionOptions).store(store.workspaceId)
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

// POD-7955 (68933acae6): the first enabled append owes one steward job insert;
// a covered or disabled append owes none. The frame/attention pins seed coverage.
it.each([
  undefined,
  false,
  true,
])('only schedules event work for an enabled steward without another policy statement (enabled=%s)', async (enabled) => {
  store = await openTestStore(':memory:')
  const s = store
  if (enabled !== undefined)
    await s.settings.setSettings(normalizeSettings({ steward: { enabled } }))
  expect((await s.settings.getSettings()).steward.enabled).toBe(enabled ?? true)
  const policy = vi.spyOn(s.settings, 'getSettings')
  const append = () =>
    s.events.appendEvent({ ts: new Date().toISOString(), kind: 'test.policy', subject: '' })
  try {
    expect((await countStatements(s, append)).statements).toBe(enabled === false ? 1 : 2)
    const job = await s.database.jobs.get(s.workspaceId, housekeepingJob('steward-poll').kind, '')
    expect(job !== undefined).toBe(enabled !== false)
    expect((await countStatements(s, append)).statements).toBe(1)
    expect(policy).not.toHaveBeenCalled()
  } finally {
    policy.mockRestore()
  }
})

it('reads the steward toggle from its own workspace and transaction, including rollback', async () => {
  const [a, b] = await openWorkspaceStores(['steward-a', 'steward-b'])
  store = a
  for (const s of [a, b])
    await s.settings.setSettings(normalizeSettings({ steward: { enabled: false } }))
  const append = (s: SessionStore) =>
    s.events.appendEvent({ ts: new Date().toISOString(), kind: 'test.policy', subject: '' })
  const kind = housekeepingJob('steward-poll').kind
  const rollback = new Error('roll back the steward toggle and its job')
  await expect(
    a.transact(async () => {
      await a.settings.setSettings(normalizeSettings({ steward: { enabled: true } }))
      expect((await countStatements(a, () => append(a))).statements).toBe(2)
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect(await a.database.jobs.get(a.workspaceId, kind, '')).toBeUndefined()
  expect((await countStatements(a, () => append(a))).statements).toBe(1)
  await a.settings.setSettings(normalizeSettings({ steward: { enabled: true } }))
  expect((await countStatements(a, () => append(a))).statements).toBe(2)
  expect((await countStatements(b, () => append(b))).statements).toBe(1)
  expect(await b.database.jobs.get(b.workspaceId, kind, '')).toBeUndefined()
})

it('appends covered events without policy reads or housekeeping statements, including while held', async () => {
  store = await openTestStore(':memory:')
  const s = store
  const kind = housekeepingJob('steward-poll').kind
  const append = () =>
    s.events.appendEvent({ ts: new Date().toISOString(), kind: 'test.deadline', subject: '' })
  const policy = vi.spyOn(s.settings, 'getSettings')
  const schedule = vi.spyOn(s.database.jobs, 'schedule')
  try {
    await append()
    expect(schedule).toHaveBeenCalledTimes(1)
    const covered = await countStatements(s, async () => {
      await append()
      await append()
    })
    expect(covered.statements).toBe(2)
    expect(schedule).toHaveBeenCalledTimes(1)
    const hold = await s.database.jobs.claim({
      workspace: s.workspaceId,
      kind,
      key: '',
      lane: 'worker',
      holder: 'other-worker',
      holdMs: 60_000,
    })
    expect(hold).toBeDefined()
    // The running handler may already have read its input. Save one pending run.
    await append()
    expect(schedule).toHaveBeenCalledTimes(2)
    expect((await s.database.jobs.get(s.workspaceId, kind, ''))?.pendingDueAt).toBe(0)
    const pending = await countStatements(s, append)
    expect(pending.statements).toBe(1)
    expect(schedule).toHaveBeenCalledTimes(2)
    await s.database.jobs.finish({ ...hold!, holder: 'other-worker' }, { kind: 'done' })
    expect((await s.database.jobs.get(s.workspaceId, kind, ''))?.dueAt).toBe(0)
    expect(policy).not.toHaveBeenCalled()
  } finally {
    policy.mockRestore()
    schedule.mockRestore()
  }
})

it('keeps already-due steward deadlines, including a pending run saved by another worker', async () => {
  store = await openTestStore(':memory:')
  const s = store
  const kind = housekeepingJob('steward-poll').kind
  const due = 1_000
  await scheduleHousekeeping(s.database, s.workspaceId, 'steward-poll', '', due)
  const append = () =>
    s.events.appendEvent({
      ts: new Date().toISOString(),
      kind: 'test.deadline',
      subject: '',
    })
  expect((await countStatements(s, append)).statements).toBe(1)
  expect((await s.database.jobs.get(s.workspaceId, kind, ''))?.dueAt).toBe(due)
  const hold = await s.database.jobs.claim({
    workspace: s.workspaceId,
    kind,
    key: '',
    lane: 'worker',
    holder: 'other-worker',
    holdMs: 60_000,
  })
  if (!hold) throw new Error('the due steward job must be claimable')
  await scheduleHousekeeping(s.database, s.workspaceId, 'steward-poll', '', due)
  expect((await countStatements(s, append)).statements).toBe(1)
  expect((await s.database.jobs.get(s.workspaceId, kind, ''))?.pendingDueAt).toBe(due)
  await s.database.jobs.finish({ ...hold, holder: 'other-worker' }, { kind: 'done' })
})

it.runIf(testStoreEngine() === 'pg')(
  'keeps coverage locked until the producer commits against another worker',
  async () => {
    // A named test path opens two independent pools on one disposable Postgres database.
    store = await openTestStore('housekeeping-coverage')
    const s = store
    const worker = await openTestStore('housekeeping-coverage')
    const kind = housekeepingJob('steward-poll').kind
    const append = () =>
      s.events.appendEvent({ ts: new Date().toISOString(), kind: 'test.deadline', subject: '' })
    await append()
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let inserted = () => {}
    const insertedRow = new Promise<void>((resolve) => {
      inserted = resolve
    })
    const producer = s.transact(async () => {
      await append()
      inserted()
      await released
    })
    let claim: ReturnType<typeof worker.database.jobs.claim> | undefined
    try {
      await insertedRow
      let claimed = false
      claim = worker.database.jobs
        .claim({
          workspace: s.workspaceId,
          kind,
          key: '',
          lane: 'worker',
          holder: 'other-worker',
          holdMs: 60_000,
        })
        .then((hold) => {
          claimed = true
          return hold
        })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(claimed).toBe(false)
      release()
      await producer
      const hold = await claim
      expect(hold).toBeDefined()
      await worker.database.jobs.finish(
        { ...hold!, holder: 'other-worker' },
        {
          kind: 'park',
          lastError: 'parked by the other pool',
        },
      )
      await append()
      expect((await worker.database.jobs.get(s.workspaceId, kind, ''))?.dueAt).toBe(0)
    } finally {
      release()
      await producer
      await claim
      await worker.close()
    }
  },
)

it.each([
  'park',
  'done',
] as const)('re-arms events after another worker finishes with %s', async (finish) => {
  store = await openTestStore(':memory:')
  const s = store
  const kind = housekeepingJob('steward-poll').kind
  const append = () =>
    s.events.appendEvent({ ts: new Date().toISOString(), kind: 'test.deadline', subject: '' })
  await append()
  const hold = await s.database.jobs.claim({
    workspace: s.workspaceId,
    kind,
    key: '',
    lane: 'worker',
    holder: 'other-worker',
    holdMs: 60_000,
  })
  expect(hold).toBeDefined()
  await s.database.jobs.finish(
    { ...hold!, holder: 'other-worker' },
    finish === 'park' ? { kind: 'park', lastError: 'parked by other worker' } : { kind: 'done' },
  )
  const inactive = await s.database.jobs.get(s.workspaceId, kind, '')
  if (finish === 'park') expect(inactive?.parkedAt).not.toBeNull()
  else expect(inactive).toBeUndefined()
  await append()
  const active = await s.database.jobs.get(s.workspaceId, kind, '')
  expect(active?.dueAt).toBe(0)
  expect(active?.parkedAt).toBeNull()
  expect(active?.attempt).toBe(0)
})

it('saves the first notice with one expiry job insert, then no insert while covered', async () => {
  // 3074f7fd7a added the notice's expiry deadline to its insert transaction.
  // Count that first wake separately from a steady-state notice pin.
  store = await openTestStore(':memory:')
  const s = store
  const add = (id: string) => seedMessage(s.messages, expiryMessage(id, null))
  const first = await countStatements(s, () => add('first-notice'))
  const covered = await countStatements(s, () => add('covered-notice'))
  expect(first.statements).toBe(2)
  expect(covered.statements).toBe(1)
  for (const [tally, expected] of [
    [first, 1],
    [covered, 0],
  ] as const) {
    const jobs = [...tally.byQuery].reduce(
      (n, [key, count]) => (/^insert into "jobs"/i.test(key) ? n + count : n),
      0,
    )
    expect(jobs).toBe(expected)
  }
  expect(
    await s.database.jobs.get(s.workspaceId, housekeepingJob('message-expiry').kind, ''),
  ).toBeDefined()
})

it('only schedules a message when it introduces an uncovered earlier deadline', async () => {
  store = await openTestStore(':memory:')
  const s = store
  const kind = housekeepingJob('message-expiry').kind
  const at = Date.now() - 10_000
  const add = (id: string, deadline: number) =>
    seedRows(s, async () => {
      await seedMessage(s.messages, expiryMessage(id, new Date(deadline).toISOString()))
    })
  await add('first', at)
  const schedule = vi.spyOn(s.database.jobs, 'schedule')
  try {
    await add('equal', at)
    await add('later', at + 1_000)
    expect(schedule).not.toHaveBeenCalled()
    await add('earlier', at - 1_000)
    expect(schedule).toHaveBeenCalledTimes(1)
    expect((await s.database.jobs.get(s.workspaceId, kind, ''))?.dueAt).toBe(at - 1_000)
    await expect(
      s.transact(async () => {
        await add('rolled-back', at - 3_000)
        throw new Error('rollback earlier deadline')
      }),
    ).rejects.toThrow('rollback earlier deadline')
    await add('earlier-after-rollback', at - 2_000)
    expect(schedule).toHaveBeenCalledTimes(3)
    expect((await s.database.jobs.get(s.workspaceId, kind, ''))?.dueAt).toBe(at - 2_000)
  } finally {
    schedule.mockRestore()
  }
})

it.each([
  'park',
  'done',
] as const)('cleans a write after another worker finishes expiry with %s', async (finish) => {
  store = await openTestStore(':memory:')
  const s = store
  const kind = housekeepingJob('message-expiry').kind
  await seedHousekeepingMessage(s, 'first')
  const hold = await s.database.jobs.claim({
    workspace: s.workspaceId,
    kind,
    key: '',
    lane: 'worker',
    holder: 'other-worker',
    holdMs: 60_000,
  })
  expect(hold).toBeDefined()
  await s.database.jobs.finish(
    { ...hold!, holder: 'other-worker' },
    finish === 'park' ? { kind: 'park', lastError: 'parked by other worker' } : { kind: 'done' },
  )
  await seedHousekeepingMessage(s, 'after-finish')
  const active = await s.database.jobs.get(s.workspaceId, kind, '')
  expect(active?.dueAt).toBe(Date.parse(expiryMessage('after-finish').expiresAt!))
  expect(active?.parkedAt).toBeNull()
  const run = runner(s)
  try {
    expect((await run.runNow(kind, s.workspaceId))?.error).toBeUndefined()
    expect((await s.messages.getMessage('after-finish'))?.deliveryStatus).toBe('expired')
    expect(await s.database.jobs.get(s.workspaceId, kind, '')).toBeUndefined()
  } finally {
    await run.close(0)
  }
})

it('schedules a scan only with a committed daemon link and re-arms it on reconnect', async () => {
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
  const attach = () => s.machineLinks.hold(machine.id, 'holder', 'unix:/run/holder.sock', 1)
  expect(await s.machines.enrollMachine(machine)).toBe(true)
  expect(await job()).toBeUndefined()
  await expect(
    s.transact(async () => {
      await attach()
      throw new Error('rollback connect')
    }),
  ).rejects.toThrow('rollback connect')
  expect(await job()).toBeUndefined()
  expect(await s.machineLinks.of(machine.id)).toBeUndefined()
  await attach()
  expect(await job()).toMatchObject({ dueAt: 0, lane: 'worker' })
  const held = await s.database.jobs.claim({
    workspace: s.workspaceId,
    kind,
    key: machine.id,
    lane: 'worker',
    holder: 'connect-test',
    holdMs: 60_000,
  })
  expect(held).toBeDefined()
  await s.database.jobs.finish({ ...held!, holder: 'connect-test' }, { kind: 'done' })
  await s.machineLinks.release(machine.id, 'holder')
  await s.machines.touchMachine(machine.id, machine.hostname)
  expect(await job()).toBeUndefined()
  await attach()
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
  const schedule = vi.spyOn(s.database.jobs, 'schedule')
  await s.transact(async () => {
    for (let n = 0; n < 253; n++)
      await s.sync.enqueueMessage({ id: `queue-${n}`, sessionId, text: 'old', queuedAt: n })
  })
  expect(schedule.mock.calls.filter(([row]) => row.kind === kind)).toHaveLength(1)
  schedule.mockRestore()
  expect(await s.database.jobs.get(s.workspaceId, kind, sessionId)).toBeDefined()
  const run = runner(s)
  try {
    for (const remaining of [153, 53, 0]) {
      const result = await run.runNow(kind, s.workspaceId, sessionId)
      expect(result?.error).toBeUndefined()
      expect((await s.sync.listQueuedMessages(sessionId)).length).toBe(remaining)
    }
    expect(await s.database.jobs.get(s.workspaceId, kind, sessionId)).toBeUndefined()
    // The worker removed the row. A later write must not reuse stale coverage.
    await s.sync.enqueueMessage({ id: 'after-drain', sessionId, text: 'old', queuedAt: 0 })
    expect(await s.database.jobs.get(s.workspaceId, kind, sessionId)).toBeDefined()
    expect((await run.runNow(kind, s.workspaceId, sessionId))?.error).toBeUndefined()
    expect(await s.sync.listQueuedMessages(sessionId)).toEqual([])
  } finally {
    await run.close(0)
  }
})
