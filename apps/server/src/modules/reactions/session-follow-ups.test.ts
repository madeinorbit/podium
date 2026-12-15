import { asMachineId, asSessionId, firstAdminMemberId, messageRecordRowId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeLedger, ledgerFor } from '../../ledger-composition'
import type { SessionRow, SessionStore } from '../../store'
import { deliveringThrough } from '../../test-support/interaction-delivery'
import { issueRowFixture } from '../../test-support/issue-row'
import { crashBetweenEffectAndFinish, runJobTwice } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { expectReactionsSettle, scheduledReactions } from '../../test-support/reactions'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import {
  FOLLOW_UP_AT,
  followUpSessionRow,
  seedPersonMessage,
  seedSessionFollowUps,
  sessionFollowUpRows,
} from '../../test-support/session-follow-ups'
import { seedSessionRow, seedSessionRows } from '../../test-support/session-row-seed'
import { countStatements, expectConstantStatements } from '../../test-support/statement-count'
import { concertmasterRecordDelivered } from '../concertmaster/reactions'
import { credentialsTerminalExited } from '../credentials/reactions'
import { effectPublication } from '../effects/published-input'
import { answerCommandId, orderAnswerCommand, settleAnswer } from '../interactions/answer-command'
import { interactionsCloseForEndedSession } from '../interactions/reactions'
import { InteractionService } from '../interactions/service'
import { storedSessionDeps } from '../interactions/stored-session'
import { createJobKinds, jobKinds } from '../jobs/kinds'
import { heldJobStores, JobRunner } from '../jobs/runner'
import { locksReleaseForEndedSession } from '../lock/reactions'
import { getMachineCommand } from '../machine-commands'
import { activityCloseForEndedSession } from '../sessions/reactions'
import { createReactionRegistry, type Reaction } from './define'
import { serverReactions } from './server-reactions'

const SESSION = asSessionId('session-ended')
const MACHINE = asMachineId('machine-follow-ups')
const options = { now: Date.now, effectExecutors: effectPublication([]) }
const sessionDeadline = serverReactions
  .all()
  .find((reaction) => reaction.id === 'housekeeping.session-deadline')
if (!sessionDeadline) throw new Error('the server must declare its session deadline reaction')
const endedReactions = [
  locksReleaseForEndedSession,
  interactionsCloseForEndedSession,
  activityCloseForEndedSession,
  credentialsTerminalExited,
  // Session end also saves the reasons for archive and queued-message deadlines.
  sessionDeadline,
]
let store: SessionStore
let stores: ReturnType<typeof testRecordWritingStores>

beforeEach(async () => {
  store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: MACHINE,
    name: 'follow-ups',
    hostname: 'follow-ups',
    tokenHash: 'follow-ups',
    ownerUserId: firstAdminMemberId(),
  })
  stores = testRecordWritingStores(store.database, options)
  await stores.store(store.workspaceId)
  await seedSessionRow(
    store,
    fixtureWriteScope(),
    followUpSessionRow(SESSION, MACHINE, firstAdminMemberId()),
  )
  await seedSessionFollowUps(store, SESSION)
})
afterEach(async () => {
  await stores.close()
  await store.close()
})

async function endSession(status = 'exited' as const) {
  const row = await store.sessions.getSession(SESSION)
  if (row === undefined) throw new Error('test session missing')
  await seedSessionRow(store, fixtureWriteScope(), { ...row, status })
}

/** The batch cost is one production write commit, not one fixture upsert per session. */
async function endSessionBatch(rows: readonly SessionRow[]): Promise<void> {
  await ledgerFor(store, options)
    .writes.system('boot.reconcile')
    .commit({
      write: async (scope) => {
        for (const row of rows)
          await store.sessions.updateColumns(scope, row.id, { status: row.status })
      },
    })
}

/** Shorten the hold while exercising crash recovery with the real payload schema. */
function retryKinds(reaction: Reaction) {
  const kinds = createJobKinds()
  kinds.define({
    ...reaction.jobKind,
    holdMs: 200,
  })
  return kinds
}

async function expectClosed() {
  const rows = await sessionFollowUpRows(store, SESSION)
  expect(rows.locks).toEqual([])
  expect(rows.waits).toEqual([])
  expect(rows.interaction?.status).toBe('expired')
  expect(rows.activity.map((row) => row.payload)).toEqual([
    { phase: 'working', from: null },
    { phase: 'ended', from: 'working' },
  ])
}

describe('session end follow-ups without a relay', () => {
  it('runs all follow-ups with only recordWritingStores and a JobRunner', async () => {
    await endSession()
    expect((await scheduledReactions(store)).map((row) => row.kind).sort()).toEqual(
      endedReactions.map((reaction) => reaction.jobKind.kind).sort(),
    )
    const runner = new JobRunner({
      database: store.database,
      kinds: jobKinds,
      lane: 'worker',
      holder: 'follow-ups',
      workspaceStore: stores.workspaceStore,
    })
    try {
      for (const reaction of endedReactions) {
        expect(
          (await runner.runNow(reaction.jobKind.kind, store.workspaceId, SESSION))?.outcome,
        ).toBe('done')
      }
    } finally {
      await runner.close(0)
    }
    await expectClosed()
    expect(await expectReactionsSettle(store)).toEqual([])
  })

  it('cleans up a deleted session from its remove record', async () => {
    await store.sessions.purgeSession(fixtureWriteScope(), SESSION)
    expect(await store.sessions.getSession(SESSION)).toBeUndefined()
    await expectReactionsSettle(store)
    await expectClosed()
  })

  it('does not schedule end follow-ups for title or agent-state changes', async () => {
    const row = await store.sessions.getSession(SESSION)
    if (!row) throw new Error('test session missing')
    await seedSessionRow(store, fixtureWriteScope(), {
      ...row,
      title: 'Renamed',
      agentState: { phase: 'working', since: FOLLOW_UP_AT, nativeSubagentCount: 0 },
    })
    expect(await scheduledReactions(store)).toEqual([])
  })

  it('rechecks the current row before cleaning a session that already resumed', async () => {
    await endSession()
    const row = await store.sessions.getSession(SESSION)
    if (!row) throw new Error('test session missing')
    await seedSessionRow(store, fixtureWriteScope(), { ...row, status: 'live' })
    await expectReactionsSettle(store)
    const rows = await sessionFollowUpRows(store, SESSION)
    expect(rows.locks).toHaveLength(1)
    expect(rows.interaction?.status).toBe('asked')
    expect(rows.activity).toHaveLength(1)
  })

  it.each(endedReactions)('$id is unchanged by runJobTwice', async (reaction) => {
    await endSession()
    const kinds = createJobKinds()
    const snapshots: Awaited<ReturnType<typeof sessionFollowUpRows>>[] = []
    kinds.define({
      ...reaction.jobKind,
      run: async (ctx) => {
        const result = await reaction.jobKind.run(ctx)
        snapshots.push(await sessionFollowUpRows(store, SESSION))
        return result
      },
    })
    const target = { kind: reaction.jobKind.kind, workspace: store.workspaceId, key: SESSION }
    expect((await runJobTwice(store.database, kinds, target)).map((run) => run?.outcome)).toEqual([
      'done',
      'done',
    ])
    expect(snapshots).toHaveLength(2)
    expect(snapshots[1]).toEqual(snapshots[0])
    expect(await sessionFollowUpRows(store, SESSION)).toEqual(snapshots[0])
    await expectReactionsSettle(store)
    await expectClosed()
  })

  it('advances past parked/dead waiters and saves the grant notice with its finish', async () => {
    const waiter = asSessionId('session-waiter')
    const parked = asSessionId('session-parked')
    await seedSessionRow(
      store,
      fixtureWriteScope(),
      followUpSessionRow(waiter, MACHINE, firstAdminMemberId()),
    )
    await seedSessionRow(store, fixtureWriteScope(), {
      ...followUpSessionRow(parked, MACHINE, firstAdminMemberId()),
      status: 'hibernated',
    })
    const repoId = await store.repos.resolveRepoIdForPath('/session-follow-ups', MACHINE)
    const issue = issueRowFixture({
      id: 'issue-waiter',
      repoId,
      repoPath: '/session-follow-ups',
      ownerUserId: firstAdminMemberId(),
      machineId: MACHINE,
      parentId: null,
    })
    await ledgerFor(store, options)
      .writes.system('boot.reconcile')
      .commit({
        write: async (scope) => await store.issues.upsertIssue(scope, issue),
      })
    for (const sessionId of [parked, 'unknown-session', waiter] as const) {
      await store.locks.enqueueWaiter({
        repoId,
        name: SESSION,
        sessionId,
        issueId: issue.id,
        label: sessionId,
        ttlSeconds: 120,
        note: null,
        enqueuedAt: FOLLOW_UP_AT,
      })
    }
    await endSession()
    const kinds = retryKinds(locksReleaseForEndedSession)
    const target = {
      kind: locksReleaseForEndedSession.jobKind.kind,
      workspace: store.workspaceId,
      key: SESSION,
    }
    const original = await store.database.jobs.get(target.workspace, target.kind, target.key)
    if (!original) throw new Error('lock release job missing')
    expect((await crashBetweenEffectAndFinish(store.database, kinds, target))?.outcome).toBe('done')
    expect((await store.locks.getLock(repoId, SESSION))?.holderSessionId).toBe(waiter)
    expect(await store.locks.listWaiters(repoId, SESSION)).toEqual([])
    const notices = await store.messages.listMessagesFor({ kind: 'issue', id: issue.id })
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      fromKind: 'system',
      fromName: 'lock-manager',
      deliveryStatus: 'stored',
    })
    const notice = notices[0]
    if (!notice) throw new Error('grant notice missing')
    expect(await store.issues.getIssueMessage(notice.id)).toMatchObject({
      body: notice.body,
      fromAuthor: 'lock-manager',
    })
    expect(
      await store.events.listEventsSince(0, { kinds: ['message.queued'], subject: notice.id }),
    ).toHaveLength(1)
    // Crash recovery finished the row; schedule its saved reason before testing replay.
    await store.database.jobs.schedule({
      ...target,
      lane: locksReleaseForEndedSession.jobKind.lane,
      dueAt: 0,
      payloadJson: original.payloadJson,
    })
    expect((await runJobTwice(store.database, kinds, target)).map((run) => run?.outcome)).toEqual([
      'done',
      'done',
    ])
    expect(await store.messages.listMessagesFor({ kind: 'issue', id: issue.id })).toEqual(notices)
  })

  it('does not open a question whose slow transcript read was overtaken by worker cleanup', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const reading = new Promise<void>((resolve) => {
      entered = resolve
    })
    const service = deliveringThrough(
      new InteractionService({
        store: store.interactions,
        now: () => new Date().toISOString(),
        ...storedSessionDeps(store),
        policyPrincipal: () => ({
          kind: 'system',
          attribution: { actor: { kind: 'system', job: 'follow-ups' }, onBehalfOf: null },
          principalRef: 'follow-ups',
          delegation: null,
        }),
        readTranscript: async () => {
          entered()
          await gate
          return { items: [] }
        },
      }),
      { deliver: async () => ({ ok: false, message: 'not running' }) },
    )
    const asking = service.onStateChanged({
      sessionId: SESSION,
      prev: undefined,
      next: {
        phase: 'needs_user',
        since: FOLLOW_UP_AT,
        nativeSubagentCount: 0,
        need: { kind: 'question' },
      },
    })
    await reading
    await endSession()
    await expectReactionsSettle(store)
    release()
    await asking
    expect(await store.interactions.listOpen(SESSION)).toEqual([])
  })

  it('does not reopen an unanswered policy delivery after the worker ended its session', async () => {
    // POD-8064: the default answer is ORDERED (its `session.answer` command); the worker's close
    // marks it passed, and the command's failure that follows leaves it answered/unverified.
    const service = deliveringThrough(
      new InteractionService({
        store: store.interactions,
        now: () => new Date().toISOString(),
        ...storedSessionDeps(store),
        readTranscript: async () => ({ items: [] }),
        policyPrincipal: () => ({
          kind: 'system',
          attribution: { actor: { kind: 'system', job: 'follow-ups' }, onBehalfOf: null },
          principalRef: 'follow-ups',
          delegation: null,
        }),
        transact: async (work) => await store.transact(work),
        driverAnswers: {
          machineOf: async () => MACHINE,
          order: async (input) => {
            await orderAnswerCommand(store, { ...input, now: Date.now() })
          },
        },
      }),
      { deliver: async () => ({ ok: true, via: 'menu', choices: [] }) },
    )
    await service.ask({
      interaction: {
        id: 'policy-recovery',
        sessionId: SESSION,
        kind: 'recovery',
        payload: { v: 1, reason: 'cache-miss', prompt: 'Resume?', offered: ['full-resume'] },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    expect(await store.interactions.get('policy-recovery')).toMatchObject({
      status: 'answered',
      deliveredVia: 'ordered',
    })
    await endSession()
    await expectReactionsSettle(store)
    const command = await getMachineCommand(store, answerCommandId('policy-recovery'))
    expect(command?.state).toBe('waiting')
    await settleAnswer(store, {
      ...command!,
      state: 'failed',
      reason: 'delivery-failed',
      endedAt: Date.now(),
    })
    expect(await store.interactions.listOpen(SESSION)).toEqual([])
    expect(await store.interactions.get('policy-recovery')).toMatchObject({
      status: 'answered',
      deliveredVia: 'unverified',
    })
  })

  it('retries lock release after a crash before the job finish', async () => {
    await endSession()
    const kinds = retryKinds(locksReleaseForEndedSession)
    const result = await crashBetweenEffectAndFinish(store.database, kinds, {
      kind: locksReleaseForEndedSession.jobKind.kind,
      workspace: store.workspaceId,
      key: SESSION,
    })
    expect(result?.outcome).toBe('done')
    expect(result?.attempt).toBe(2)
    expect(await store.locks.listLocksHeldBySession(SESSION)).toEqual([])
    await expectReactionsSettle(store)
    await expectClosed()
  })

  it('adds a confirmed person message once, including a repeated reaction', async () => {
    const id = await seedPersonMessage(store, SESSION)
    await expectReactionsSettle(store)
    expect(await store.concertmaster.tail(SESSION, 10)).toEqual([])
    await store.messages.markDispatched(fixtureWriteScope(), id, SESSION, FOLLOW_UP_AT)
    await store.messages.markDelivered(fixtureWriteScope(), id, SESSION, FOLLOW_UP_AT)
    const recordId = messageRecordRowId({
      sessionId: SESSION,
      senderUserId: firstAdminMemberId(),
      messageId: id,
    })
    const kinds = createJobKinds()
    const snapshots: Awaited<ReturnType<typeof store.concertmaster.tail>>[] = []
    kinds.define({
      ...concertmasterRecordDelivered.jobKind,
      run: async (ctx) => {
        const result = await concertmasterRecordDelivered.jobKind.run(ctx)
        snapshots.push(await store.concertmaster.tail(SESSION, 10))
        return result
      },
    })
    const target = {
      kind: concertmasterRecordDelivered.jobKind.kind,
      workspace: store.workspaceId,
      key: recordId,
    }
    expect((await runJobTwice(store.database, kinds, target)).map((run) => run?.outcome)).toEqual([
      'done',
      'done',
    ])
    expect(snapshots).toHaveLength(2)
    expect(snapshots[0]).toHaveLength(1)
    expect(snapshots[0]?.[0]).toMatchObject({ kind: 'user', body: 'A confirmed person message' })
    expect(snapshots[1]).toEqual(snapshots[0])
    expect(await store.concertmaster.tail(SESSION, 10)).toEqual(snapshots[0])
    await expectReactionsSettle(store)
  })

  it('keeps confirmed messages out while the feature is off', async () => {
    const id = await seedPersonMessage(store, SESSION)
    const settings = await store.settings.getSettings()
    await store.settings.setSettings({
      ...settings,
      experimental: { ...settings.experimental, concertmaster: false },
    })
    await store.messages.markDispatched(fixtureWriteScope(), id, SESSION, FOLLOW_UP_AT)
    await store.messages.markDelivered(fixtureWriteScope(), id, SESSION, FOLLOW_UP_AT)
    await expectReactionsSettle(store)
    expect(await store.concertmaster.tail(SESSION, 10)).toEqual([])
  })

  it('adds exactly one scheduling statement when ending 5 or 200 sessions in one commit', async () => {
    const quiet = createReactionRegistry({ jobKinds: createJobKinds() })
    await expectConstantStatements(
      {
        name: 'all session end reactions, one scheduling upsert',
        setup: async (size) => {
          const rows = Array.from({ length: size }, (_, i) =>
            followUpSessionRow(`batch-${size}-${i}`, MACHINE, firstAdminMemberId()),
          )
          composeLedger(store, { ...options, reactions: quiet })
          await seedSessionRows(store, fixtureWriteScope(), rows)
          const ended = rows.map((row) => ({ ...row, status: 'exited' as const }))
          const baseline = await countStatements(
            store,
            async () => await endSessionBatch(ended),
          )
          await seedSessionRows(store, fixtureWriteScope(), rows)
          composeLedger(store, { ...options, reactions: serverReactions })
          return { ended, baseline }
        },
        target: () => store,
        count: async ({ baseline }, run) => {
          const actual = await countStatements(store, run)
          expect(actual.statements).toBe(baseline.statements + 1)
          return { ...actual, statements: actual.statements - baseline.statements }
        },
        run: async ({ ended }) => await endSessionBatch(ended),
      },
      1,
    )
  })
})
