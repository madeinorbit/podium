/**
 * THE QUEUED INPUT RETRY JOB (POD-7916; design POD-7834 D10), on the store: what one run reads
 * and writes, when it ends, and what it never does. The forward pass the nudge starts is the
 * inbox's (`inbox.test.ts`, "the early end of a forward pass"); the whole path across processes
 * is `queued-input.core-process.bun.test.ts`.
 */
import { asMachineId, asSessionId, firstAdminMemberId, type MachineId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { runJobNow, runJobTwice } from '../../test-support/jobs'
import { addMachine } from '../../test-support/live-grant-fixture'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { countStatements } from '../../test-support/statement-count'
import { createJobKinds, type JobKinds } from '../jobs/kinds'
import { JobRunner, type JobRunResult } from '../jobs/runner'
import { defineQueuedInputJob } from './queued-input-job'
import {
  enqueueWithRetry,
  QUEUED_INPUT_JOB,
  QUEUED_INPUT_NUDGE,
  QUEUED_INPUT_RETRY_MS,
  scheduleQueuedInputRetry,
} from './queued-input-retry'

let store: SessionStore
let kinds: JobKinds
let rowSeq = 0

type Status = 'starting' | 'live' | 'hibernated' | 'exited'

/** A session of `machine` in `status` holding `rows` queued rows. */
async function seed(machine: string, session: string, status: Status, rows: number) {
  const machineId = asMachineId(machine)
  if (!(await store.machines.getMachine(machineId)))
    await addMachine(store, machineId, firstAdminMemberId())
  await seedAgentSessions(store, [session], firstAdminMemberId(), { machineId: machine })
  const row = (await store.sessions.getSession(asSessionId(session)))!
  await seedSessionRow(store, fixtureWriteScope(), { ...row, status })
  for (let i = 0; i < rows; i++) {
    rowSeq += 1
    await store.sync.enqueueMessage({
      id: `row-${rowSeq}`,
      sessionId: asSessionId(session),
      text: `text ${rowSeq}`,
      queuedAt: rowSeq,
    })
  }
}

const target = () => ({ kind: QUEUED_INPUT_JOB.kind, workspace: store.workspaceId })
const job = async () => await store.database.jobs.get(store.workspaceId, QUEUED_INPUT_JOB.kind, '')
const nudged = async (machines: readonly string[]) =>
  Object.fromEntries(
    (await store.machineNudges.ofMachines(machines.map((m) => asMachineId(m))))
      .filter((row) => row.topic === QUEUED_INPUT_NUDGE)
      .map((row) => [row.machineId, row.version]),
  )
const named = (byQuery: ReadonlyMap<string, number>, table: string) =>
  [...byQuery].filter(([sql]) => sql.includes(table)).reduce((sum, [, n]) => sum + n, 0)

beforeEach(async () => {
  store = await openTestStore(':memory:')
  kinds = createJobKinds()
  defineQueuedInputJob(kinds)
})

afterEach(async () => {
  await store.close()
})

describe('sessions.queued-input', () => {
  it('nudges each machine with a running session holding a row, and is due again in a minute', async () => {
    await seed('machine-a', 'live-a', 'live', 3)
    await seed('machine-b', 'starting-b', 'starting', 1)
    await seed('machine-c', 'parked-c', 'hibernated', 2)
    await seed('machine-d', 'empty-d', 'live', 0)
    const before = Date.now()
    expect((await runJobNow(store.database, kinds, target()))?.outcome).toBe('again')
    expect(await nudged(['machine-a', 'machine-b', 'machine-c', 'machine-d'])).toEqual({
      'machine-a': 1,
      'machine-b': 1,
    })
    expect((await job())?.dueAt).toBeGreaterThanOrEqual(before + QUEUED_INPUT_RETRY_MS - 1_000)
  })

  it('ends when only sessions that are not running hold rows, and asks for no wake', async () => {
    await seed('machine-a', 'parked-a', 'hibernated', 2)
    await seed('machine-b', 'exited-b', 'exited', 1)
    const runs = await countStatements(store, async () => {
      const outcomes: (string | undefined)[] = []
      for (let i = 0; i < 10; i++)
        outcomes.push((await runJobNow(store.database, kinds, target()))?.outcome)
      return outcomes
    })
    expect(runs.result).toEqual(Array(10).fill('done'))
    expect(await job()).toBeUndefined()
    expect(await nudged(['machine-a', 'machine-b'])).toEqual({})
    // No wake request (a `session.run` machine command) and no event row: the job touches
    // its own row, the queue read and nothing else.
    expect(named(runs.byQuery, 'machine_commands')).toBe(0)
    expect(named(runs.byQuery, 'machine_nudges')).toBe(0)
    expect(named(runs.byQuery, 'podium_events')).toBe(0)
  })

  it('runs once per due time: a second run nudges each machine once more', async () => {
    await seed('machine-a', 'live-a', 'live', 1)
    const [first, second] = await runJobTwice(store.database, kinds, target())
    expect(first?.outcome).toBe('again')
    expect(second?.outcome).toBe('again')
    expect(await nudged(['machine-a'])).toEqual({ 'machine-a': 2 })
  })

  it('reads on after a full batch, so every machine is nudged in one run', async () => {
    const small = createJobKinds()
    defineQueuedInputJob(small, { maxItems: 2 })
    for (const m of ['m-1', 'm-2', 'm-3', 'm-4', 'm-5']) await seed(m, `s-${m}`, 'live', 1)
    const run = await countStatements(store, () => runJobNow(store.database, small, target()))
    expect(run.result?.outcome).toBe('again')
    expect(await nudged(['m-1', 'm-2', 'm-3', 'm-4', 'm-5'])).toEqual({
      'm-1': 1,
      'm-2': 1,
      'm-3': 1,
      'm-4': 1,
      'm-5': 1,
    })
    // Batches of two: three reads.
    expect(named(run.byQuery, 'queued_messages')).toBe(3)
  })

  it('a run longer than its hold keeps it: every machine is nudged once, by keyset, in one run', async () => {
    const slow = createJobKinds()
    defineQueuedInputJob(slow, { maxItems: 1, holdMs: 90 })
    const machines = ['m-1', 'm-2', 'm-3', 'm-4', 'm-5']
    for (const m of machines) await seed(m, `s-${m}`, 'live', 1)
    // Each read takes 40 ms: six reads are well past the 90 ms hold.
    const cursors: string[] = []
    const read = store.queuedInput.machinesWaiting.bind(store.queuedInput)
    store.queuedInput.machinesWaiting = async (after, limit) => {
      cursors.push(after)
      await new Promise((resolve) => setTimeout(resolve, 40))
      return await read(after, limit)
    }
    await scheduleQueuedInputRetry(store, 0)
    const results: JobRunResult[] = []
    const runner = new JobRunner({
      database: store.database,
      kinds: slow,
      lane: 'worker',
      holder: 'slow-runner',
      pollMs: 20,
      workspaceStore: async () => store,
      onRun: (result) => results.push(result),
    })
    const before = Date.now()
    runner.start()
    try {
      const end = Date.now() + 5_000
      while (results.length === 0 && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    } finally {
      await runner.close(0)
    }
    // One run, which the renewed hold kept: it read on after each machine and never began
    // again from the first, so each machine has one nudge and the job is due in a minute.
    expect(results.map((r) => r.outcome)).toEqual(['again'])
    expect(cursors).toEqual(['', ...machines])
    expect(await nudged(machines)).toEqual(Object.fromEntries(machines.map((m) => [m, 1])))
    expect((await job())?.dueAt).toBeGreaterThanOrEqual(before + QUEUED_INPUT_RETRY_MS - 1_000)
  })

  it('one run is one read, one nudge per machine and the finish, whatever the rows', async () => {
    const statementsOf = async () => {
      const run = await countStatements(store, () => runJobNow(store.database, kinds, target()))
      expect(run.result?.outcome).toBe('again')
      return run
    }
    await seed('machine-a', 'live-a', 'live', 1)
    const one = await statementsOf()
    expect(named(one.byQuery, 'queued_messages')).toBe(1)
    expect(named(one.byQuery, 'machine_nudges')).toBe(1)

    // Many rows on the same machine, over two sessions: the same statements.
    await seed('machine-a', 'live-a2', 'live', 30)
    const many = await statementsOf()
    expect(many.statements).toBe(one.statements)

    // Two more machines: two more nudges, nothing else.
    await seed('machine-b', 'live-b', 'live', 1)
    await seed('machine-c', 'live-c', 'starting', 1)
    const three = await statementsOf()
    expect(named(three.byQuery, 'queued_messages')).toBe(1)
    expect(named(three.byQuery, 'machine_nudges')).toBe(3)
    expect(three.statements).toBe(one.statements + 2)
  })

  it('queueing a row adds one statement, the job upsert, and a burst is one job row', async () => {
    await seed('machine-a', 'live-a', 'live', 0)
    const row = (id: string) => ({ id, sessionId: asSessionId('live-a'), text: id, queuedAt: 1 })
    const bare = await countStatements(store, () =>
      store.transact(() => store.sync.enqueueMessage(row('bare'))),
    )
    expect(await job()).toBeUndefined()
    const before = Date.now()
    const withRetry = await countStatements(store, () => enqueueWithRetry(store, row('retried')))
    expect(withRetry.statements).toBe(bare.statements + 1)
    // The insert itself may schedule other kinds' jobs (the queue deadline): the retry adds one.
    expect(named(withRetry.byQuery, 'jobs')).toBe(named(bare.byQuery, 'jobs') + 1)
    const due = (await job())?.dueAt ?? 0
    expect(due).toBeGreaterThanOrEqual(before + QUEUED_INPUT_RETRY_MS - 1_000)
    // A later row keeps the earlier due time; an id already queued schedules nothing.
    await enqueueWithRetry(store, row('later'))
    expect(await enqueueWithRetry(store, row('later'))).toBe(false)
    expect(await store.database.jobs.ofKind(store.workspaceId, QUEUED_INPUT_JOB.kind)).toEqual([
      expect.objectContaining({ dueAt: due }),
    ])
  })

  it('a workspace with no queued row has no job row, and an idle runner never names the kind', async () => {
    await seed('machine-a', 'live-a', 'live', 0)
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      holder: 'idle-runner',
      pollMs: 20,
    })
    const idle = await countStatements(store, async () => {
      runner.start()
      await new Promise((resolve) => setTimeout(resolve, 300))
      await runner.close(0)
    })
    expect(await job()).toBeUndefined()
    expect(named(idle.byQuery, QUEUED_INPUT_JOB.kind)).toBe(0)
    expect(named(idle.byQuery, 'queued_messages')).toBe(0)
  })
})

/** The read the job's run makes, on machines in order (its cursor). */
describe('the machines waiting read', () => {
  it('returns each machine once, in order after the cursor', async () => {
    await seed('m-2', 's-2a', 'live', 2)
    await seed('m-2', 's-2b', 'starting', 1)
    await seed('m-1', 's-1', 'live', 1)
    await seed('m-3', 's-3', 'exited', 1)
    expect(await store.queuedInput.machinesWaiting('', 10)).toEqual(['m-1', 'm-2'])
    expect(await store.queuedInput.machinesWaiting('m-1' as MachineId, 10)).toEqual(['m-2'])
    expect(await store.queuedInput.machinesWaiting('', 1)).toEqual(['m-1'])
    expect((await store.queuedInput.sessionsWaitingOn('m-2' as MachineId)).sort()).toEqual([
      's-2a',
      's-2b',
    ])
    expect(await store.queuedInput.sessionsWaitingOn('m-3' as MachineId)).toEqual([])
  })
})
