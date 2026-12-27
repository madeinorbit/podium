/** Authenticated workflow feed and command privacy across both receipt layers. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { asMutationId } from '@podium/model'

const { pgBunTestRun } = await import('./test-support/pg-test-host')
const teardownPg = await pgBunTestRun()
const { userCommandPrincipal } = await import('./command-principal')
const { clonePgTestDatabase, testStoreEngine } = await import('./test-support/pg-test-database')
const { seedRows } = await import('./test-support/seed-rows')
const { startTwoMemberInstance } = await import('./test-support/two-member-instance')

import type { MemberName, TwoMemberInstance } from './test-support/two-member-instance'

let f: TwoMemberInstance
const priorDatabaseUrl = process.env.PODIUM_DATABASE_URL
beforeAll(async () => {
  if (testStoreEngine() === 'pg')
    process.env.PODIUM_DATABASE_URL = (await clonePgTestDatabase()).url
  f = await startTwoMemberInstance({ runtimeWorkers: true })
  const deadline = Date.now() + 45_000
  while (f.handle.syncWorker()?.state() !== 'running') {
    if (Date.now() > deadline) throw new Error('transfer worker did not become ready')
    await delay(20)
  }
}, 60_000)
afterAll(async () => {
  await f?.close()
  await teardownPg()
  if (priorDatabaseUrl === undefined) delete process.env.PODIUM_DATABASE_URL
  else process.env.PODIUM_DATABASE_URL = priorDatabaseUrl
})

/** Both workflow deliveries use the real signed-in HTTP boundary. */
describe('workflow identifier privacy', () => {
  let revisionId: string
  let ownRun: string
  let foreignRun: string
  let privateWorkflow: string
  let privateRevision: string
  let sharedWorkflow: string

  type Change = { entity: string; entityId: string; op: string; value?: unknown }
  type Chunk = {
    feedId: string
    epoch: string
    seq?: number
    throughSeq?: number
    changes?: Change[]
  }
  const stream = async (member: MemberName, path: string, init?: RequestInit): Promise<Chunk[]> => {
    const response = await (await f.as(member)).fetch(path, init)
    const body = await response.text()
    expect(response.status, body).toBe(200)
    return body
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  }
  const workflowChanges = (chunks: Chunk[]) =>
    chunks
      .flatMap((chunk) => chunk.changes ?? [])
      .filter((change) => change.entity.startsWith('workflow') && change.op === 'upsert')
  const createRun = async (member: 'alice' | 'bob') =>
    await f.handle.registry.services.workflows.startRun({
      sessionId: f.sessions[member],
      cwd: '/repo',
      issueId: f.tasks[member],
      revisionId,
      onBehalfOf: f.members[member].id,
    })
  const checkpoint = async (summary: string) =>
    await (await f.as('alice')).trpc.workflows.checkpoint.mutate({
      runId: ownRun,
      stepId: 'one',
      status: 'active',
      summary,
    })

  beforeAll(async () => {
    const alice = (await f.as('alice')).trpc
    const created = await alice.workflows.create.mutate({
      name: 'Identifier privacy',
      scope: 'global',
      instructions: 'Shared instructions',
      steps: [
        { id: 'one', title: 'One' },
        { id: 'two', title: 'Two' },
      ],
    })
    revisionId = created.revision.id
    await (await f.as('bob')).trpc.machines.share.mutate({
      id: f.machines.bob,
      grantee: f.members.alice.id,
      verb: 'use',
      acknowledgeSharedMachine: true,
    })
    const caller = {
      actor: { kind: 'operator' as const, id: null },
      protectedWrite: true,
      principal: userCommandPrincipal(
        f.handle.registry.sessionStore.workspaceId,
        f.members.alice.id,
        'admin',
      ),
    }
    for (const member of ['alice', 'bob'] as const) {
      await f.handle.registry.services.workflows.assign(caller, {
        targetKind: 'session',
        targetId: f.sessions[member],
        revisionId,
      })
    }
    ownRun = (await createRun('alice')).id
    foreignRun = (await createRun('bob')).id
    const scoped = await alice.workflows.create.mutate({
      name: 'Private task scope',
      scope: 'task',
      scopeRef: f.sessions.bob,
    })
    privateWorkflow = scoped.workflow.id
    privateRevision = scoped.revision.id
    sharedWorkflow = (
      await alice.workflows.create.mutate({
        name: 'Shared task scope',
        scope: 'task',
        scopeRef: f.tasks.bob,
      })
    ).workflow.id
    await seedRows(f.handle.registry.sessionStore, async () => {
      const store = f.handle.registry.sessionStore.workflows
      const step = (await store.getRunSteps(ownRun))[0]!
      await store.updateStep({
        ...step,
        runId: ownRun,
        assignedSessionId: f.sessions.bob,
        observation: {
          cwd: '/private-worker',
          worktree: '/private-worker',
          branch: 'secret',
          head: 'secret',
          dirty: false,
          ahead: 0,
          behind: 0,
          observedAt: new Date().toISOString(),
        },
      })
      await store.appendEvent({
        workflowId: created.workflow.id,
        runId: ownRun,
        kind: 'workflow.step_active',
        actor: { kind: 'session', id: f.sessions.bob },
        onBehalfOf: f.members.bob.id,
        now: new Date().toISOString(),
      })
    })
    // Bob has a read grant on Alice's run. A workflow grant never shares its sessions.
    for (const [resourceKind, resourceId] of [
      ['workflow-definition', privateWorkflow],
      ['workflow-definition', sharedWorkflow],
      ['workflow-binding', `session:${f.sessions.bob}`],
    ] as const) {
      await f.handle.registry.sessionStore.grants.upsert({
        resourceKind,
        resourceId,
        grantee: f.members.bob.id,
        verb: 'read',
        owner: f.members.alice.id,
        visibility: 'private',
        createdAt: new Date().toISOString(),
        actorKind: 'user',
        actorId: f.members.alice.id,
        onBehalfOf: f.members.alice.id,
      })
    }
    await f.handle.registry.sessionStore.grants.upsert({
      resourceKind: 'workflow-run',
      resourceId: ownRun,
      grantee: f.members.bob.id,
      verb: 'read',
      owner: f.members.alice.id,
      visibility: 'private',
      createdAt: new Date().toISOString(),
      actorKind: 'user',
      actorId: f.members.alice.id,
      onBehalfOf: f.members.alice.id,
    })
  })

  const assertPrivateRecords = (changes: Change[], member: 'alice' | 'bob') => {
    const own = member === 'alice' ? ownRun : foreignRun
    const other = member === 'alice' ? foreignRun : ownRun
    expect(
      changes.some((change) => change.entity === 'workflowRun' && change.entityId === own),
    ).toBe(true)
    expect(
      changes.some((change) => change.entity === 'workflowRun' && change.entityId === other),
    ).toBe(false)
    expect(changes).toContainEqual(
      expect.objectContaining({
        entity: 'workflowBinding',
        entityId: `session:${f.sessions[member]}`,
      }),
    )
    expect(JSON.stringify(changes)).not.toContain(f.sessions[member === 'alice' ? 'bob' : 'alice'])
    if (member === 'alice') {
      expect(changes.some((change) => change.entityId === privateWorkflow)).toBe(false)
      expect(changes.some((change) => change.entityId === privateRevision)).toBe(false)
      expect(changes.some((change) => change.entityId === sharedWorkflow)).toBe(true)
      const run = changes.find((change) => change.entityId === ownRun)?.value
      const steps = (
        run as {
          steps: Array<{ title: string; assignedSessionId: string | null; observation: unknown }>
        }
      ).steps
      expect(steps.map((step) => [step.title, step.assignedSessionId, step.observation])).toEqual([
        ['One', null, null],
        ['Two', null, null],
      ])
      expect(JSON.stringify(run)).toContain('One')
    }
  }

  for (const member of ['alice', 'bob'] as const) {
    for (const source of ['collections', 'bootstrap'] as const) {
      it(`scopes ${source} for ${member}, preserving owned sessions and shared tasks`, async () => {
        const chunks = await stream(
          member,
          `/sync/${source}`,
          source === 'collections'
            ? {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  instances: [
                    'workflow.all',
                    'workflowRevision.all',
                    'workflowBinding.all',
                    'workflowRun.recent',
                  ].map((collection) => ({ collection, part: 'main' })),
                }),
              }
            : undefined,
        )
        assertPrivateRecords(workflowChanges(chunks), member)
      })
    }
  }

  it('shapes HTTP deltas and keeps shared workflow content', async () => {
    const before = (await stream('alice', '/sync/bootstrap'))[0]!
    const from = before.seq!
    await checkpoint('Delta remains shared')
    await f.handle.registry.services.workflows.execute(
      {
        actor: { kind: 'session', id: f.sessions.bob },
        onBehalfOf: f.members.bob.id,
        principal: userCommandPrincipal(
          f.handle.registry.sessionStore.workspaceId,
          f.members.bob.id,
          'member',
        ),
      },
      'checkpoint',
      { runId: foreignRun, stepId: 'one', status: 'active', summary: 'Bob update' },
    )
    const alice = (await f.as('alice')).trpc
    const privateDelta = await alice.workflows.create.mutate({
      name: 'Private delta task scope',
      scope: 'task',
      scopeRef: f.sessions.bob,
    })
    await alice.workflows.revise.mutate({
      workflowId: sharedWorkflow,
      instructions: 'Shared delta instructions',
      steps: [],
    })
    const source = await f.handle.registry.sessionStore.workflows.getRevision(revisionId)
    if (!source) throw new Error('fixture revision is missing')
    const revised = await alice.workflows.revise.mutate({
      workflowId: source.workflowId,
      instructions: 'Binding delta instructions',
      steps: [],
    })
    for (const member of ['alice', 'bob'] as const) {
      await f.handle.registry.services.workflows.assign(
        {
          actor: { kind: 'operator', id: null },
          protectedWrite: true,
          principal: userCommandPrincipal(
            f.handle.registry.sessionStore.workspaceId,
            f.members.alice.id,
            'admin',
          ),
        },
        { targetKind: 'session', targetId: f.sessions[member], revisionId: revised.id },
      )
    }
    const range = `feedId=${before.feedId}&epoch=${before.epoch}&from=${from}`
    for (const member of ['alice', 'bob'] as const) {
      const changes = workflowChanges(await stream(member, `/sync/delta?${range}`))
      expect(
        changes.some((change) => change.entityId === (member === 'alice' ? ownRun : foreignRun)),
      ).toBe(true)
      expect(JSON.stringify(changes)).not.toContain(
        f.sessions[member === 'alice' ? 'bob' : 'alice'],
      )
      expect(JSON.stringify(changes)).not.toContain('/private-worker')
      expect(changes.some((change) => change.entityId === privateDelta.workflow.id)).toBe(false)
      expect(changes.some((change) => change.entityId === sharedWorkflow)).toBe(true)
      expect(JSON.stringify(changes)).toContain('Shared delta instructions')
      expect(changes).toContainEqual(
        expect.objectContaining({
          entity: 'workflowBinding',
          entityId: `session:${f.sessions[member]}`,
        }),
      )
    }
  })

  it('refuses foreign command targets like missing runs, before writing, on both adapters', async () => {
    const alice = (await f.as('alice')).trpc
    const before = await f.handle.registry.sessionStore.workflows.getRunSteps(foreignRun)
    const submit = async (runId: string) =>
      await alice.sync.submit.mutate({
        mutationId: asMutationId(randomUUID()),
        command: 'workflows.skip',
        version: 1,
        input: { runId, stepId: 'one', reason: 'privacy probe' },
      })
    expect(await submit(foreignRun)).toEqual(await submit('privacy-missing'))
    await expect(
      alice.workflows.skip.mutate({ runId: foreignRun, stepId: 'one', reason: 'privacy probe' }),
    ).rejects.toThrow('no active workflow run for this session')
    expect(await f.handle.registry.sessionStore.workflows.getRunSteps(foreignRun)).toEqual(before)
  })

  it('shapes command run, current and next steps and history without changing stored assignments', async () => {
    const result = await checkpoint('Keep the assignee for writes')
    expect(result).toMatchObject({
      run: {
        steps: [
          expect.objectContaining({ assignedSessionId: null, observation: null }),
          expect.anything(),
        ],
        history: expect.arrayContaining([
          expect.objectContaining({ actorKind: 'session', actorId: null }),
        ]),
      },
      currentStep: { assignedSessionId: null, observation: null },
      nextStep: { assignedSessionId: null, observation: null },
    })
    expect(JSON.stringify(result)).not.toContain(f.sessions.bob)
    expect(
      (await f.handle.registry.sessionStore.workflows.getRunSteps(ownRun))[0]?.assignedSessionId,
    ).toBe(f.sessions.bob)
  })

  it('rechecks private pointers on outer and run-scoped receipt replays', async () => {
    const alice = (await f.as('alice')).trpc
    // A completed session fixture, rather than a launch command that may still be queued.
    const worker = (
      await f.handle.registry.live.sessions.createSession({
        ownerUserId: f.members.alice.id,
        agentKind: 'shell',
        cwd: '/repo',
        machineId: f.machines.alice,
        binding: { principal: { kind: 'user', userId: f.members.alice.id } },
      })
    ).sessionId
    expect((await f.handle.registry.sessionStore.sessions.getSession(worker))?.ownerUserId).toBe(
      f.members.alice.id,
    )
    const input = {
      runId: ownRun,
      stepId: 'one',
      sessionId: worker,
      mutationId: asMutationId(randomUUID()),
    }
    const mutationId = asMutationId(randomUUID())
    const env = { command: 'workflows.assignStep', version: 1, input, mutationId }
    const first = await alice.sync.submit.mutate(env)
    expect(first).toMatchObject({
      outcome: 'applied',
      result: {
        run: { steps: [expect.objectContaining({ assignedSessionId: worker }), expect.anything()] },
      },
    })
    // The existing receipt contains the worker. Its current owner changes before replay.
    const { sql } = await import('drizzle-orm')
    const { storeSql } = await import('./test-support/store-sql')
    await seedRows(
      f.handle.registry.sessionStore,
      async () =>
        await storeSql(f.handle.registry.sessionStore).run(
          sql`UPDATE sessions SET owner_user_id = ${f.members.bob.id} WHERE workspace_id = ${f.handle.registry.sessionStore.workspaceId} AND id = ${worker}`,
        ),
    )
    const count = (await f.handle.registry.sessionStore.workflows.listRunEvents(ownRun)).length
    for (const id of [mutationId, asMutationId(randomUUID())]) {
      const replay = await alice.sync.submit.mutate({ ...env, mutationId: id })
      expect(replay).toMatchObject({
        outcome: 'applied',
        result: { currentStep: { assignedSessionId: null }, nextStep: { assignedSessionId: null } },
      })
      expect(JSON.stringify(replay)).not.toContain(worker)
    }
    expect((await f.handle.registry.sessionStore.workflows.listRunEvents(ownRun)).length).toBe(
      count,
    )
  })
})
