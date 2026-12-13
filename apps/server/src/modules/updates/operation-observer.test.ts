import { describe, expect, it, vi } from 'vitest'
import type { OperationRow } from '../operations/store'
import { updateOperationObserver } from './operation-observer'
import type { UpdateReconciler } from './reconciler'
import type { UpdatesService } from './service'

describe('update operation transition effects', () => {
  it('ignores terminal restatement and running metadata, and settles only update transitions', async () => {
    const targets = { publishNextTargets: vi.fn(), withdrawFailedTarget: vi.fn() }
    const updates = {
      withdrawAuthorization: vi.fn(),
      targets,
      releaseInFlightGrants: vi.fn(),
      approvedTarget: vi.fn(),
    }
    const reconciler = { onOperationStarted: vi.fn(), onOperationSettled: vi.fn() }
    const observe = updateOperationObserver(
      updates as unknown as UpdatesService,
      () => reconciler as unknown as UpdateReconciler,
    )
    const target = { version: 'A' }
    const row = {
      id: 'op_a',
      kind: 'update',
      state: 'done',
      operation: { details: { channel: 'dev', target } },
    } as unknown as OperationRow
    await observe(row, 'done')
    await observe({ ...row, state: 'running' }, 'running')
    await observe({ ...row, kind: 'other' }, 'running')
    expect(updates.withdrawAuthorization).not.toHaveBeenCalled()
    expect(targets.publishNextTargets).not.toHaveBeenCalled()
    expect(reconciler.onOperationStarted).not.toHaveBeenCalled()
    expect(reconciler.onOperationSettled).not.toHaveBeenCalled()
    await observe({ ...row, state: 'running' }, undefined)
    expect(reconciler.onOperationStarted).toHaveBeenCalledOnce()
    await observe(row, 'running')
    expect(updates.withdrawAuthorization).toHaveBeenCalledOnce()
    expect(targets.publishNextTargets).toHaveBeenCalledOnce()
    expect(reconciler.onOperationSettled).toHaveBeenCalledExactlyOnceWith('dev', target, 'done')
    expect(updates.withdrawAuthorization.mock.invocationCallOrder[0]).toBeLessThan(
      targets.publishNextTargets.mock.invocationCallOrder[0]!,
    )
  })
})
