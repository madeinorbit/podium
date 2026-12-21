/**
 * APPROVALS AS EFFECT RECORDS (POD-6674), through the REAL composed server.
 *
 *  - An agent's request is an `approval` effect record: pending, awaiting its
 *    person, no deadline, on the feed. An identical waiting request is answered,
 *    not stacked; an op outside the closed catalog is refused.
 *  - The person decides with `records.effect.edit` on `sync.submit`: the first
 *    decision wins, a stale revision and a second decision are conflicts,
 *    another person and a cleared decision are refused, a replay decides
 *    nothing again.
 *  - Approve: a server-catalog op is claimed once by the effect trigger and run
 *    on the server; an operation on the machine is a machine command stored with
 *    the decision (POD-8076), whose end settles the record. Deny: `cancelled`,
 *    and the agent is mailed.
 *  - Exactly once: a replayed decision, a second trigger and a restarted runner
 *    never store a second command or run a server op twice.
 *  - Every step lands in the issue's activity log, and every outcome in the
 *    issue's mail, with the line that it may be a second copy.
 */

import { randomUUID } from 'node:crypto'
import { fixtureCommitWriter, fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EffectsRunner } from '../../live/effects-runner'
import { afterCommit } from '../../store/executor/executor'
import { relayFeed } from '../../test-support/relay-feed'
import {
  countStatements,
  muteWakeUpPublishing,
  quietBackgroundWork,
  settledCommand,
  settlePostCommitWork,
} from '../../test-support/statement-count'
import { outsideWriteProvenance } from '../../write-provenance'
import { localRefreshOf } from '../local-refresh'
import { expireDueCommands } from '../machine-commands'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { scopedMutationId } from '../sync-write/legacy-receipt'
import { changeRows, envelope, submit } from '../sync-write/outbox-test-support'
import { approvalCommandId, POLL_NOTE } from './machine-operations'
import {
  activity,
  approvalDeps,
  askFor,
  awaiting,
  decide,
  inputOf,
  opCommands,
  record,
  relay,
  reportOp,
  settled,
} from './test-support'

afterEach(() => disposeOracles())

/** The test's revisions are made up: stand in for the workflow's own write check. */
const grantWorkflowWrite = (o: Oracle) =>
  vi.spyOn(approvalDeps(o).opPermission, 'workflowWrite').mockResolvedValue(true)

/** The approval broker's mails to the issue of a record. */
const mailsOf = async (o: Oracle, id: string): Promise<string[]> => {
  const issueId = inputOf(await record(o, id)).issueId!
  return (await o.store.messages.listMessagesFor({ kind: 'issue', id: issueId }))
    .filter((row) => row.fromName === 'approval-broker')
    .map((row) => row.body)
}

describe('an agent asks', () => {
  it('files a pending record awaiting its person, with no deadline, on the feed', async () => {
    const o = await makeOracle()
    const { id, sessionId } = await askFor(o, { kind: 'update' })
    const row = await record(o, id)
    expect(row).toMatchObject({
      kind: 'approval',
      status: 'pending',
      decision: 'awaiting',
      stage: 'awaiting-approval',
      deadlineAt: undefined,
      target: { kind: 'issue' },
    })
    expect(inputOf(row)).toMatchObject({ op: { kind: 'update' }, sessionId })
    // On the feed: the person's devices receive it like any effect record.
    const feed = (await changeRows(o)).filter((c) => c.entity === 'effect' && c.entityId === id)
    expect(feed.length).toBeGreaterThan(0)
    expect(await activity(o, id)).toEqual(['issue.approval_requested'])
    // It is never dispatched while it waits, however often the sweep runs.
    await o.reg.live.effects?.runner.sweep()
    await settled(o)
    expect((await record(o, id)).status).toBe('pending')
    expect(opCommands(o, id)).toEqual([])
    expect(await o.store.machineCommands.get(approvalCommandId(id))).toBeUndefined()
  })

  it('an identical waiting op on the same machine is answered, not stacked', async () => {
    const o = await makeOracle()
    const first = await askFor(o, { kind: 'update' })
    const again = await relay(o, first.sessionId, 'r-again', 'approvals', 'request', {
      op: { kind: 'update' },
    })
    expect(again.result).toMatchObject({
      id: first.id,
      message: expect.stringContaining('already'),
    })
    expect((await awaiting(o)).map((row) => row.id)).toEqual([first.id])
  })

  it('refuses an op outside the closed catalog', async () => {
    const o = await makeOracle()
    const { sessionId } = await askFor(o, { kind: 'update' })
    for (const op of [{ kind: 'rm-rf' }, { kind: 'set-server' }]) {
      const answer = await relay(o, sessionId, `r-${randomUUID()}`, 'approvals', 'request', { op })
      expect(answer.ok).toBe(false)
    }
    expect(await awaiting(o)).toHaveLength(1)
  })

  it('nobody creates one through effects.create', async () => {
    const o = await makeOracle()
    const { id, sessionId } = await askFor(o, { kind: 'update' })
    const reply = await submit(
      o,
      envelope(
        'effects.create',
        {
          id: `eff_${randomUUID()}`,
          kind: 'approval',
          target: { kind: 'session', id: sessionId },
          input: inputOf(await record(o, id)),
        },
        'm-forged-approval',
      ),
    )
    expect(reply).toMatchObject({ outcome: 'rejected' })
    expect(await awaiting(o)).toHaveLength(1)
  })

  it('the agent reads its request with approvals.get, in the CLI words', async () => {
    const o = await makeOracle()
    const { id, sessionId } = await askFor(o, { kind: 'update' })
    const read = await relay(o, sessionId, 'r-get', 'approvals', 'get', { id })
    expect(read.result).toMatchObject({ id, status: 'pending', op: { kind: 'update' } })
  })
})

describe('the person decides with records.effect.edit', () => {
  it('approve: a receipt, one machine command stored with the decision, and a replay stores nothing', async () => {
    const o = await makeOracle()
    const { id } = await askFor(o, { kind: 'update' })
    const env = envelope(
      'records.effect.edit',
      { id, patch: { decision: 'approve' }, expectedRevision: (await record(o, id)).revision },
      'm-approve-1',
    )
    expect(await submit(o, env)).toMatchObject({ outcome: 'applied', replayed: false })
    expect(
      await o.store.sync.getAppliedMutation(scopedMutationId(o.principal, env.mutationId)),
    ).toBeDefined()
    // The decision's own transaction: the record runs, who decided is stored, the command waits.
    expect(await record(o, id)).toMatchObject({
      status: 'running',
      decision: 'approve',
      decidedBy: o.principal.kind === 'user' ? o.principal.user : undefined,
      stage: 'executing',
      attempts: 1,
    })
    const command = await o.store.machineCommands.get(approvalCommandId(id))
    expect(command).toMatchObject({
      kind: 'machine.update',
      partition: `machine:${o.machineId}`,
      onBehalfOf: o.principal.kind === 'user' ? o.principal.user : null,
    })
    expect(command?.startBy).toBe((command?.createdAt ?? 0) + 60_000)
    // The machine takes it: the version it reported rides in the body for its restart check.
    await vi.waitFor(() => expect(opCommands(o, id)).toHaveLength(1))

    expect(await submit(o, env)).toMatchObject({ outcome: 'applied', replayed: true })
    await o.reg.live.effects?.runner.sweep()
    await settled(o)
    expect(opCommands(o, id)).toHaveLength(1)
    expect((await record(o, id)).status).toBe('running')

    await reportOp(o, id, {
      state: 'succeeded',
      result: { output: 'updated 0.1.0 -> 0.1.1', exitCode: 10, updated: true },
    })
    expect(await record(o, id)).toMatchObject({
      status: 'succeeded',
      result: { resultText: 'updated 0.1.0 -> 0.1.1' },
    })
    expect(await activity(o, id)).toEqual([
      'issue.approval_requested',
      'issue.approval_approved',
      'issue.approval_succeeded',
    ])
    expect(await mailsOf(o, id)).toEqual([
      expect.stringMatching(/succeeded — updated 0\.1\.0 -> 0\.1\.1\n/),
    ])
    expect((await mailsOf(o, id))[0]).toContain(POLL_NOTE)
    expect(await o.store.machineReports.parkedAll(10)).toEqual([])
  })

  it('the first decision wins: a second one, and one on a stale revision, are conflicts', async () => {
    const o = await makeOracle()
    const { id } = await askFor(o, { kind: 'update' })
    const shown = (await record(o, id)).revision
    expect(await decide(o, id, 'deny', { revision: shown })).toMatchObject({ outcome: 'applied' })
    expect(await decide(o, id, 'approve', { revision: shown })).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'conflict' },
    })
    expect(await decide(o, id, 'approve')).toMatchObject({ outcome: 'rejected' })
    await settled(o)
    expect(opCommands(o, id)).toEqual([])
    expect(await record(o, id)).toMatchObject({ status: 'cancelled', decision: 'deny' })
  })

  it('deny: cancelled, logged, and the requesting agent is mailed', async () => {
    const o = await makeOracle()
    const mails: string[] = []
    vi.spyOn(approvalDeps(o), 'notifyIssue').mockImplementation(async (_issue, body) => {
      mails.push(body)
    })
    const { id } = await askFor(o, { kind: 'update' })
    expect(await decide(o, id, 'deny')).toMatchObject({ outcome: 'applied' })
    await vi.waitFor(() =>
      expect(mails).toEqual([expect.stringContaining('denied by the operator')]),
    )
    expect(mails[0]).toContain(POLL_NOTE)
    expect(await activity(o, id)).toEqual(['issue.approval_requested', 'issue.approval_denied'])
    const read = await o.reg.services.approvals.get({ id })
    expect(read).toMatchObject({ status: 'denied', resultText: 'denied by the operator' })
  })

  it.each([
    false,
    true,
  ])('denial and fallback mail commit together (rollback=%s)', async (rollback) => {
    const o = await makeOracle()
    const { id } = await askFor(o, { kind: 'update' })
    const issueId = inputOf(await record(o, id)).issueId!
    const mails = async () =>
      (await o.store.messages.listMessagesFor({ kind: 'issue', id: issueId })).filter(
        (row) => row.fromName === 'approval-broker',
      )
    const shown = await record(o, id)
    const write = o.store.transact(async () => {
      await o.reg.services.approvals.decide(
        { ledger: o.reg.issues.reports.store.serverWriter, principal: o.principal },
        shown,
        'deny',
        shown.revision,
      )
      expect(await mails()).toMatchObject([
        { body: expect.stringContaining('denied by the operator') },
      ])
      await o.store.events.appendEvent({
        ts: new Date().toISOString(),
        kind: 'test.after-denial',
        subject: id,
      })
      if (rollback) throw new Error('roll back denial')
    })
    if (rollback) await expect(write).rejects.toThrow('roll back denial')
    else await write
    expect(await mails()).toHaveLength(rollback ? 0 : 1)
    expect(await record(o, id)).toMatchObject({ decision: rollback ? 'awaiting' : 'deny' })
  })

  it('saving denial mail uses no more statements than sending it after commit', async () => {
    const measure = async (defer: boolean) => {
      const o = await makeOracle({ runSessionRuns: false, machineCommandMark: false })
      const unmute = muteWakeUpPublishing(o.store)
      try {
        // Background work belongs to the setup fixtures, not the denial's mail cost.
        o.reg.live.loginPropagation.schedule = async () => ({
          status: 'skipped',
          reason: 'statement pin',
        })
        o.reg.gitRefWatch.landingBasesChanged = async () => {}
        const { id } = await askFor(o, { kind: 'update' })
        // Local refresh, the feed tail and nudge handovers run after the cause commits;
        // count the command and its mail write, without unrelated reads racing the probe.
        await quietBackgroundWork(o.reg)
        await relayFeed(o.reg).stop()
        await o.reg.machineCommands.close()
        await o.reg.machineNudges.close()
        await settlePostCommitWork(o.store)
        await o.reg.changeLedger.authority.settled()
        const notify = approvalDeps(o).notifyIssue.bind(approvalDeps(o))
        if (defer)
          vi.spyOn(approvalDeps(o), 'notifyIssue').mockImplementation(async (issue, body) => {
            afterCommit(
              () => outsideWriteProvenance(() => notify(issue, body)),
              'test-old-denial-mail',
            )
          })
        const tally = await countStatements(o.store, async () => {
          await settledCommand(async () => {
            expect(await decide(o, id, 'deny')).toMatchObject({ outcome: 'applied' })
          })
          // Include the commit's own publication deterministically in both arms.
          await settlePostCommitWork(o.store)
          await o.reg.changeLedger.authority.settled()
        })
        const issueId = inputOf(await record(o, id)).issueId!
        expect(
          (await o.store.messages.listMessagesFor({ kind: 'issue', id: issueId })).filter(
            (row) => row.fromName === 'approval-broker',
          ),
        ).toHaveLength(1)
        return tally
      } finally {
        unmute()
      }
    }
    const saved = await measure(false)
    const deferred = await measure(true)
    const delta = [...new Set([...saved.byQuery.keys(), ...deferred.byQuery.keys()])].flatMap(
      (key) => {
        const difference = (saved.byQuery.get(key) ?? 0) - (deferred.byQuery.get(key) ?? 0)
        return difference === 0 ? [] : [{ query: key, difference }]
      },
    )
    console.info('Denial mail statements', {
      saved: saved.statements,
      deferred: deferred.statements,
      delta,
    })
    expect(saved.statements, JSON.stringify(delta)).toBeLessThanOrEqual(deferred.statements)
  })

  it('mails the outcome even while the command line polls, saying it may be a second copy', async () => {
    const o = await makeOracle()
    const notify = vi.spyOn(approvalDeps(o), 'notifyIssue').mockResolvedValue()
    const { id, sessionId } = await askFor(o, { kind: 'update' })
    await relay(o, sessionId, 'r-poll', 'approvals', 'get', { id })
    await decide(o, id, 'deny')
    await settled(o)
    expect(notify).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(POLL_NOTE),
      expect.anything(),
    )
  })

  it('an unknown record is not found, and a decision is never cleared', async () => {
    const o = await makeOracle()
    const { id } = await askFor(o, { kind: 'update' })
    expect(await decide(o, `apr_${randomUUID()}`, 'approve')).toMatchObject({
      outcome: 'rejected',
    })
    const unset = await submit(
      o,
      envelope(
        'records.effect.edit',
        { id, patch: {}, unset: ['decision'], expectedRevision: (await record(o, id)).revision },
        'm-unset',
      ),
    )
    expect(unset).toMatchObject({ outcome: 'rejected' })
    expect((await record(o, id)).decision).toBe('awaiting')
  })
})

describe('a server-catalog op', () => {
  it('runs once on the server after the approve commits, never on a daemon', async () => {
    const o = await makeOracle()
    const execute = vi
      .spyOn(approvalDeps(o), 'executeServerOp')
      .mockResolvedValue('published workflow revision rev_1')
    grantWorkflowWrite(o)
    const { id } = await askFor(o, { kind: 'workflow-publish', revisionId: 'rev_1' })
    await decide(o, id, 'approve')
    await vi.waitFor(async () => expect((await record(o, id)).status).toBe('succeeded'))
    expect((await record(o, id)).result).toEqual({
      resultText: 'published workflow revision rev_1',
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(opCommands(o, id)).toEqual([])
    expect((await activity(o, id)).at(-1)).toBe('issue.approval_succeeded')
  })

  it('a failing one settles failed, in its words', async () => {
    const o = await makeOracle()
    vi.spyOn(approvalDeps(o), 'executeServerOp').mockRejectedValue(new Error('no such revision'))
    grantWorkflowWrite(o)
    const { id } = await askFor(o, { kind: 'workflow-publish', revisionId: 'rev_gone' })
    await decide(o, id, 'approve')
    await vi.waitFor(async () => expect((await record(o, id)).status).toBe('failed'))
    expect((await record(o, id)).error?.message).toMatch(/no such revision/)
    expect((await o.reg.services.approvals.get({ id })).status).toBe('failed')
  })

  it('a server that stopped mid-run never runs it again: the record is unknown', async () => {
    const o = await makeOracle()
    const execute = vi.spyOn(approvalDeps(o), 'executeServerOp').mockResolvedValue('ran')
    const effects = o.reg.services.effects
    const liveEffects = o.reg.live.effects
    if (effects === undefined) throw new Error('no effects module')
    // The process stops between the claim and the op: claimed, no live run.
    await liveEffects.runner.stop()
    grantWorkflowWrite(o)
    const { id } = await askFor(o, { kind: 'workflow-publish', revisionId: 'rev_1' })
    await decide(o, id, 'approve')
    expect(await o.store.effects.claim(fixtureWriteScope(), id, Date.now())).toBeDefined()
    const successor = new EffectsRunner({
      writer: fixtureCommitWriter(),
      repo: o.store.effects,
      localRefresh: localRefreshOf(o.store),
      registry: liveEffects.executors,
      now: () => Date.now(),
      every: () => () => undefined,
    })
    successor.start()
    await successor.sweep()
    await successor.idle()
    await successor.stop()
    expect(execute).not.toHaveBeenCalled()
    expect(await record(o, id)).toMatchObject({ status: 'unknown', error: { code: 'lost-track' } })
    expect((await activity(o, id)).at(-1)).toBe('issue.approval_failed')
  })
})

describe('an operation on the machine is its machine command (POD-8076)', () => {
  it('a restarted effect runner takes no part: the command alone settles the record', async () => {
    const o = await makeOracle()
    const { id } = await askFor(o, { kind: 'channel', target: 'dev' })
    await decide(o, id, 'approve')
    await vi.waitFor(() => expect(opCommands(o, id)).toHaveLength(1))
    const effects = o.reg.services.effects
    const liveEffects = o.reg.live.effects
    if (effects === undefined) throw new Error('no effects module')
    await liveEffects.runner.stop()
    const recover = vi.spyOn(liveEffects.executors.get('approval')!, 'recover')
    const successor = new EffectsRunner({
      writer: fixtureCommitWriter(),
      repo: o.store.effects,
      localRefresh: localRefreshOf(o.store),
      registry: liveEffects.executors,
      now: () => Date.now(),
      every: () => () => undefined,
    })
    successor.start()
    await successor.sweep()
    await successor.idle()
    expect(recover).not.toHaveBeenCalled()
    expect(opCommands(o, id)).toHaveLength(1)
    expect((await record(o, id)).status).toBe('running')
    await reportOp(o, id, { state: 'succeeded', result: { output: 'channel: dev', exitCode: 0 } })
    expect((await record(o, id)).status).toBe('succeeded')
    await successor.stop()
  })

  it('a failed operation records its output and mails the outcome', async () => {
    const o = await makeOracle()
    const { id } = await askFor(o, { kind: 'update' })
    await decide(o, id, 'approve')
    await vi.waitFor(() => expect(opCommands(o, id)).toHaveLength(1))
    await reportOp(o, id, {
      state: 'failed',
      reason: 'exit-nonzero',
      result: { output: 'signature verification failed', exitCode: 1 },
    })
    const read = await o.reg.services.approvals.get({ id })
    expect(read.status).toBe('failed')
    expect(read.resultText).toContain('signature')
    expect((await mailsOf(o, id)).at(-1)).toContain('FAILED')
  })

  it('a repeated result does not move a settled record, and mails once', async () => {
    const o = await makeOracle()
    const { id } = await askFor(o, { kind: 'channel', target: 'edge' })
    await decide(o, id, 'approve')
    await vi.waitFor(() => expect(opCommands(o, id)).toHaveLength(1))
    await reportOp(o, id, {
      state: 'failed',
      reason: 'exit-nonzero',
      result: { output: 'no such channel', exitCode: 2 },
    })
    await reportOp(o, id, { state: 'succeeded', result: { output: 'surprise', exitCode: 0 } })
    expect((await o.reg.services.approvals.get({ id })).resultText).toBe('no such channel')
    expect(await mailsOf(o, id)).toHaveLength(1)
  })

  it('a stop ends succeeded from its result, which leaves before the stop starts', async () => {
    const o = await makeOracle()
    const { id } = await askFor(o, { kind: 'stop' })
    await decide(o, id, 'approve')
    await vi.waitFor(() => expect(opCommands(o, id)).toHaveLength(1))
    await reportOp(o, id, {
      state: 'succeeded',
      result: { output: '', exitCode: null, scheduled: true },
    })
    expect(await record(o, id)).toMatchObject({ status: 'succeeded' })
    expect((await o.reg.services.approvals.get({ id })).resultText).toMatch(/stop scheduled/)
  })

  it('handed over and never answered: "sent, not confirmed"; a set-server names its target', async () => {
    const o = await makeOracle()
    const { id } = await askFor(o, { kind: 'set-server', target: 'wss://next.example' })
    await decide(o, id, 'approve')
    await vi.waitFor(() => expect(opCommands(o, id)).toHaveLength(1))
    await o.reg.live.effects?.runner.sweep()
    await settled(o)
    const read = await o.reg.services.approvals.get({ id })
    expect(read.status).toBe('executing')
    expect(read.resultText).toBe(
      "sent to machine 'Fixture machine'; the machine may now report to wss://next.example; not confirmed",
    )
  })

  it('a withdrawal after the hand-over is refused: already sent', async () => {
    const o = await makeOracle()
    const { id } = await askFor(o, { kind: 'update' })
    await decide(o, id, 'approve')
    await vi.waitFor(() => expect(opCommands(o, id)).toHaveLength(1))
    const reply = await submit(o, envelope('effects.cancel', { id }, `m-withdraw-${id}`))
    expect(reply).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'conflict', message: expect.stringContaining('already sent') },
    })
    expect((await record(o, id)).status).toBe('running')
  })

  it('4: a machine that does not take it in its minute: expired by the worker, the offline sentence; asking again is a new approval', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const { id, sessionId } = await askFor(o, { kind: 'update' })
    await decide(o, id, 'approve')
    const command = await o.store.machineCommands.get(approvalCommandId(id))
    const startBy = command?.startBy ?? 0
    await o.store.transact(
      async () => await expireDueCommands(o.store, 10, { now: () => startBy + 1 }),
    )
    expect(await record(o, id)).toMatchObject({
      status: 'failed',
      error: { code: 'machine-offline' },
    })
    expect((await o.reg.services.approvals.get({ id })).resultText).toMatch(
      /is offline: the operation was not sent and did not run\. Ask again once it is back\./,
    )
    expect(opCommands(o, id)).toEqual([])
    const again = await relay(o, sessionId, 'r-again-8076', 'approvals', 'request', {
      op: { kind: 'update' },
    })
    expect((again.result as { id: string }).id).not.toBe(id)
  })

  it('a withdrawal while the command waits for its machine ends it cancelled; it never runs', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const { id } = await askFor(o, { kind: 'update' })
    await decide(o, id, 'approve')
    expect((await o.store.machineCommands.get(approvalCommandId(id)))?.sentAt).toBeNull()
    expect(await submit(o, envelope('effects.cancel', { id }, `m-withdraw-${id}`))).toMatchObject({
      outcome: 'applied',
    })
    expect(await record(o, id)).toMatchObject({
      status: 'cancelled',
      error: { code: 'withdrawn' },
    })
    expect((await o.store.machineCommands.get(approvalCommandId(id)))?.state).toBe('cancelled')
    expect((await mailsOf(o, id)).at(-1)).toContain('WITHDRAWN')
    expect(await activity(o, id)).toContain('issue.approval_withdrawn')
  })
})
