import { memberFacts } from '../../store/fixtures/test-support'
/**
 * AUTOMATION AND WORKFLOW WRITES ON THE SYNC WRITE ENTRY POINT (POD-6418).
 *
 * Through the registry the server actually composes. Each write arrives through
 * `submit` with a receipt at the head (and, for automations, provenance on its
 * change rows: workflow tables are not on the change log yet); a replay answers
 * the recorded result and runs nothing; the target check refuses before the
 * handler, and a revoked grant refuses a replay; the checkpoint's coordinator
 * notice is sent once after the commit and never on a rollback; the old routes
 * are thin adapters onto the entry point on tRPC and on the agent relay.
 */

import {
  asMutationId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type CommandPrincipal, userCommandPrincipal } from '../../command-principal'
import { currentPlainCommand } from '../../plain-command-scope'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { AutomationRow, AutomationRunRow } from '../../store/automations'
import { permissiveFixturePrincipalAsync } from '../../test-support/capabilities'
import { seedRows } from '../../test-support/seed-rows'
import { storeSql } from '../../test-support/store-sql'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { workflowRelayWrite } from '../workflows/rpc'
import { appliedReply, envelope, expectAppliedOnPath, rowsOf, submit } from './outbox-test-support'

afterEach(() => disposeOracles())

async function member(o: Oracle, id = 'usr_member_6418'): Promise<UserId> {
  const user = asUserId(id)
  await memberFacts(o.store).create({
    id: user,
    displayName: 'Member',
    email: null,
    role: 'member',
    createdAt: new Date().toISOString(),
    disabledAt: null,
  })
  return user
}

const submitAs = async (
  o: Oracle,
  principal: CommandPrincipal,
  command: string,
  input: unknown,
  mutationId = `mut_${command}_${Math.random()}`,
  transport: 'trpc' | 'relay' = 'trpc',
) =>
  await o.reg.modules.syncWrite.submit(envelope(command, input, mutationId), principal, transport)

const nightly = (name: string) => ({
  name,
  scheduleKind: 'cron' as const,
  cron: '0 3 * * *',
  agentKind: 'claude-code' as const,
  prompt: 'sweep',
})

describe('automations on the entry point', () => {
  it('create, update, setEnabled and remove apply once, with provenance and a receipt', async () => {
    const o = await makeOracle()
    const created = await expectAppliedOnPath(
      o,
      envelope('automations.create', nightly('nightly'), 'mut_aut_create'),
      { writes: true },
    )
    const { id } = created.result as { id: string }
    expect(created.rows.map((row) => [row.entity, row.entityId])).toEqual([['automation', id]])

    const updated = await expectAppliedOnPath(
      o,
      envelope('automations.update', { id, patch: { name: 'renamed' } }, 'mut_aut_update'),
      { writes: true },
    )
    expect(updated.result).toMatchObject({ id, name: 'renamed' })
    await expectAppliedOnPath(
      o,
      envelope('automations.setEnabled', { id, enabled: true }, 'mut_aut_enable'),
      { writes: true },
    )
    const removed = await expectAppliedOnPath(
      o,
      envelope('automations.remove', { id }, 'mut_aut_remove'),
      { writes: true },
    )
    expect(removed.result).toEqual({ removed: true })
    expect(await o.call.automations.list()).toEqual([])
  })

  it('a replay runs nothing: the service is called once for two submits', async () => {
    const o = await makeOracle()
    const create = vi.spyOn(o.reg.modules.automations, 'create')
    const env = envelope('automations.create', nightly('once-only'), 'mut_aut_replay')
    appliedReply(await submit(o, env))
    expect(appliedReply(await submit(o, env)).replayed).toBe(true)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it("the schedule rules' refusal is a rejected reply with the service's words", async () => {
    const o = await makeOracle()
    const reply = await submit(
      o,
      envelope(
        'automations.create',
        {
          name: 'late',
          scheduleKind: 'once',
          runAt: '2000-01-01T00:00:00.000Z',
          agentKind: 'claude-code',
          prompt: 'x',
        },
        'mut_aut_past',
      ),
    )
    expect(reply).toEqual({
      outcome: 'rejected',
      refusal: { kind: 'invalid', message: 'one-off runAt timestamp must be in the future' },
    })
    expect(await rowsOf(o, 'mut_aut_past')).toEqual([])
  })

  it("a member's write to someone else's automation answers like a missing one", async () => {
    const o = await makeOracle()
    const { id } = appliedReply(
      await submit(o, envelope('automations.create', nightly('admins'), 'mut_aut_admin')),
    ).result as { id: string }
    const user = await member(o)
    const update = vi.spyOn(o.reg.modules.automations, 'update')

    const reply = await submitAs(
      o,
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, 'member'),
      'automations.update',
      {
        id,
        patch: { name: 'mine now' },
      },
    )
    expect(reply).toEqual({
      outcome: 'rejected',
      refusal: { kind: 'target-not-found', message: `unknown automation: ${id}` },
    })
    expect(update).toHaveBeenCalledOnce()
  })

  it('a member writes their own; once the account is disabled, the replay is refused', async () => {
    const o = await makeOracle()
    const user = await member(o, 'usr_member_disable_6418')
    const principal = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, 'member')
    const created = appliedReply(
      await submitAs(o, principal, 'automations.create', nightly('members'), 'mut_aut_member'),
    )
    const { id } = created.result as { id: string }
    appliedReply(
      await submitAs(o, principal, 'automations.setEnabled', { id, enabled: true }, 'mut_aut_m_on'),
    )

    await memberFacts(o.store).disable(user, new Date().toISOString())
    const replay = await submitAs(
      o,
      principal,
      'automations.setEnabled',
      { id, enabled: true },
      'mut_aut_m_on',
    )
    expect(replay).toEqual({ outcome: 'rejected', refusal: { kind: 'unauthorized' } })
  })

  it('an update of a missing automation is not found, in the words of the service', async () => {
    const o = await makeOracle()
    const reply = await submit(
      o,
      envelope('automations.update', { id: 'aut_missing', patch: { name: 'x' } }, 'mut_aut_none'),
    )
    expect(reply).toEqual({
      outcome: 'rejected',
      refusal: { kind: 'target-not-found', message: 'unknown automation: aut_missing' },
    })
  })

  it('operator-only: the relay is refused by the coarse check, before the parse', async () => {
    const o = await makeOracle()
    const admin = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')
    const reply = await submitAs(
      o,
      admin,
      'automations.create',
      { not: 'even valid' },
      'mut_aut_relay',
      'relay',
    )
    expect(reply).toEqual({ outcome: 'rejected', refusal: { kind: 'unauthorized' } })
  })

  it('the four old routes are thin adapters onto the entry point, with the old errors', async () => {
    const o = await makeOracle()
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')
    const created = await o.call.automations.create(nightly('via-route'))
    await o.call.automations.update({ id: created.id, patch: { name: 'via-route 2' } })
    await o.call.automations.setEnabled({ id: created.id, enabled: true })
    await o.call.automations.remove({ id: created.id })
    expect(entry.mock.calls.map(([env, , transport]) => [env.command, transport])).toEqual([
      ['automations.create', 'trpc'],
      ['automations.update', 'trpc'],
      ['automations.setEnabled', 'trpc'],
      ['automations.remove', 'trpc'],
    ])
    await expect(
      o.call.automations.update({ id: 'aut_gone', patch: { name: 'x' } }),
    ).rejects.toThrow('unknown automation: aut_gone')
  })
})

/** A workflow with two steps, as the admin through `sync.submit`. */
async function adminWorkflow(o: Oracle, name: string, scope: 'global' | 'task' = 'task') {
  const reply = appliedReply(
    await submit(
      o,
      envelope(
        'workflows.create',
        {
          name,
          description: '',
          scope,
          ...(scope === 'task' ? { scopeRef: 'issue-6418' } : {}),
          instructions: 'do it',
          steps: [
            { id: 'build', title: 'Build', instructions: 'b', completionGuidance: 'green' },
            { id: 'ship', title: 'Ship', instructions: 's', completionGuidance: 'shipped' },
          ],
        },
        `mut_wf_${name}`,
      ),
    ),
  )
  return reply.result as { workflow: { id: string }; revision: { id: string } }
}

describe('automation rows are written only inside their commit (ADR 12 D9)', () => {
  it('a store writer without the commit scope does not typecheck', () => {
    const typeOnly = async (o: Oracle, row: AutomationRow, run: AutomationRunRow) => {
      // @ts-expect-error an automation row is written with its commit's scope
      await o.store.automations.insert(row)
      // @ts-expect-error an update too
      await o.store.automations.update(row)
      // @ts-expect-error a tombstone too
      await o.store.automations.remove(row.id, 'now')
      // @ts-expect-error a run row too
      await o.store.automations.addRun(run)
      // @ts-expect-error a command writes through the writer it is given
      await o.reg.modules.automations.create(nightly('x'), undefined as never)
    }
    void typeOnly
  })
})

describe('workflows on the entry point', () => {
  it('create applies once with a receipt; the replay runs nothing', async () => {
    const o = await makeOracle()
    const execute = vi.spyOn(o.reg.modules.workflows, 'execute')
    const { result } = await expectAppliedOnPath(
      o,
      envelope(
        'workflows.create',
        { name: 'library', description: '', scope: 'global', instructions: 'x', steps: [] },
        'mut_wf_create',
      ),
      // Workflow tables are not on the change log yet (POD-5802 makes them synced).
      { writes: false },
    )
    expect(result).toMatchObject({ workflow: { name: 'library' } })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it.each([
    { scope: 'global' as const },
    { scope: 'repository' as const, scopeRef: 'repo-8327' },
    { scope: 'task' as const, scopeRef: 'issue-8327' },
  ])('a duplicate active name in $scope is a conflict on both routes', async (scope) => {
    const o = await makeOracle()
    const input = { ...scope, name: 'taken', description: 'original', instructions: 'x', steps: [] }
    const created = await o.call.workflows.create(input)
    const duplicate = { ...input, description: 'replacement' }
    const message = "an active workflow named 'taken' already exists in this scope"

    expect(await submit(o, envelope('workflows.create', duplicate, 'mut_wf_duplicate'))).toEqual({
      outcome: 'rejected',
      refusal: { kind: 'conflict', message },
    })
    await expect(o.call.workflows.create(duplicate)).rejects.toMatchObject({
      code: 'CONFLICT',
      message,
    })
    expect(await rowsOf(o, 'mut_wf_duplicate')).toEqual([])
    expect(await o.store.workflows.listWorkflows()).toEqual([created.workflow])
    expect(await o.store.workflows.listRevisions(created.workflow.id)).toEqual([created.revision])
  })

  it('the same name is available in other scopes and scope references', async () => {
    const o = await makeOracle()
    for (const scope of [
      { scope: 'global' as const },
      { scope: 'repository' as const, scopeRef: 'one' },
      { scope: 'repository' as const, scopeRef: 'two' },
      { scope: 'task' as const, scopeRef: 'one' },
      { scope: 'task' as const, scopeRef: 'two' },
    ]) {
      await o.call.workflows.create({ ...scope, name: 'shared name' })
    }
    // The active-name index compares names exactly, even though library sorting folds case.
    await o.call.workflows.create({ scope: 'global', name: 'Shared name' })
    expect(await o.store.workflows.listWorkflows()).toHaveLength(6)
  })

  it('an archived name can be reused, including a retry of the refused mutation', async () => {
    const o = await makeOracle()
    const input = { scope: 'global' as const, name: 'reusable' }
    const original = await o.call.workflows.create(input)
    const env = envelope('workflows.create', input, 'mut_wf_reuse')
    expect(await submit(o, env)).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'conflict' },
    })
    await seedRows(
      o.store,
      async () =>
        await storeSql(o.store).run(sql`UPDATE workflows
        SET archived_at = ${'2026-12-01T00:00:00.000Z'}
        WHERE workspace_id = ${o.store.workspaceId} AND id = ${original.workflow.id}`),
    )

    const retried = appliedReply(await submit(o, env))
    expect(retried.replayed).toBe(false)
    expect(retried.result).toMatchObject({ workflow: { name: input.name, archivedAt: null } })
    expect(await o.store.workflows.listWorkflows()).toHaveLength(1)
    expect(await o.store.workflows.listWorkflows({ includeArchived: true })).toHaveLength(2)
  })

  it.each([
    new Error('database unavailable'),
    new Error("UNIQUE constraint failed: index 'another_index'"),
    Object.assign(new Error('duplicate key value violates unique constraint "another_index"'), {
      code: '23505',
      constraint_name: 'another_index',
    }),
  ])('an unrelated insertion failure still propagates: %s', async (cause) => {
    const o = await makeOracle()
    vi.spyOn(o.store.workflows, 'insertWorkflow').mockRejectedValueOnce(
      new Error('workflow insert failed', { cause }),
    )
    await expect(
      submit(
        o,
        envelope('workflows.create', { scope: 'global', name: 'available' }, 'mut_wf_failure'),
      ),
    ).rejects.toThrow('workflow insert failed')
    expect(await o.store.workflows.listWorkflows()).toEqual([])
  })

  it('revise and publish apply through the entry point', async () => {
    const o = await makeOracle()
    const { workflow } = await adminWorkflow(o, 'revisable')
    const revised = appliedReply(
      await submit(
        o,
        envelope(
          'workflows.revise',
          { workflowId: workflow.id, instructions: 'better', steps: [] },
          'mut_wf_revise',
        ),
      ),
    ).result as { id: string; version: number }
    expect(revised.version).toBe(2)
    const published = appliedReply(
      await submit(o, envelope('workflows.publish', { revisionId: revised.id }, 'mut_wf_pub')),
    )
    expect(published.result).toMatchObject({ id: revised.id })
  })

  it("a member's revise of the admin's workflow is refused before the handler", async () => {
    const o = await makeOracle()
    const { workflow } = await adminWorkflow(o, 'admins-own')
    const user = await member(o)
    const execute = vi.spyOn(o.reg.modules.workflows, 'execute')

    const reply = await submitAs(
      o,
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, 'member'),
      'workflows.revise',
      {
        workflowId: workflow.id,
        instructions: 'mine',
        steps: [],
      },
    )
    // One answer for a workflow the caller may not write and one that does not
    // exist (ADR 3 Amendment 1 D20.2), in the words the handler always used.
    expect(reply).toEqual({
      outcome: 'rejected',
      refusal: { kind: 'target-not-found', message: `unknown workflow: ${workflow.id}` },
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it('a grant lets a member revise; once it is revoked, the replay is refused', async () => {
    const o = await makeOracle()
    const { workflow } = await adminWorkflow(o, 'shared')
    const user = await member(o, 'usr_grantee_6418')
    await o.store.grants.upsert({
      resourceKind: 'workflow-definition',
      resourceId: workflow.id,
      grantee: user,
      verb: 'write',
      owner: firstAdminMemberId(),
      visibility: 'personal',
      createdAt: new Date().toISOString(),
      actorKind: 'user',
      actorId: firstAdminMemberId(),
      onBehalfOf: firstAdminMemberId(),
    })
    const principal = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, 'member')
    const input = { workflowId: workflow.id, instructions: 'shared edit', steps: [] }
    appliedReply(await submitAs(o, principal, 'workflows.revise', input, 'mut_wf_granted'))

    await o.store.grants.remove('workflow-definition', workflow.id, user, 'write')
    const replay = await submitAs(o, principal, 'workflows.revise', input, 'mut_wf_granted')
    expect(replay).toEqual({
      outcome: 'rejected',
      refusal: { kind: 'target-not-found', message: `unknown workflow: ${workflow.id}` },
    })
  })

  it("a handler's own refusal carries its words", async () => {
    const o = await makeOracle()
    const { revision } = await adminWorkflow(o, 'assignable')
    // A shared default needs a published revision: the handler's own rule.
    const reply = await submit(
      o,
      // A binding is the generic edit's record (POD-6676); its checks are assign's.
      envelope(
        'records.workflowBinding.edit',
        { id: 'global:', patch: { revisionId: revision.id } },
        'mut_wf_assign_draft',
      ),
    )
    expect(reply).toEqual({
      outcome: 'rejected',
      refusal: {
        kind: 'invalid',
        message: 'shared workflow defaults require a published revision',
      },
    })
  })

  it('the ten old routes are thin adapters onto the entry point', async () => {
    const o = await makeOracle()
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')
    const created = await o.call.workflows.create({
      name: 'via-route',
      description: '',
      scope: 'global',
      instructions: 'x',
      steps: [],
    })
    expect(created).toMatchObject({ workflow: { name: 'via-route' } })
    await o.call.workflows.publish({ revisionId: created.revision.id })
    expect(entry.mock.calls.map(([env, , transport]) => [env.command, transport])).toEqual([
      ['workflows.create', 'trpc'],
      ['workflows.publish', 'trpc'],
    ])
  })
})

describe("a worker's checkpoint and its coordinator notice", () => {
  /** A live run coordinated by C, its current step assigned to worker W. */
  async function runWithWorker(o: Oracle) {
    const { revision } = await adminWorkflow(o, `run ${Math.random()}`, 'global')
    const coordinator = (
      await o.reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/w' })
    ).sessionId
    const worker = (
      await o.reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/w' })
    ).sessionId
    const run = await o.reg.modules.workflows.startRun({
      sessionId: coordinator,
      cwd: '/w',
      revisionId: revision.id,
      onBehalfOf: firstAdminMemberId(),
    })
    await seedRows(o.store, async () => await o.store.workflows.assignStep(run.id, 'build', worker))
    const principal = await permissiveFixturePrincipalAsync(
      SELF_HOSTED_WORKSPACE_ID,
      await o.reg.modules.sessions.capabilityForSession(worker),
      { parentSessionOf: async () => undefined, onBehalfOfFor: async () => firstAdminMemberId() },
    )
    // The coordinator's notices, as saved: a message row each (POD-8188).
    const notices = async () =>
      (await o.store.messages.listMessagesFor({ kind: 'session', id: coordinator })).filter((m) =>
        m.body.startsWith('Workflow step'),
      )
    return { run, principal, notices }
  }

  const checkpoint = (runId: string) => ({
    runId,
    stepId: 'build',
    status: 'complete' as const,
    summary: 'built',
  })

  it('a rolled-back checkpoint saves no notice; a committed one saves exactly one', async () => {
    const o = await makeOracle()
    const { run, principal, notices } = await runWithWorker(o)
    const next = vi
      .spyOn(o.reg.modules.workflows, 'nextPacket')
      .mockRejectedValueOnce(new Error('forced failure after the notice was registered'))

    await expect(
      submitAs(o, principal, 'workflows.checkpoint', checkpoint(run.id), 'mut_cp_fail', 'relay'),
    ).rejects.toThrow('forced failure')
    await o.reg.modules.sessions.flushBroadcasts()
    // The notice was saved in the checkpoint's transaction, and rolled back with it.
    expect(await notices()).toEqual([])
    const untouched = await o.store.workflows.getRunSteps(run.id)
    expect(untouched.find((s) => s.stepId === 'build')?.status).not.toBe('complete')

    next.mockRestore()
    const reply = await submitAs(
      o,
      principal,
      'workflows.checkpoint',
      checkpoint(run.id),
      'mut_cp_ok',
      'relay',
    )
    expect(appliedReply(reply).result).toMatchObject({ message: 'Step complete. Next: Ship' })
    // Saved with the checkpoint's commit: no after-commit step to wait for.
    expect(await notices()).toHaveLength(1)
    expect((await notices())[0]?.toId).toBe(run.coordinatorSessionId)

    // The replay answers the recorded packet and sends nothing more.
    const replay = await submitAs(
      o,
      principal,
      'workflows.checkpoint',
      checkpoint(run.id),
      'mut_cp_ok',
      'relay',
    )
    expect(appliedReply(replay).replayed).toBe(true)
    await o.reg.modules.sessions.flushBroadcasts()
    expect(await notices()).toHaveLength(1)
  })

  it("an older CLI's relay call goes onto the entry point as the relay", async () => {
    const o = await makeOracle()
    const { run, principal, notices } = await runWithWorker(o)
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')
    const write = workflowRelayWrite(o.reg.modules.syncWrite, async () => principal, false)

    const mutationId = asMutationId('mut_cp_relay_old')
    await write('checkpoint', { ...checkpoint(run.id), mutationId })
    expect(
      entry.mock.calls.map(([env, , transport]) => [env.command, env.mutationId, transport]),
    ).toEqual([['workflows.checkpoint', mutationId, 'relay']])
    expect(await notices()).toHaveLength(1)

    // Not the coordinator: refused by the handler, in its words, as before.
    await expect(write('skip', { runId: run.id, stepId: 'ship', reason: 'no' })).rejects.toThrow(
      'only the workflow coordinator may perform this transition',
    )
  })
})

type RelayResult = Extract<ControlMessage, { type: 'agentRelayResult' }>

describe('the agent relay', () => {
  async function relay(
    o: Oracle,
    sessionId: SessionId,
    requestId: string,
    router: string,
    proc: string,
    input: unknown,
  ): Promise<RelayResult> {
    await o.reg.gateway.routeDaemonFrame(o.store.hostMachine!.id, {
      type: 'agentRelayRequest',
      requestId,
      sessionId,
      router,
      proc,
      input,
    })
    const answered = (): RelayResult | undefined =>
      o.daemon.find(
        (msg): msg is RelayResult => msg.type === 'agentRelayResult' && msg.requestId === requestId,
      )
    await vi.waitFor(() => expect(answered()).toBeDefined())
    return answered() as RelayResult
  }

  it("an older CLI's workflows.<proc> and a newer CLI's sync.submit both reach the entry point", async () => {
    const o = await makeOracle()
    const { revision } = await adminWorkflow(o, 'relay run', 'global')
    const coordinator = (
      await o.reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/w' })
    ).sessionId
    const run = await o.reg.modules.workflows.startRun({
      sessionId: coordinator,
      cwd: '/w',
      revisionId: revision.id,
      onBehalfOf: firstAdminMemberId(),
    })
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')

    const old = await relay(o, coordinator, 'r-old', 'workflows', 'checkpoint', {
      runId: run.id,
      stepId: 'build',
      status: 'complete',
      summary: 'built',
      mutationId: 'mut_relay_old_cp',
    })
    expect(old).toMatchObject({ ok: true, result: { message: 'Step complete. Next: Ship' } })

    const fresh = await relay(o, coordinator, 'r-new', 'sync', 'submit', {
      mutationId: 'mut_relay_new_cp',
      command: 'workflows.checkpoint',
      version: 1,
      input: { runId: run.id, stepId: 'ship', status: 'complete', summary: 'shipped' },
    })
    expect(fresh).toMatchObject({ ok: true, result: { outcome: 'applied', replayed: false } })
    expect(entry.mock.calls.map(([env, , transport]) => [env.command, transport])).toEqual([
      ['workflows.checkpoint', 'relay'],
      ['workflows.checkpoint', 'relay'],
    ])
  })

  it('lock.acquire on the relay runs on the plain command path, not the sync write entry point', async () => {
    const o = await makeOracle()
    await o.store.repos.addRepo('/r', o.store.hostMachine!.id)
    const agent = (
      await o.reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/r' })
    ).sessionId
    const scopes: (string | undefined)[] = []
    const acquire = o.reg.modules.locks.acquire.bind(o.reg.modules.locks)
    vi.spyOn(o.reg.modules.locks, 'acquire').mockImplementation(async (caller, input) => {
      scopes.push(currentPlainCommand())
      return await acquire(caller, input)
    })
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')

    const r = await relay(o, agent, 'r-lock', 'lock', 'acquire', {
      repoPath: '/r',
      name: 'relay-plain',
    })
    expect(r).toMatchObject({ ok: true, result: { granted: true, lock: { name: 'relay-plain' } } })
    expect(scopes).toEqual(['lock.acquire'])
    expect(entry).not.toHaveBeenCalled()

    const status = await relay(o, agent, 'r-lock-status', 'lock', 'status', {
      repoPath: '/r',
      name: 'relay-plain',
    })
    expect(status).toMatchObject({ ok: true, result: [{ name: 'relay-plain' }] })
  })

  it('lock.acquire on tRPC runs on the plain path too, and sync.submit does not take it', async () => {
    const o = await makeOracle()
    await o.store.repos.addRepo('/r', o.store.hostMachine!.id)
    const scopes: (string | undefined)[] = []
    const acquire = o.reg.modules.locks.acquire.bind(o.reg.modules.locks)
    vi.spyOn(o.reg.modules.locks, 'acquire').mockImplementation(async (caller, input) => {
      scopes.push(currentPlainCommand())
      return await acquire(caller, input)
    })

    const acquired = await o.call.lock.acquire({ repoPath: '/r', name: 'trpc-plain' })
    expect(acquired).toMatchObject({ granted: true, lock: { name: 'trpc-plain' } })
    expect(scopes).toEqual(['lock.acquire'])

    const reply = await submit(
      o,
      envelope('lock.acquire', { repoPath: '/r', name: 'outside-sync' }, 'mut_lock'),
    )
    expect(reply).toEqual({
      outcome: 'rejected',
      refusal: { kind: 'invalid', details: ['command'] },
    })
  })
})
