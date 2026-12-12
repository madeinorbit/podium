import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Operation } from '@podium/protocol'
import { MachineUpdateExecutor } from '@podium/runtime/machine-update'
import { expect, it } from 'vitest'
import { cleanupCanceledUpdate } from './cleanup'

it('requires a cancellation receipt for the exact prepared grant, including after a later grant', async () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'cleanup-update-'))
  const executor = new MachineUpdateExecutor({
    runtimeDir,
    report: () => {},
    adapter: {
      runningVersion: () => '1.0.0',
      prepare: async () => ({ digest: 'target' }),
      activate: async () => {},
      restart: async () => {},
      discard: async () => {},
    },
  })
  const grant = {
    type: 'updateGrant' as const,
    grantId: 'old',
    issuedAt: 1,
    target: { version: '2.0.0', critical: false, artifacts: {} },
  }
  const operation: Operation = {
    id: 'update',
    kind: 'update',
    state: 'canceled',
    details: { coordinatorPreparationGrantId: grant.grantId },
  }
  try {
    await executor.accept(grant, false, true, { kind: 'local' })
    expect(cleanupCanceledUpdate(operation, runtimeDir).status).toBe('needs-attention')
    await executor.cancel(grant.grantId)
    expect(cleanupCanceledUpdate(operation, runtimeDir)).toEqual({ status: 'complete' })
    await executor.accept({ ...grant, grantId: 'new', issuedAt: 2 }, false, true, { kind: 'local' })
    expect(cleanupCanceledUpdate(operation, runtimeDir)).toEqual({ status: 'complete' })
    expect(
      cleanupCanceledUpdate(
        { ...operation, details: { coordinatorPreparationGrantId: 'unknown' } },
        runtimeDir,
      ).status,
    ).toBe('needs-attention')
  } finally {
    await executor.cancel('new')
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

it('does not infer release for older wave rows or missing step history', () => {
  const operation: Operation = { id: 'update', kind: 'update', state: 'canceled' }
  expect(cleanupCanceledUpdate(operation).status).toBe('needs-attention')
  expect(
    cleanupCanceledUpdate({ ...operation, steps: [{ id: 'machines', state: 'running' }] }).status,
  ).toBe('needs-attention')
})
