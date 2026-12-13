import { describe, expect, it } from 'vitest'
import { serverCapabilities } from '../../server-mode'
import { crashBetweenEffectAndFinish, runJobNow, runJobTwice } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { createJobKinds } from '../jobs/kinds'
import { MACHINE_LINK_ALLOWLIST } from '../jobs/machine-link-allowlist'
import { scheduleJob } from '../jobs/schedule'
import { OPERATIONS_CLEANUP } from './cleanup'
import { defineOperationCleanupJob } from './cleanup-job'
import type { PersistedOperation } from './store'

const pending = (id: string, details = {}): PersistedOperation => ({
  id,
  kind: 'update',
  exclusionGroup: 'lifecycle',
  state: 'canceled',
  createdAt: 1,
  updatedAt: 2,
  finishedAt: 2,
  steps: [
    { id: 'prepare', state: 'running' },
    { id: 'machines', state: 'pending' },
  ],
  details: { ...details, cleanup: { status: 'pending' } },
})

describe('the worker cancellation retry', () => {
  it('finishes once, is safe to repeat, and never needs a live composition', async () => {
    const store = await openTestStore(':memory:')
    try {
      const kinds = createJobKinds()
      const job = defineOperationCleanupJob(kinds)
      expect(job.lane).toBe('worker')
      expect(job.needsMachineLink).toBeUndefined()
      expect(MACHINE_LINK_ALLOWLIST.has(job.kind)).toBe(false)
      await store.operations.insert(pending('canceled'))
      await runJobTwice(store.database, kinds, { kind: job.kind, workspace: store.workspaceId })
      expect((await store.operations.get('canceled'))?.operation?.details?.cleanup).toEqual({
        status: 'complete',
      })
      expect(await store.database.jobs.get(store.workspaceId, job.kind, '')).toBeUndefined()
    } finally {
      await store.close()
    }
  })

  it('commits the final write and finish together after a crash, one operation per run', async () => {
    const store = await openTestStore(':memory:')
    try {
      const kinds = createJobKinds()
      const job = kinds.define({ ...defineOperationCleanupJob(createJobKinds()), holdMs: 2_000 })
      await store.operations.insert(pending('first'))
      await store.operations.insert({ ...pending('second'), updatedAt: 3 })
      const target = { kind: job.kind, workspace: store.workspaceId }
      const recovered = await crashBetweenEffectAndFinish(store.database, kinds, target)
      expect(recovered?.outcome).toBe('again')
      expect((await store.operations.pendingCleanup()).map((row) => row.id)).toEqual(['second'])
      expect((await runJobNow(store.database, kinds, target))?.outcome).toBe('done')
      expect(await store.operations.pendingCleanup()).toEqual([])
    } finally {
      await store.close()
    }
  })

  it('names an unproven supervisor hold for the operator and finishes without retrying it', async () => {
    const store = await openTestStore(':memory:')
    try {
      const kinds = createJobKinds()
      const job = defineOperationCleanupJob(kinds)
      await store.operations.insert(
        pending('held', { coordinatorPreparationGrantId: 'held-grant' }),
      )
      expect(
        (await runJobNow(store.database, kinds, { kind: job.kind, workspace: store.workspaceId }))
          ?.outcome,
      ).toBe('done')
      expect((await store.operations.get('held'))?.operation?.details?.cleanup).toMatchObject({
        status: 'needs-attention',
        pending: [{ what: expect.stringContaining('held-grant') }],
      })
      expect(await store.database.jobs.get(store.workspaceId, job.kind, '')).toBeUndefined()
    } finally {
      await store.close()
    }
  })

  it('throws when hosted schedules the kind and rolls back a pending-cleanup write', async () => {
    const store = await openTestStore(':memory:', null, {
      capabilities: serverCapabilities({ mode: 'hosted' }),
    })
    try {
      await expect(
        scheduleJob(store.database, OPERATIONS_CLEANUP, {
          workspaceId: store.workspaceId,
          payload: undefined,
        }),
      ).rejects.toThrow('only available on a self-hosted server')
      const row: PersistedOperation = { ...pending('hosted'), state: 'running' }
      await store.operations.insert(row)
      await expect(store.operations.update(pending('hosted'))).rejects.toThrow(
        'only available on a self-hosted server',
      )
      expect((await store.operations.get('hosted'))?.state).toBe('running')
      expect(
        await store.database.jobs.get(store.workspaceId, OPERATIONS_CLEANUP.kind, ''),
      ).toBeUndefined()
    } finally {
      await store.close()
    }
  })
})
