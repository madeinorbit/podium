/**
 * The message delivery job (`messages.deliver`, POD-7917): its declaration, the safety net a new
 * row schedules, the trigger's cost, a run that repeats or dies, a full page inside the loop
 * budget and a walk stopped between pages. The outcomes of a run (done, cooldown, spawn budget,
 * 30 minutes) are in service.test.ts; the two-process behaviour in the core-process suites.
 */
import { asIssueId, asSessionId, asThreadId, type IssueId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { MessageRow } from '../../store'
import {
  crashBetweenEffectAndFinish,
  expectWithinLoopBudget,
  runJobNow,
  runJobTwice,
} from '../../test-support/jobs'
import {
  DELIVERY_KIND,
  deliveryJob,
  deliveryJobKinds,
  deliveryJobs,
  messagesWithoutDeliveryJob,
} from '../../test-support/message-delivery-jobs'
import { messageTestWriter } from '../../test-support/message-writer'
import { seedMessage } from '../../test-support/seed-message'
import { countStatements } from '../../test-support/statement-count'
import { MACHINE_LINK_ALLOWLIST } from '../jobs/machine-link-allowlist'
import { JobRunner } from '../jobs/runner'
import { type MailHarness, mailHarness } from './characterization-support'
import { DELIVERY_RECHECK_MS, MESSAGE_DELIVERY_JOB_KIND } from './delivery-job'
import {
  DELIVERY_SAFETY_NET_MS,
  MESSAGE_DELIVERY_JOB,
  requestMessageDelivery,
} from './delivery-job-schedule'
import { DELIVERY_TARGET_PAGE_LIMIT, deliveryTargetKey } from './targets'

const row = (id: string, toId: IssueId, createdAt: string): MessageRow => ({
  id,
  threadId: asThreadId(id),
  inReplyTo: null,
  fromKind: 'system',
  fromName: 'delivery-job-test',
  fromSession: null,
  fromIssue: null,
  toKind: 'issue',
  toId,
  kind: 'message',
  urgency: 'next-turn',
  lifecycle: 'wait',
  body: id,
  expiresAt: null,
  createdAt,
  deliveryStatus: 'stored',
  deliveredAt: null,
  deliveredTo: null,
  ackedBy: null,
  hop: 0,
  clampedFrom: null,
  remindedAt: null,
})

const at = (i: number) => new Date(Date.parse('2026-07-20T11:00:00.000Z') + i).toISOString()

async function withHarness(test: (h: MailHarness) => Promise<void>): Promise<void> {
  const h = await mailHarness({ omitSpawnOnWake: true })
  try {
    await test(h)
    // Design 10: every waiting message has its target's job, after every scenario.
    expect(await messagesWithoutDeliveryJob(h.store)).toEqual([])
  } finally {
    await h.store.close()
  }
}

/** An issue with `count` waiting rows and, when `live`, an idle session that takes them. */
async function waiting(h: MailHarness, count: number, live: boolean, prefix = 'm') {
  const issue = await h.createIssue({ title: 'Mail target' })
  const id = asIssueId(issue.id)
  if (live) {
    h.put({ sessionId: asSessionId('taker'), issueId: id, status: 'live', phase: 'idle' })
    h.transport.queued = true
  }
  for (let i = 0; i < count; i++)
    await seedMessage(h.store.messages, row(`${prefix}-${i}`, id, at(i)))
  return { kind: 'issue' as const, id }
}

describe('the messages.deliver kind', () => {
  it('is held, parks at its limit, pages by the delivery page and names POD-7344', () => {
    expect(MESSAGE_DELIVERY_JOB_KIND).toMatchObject({
      kind: 'messages.deliver',
      lane: 'machine-link',
      held: true,
      atLimit: 'park',
      maxItems: DELIVERY_TARGET_PAGE_LIMIT,
      needsMachineLink: { removedBy: 'POD-7344' },
    })
    expect(MACHINE_LINK_ALLOWLIST.get('messages.deliver')).toBe('POD-7344')
  })
})

describe('the safety net behind a send (design 8)', () => {
  it('send: the insert schedules its target job 30 s ahead, in its transaction', async () => {
    await withHarness(async (h) => {
      const issue = await h.createIssue({ title: 'Held' })
      const before = Date.now()
      await h.svc.send(
        messageTestWriter(h.store),
        { kind: 'operator' },
        { to: { kind: 'issue', id: issue.id }, body: 'held for a session' },
      )
      const job = await deliveryJob(h.store, { kind: 'issue', id: issue.id })
      expect(job?.dueAt).toBeGreaterThanOrEqual(before + DELIVERY_SAFETY_NET_MS - 1_000)
      expect(job?.dueAt).toBeLessThanOrEqual(Date.now() + DELIVERY_SAFETY_NET_MS + 1_000)
    })
  })

  it('sendInTransaction: the same, and a rollback takes the job with the row', async () => {
    await withHarness(async (h) => {
      const issue = await h.createIssue({ title: 'Held' })
      const target = { kind: 'issue' as const, id: issue.id }
      const send = (messageId: string) =>
        h.svc.sendInTransaction(
          messageTestWriter(h.store),
          { kind: 'system', name: 'delivery-job-test' },
          { to: target, kind: 'notification', urgency: 'next-turn', messageId, body: messageId },
        )
      await expect(
        h.store.transact(async () => {
          await send('msg_00000000-0000-4000-8000-000000007917')
          throw new Error('roll back')
        }),
      ).rejects.toThrow('roll back')
      expect(await deliveryJob(h.store, target)).toBeUndefined()
      await h.store.transact(async () => await send('msg_00000000-0000-4000-8000-000000007918'))
      expect((await deliveryJob(h.store, target))?.dueAt).toBeGreaterThan(Date.now() + 20_000)
    })
  })

  it('a send whose target job is already due by the deadline schedules nothing (POD-7955)', async () => {
    await withHarness(async (h) => {
      const issue = await h.createIssue({ title: 'Covered' })
      const id = asIssueId(issue.id)
      const jobWrites = (queries: Iterable<string>) =>
        [...queries].filter((query) => /^\s*insert into "jobs"/i.test(query))
      // The first row of the target: its job is missing, so the insert asks for one.
      const first = await countStatements(h.store, async () =>
        seedMessage(h.store.messages, row('covered-1', id, at(1))),
      )
      expect(jobWrites(first.byQuery.keys())).toHaveLength(1)
      const due = (await deliveryJob(h.store, { kind: 'issue', id }))?.dueAt ?? 0
      // The next one: the row is due by this send's own deadline, so not one statement more.
      const second = await countStatements(h.store, async () =>
        seedMessage(h.store.messages, row('covered-2', id, at(2))),
      )
      expect(jobWrites(second.byQuery.keys())).toEqual([])
      expect(second.statements).toBeLessThan(first.statements)
      expect((await deliveryJob(h.store, { kind: 'issue', id }))?.dueAt).toBe(due)
      // A run that leaves the rows waiting is due again in 30 minutes: past the deadline, so the
      // next send brings it back to 30 s.
      const ran = await runJobNow(h.store.database, deliveryJobKinds(h.svc), {
        kind: DELIVERY_KIND,
        workspace: h.store.workspaceId,
        key: deliveryTargetKey({ kind: 'issue', id }),
      })
      expect(ran?.outcome).toBe('again')
      const third = await countStatements(h.store, async () =>
        seedMessage(h.store.messages, row('covered-3', id, at(3))),
      )
      expect(jobWrites(third.byQuery.keys())).toHaveLength(1)
      expect((await deliveryJob(h.store, { kind: 'issue', id }))?.dueAt).toBeLessThanOrEqual(
        Date.now() + DELIVERY_SAFETY_NET_MS + 1_000,
      )
    })
  })

  it('a row whose process died before its own attempt is handed on by the job', async () => {
    await withHarness(async (h) => {
      // Saved without an attempt, as after a crash between the commit and the hand-on.
      const target = await waiting(h, 1, true)
      expect(h.pushes).toHaveLength(0)
      const result = await runJobNow(h.store.database, deliveryJobKinds(h.svc), {
        kind: DELIVERY_KIND,
        workspace: h.store.workspaceId,
        key: deliveryTargetKey(target),
      })
      expect(result?.outcome).toBe('done')
      expect(h.pushes).toHaveLength(1)
      expect(await deliveryJobs(h.store)).toEqual([])
    })
  })
})

describe('a trigger (design 7)', () => {
  it('nothing waits: one read and no write', async () => {
    await withHarness(async (h) => {
      const issue = await h.createIssue({ title: 'Quiet' })
      const counted = await countStatements(h.store, async () => {
        await requestMessageDelivery(h.store.messages, [
          { kind: 'issue', id: issue.id },
          { kind: 'session', id: 'nobody' },
        ])
      })
      expect(counted.statements).toBe(1)
      expect(await deliveryJobs(h.store)).toEqual([])
    })
  })

  it('idle: once nothing waits no job row is left, and a poll of the lane reads no message', async () => {
    await withHarness(async (h) => {
      const target = await waiting(h, 3, true)
      await requestMessageDelivery(h.store.messages, [target])
      await h.runDelivery('all')
      // Handed on: the run ended its row, so an idle workspace owns none of this kind. The
      // poll itself is one bounded scan naming no workspace (store/jobs.test.ts), however many
      // workspaces there are.
      expect(await deliveryJobs(h.store)).toEqual([])
      const runner = new JobRunner({
        database: h.store.database,
        kinds: deliveryJobKinds(h.svc),
        lane: MESSAGE_DELIVERY_JOB.lane,
        workspace: h.store.workspaceId,
      })
      const counted = await countStatements(h.store, async () => await runner.pollOnce())
      expect([...counted.byQuery.keys()].filter((query) => /\bmessages\b/.test(query))).toEqual([])
      expect(runner.diagnostics().running).toBe(0)
      await runner.close()
    })
  })

  it('50 triggers for one target with waiting mail leave one job row, due now', async () => {
    await withHarness(async (h) => {
      const target = await waiting(h, 1, false)
      for (let i = 0; i < 50; i++) await requestMessageDelivery(h.store.messages, [target])
      const jobs = await deliveryJobs(h.store)
      expect(jobs.map((job) => job.key)).toEqual([deliveryTargetKey(target)])
      expect(jobs[0]!.dueAt).toBeLessThanOrEqual(Date.now())
    })
  })
})

describe('a run that repeats or dies (design 6)', () => {
  it('run twice: one hand-on, one queued row', async () => {
    await withHarness(async (h) => {
      const target = await waiting(h, 3, true)
      await requestMessageDelivery(h.store.messages, [target])
      const results = await runJobTwice(h.store.database, deliveryJobKinds(h.svc), {
        kind: DELIVERY_KIND,
        workspace: h.store.workspaceId,
        key: deliveryTargetKey(target),
      })
      expect(results.map((result) => result?.outcome)).toEqual(['done', 'done'])
      expect(
        h.pushes.map((push) => (push as { sourceMessageId?: string }).sourceMessageId),
      ).toEqual(['m-0', 'm-1', 'm-2'])
    })
  })

  it('a run that dies after handing rows on is run again and hands nothing on twice', async () => {
    await withHarness(async (h) => {
      const target = await waiting(h, 3, true)
      await requestMessageDelivery(h.store.messages, [target])
      const result = await crashBetweenEffectAndFinish(
        h.store.database,
        deliveryJobKinds(h.svc, { holdMs: 1_000 }),
        { kind: DELIVERY_KIND, workspace: h.store.workspaceId, key: deliveryTargetKey(target) },
      )
      expect(result?.outcome).toBe('done')
      expect(
        h.pushes.map((push) => (push as { sourceMessageId?: string }).sourceMessageId),
      ).toEqual(['m-0', 'm-1', 'm-2'])
      expect(h.wakeSpawns).toHaveLength(0)
    })
  })
})

describe('a long walk', () => {
  it('a full page stays inside the machine-link loop budget', async () => {
    await withHarness(async (h) => {
      const target = await waiting(h, DELIVERY_TARGET_PAGE_LIMIT, false)
      await requestMessageDelivery(h.store.messages, [target])
      const result = await runJobNow(h.store.database, deliveryJobKinds(h.svc), {
        kind: DELIVERY_KIND,
        workspace: h.store.workspaceId,
        key: deliveryTargetKey(target),
      })
      expectWithinLoopBudget(result)
      // Held (no session): due again after the re-check interval.
      expect(result?.outcome).toBe('again')
      const due = (await deliveryJob(h.store, target))?.dueAt ?? 0
      expect(due).toBeGreaterThan(Date.now() + DELIVERY_RECHECK_MS - 60_000)
      expect(due).toBeLessThanOrEqual(Date.now() + DELIVERY_RECHECK_MS)
      console.info('delivery job full page maxLoopBlockMs', result?.maxLoopBlockMs)
    })
  })

  it('a lost hold stops the walk between pages: more, from the first page', async () => {
    await withHarness(async (h) => {
      const target = await waiting(h, 5, false)
      const aborted = new AbortController()
      aborted.abort()
      expect(await h.svc.deliverTarget(target, { pageSize: 2, signal: aborted.signal })).toBe(
        'more',
      )
      expect(
        await h.svc.deliverTarget(target, { pageSize: 2, signal: new AbortController().signal }),
      ).toEqual({ again: { delayMs: DELIVERY_RECHECK_MS } })
    })
  })

  it('every waiting target in pages: two statements a page', async () => {
    await withHarness(async (h) => {
      for (let i = 0; i < 5; i++) await waiting(h, 1, false, `t${i}`)
      // The safety net already made each row's job; due now after the walk.
      const counted = await countStatements(h.store, async () => {
        expect(await h.store.messages.scheduleEveryWaitingTarget({ pageSize: 2 })).toBe(true)
      })
      // Pages of 2, 2 and 1 rows: three reads, three schedules.
      expect(counted.statements).toBe(6)
      const jobs = await deliveryJobs(h.store)
      expect(jobs).toHaveLength(5)
      for (const job of jobs) expect(job.dueAt).toBeLessThanOrEqual(Date.now())
      let stops = 0
      expect(
        await h.store.messages.scheduleEveryWaitingTarget({ pageSize: 2, stop: () => ++stops > 0 }),
      ).toBe(false)
    })
  })
})
