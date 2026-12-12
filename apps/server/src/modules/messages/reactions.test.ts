import { asThreadId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { composeLedger } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { expectWithinLoopBudget, runJobTwice } from '../../test-support/jobs'
import {
  applyMailMove,
  MAIL_MOVE_A,
  MAIL_MOVE_B,
  MAIL_MOVE_SESSION,
  seedMailMove,
} from '../../test-support/mail-move'
import { deliveryJobs, runDeliveryJobs } from '../../test-support/message-delivery-jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { expectReactionsSettle, scheduledReactions } from '../../test-support/reactions'
import { seedMessage } from '../../test-support/seed-message'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { countStatements } from '../../test-support/statement-count'
import { effectPublication } from '../effects/published-input'
import { createJobKinds } from '../jobs/kinds'
import { MACHINE_LINK_ALLOWLIST } from '../jobs/machine-link-allowlist'
import { scheduleJob } from '../jobs/schedule'
import { createReactionRegistry } from '../reactions/define'
import { serverReactions } from '../reactions/server-reactions'
import { mailHarness } from './characterization-support'
import { messagesRecheckAfterMove } from './reactions'

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

/** Scheduling checks run the real reaction, as the background worker does: no modules. */
async function settle(store: SessionStore) {
  const kinds = createJobKinds(MACHINE_LINK_ALLOWLIST)
  kinds.define(messagesRecheckAfterMove.jobKind)
  return await expectReactionsSettle(store, { kinds })
}

async function world(watching = true) {
  const store = await openTestStore(':memory:')
  stores.push(store)
  if (!store.hostMachine) throw new Error('fixture needs a machine')
  await store.machines.upsertMachine({
    id: store.hostMachine.id,
    name: 'Mail move machine',
    hostname: 'mail-move-test',
    tokenHash: 'mail-move-token',
    ownerUserId: await firstAdminMemberId(store),
  })
  await seedMailMove(store, store.hostMachine.id)
  await store.attachChangeLog()
  // Scheduling counts belong to this declaration; the Core matrix uses the full registry.
  const reactions = createReactionRegistry({ jobKinds: createJobKinds(MACHINE_LINK_ALLOWLIST) })
  if (watching) {
    reactions.define({
      ...messagesRecheckAfterMove,
      maxItems: messagesRecheckAfterMove.jobKind.maxItems,
      run: messagesRecheckAfterMove.jobKind.run,
    })
  }
  composeLedger(store, {
    now: Date.now,
    effectExecutors: effectPublication([]),
    reactions,
  })
  return store
}

describe('waiting mail after a move', () => {
  it('the move reaction run twice leaves the same job rows, touches no mail and stays within the loop budget', async () => {
    const h = await mailHarness({ omitSpawnOnWake: true })
    const issue = await h.createIssue({ title: 'Repeat move recheck' })
    h.put({ sessionId: MAIL_MOVE_SESSION, issueId: issue.id, status: 'live', phase: 'idle' })
    h.transport.queued = true
    try {
      await seedMessage(h.store.messages, {
        id: 'reaction-mail',
        threadId: asThreadId('reaction-mail'),
        inReplyTo: null,
        fromKind: 'system',
        fromSession: null,
        fromIssue: null,
        toKind: 'issue',
        toId: issue.id,
        kind: 'message',
        urgency: 'next-turn',
        lifecycle: 'wait',
        body: 'Waiting mail',
        expiresAt: null,
        createdAt: h.now(),
        deliveryStatus: 'stored',
        deliveredAt: null,
        deliveredTo: null,
        ackedBy: null,
        hop: 0,
        clampedFrom: null,
        remindedAt: null,
      })
      const reaction = messagesRecheckAfterMove.jobKind
      const kinds = createJobKinds(MACHINE_LINK_ALLOWLIST)
      kinds.define(reaction)
      await scheduleJob(h.store.database, reaction, {
        workspaceId: h.store.workspaceId,
        payload: {
          recordKind: 'session',
          recordId: MAIL_MOVE_SESSION,
          seq: 1,
          op: 'upsert',
          depth: 0,
        },
      })
      const startedAt = Date.now()
      const results = await runJobTwice(h.store.database, kinds, {
        kind: reaction.kind,
        workspace: h.store.workspaceId,
      })
      expect(results.map((result) => result?.outcome)).toEqual(['done', 'done'])
      for (const result of results) expectWithinLoopBudget(result)
      // Rows only: the mail still waits, and its target has one delivery job, due now.
      expect((await h.store.messages.getMessage('reaction-mail'))?.deliveryStatus).toBe('stored')
      expect(h.pushes).toHaveLength(0)
      const jobs = await deliveryJobs(h.store)
      expect(jobs.map((job) => job.key)).toEqual([`issue:${issue.id}`])
      expect(jobs[0]!.dueAt).toBeLessThanOrEqual(Date.now())
      expect(jobs[0]!.dueAt).toBeGreaterThanOrEqual(startedAt - 1_000)
      // The delivery job hands it on.
      await runDeliveryJobs(h.store, h.svc)
      expect((await h.store.messages.getMessage('reaction-mail'))?.deliveryStatus).toBe(
        'dispatched',
      )
      expect(h.pushes).toHaveLength(1)
    } finally {
      await h.store.close()
    }
  })

  it('is declared once on lane worker; no messages kind keeps an allowlist line', () => {
    expect(serverReactions.all()).toContain(messagesRecheckAfterMove)
    expect(messagesRecheckAfterMove.key).toBe('workspace')
    expect(messagesRecheckAfterMove.jobKind).toMatchObject({ lane: 'worker', maxItems: 1 })
    expect(messagesRecheckAfterMove.jobKind.needsMachineLink).toBeUndefined()
    expect(MACHINE_LINK_ALLOWLIST.has(messagesRecheckAfterMove.jobKind.kind)).toBe(false)
    // The delivery job left the machine-link lane too (POD-8471).
    expect([...MACHINE_LINK_ALLOWLIST].filter(([kind]) => kind.includes('messages'))).toEqual([])
  })

  it('runs without modules: every target with waiting mail gets its delivery job', async () => {
    const store = await world()
    const kind = messagesRecheckAfterMove.jobKind
    const outcome = await kind.run({
      kind: kind.kind,
      key: '',
      workspaceId: store.workspaceId,
      store,
      database: store.database,
      machine: undefined,
      services: undefined,
      machineQueries: undefined,
      identity: undefined,
      payload: {
        recordKind: 'session',
        recordId: MAIL_MOVE_SESSION,
        seq: 1,
        op: 'upsert',
        depth: 0,
      },
      attempt: 1,
      maxItems: 1,
      signal: new AbortController().signal,
      checkpoint: async (write) => await write(),
      commit: async () => {
        throw new Error('the reaction schedules through the store, not ctx.commit')
      },
    })
    expect(outcome).toBe('done')
    const jobs = await deliveryJobs(store)
    expect(jobs.map((job) => job.key)).toEqual([`issue:${MAIL_MOVE_A}`])
    // Due now: the insert's safety net (30 s ahead) was moved forward.
    expect(jobs[0]!.dueAt).toBeLessThanOrEqual(Date.now())
  })

  it.each(['session', 'cwd', 'worktree'] as const)('schedules from a raw %s move', async (kind) => {
    const store = await world()
    if (kind === 'cwd') {
      const row = (await store.sessions.getSession(MAIL_MOVE_SESSION))!
      await seedSessionRow(store, fixtureWriteScope(), { ...row, issueId: null })
      await settle(store)
    }
    await applyMailMove(store, { kind })
    expect(await scheduledReactions(store)).toMatchObject([
      { kind: 'reaction.messages.recheck-after-move', key: '', lane: 'worker' },
    ])
    expect(await settle(store)).toHaveLength(1)
  })

  it('schedules on session deletion and issue deletion and restoration', async () => {
    const store = await world()
    await store.sessions.purgeSession(fixtureWriteScope(), MAIL_MOVE_SESSION)
    expect(await scheduledReactions(store)).toHaveLength(1)
    await settle(store)
    const row = (await store.issues.getIssueLive(MAIL_MOVE_A))!
    for (const deletedAt of [new Date().toISOString(), null]) {
      await store.issues.upsertIssue(fixtureWriteScope(), { ...row, deletedAt })
      expect(await scheduledReactions(store)).toHaveLength(1)
      await settle(store)
    }
  })

  it('schedules when a kill or retirement tombstones a session without moving its routing columns', async () => {
    const store = await world()
    await store.sessions.softDeleteSessions(
      fixtureWriteScope(),
      [MAIL_MOVE_SESSION],
      new Date().toISOString(),
      'standalone',
    )
    const row = await store.sessions.getSession(MAIL_MOVE_SESSION)
    expect(row).toMatchObject({ issueId: MAIL_MOVE_A, cwd: '/mail-move/a' })
    expect(row?.deletedAt).toBeTruthy()
    expect(await scheduledReactions(store)).toHaveLength(1)
    expect(await settle(store)).toHaveLength(1)
  })

  it('a rename, agent state change and unchanged routing schedule nothing', async () => {
    const store = await world()
    const row = (await store.sessions.getSession(MAIL_MOVE_SESSION))!
    await seedSessionRow(store, fixtureWriteScope(), {
      ...row,
      title: 'Renamed',
      agentState: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
    })
    const issue = (await store.issues.getIssueLive(MAIL_MOVE_A))!
    await store.issues.upsertIssue(fixtureWriteScope(), { ...issue, title: 'Renamed issue' })
    expect(await scheduledReactions(store)).toEqual([])
  })

  it('a rollback rolls the pending recheck back with the move', async () => {
    const store = await world()
    await expect(
      store.transact(async () => {
        await applyMailMove(store, { kind: 'session' })
        expect(await scheduledReactions(store)).toHaveLength(1)
        throw new Error('roll back move')
      }),
    ).rejects.toThrow('roll back move')
    expect(await scheduledReactions(store)).toEqual([])
    expect((await store.sessions.getSession(MAIL_MOVE_SESSION))?.issueId).toBe(MAIL_MOVE_A)
  })

  it('a burst of 50 session and worktree moves leaves one pending workspace row', async () => {
    const store = await world()
    for (let i = 0; i < 50; i++) {
      const session = (await store.sessions.getSession(MAIL_MOVE_SESSION))!
      await seedSessionRow(store, fixtureWriteScope(), {
        ...session,
        issueId: i % 2 === 0 ? MAIL_MOVE_B : MAIL_MOVE_A,
      })
      const issue = (await store.issues.getIssueLive(MAIL_MOVE_A))!
      await store.issues.upsertIssue(fixtureWriteScope(), {
        ...issue,
        worktreePath: `/mail-move/moved-${i}`,
      })
    }
    expect(await scheduledReactions(store)).toHaveLength(1)
    expect(await settle(store)).toHaveLength(1)
  })

  it.each([
    'session',
    'cwd',
    'worktree',
    'rename',
  ] as const)('adds only the scheduling statement for %s writes', async (kind) => {
    const counts: number[] = []
    for (const watching of [false, true]) {
      const store = await world(watching)
      const row = (await store.sessions.getSession(MAIL_MOVE_SESSION))!
      const issue = (await store.issues.getIssueLive(MAIL_MOVE_A))!
      const measured = await countStatements(store, async () => {
        if (kind === 'worktree') {
          await store.issues.upsertIssue(fixtureWriteScope(), {
            ...issue,
            worktreePath: '/mail-move/cost',
          })
        } else {
          await seedSessionRow(store, fixtureWriteScope(), {
            ...row,
            ...(kind === 'rename' ? { title: 'Rename only' } : {}),
            ...(kind === 'session' ? { issueId: MAIL_MOVE_B } : {}),
            ...(kind === 'cwd' ? { cwd: '/mail-move/cost' } : {}),
          })
        }
      })
      counts.push(measured.statements)
    }
    expect(counts[1]).toBe(counts[0]! + (kind === 'rename' ? 0 : 1))
  })
})
