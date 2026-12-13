/**
 * THE FIVE WORKFLOW ADVANCES' RECEIPTS, ON BOTH ENGINES (POD-8664).
 *
 * An advance that carries a mutation id records its result in `applied_mutations`
 * under a run-scoped key (`advanceIdempotencyKey`). That key used to join its parts
 * with NUL, and Postgres refuses 0x00 in a text value: every advance with a mutation
 * id answered 500 there and worked on SQLite. This file runs on the Postgres leg too
 * (`test-store-engines.json`, `beyondStoreShard`), through the composed server and the
 * sync write entry point, as a client's write arrives.
 *
 * Each advance is sent three ways:
 *   1. a first delivery, which applies;
 *   2. the same envelope again, which the entry point's own receipt answers;
 *   3. a new envelope carrying the same advance mutation id, which misses the entry
 *      point's receipt and is answered by the advance's run-scoped receipt.
 * Delivery 3 is the one that reads the key this issue changed. The run's events show
 * that no replay ran the handler again.
 */

import { advanceIdempotencyKey } from '@podium/commands'
import { asMutationId, firstAdminMemberId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import type { CommandPrincipal } from '../../command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { permissiveFixturePrincipalAsync } from '../../test-support/capabilities'
import { storeSql } from '../../test-support/store-sql'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { appliedReply, envelope, submit } from '../sync-write/outbox-test-support'

afterEach(() => disposeOracles())

async function twoStepRevision(o: Oracle): Promise<string> {
  const reply = appliedReply(
    await submit(
      o,
      envelope(
        'workflows.create',
        {
          name: `receipts ${Math.random()}`,
          description: '',
          scope: 'global',
          instructions: 'do it',
          steps: [
            { id: 'build', title: 'Build', instructions: 'b', completionGuidance: 'green' },
            { id: 'ship', title: 'Ship', instructions: 's', completionGuidance: 'shipped' },
          ],
        },
        `mut_wf_create_${Math.random()}`,
      ),
    ),
  )
  return (reply.result as { revision: { id: string } }).revision.id
}

/** A live run of a two-step revision, coordinated by C; W is a second session. */
async function coordinatedRun(o: Oracle) {
  const revisionId = await twoStepRevision(o)
  const coordinator = (
    await o.reg.live.sessions.createSession({ agentKind: 'claude-code', cwd: '/w' })
  ).sessionId
  const worker = (await o.reg.live.sessions.createSession({ agentKind: 'claude-code', cwd: '/w' }))
    .sessionId
  const run = await o.reg.services.workflows.startRun({
    sessionId: coordinator,
    cwd: '/w',
    revisionId,
    onBehalfOf: firstAdminMemberId(),
  })
  const principal = await permissiveFixturePrincipalAsync(
    SELF_HOSTED_WORKSPACE_ID,
    await o.reg.live.sessions.capabilityForSession(coordinator),
    { parentSessionOf: async () => undefined, onBehalfOfFor: async () => firstAdminMemberId() },
  )
  return { revisionId, runId: run.id, worker, principal }
}

/** The workflow receipts in `applied_mutations`, by key. */
async function workflowReceipts(o: Oracle): Promise<string[]> {
  const rows = await storeSql(o.store).all<{ mutation_id: string }>(
    sql`SELECT mutation_id FROM applied_mutations WHERE proc = 'workflows' ORDER BY mutation_id`,
  )
  return rows.map((row) => row.mutation_id)
}

/** Every workflow event, on every run: an adopt writes on the run it starts. */
async function eventCount(o: Oracle): Promise<number> {
  const row = await storeSql(o.store).get<{ n: number }>(
    sql`SELECT CAST(COUNT(*) AS INTEGER) AS n FROM workflow_events`,
  )
  return Number(row?.n)
}

/**
 * Sends one advance three ways (see the header) and returns its first answer.
 * `runId` is the run the advance moves: the run its key is scoped to.
 */
async function advanceThreeWays(
  o: Oracle,
  principal: CommandPrincipal,
  command: string,
  runId: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  const mutationId = `mut_8664_${command}`
  const send = async (envelopeId: string) =>
    await o.reg.services.syncWrite.submit(
      envelope(command, { ...input, mutationId }, envelopeId),
      principal,
      'relay',
    )
  const eventsBefore = await eventCount(o)

  const first = appliedReply(await send(mutationId))
  expect(first.replayed, `${command}: first delivery`).toBe(false)
  const eventsAfter = await eventCount(o)
  expect(eventsAfter, `${command}: the first delivery wrote events`).toBeGreaterThan(eventsBefore)

  // Its run-scoped receipt, under the key the dispatcher computes: text, no NUL.
  const key = advanceIdempotencyKey({
    contract: command,
    runId,
    mutationId: asMutationId(mutationId),
  })
  expect(key).not.toContain('\u0000')
  expect(await workflowReceipts(o)).toContain(key)

  const sameEnvelope = appliedReply(await send(mutationId))
  expect(sameEnvelope.replayed, `${command}: same envelope`).toBe(true)
  expect(sameEnvelope.result).toEqual(first.result)

  // A new envelope: the entry point runs the command, and the advance's own
  // receipt answers it with the first result, without running the handler.
  const newEnvelope = appliedReply(await send(`${mutationId}_redelivered`))
  expect(newEnvelope.replayed, `${command}: new envelope`).toBe(false)
  expect(newEnvelope.result).toEqual(first.result)

  expect(await eventCount(o), `${command}: replays`).toBe(eventsAfter)
  return first.result
}

describe('workflow advance receipts (POD-8664)', () => {
  it('all five advances apply once and replay, with keys that hold no NUL', async () => {
    const o = await makeOracle()
    const { revisionId, runId, worker, principal } = await coordinatedRun(o)

    await advanceThreeWays(o, principal, 'workflows.assignStep', runId, {
      runId,
      stepId: 'build',
      sessionId: worker,
    })
    // The later step is still pending, so the current one may be retried.
    expect(
      await advanceThreeWays(o, principal, 'workflows.retry', runId, { runId, stepId: 'build' }),
    ).toMatchObject({ message: 'Retry ready: Build' })
    expect(
      await advanceThreeWays(o, principal, 'workflows.checkpoint', runId, {
        runId,
        stepId: 'build',
        status: 'complete',
        summary: 'built',
      }),
    ).toMatchObject({ message: 'Step complete. Next: Ship' })
    const adopted = (await advanceThreeWays(o, principal, 'workflows.adopt', runId, {
      revisionId,
      runId,
    })) as { id: string }
    expect(adopted.id).not.toBe(runId)
    await advanceThreeWays(o, principal, 'workflows.skip', adopted.id, {
      runId: adopted.id,
      stepId: 'build',
      reason: 'not needed',
    })

    const receipts = await workflowReceipts(o)
    expect(receipts).toHaveLength(5)
    for (const key of receipts) expect(key).not.toContain('\u0000')
  })

  it("a retry whose run-scoped receipt is missing is answered by the entry point's receipt", async () => {
    // What a retry across this change meets: a first delivery applied before it
    // stored its run-scoped receipt under the old key, which the new key does not
    // find. The entry point's actor-scoped receipt, recorded in the same
    // transaction and keyed as before, answers the retry before the handler runs.
    const o = await makeOracle()
    const { runId, principal } = await coordinatedRun(o)
    const mutationId = 'mut_8664_across_the_change'
    const send = async () =>
      await o.reg.services.syncWrite.submit(
        envelope(
          'workflows.checkpoint',
          { runId, stepId: 'build', status: 'complete', summary: 'built', mutationId },
          mutationId,
        ),
        principal,
        'relay',
      )
    const first = appliedReply(await send())
    const key = advanceIdempotencyKey({
      contract: 'workflows.checkpoint',
      runId,
      mutationId: asMutationId(mutationId),
    })
    await storeSql(o.store).run(sql`DELETE FROM applied_mutations WHERE mutation_id = ${key}`)
    expect(await workflowReceipts(o)).toEqual([])
    const events = await eventCount(o)

    const retry = appliedReply(await send())
    expect(retry.replayed).toBe(true)
    expect(retry.result).toEqual(first.result)
    expect(await eventCount(o)).toBe(events)
  })
})
