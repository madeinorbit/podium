/**
 * THE QUEUED INPUT RETRY JOB (POD-7916; design POD-7834 D10; POD-8062), on the store: what one
 * run reads and writes, when it ends, and what it never does. Each run asks for the next delivery
 * of every running session that holds a row (`ensureDeliverCommands`, `deliver-command.test.ts`);
 * the whole path across processes is `queued-input.core-process.bun.test.ts`.
 */
import { asMachineId, asSessionId, firstAdminMemberId, type SessionId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { composedJobStore, runJobNow, runJobTwice, testRunner } from '../../test-support/jobs'
import { addMachine } from '../../test-support/member-machine-fixture'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { countStatements } from '../../test-support/statement-count'
import { createJobKinds, type JobKinds } from '../jobs/kinds'
import { JobRunner, type JobRunResult, keptJobStore } from '../jobs/runner'
import { SESSION_DELIVER_KIND } from './deliver-command'
import { defineQueuedInputJob } from './queued-input-job'
import {
  enqueueWithRetry,
  QUEUED_INPUT_JOB,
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
/** The open `session.deliver` of each session named, by session: its command id. */
const delivering = async (sessions: readonly string[]) => {
  const out: Record<string, string> = {}
  for (const session of sessions) {
    const open = await store.machineCommands.openOfKindInPartition(
      `session:${session}`,
      SESSION_DELIVER_KIND,
    )
    if (open) out[session] = open.id
  }
  return out
}
const named = (byQuery: ReadonlyMap<string, number>, table: string) =>
  [...byQuery].filter(([sql]) => sql.includes(table)).reduce((sum, [, n]) => sum + n, 0)
const inserts = (byQuery: ReadonlyMap<string, number>, table: string) =>
  [...byQuery]
    .filter(([sql]) => /^\s*insert/i.test(sql) && sql.includes(table))
    .reduce((sum, [, n]) => sum + n, 0)

beforeEach(async () => {
  store = await openTestStore(':memory:')
  kinds = createJobKinds()
  defineQueuedInputJob(kinds)
})

afterEach(async () => {
  await store.close()
})

describe('sessions.queued-input', () => {
  it("retries a shell's rows as an agent's: its continue and its chat (POD-8383)", async () => {
    for (const [id, origin] of [
      ['shell-continue', 'auto_continue'],
      ['shell-chat', 'controller'],
    ] as const) {
      await seed('machine-a', `source-${id}`, 'live', 0)
      const sessionId = asSessionId(id)
      const row = await store.sessions.getSession(asSessionId(`source-${id}`))
      if (!row) throw new Error('the shell fixture was not saved')
      // Kind is creation identity: a whole-row seed intentionally cannot change it later.
      await seedSessionRow(store, fixtureWriteScope(), {
        ...row,
        id: sessionId,
        agentKind: 'shell',
        durableLabel: `label-${id}`,
      })
      await store.sync.enqueueMessage({
        id: `row-${id}`,
        sessionId,
        text: 'continue',
        queuedAt: Date.now(),
        inputOrigin: origin,
      })
    }
    expect(await store.queuedInput.sessionsAwaitingDelivery('', 10)).toEqual([
      'shell-chat',
      'shell-continue',
    ])
    expect((await runJobNow(store.database, kinds, target()))?.outcome).toBe('again')
    expect(await delivering(['shell-continue', 'shell-chat'])).toEqual({
      'shell-continue': 'deliver:row-shell-continue:1',
      'shell-chat': 'deliver:row-shell-chat:1',
    })
  })

  it('asks for the oldest row of each running session holding rows, and is due again in a minute', async () => {
    await seed('machine-a', 'live-a', 'live', 3)
    await seed('machine-b', 'starting-b', 'starting', 1)
    await seed('machine-c', 'parked-c', 'hibernated', 2)
    await seed('machine-d', 'empty-d', 'live', 0)
    const before = Date.now()
    expect((await runJobNow(store.database, kinds, target()))?.outcome).toBe('again')
    expect(await delivering(['live-a', 'starting-b', 'parked-c', 'empty-d'])).toEqual({
      'live-a': 'deliver:row-1:1',
      'starting-b': 'deliver:row-4:1',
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
    // No delivery, no wake request (a `session.run`) and no event row: the job touches its own
    // row, the queue read and nothing else.
    expect(inserts(runs.byQuery, 'machine_commands')).toBe(0)
    expect(named(runs.byQuery, 'podium_events')).toBe(0)
    expect(await delivering(['parked-a', 'exited-b'])).toEqual({})
  })

  it('five runs over a session with an open delivery write no second one', async () => {
    await seed('machine-a', 'live-a', 'live', 2)
    const [first, second] = await runJobTwice(store.database, kinds, target())
    expect(first?.outcome).toBe('again')
    // The open delivery takes the session out of the read: the job is done; the delivery's own
    // end schedules it again if the row has to wait.
    expect(second?.outcome).toBe('done')
    const more = await countStatements(store, async () => {
      for (let i = 0; i < 3; i++) await runJobNow(store.database, kinds, target())
    })
    expect(inserts(more.byQuery, 'machine_commands')).toBe(0)
    const [oldest] = await store.sync.listQueuedMessages(asSessionId('live-a'))
    expect(
      (await store.machineCommands.openOfKind(asMachineId('machine-a'), SESSION_DELIVER_KIND)).map(
        (command) => command.id,
      ),
    ).toEqual([`deliver:${oldest!.id}:1`])
  })

  it('reads on after a full batch, so every session is taken up in one run', async () => {
    const small = createJobKinds()
    defineQueuedInputJob(small, { maxItems: 2 })
    const machines = ['m-1', 'm-2', 'm-3', 'm-4', 'm-5']
    for (const m of machines) await seed(m, `s-${m}`, 'live', 1)
    const reads: (string | SessionId)[] = []
    const read = store.queuedInput.sessionsAwaitingDelivery.bind(store.queuedInput)
    store.queuedInput.sessionsAwaitingDelivery = async (after, limit) => {
      reads.push(after)
      return await read(after, limit)
    }
    const run = await runJobNow(store.database, small, target())
    expect(run?.outcome).toBe('again')
    expect(Object.keys(await delivering(machines.map((m) => `s-${m}`)))).toHaveLength(5)
    // Batches of two, by keyset: three reads.
    expect(reads).toEqual(['', 's-m-2', 's-m-4'])
  })

  it('a run longer than its hold keeps it: every session is taken up once, by keyset, in one run', async () => {
    const slow = createJobKinds()
    defineQueuedInputJob(slow, { maxItems: 1, holdMs: 2_000 })
    const machines = ['m-1', 'm-2', 'm-3', 'm-4', 'm-5']
    for (const m of machines) await seed(m, `s-${m}`, 'live', 1)
    // Each read takes 450 ms: six reads are well past the 2000 ms hold, and the
    // runner's 666 ms renewal ticks keep the row while the run is in flight.
    const cursors: string[] = []
    const read = store.queuedInput.sessionsAwaitingDelivery.bind(store.queuedInput)
    store.queuedInput.sessionsAwaitingDelivery = async (after, limit) => {
      cursors.push(after)
      await new Promise((resolve) => setTimeout(resolve, 450))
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
      workspaceStore: keptJobStore(store),
      onRun: (result) => results.push(result),
    })
    const before = Date.now()
    runner.start()
    try {
      const end = Date.now() + 15_000
      while (results.length === 0 && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    } finally {
      await runner.close(0)
    }
    // One run, which the renewed hold kept: it read on after each session and never began
    // again from the first, so each session has one delivery and the job is due in a minute.
    expect(results.map((r) => r.outcome)).toEqual(['again'])
    expect(cursors).toEqual(['', ...machines.map((m) => `s-${m}`)])
    expect(Object.keys(await delivering(machines.map((m) => `s-${m}`)))).toHaveLength(5)
    expect((await job())?.dueAt).toBeGreaterThanOrEqual(before + QUEUED_INPUT_RETRY_MS - 1_000)
  })

  it('one run is one read and one delivery per session, whatever the rows', async () => {
    const statementsOf = async () => {
      const run = await countStatements(store, async () => {
        const result = await runJobNow(store.database, kinds, target())
        // The commit's delivery to its subscribers reads the session after it: count it here.
        await store.effectsSettled()
        return result
      })
      expect(run.result?.outcome).toBe('again')
      return run
    }
    await seed('machine-a', 'live-a', 'live', 1)
    await composedJobStore(store.database, store.workspaceId)
    await store.effectsSettled()
    const one = await statementsOf()
    expect(inserts(one.byQuery, 'machine_commands')).toBe(1)

    // Many rows on another session: the session with an open delivery is not read again, and
    // thirty rows cost what one did.
    await seed('machine-a', 'live-a2', 'live', 30)
    await store.effectsSettled()
    const many = await statementsOf()
    expect(many.statements).toBe(one.statements)
    expect(inserts(many.byQuery, 'machine_commands')).toBe(1)
  })

  it('queueing a row adds one statement, the job upsert, and a burst is one job row', async () => {
    await seed('machine-a', 'live-a', 'live', 0)
    const row = (id: string) => ({ id, sessionId: asSessionId('live-a'), text: id, queuedAt: 1 })
    // The session's first row also schedules its expiry deadline: measure two later rows.
    await store.transact(() => store.sync.enqueueMessage(row('first')))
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
    const runner = testRunner({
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

/** The read the job's run makes, on sessions in order (its cursor). */
describe('the sessions awaiting delivery read', () => {
  it('returns each running session holding a row with no open delivery once, in order after the cursor', async () => {
    await seed('m-2', 's-2a', 'live', 2)
    await seed('m-2', 's-2b', 'starting', 1)
    await seed('m-1', 's-1', 'live', 1)
    await seed('m-3', 's-3', 'exited', 1)
    await seed('m-1', 's-0', 'live', 0)
    expect(await store.queuedInput.sessionsAwaitingDelivery('', 10)).toEqual([
      's-1',
      's-2a',
      's-2b',
    ])
    expect(await store.queuedInput.sessionsAwaitingDelivery(asSessionId('s-1'), 10)).toEqual([
      's-2a',
      's-2b',
    ])
    expect(await store.queuedInput.sessionsAwaitingDelivery('', 1)).toEqual(['s-1'])
    // An open delivery takes a session out; a row reported failed holds nothing.
    await runJobNow(store.database, kinds, target())
    expect(await store.queuedInput.sessionsAwaitingDelivery('', 10)).toEqual([])
  })
})
