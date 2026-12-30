/** Workflow privacy reads stay batched on SQLite and Postgres, with real private step pointers. */
import {
  asMachineId,
  asSessionId,
  asUserId,
  type WorkflowRunRecord,
  workflowBindingRowId,
} from '@podium/model'
import type { EntityRef, VisibilityStatePort } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe, expect, it } from 'vitest'
import { makeFeedVisibility } from './feed-visibility'
import type { SessionRow } from './store'
import { openTestStore } from './test-support/open-test-store'
import { testStoreRecords } from './test-support/record-writer'
import { seedRows } from './test-support/seed-rows'
import { expectArmed, expectConstantStatements } from './test-support/statement-count'

const owner = asUserId('owner')
const stranger = asUserId('stranger')
const AT = '2026-11-09T00:00:00.000Z'
const actor = { kind: 'operator' as const, id: null }

async function fixture(size: number) {
  const store = await openTestStore(':memory:')
  const machineId = asMachineId('workflow-fixture-machine')
  const refs: EntityRef[] = []
  const step = { id: 'work', title: 'Shared work', instructions: '', completionGuidance: '' }
  await seedRows(
    store,
    async () =>
      await store.machines.upsertMachine({
        id: machineId,
        name: 'Workflow fixture',
        hostname: 'fixture',
        tokenHash: 'fixture',
        ownerUserId: owner,
      }),
  )
  for (let i = 0; i < size; i++) {
    await seedRows(store, async () => {
      for (const [id, who] of [
        [`sess_${i}`, owner],
        [`worker_${i}`, stranger],
      ] as const) {
        await store.sessions.insertSession(fixtureWriteScope(), {
          id: asSessionId(id),
          ownerUserId: who,
          machineId,
          agentKind: 'shell',
          cwd: '/repo',
          title: 'Workflow fixture',
          name: null,
          originKind: 'spawn',
          conversationId: null,
          status: 'live',
          exitCode: null,
          durableLabel: `workflow-${id}`,
          createdAt: AT,
          finalActivityAt: AT,
          lastResumedAt: null,
          archived: false,
          workState: null,
        } as SessionRow)
      }
      await store.workflows.insertWorkflow({
        id: `wf_${i}`,
        name: `Workflow ${i}`,
        description: '',
        scope: 'repository',
        scopeRef: 'repo',
        actor,
        ownerUserId: owner,
        now: AT,
      })
      await store.workflows.insertRevision({
        id: `wfr_${i}`,
        workflowId: `wf_${i}`,
        instructions: 'Shared instructions',
        steps: [step],
        actor,
        now: AT,
      })
      await store.workflows.setBinding({
        targetKind: 'session',
        targetId: `sess_${i}`,
        revisionId: `wfr_${i}`,
        actor,
        ownerUserId: owner,
        now: AT,
      })
      await store.workflows.insertRun({
        run: {
          id: `wrun_${i}`,
          subjectKind: 'issue',
          subjectId: `iss_${i}`,
          coordinatorSessionId: asSessionId(`sess_${i}`),
          revisionId: `wfr_${i}`,
          status: 'active',
          supersedesRunId: null,
          startedAt: AT,
          completedAt: null,
          ownerUserId: owner,
        },
        steps: [{ ...step, profileId: null, profile: null }],
      })
      await store.workflows.assignStep(`wrun_${i}`, step.id, asSessionId(`worker_${i}`))
    })
    refs.push(
      { entity: 'workflow', entityId: `wf_${i}` },
      { entity: 'workflowRevision', entityId: `wfr_${i}` },
      { entity: 'workflowBinding', entityId: workflowBindingRowId('session', `sess_${i}`) },
      { entity: 'workflowRun', entityId: `wrun_${i}` },
    )
  }
  const records = testStoreRecords(store)
  const value = (await records.build('workflowRun', ['wrun_0']))[0]?.value as WorkflowRunRecord
  const policy = makeFeedVisibility({
    store,
    currentRecords: records.build,
    audiencesFor: (kind, ids) => store.grants.visibilityAudiencesFor(kind, ids),
    authorizationRevision: () => store.grants.visibilityRevision(),
  })
  return { store, policy, refs, value }
}

const pin = {
  name: 'workflow session visibility forBatch',
  setup: fixture,
  target: (f: Awaited<ReturnType<typeof fixture>>) => f.store,
  run: async (f: Awaited<ReturnType<typeof fixture>>) => {
    if (!f.policy.state.forBatch) throw new Error('feed batch preparation is missing')
    return await f.policy.state.forBatch(f.refs)
  },
  check: (answer: unknown, f: Awaited<ReturnType<typeof fixture>>) => {
    const state = answer as VisibilityStatePort
    const ref: EntityRef = { entity: 'workflowRun', entityId: 'wrun_0' }
    expect(state.mayRead(owner, ref)).toBe(true)
    expect(state.mayRead(stranger, ref)).toBe(false)
    if (!state.shapeFor) throw new Error('feed value shaping is missing')
    const shaped = state.shapeFor(owner, ref, f.value) as WorkflowRunRecord
    expect(shaped.steps[0]?.assignedSessionId).toBe(null)
    expect(shaped.steps[0]?.title).toBe('Shared work')
    expect(f.value.steps[0]?.assignedSessionId).toBe('worker_0')
  },
  teardown: async (f: Awaited<ReturnType<typeof fixture>>) => await f.store.close(),
  sizes: [5, 120] as const,
}

describe('batched workflow session visibility', () => {
  it('reads workflow and session facts once per batch while shaping foreign step assignments', async () => {
    // Four workflow-family reads, step pointers, session owners, grants and admins.
    await expectConstantStatements(pin, 8)
  })

  it('is armed against one workflow facts read per row', async () => {
    await expectArmed(pin, 8, (f, size) => {
      const repo = f.store.workflows
      const original = repo.visibilityFacts.bind(repo)
      repo.visibilityFacts = async (asked) => {
        for (let i = 0; i < size; i++) await repo.getRun(`wrun_absent_${i}`)
        return await original(asked)
      }
      return () => {
        repo.visibilityFacts = original
      }
    })
  })
})
