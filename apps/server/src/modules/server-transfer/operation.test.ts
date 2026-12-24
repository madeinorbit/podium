import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId } from '@podium/model'
import type { Operation } from '@podium/protocol'
import { openDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it } from 'vitest'
import { runDrizzleMigrations } from '../../migrations'
import { DRIZZLE_MIGRATIONS } from '../../migrations/drizzle-manifest.generated'
import { selfHostedQueriesOver } from '../../test-support/self-hosted-queries'
import { OperationEngine } from '../operations/engine'
import { ADOPTION_DEFERRED, OperationKindRegistry } from '../operations/kinds'
import { OperationStore } from '../operations/store'
import type { ServerMoveContext } from './operation'
import {
  projectRecoveryOperation,
  reconcileServerMoveOperation,
  serverMoveCommitEvidenceHook,
  serverMoveFaultHook,
  serverMoveOperationKind,
} from './operation'
import type { ServerTransferService } from './service'
import type { TransferJournalEntry, TransferRecord } from './types'

const details = {
  transferId: 'transfer-1',
  sourceMachineId: 'source-1',
  targetMachineId: 'target-1',
  publicUrl: 'https://podium.example.com',
  bindHost: '0.0.0.0' as const,
  port: 443,
  manifestDigest: 'a'.repeat(64),
  authorizedBy: 'user:sole',
  intent: {
    targetMachineId: 'target-1',
    publicUrl: 'https://podium.example.com',
    bindHost: '0.0.0.0' as const,
    port: 443,
    confirmation: 'satisfied' as const,
  },
  _handoff: { stepId: 'fence', sealedAt: 10 },
}

const operation = (): Operation => ({
  id: 'operation-1',
  kind: 'server-move',
  exclusionGroup: 'lifecycle',
  state: 'running',
  createdAt: 1,
  startedAt: 1,
  updatedAt: 1,
  steps: [
    { id: 'preflight', title: 'Checking the move', state: 'done' },
    { id: 'stage', title: 'Copying server state', state: 'done' },
    { id: 'validate', title: 'Verifying the copy', state: 'done' },
    { id: 'fence', title: 'Pausing this server', state: 'running' },
    { id: 'cutover', title: 'Switching servers', state: 'pending' },
  ],
  details,
  awaiting: [],
  deferred: [],
  error: null,
})

function journal(state: TransferJournalEntry['state']): TransferJournalEntry {
  const record: TransferRecord = {
    operationId: 'operation-1',
    phase: 'switching',
    bytesCopied: 10,
    totalBytes: 10,
    transferId: 'transfer-1',
    targetMachineId: asMachineId('target-1'),
    publicUrl: 'https://podium.example.com',
    bindHost: '0.0.0.0' as const,
    port: 443,
    sourceMachineId: asMachineId('source-1'),
    sourceInstanceId: 'instance-1',
    packageDir: '/state/.server-transfer/snapshot',
    manifest: {
      formatVersion: 2,
      operationId: 'operation-1',
      transferId: 'transfer-1',
      sourceInstanceId: 'instance-1',
      sourceMachineId: 'source-1',
      targetMachineId: 'target-1',
      appVersion: 'test',
      schemaLevel: 'level-1/schema-1',
      package: null,
      requiredBytes: 0,
      digest: 'a'.repeat(64),
    },
    idempotencyKey: 'transfer-1',
    targetProof: state !== 'source-fenced',
    sourceConnected: false,
  }
  return {
    formatVersion: 2,
    state,
    record,
    createdAt: '2026-08-17T00:00:00.000Z',
    updatedAt: '2026-08-17T00:00:01.000Z',
  }
}

describe('server-move operation', () => {
  it('keeps a refused switch across a restart only on its own source operation', () => {
    const entry = journal('aborted')
    entry.record.step = 'promote'
    entry.error = { code: 'target-rejected', message: 'Import refused.' }
    const reality = { journal: entry, machineId: entry.record.sourceMachineId, now: 100 }
    expect(reconcileServerMoveOperation(operation(), reality)).toMatchObject({
      state: 'failed',
      error: entry.error,
      steps: expect.arrayContaining([
        expect.objectContaining({ id: 'fence', state: 'done' }),
        expect.objectContaining({ id: 'cutover', state: 'failed' }),
      ]),
    })
    entry.record.operationId = 'another'
    expect(reconcileServerMoveOperation(operation(), reality)).toMatchObject({
      error: { code: 'handoff-orphaned' },
    })
  })

  it.each([
    'before runner',
    'while runner holds chain',
  ] as const)('durably seals and resumes transfer when beforeFence arrives %s', async (timing) => {
    const db = openDatabase(':memory:')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
    const store = new OperationStore(selfHostedQueriesOver(db))
    const registry = new OperationKindRegistry()
    let fenceEntered!: () => void
    const fenceRunning = new Promise<void>((resolve) => {
      fenceEntered = resolve
    })
    let detailsDurableBeforeSeal = false
    const engine = new OperationEngine({
      store,
      registry,
      newId: () => 'operation-1',
      clock: {
        now: Date.now,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
      onChanged: (row) => {
        const persisted = row.operation?.details
        if (
          Array.isArray(persisted?.offlineMachineIds) &&
          persisted.offlineMachineIds.includes('offline-final') &&
          !persisted._handoff
        ) {
          detailsDurableBeforeSeal = true
        }
        if (row.operation?.steps?.find((step) => step.id === 'fence')?.state === 'running') {
          fenceEntered()
        }
      },
    })
    let resumedDetails: Operation['details']
    const record = journal('validated').record
    const service = {
      transfer: async (_input, _authorization, hooks = {}) => {
        hooks.onRecord?.(record)
        for (const phase of ['preflight', 'stage', 'validate'] as const) {
          hooks.onPhase?.(phase, 'done', record)
        }
        if (timing === 'while runner holds chain') {
          await fenceRunning
          // Let the engine enter the real fence runner, just as endpoint/auth I/O does.
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        await hooks.beforeFence?.({ ...record, offlineMachineIds: [asMachineId('offline-final')] })
        resumedDetails = (await store.get('operation-1'))?.operation?.details
        return {
          ok: true,
          state: 'committed',
          transferId: record.transferId,
          targetMachineId: record.targetMachineId,
          publicUrl: record.publicUrl,
        }
      },
      status: () => undefined,
    } satisfies Pick<ServerTransferService, 'transfer' | 'status'>
    registry.register(serverMoveOperationKind(service as ServerTransferService))
    const context: ServerMoveContext = {
      service: service as ServerTransferService,
      engine,
      input: {
        target: { kind: 'machine', machineId: asMachineId(record.targetMachineId ?? 'target') },
        publicUrl: record.publicUrl,
        bindHost: record.bindHost,
        port: record.port,
        confirmation: 'TRANSFER SERVER',
      },
      authorization: {} as ServerMoveContext['authorization'],
      authorizedBy: 'user:sole',
      transferId: record.transferId,
      sourceMachineId: record.sourceMachineId,
      publicUrl: record.publicUrl,
      bindHost: record.bindHost,
      port: record.port,
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      expect((await engine.start('server-move', context)).started).toBe(true)
      const completion = await Promise.race([
        engine.whenSettled('operation-1').then(() => 'settled'),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve('blocked at seal'), 1500)
        }),
      ])
      expect(completion).toBe('settled')
      expect(resumedDetails).toMatchObject({
        manifestDigest: record.manifest?.digest,
        offlineMachineIds: ['offline-final'],
        _handoff: { stepId: 'fence' },
      })
      expect(detailsDurableBeforeSeal).toBe(true)
      expect(engine.isSealed('operation-1')).toBe(true)
    } finally {
      clearTimeout(timer)
      engine.stop()
      db.close()
    }
  })

  it('writes opt-in commit evidence and honors a one-shot failure marker', async () => {
    const root = await mkdtemp(join(tmpdir(), 'podium-server-move-hook-'))
    const commitEvidence = join(root, 'commit-evidence')
    const faultMarker = join(root, 'fault-once')
    const newline = String.fromCharCode(10)
    try {
      expect(serverMoveCommitEvidenceHook({})).toBeUndefined()
      const evidence = serverMoveCommitEvidenceHook({
        PODIUM_SERVER_MOVE_COMMIT_EVIDENCE_FILE: commitEvidence,
      })
      const hook = serverMoveFaultHook({
        PODIUM_SERVER_MOVE_FAIL_POINT: 'after-seal',
        PODIUM_SERVER_MOVE_FAULT_ONCE_FILE: faultMarker,
      } as NodeJS.ProcessEnv)

      expect(() => evidence?.()).not.toThrow()
      await expect(readFile(commitEvidence, 'utf8')).resolves.toBe('after-commit' + newline)
      expect(() => hook?.('after-seal')).toThrow(/injected server-move failure/)
      await expect(readFile(faultMarker, 'utf8')).resolves.toBe('after-seal' + newline)
      expect(() => hook?.('after-seal')).not.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('projects the live package upload without changing the sealed move or its identity', () => {
    const sealed = operation()
    const entry = journal('source-fenced')
    const record = entry.record
    record.step = 'final-stage'
    record.totalBytes = 0
    const project = () => projectRecoveryOperation(sealed, entry, 100, true)
    expect(project().steps?.[3]?.title).toBe('Preparing the workspace')
    record.transferId = 'final-package'
    record.bytesCopied = 4
    record.totalBytes = 10
    record.partsSent = 1
    if (!record.manifest) throw new Error('missing reservation')
    record.manifest.package = {
      digest: 'b'.repeat(64),
      manifestBytes: 1,
      partBytes: 9,
      parts: 3,
      workspaceId: 'local',
    }
    const live = project()
    expect(live.steps?.[3]).toMatchObject({
      title: 'Uploading the workspace',
      state: 'running',
      progress: { done: 4, total: 10 },
    })
    expect(live.details).toMatchObject({
      transferId: 'transfer-1',
      bytesCopied: 4,
      totalBytes: 10,
      partsSent: 1,
      totalParts: 3,
    })
    expect(live.awaiting).toEqual([])
    expect(sealed).toEqual(operation())
    record.step = 'final-validate'
    expect(project().steps?.[3]?.title).toBe('Verifying the workspace')
    expect(projectRecoveryOperation(sealed, entry, 100).awaiting).toHaveLength(1)
    record.operationId = 'another-move'
    expect(project()).toBe(sealed)
  })

  it('allows the live hosted transcript copy to outlast the machine staging deadline', async () => {
    const kind = serverMoveOperationKind({} as ServerTransferService)
    const plan = await kind.plan({
      input: { target: { kind: 'hosted', origin: 'https://cloud.example.com' } },
    } as never)
    expect(plan.steps[1]).toMatchObject({ id: 'transcripts', title: 'Copying transcripts' })
    expect(kind.runners.transcripts?.reversible).toBe(true)
    expect(kind.deadlines?.transcripts?.totalMs).toBe(24 * 60 * 60_000)
    expect(kind.deadlines?.stage?.totalMs).toBe(30 * 60_000)
  })

  it('declares the stable five-step lifecycle plan with only pre-fence cancellation', async () => {
    const kind = serverMoveOperationKind({} as ServerTransferService)
    const plan = await kind.plan({
      transferId: 'transfer-1',
      sourceMachineId: asMachineId('source-1'),
      input: {
        target: { kind: 'machine' as const, machineId: asMachineId('target-1') },
        publicUrl: 'https://podium.example.com',
        bindHost: '0.0.0.0' as const,
        port: 443,
        confirmation: 'TRANSFER SERVER',
      },
      publicUrl: 'https://podium.example.com',
      bindHost: '0.0.0.0' as const,
      port: 443,
      authorizedBy: 'user:sole',
    } as never)

    expect(plan.steps.map(({ id }) => id)).toEqual([
      'preflight',
      'stage',
      'validate',
      'fence',
      'cutover',
    ])
    expect(kind.runners.preflight?.reversible).toBe(true)
    expect(kind.runners.stage?.reversible).toBe(true)
    expect(kind.runners.validate?.reversible).toBe(true)
    expect(kind.runners.fence?.reversible).not.toBe(true)
    expect(kind.runners.cutover).toBeUndefined()
  })

  it.each([
    ['source-fenced', 'pending', 'running'],
    ['committing', 'running', 'running'],
    ['commit-uncertain', 'stalled', 'waiting'],
  ] as const)('projects %s journal facts through one deterministic recovery ask', (state, cutover, operationState) => {
    const projected = projectRecoveryOperation(operation(), journal(state), 100)
    expect(projected.state).toBe(operationState)
    expect(projected.steps?.find((step) => step.id === 'fence')?.state).toBe('done')
    expect(projected.steps?.find((step) => step.id === 'cutover')?.state).toBe(cutover)
    expect(projected.awaiting).toEqual([
      expect.objectContaining({ id: 'server-move-recovery', required: true }),
    ])
  })

  it('does not offer source-fenced recovery while the sealing runner still owns the drive', () => {
    const projected = projectRecoveryOperation(operation(), journal('source-fenced'), 100, true)
    expect(projected.awaiting).toEqual([])
    const uncertain = projectRecoveryOperation(operation(), journal('commit-uncertain'), 100, true)
    expect(uncertain.awaiting).toEqual([
      expect.objectContaining({ id: 'server-move-recovery', required: true }),
    ])
  })

  it('shows what is known of the new server, and takes the ask away while it is checked', () => {
    const entry = journal('committing')
    entry.record.newServer = {
      state: 'starting',
      at: 900,
      startedAt: 100,
      progressAt: 700,
      failedStarts: 0,
    }
    const newServer = { state: 'starting', ageMs: 100, runningMs: 900, quietMs: 300, failedStarts: 0 }
    expect(projectRecoveryOperation(operation(), entry, 1_000, true).details).toMatchObject({
      newServer,
    })
    const checking = projectRecoveryOperation(
      operation(),
      { ...entry, state: 'commit-uncertain' },
      1_000,
      false,
      true,
    )
    expect(checking).toMatchObject({ state: 'running', awaiting: [], details: { newServer } })
    expect(checking.steps?.find((step) => step.id === 'cutover')?.state).toBe('running')
  })

  it('strictly defers an exact promoting target, then settles only exact promoted proof', () => {
    const promoting = {
      operationId: 'operation-1',
      transferId: 'final-transfer',
      sourceMachineId: 'source-1',
      targetMachineId: 'target-1',
      manifestDigest: 'b'.repeat(64),
      publicUrl: 'https://podium.example.com',
      bindHost: '0.0.0.0' as const,
      port: 443,
    }
    expect(
      reconcileServerMoveOperation(operation(), {
        promoting,
        machineId: 'target-1',
        now: 100,
      }),
    ).toBe(ADOPTION_DEFERRED)

    expect(
      reconcileServerMoveOperation(operation(), {
        promoting,
        promoted: promoting,
        machineId: 'target-1',
        now: 101,
      }),
    ).toMatchObject({ state: 'done', finishedAt: 101 })

    expect(
      reconcileServerMoveOperation(operation(), {
        promoting: { ...promoting, publicUrl: 'https://other.example.com' },
        machineId: 'target-1',
        now: 100,
      }),
    ).toMatchObject({ state: 'failed', error: { code: 'handoff-orphaned' } })

    expect(
      reconcileServerMoveOperation(operation(), {
        promoted: promoting,
        machineId: 'target-1',
        now: 101,
      }),
    ).toMatchObject({ state: 'done', finishedAt: 101 })
  })

  it('adopts an exact promoted proof as done and rejects every mismatched identity', () => {
    const promoted = {
      operationId: 'operation-1',
      transferId: 'transfer-1',
      sourceMachineId: 'source-1',
      targetMachineId: 'target-1',
      manifestDigest: 'a'.repeat(64),
      publicUrl: 'https://podium.example.com',
      bindHost: '0.0.0.0' as const,
      port: 443,
    }
    const done = reconcileServerMoveOperation(operation(), {
      promoted,
      machineId: 'target-1',
      now: 100,
    })
    if (done === ADOPTION_DEFERRED) throw new Error('promoted proof unexpectedly deferred')
    expect(done).toMatchObject({ state: 'done', finishedAt: 100 })
    expect(done.steps?.map((step) => [step.id, step.state])).toContainEqual(['cutover', 'done'])

    const driftedFinalProof = reconcileServerMoveOperation(operation(), {
      promoted: {
        ...promoted,
        transferId: 'transfer-final',
        manifestDigest: 'b'.repeat(64),
      },
      now: 100,
    })
    expect(driftedFinalProof).toMatchObject({ state: 'done', finishedAt: 100 })

    for (const mismatch of [
      { ...promoted, operationId: 'operation-other' },
      { ...promoted, sourceMachineId: 'source-other' },
      { ...promoted, targetMachineId: 'target-other' },
      { ...promoted, publicUrl: 'https://other.example.com' },
      { ...promoted, bindHost: '127.0.0.1' as const },
      { ...promoted, port: 8443 },
    ]) {
      expect(
        reconcileServerMoveOperation(operation(), { promoted: mismatch, now: 100 }),
      ).toMatchObject({ state: 'failed', error: { code: 'handoff-orphaned' } })
    }
    expect(
      reconcileServerMoveOperation(operation(), { promoted, machineId: 'machine-other', now: 100 }),
    ).toMatchObject({ state: 'failed', error: { code: 'handoff-orphaned' } })
  })

  it('refuses adoption when the persisted intent differs from the operation identity', () => {
    const mismatched = operation()
    mismatched.details = {
      ...mismatched.details,
      intent: { ...details.intent, publicUrl: 'https://other.example.com' },
    }
    expect(reconcileServerMoveOperation(mismatched, { now: 100 })).toMatchObject({
      state: 'failed',
      error: { code: 'handoff-orphaned' },
    })
  })

  it('defers only an exact resumable source journal while its target is offline', () => {
    const exact = journal('validated')
    expect(
      reconcileServerMoveOperation(operation(), {
        journal: exact,
        machineId: 'source-1',
        targetOnline: false,
        now: 100,
      }),
    ).toBe(ADOPTION_DEFERRED)

    const resumed = reconcileServerMoveOperation(operation(), {
      journal: exact,
      machineId: 'source-1',
      targetOnline: true,
      now: 101,
    })
    if (resumed === ADOPTION_DEFERRED) throw new Error('online target unexpectedly deferred')
    expect(resumed.state).toBe('running')
    expect(resumed.details).not.toHaveProperty('_handoff')

    for (const mismatched of [
      { ...exact, record: { ...exact.record, operationId: 'operation-other' } },
      { ...exact, record: { ...exact.record, sourceMachineId: asMachineId('source-other') } },
      { ...exact, record: { ...exact.record, bindHost: '127.0.0.1' as const } },
      { ...exact, record: { ...exact.record, port: 8443 } },
    ]) {
      expect(
        reconcileServerMoveOperation(operation(), {
          journal: mismatched,
          machineId: 'source-1',
          targetOnline: false,
          now: 102,
        }),
      ).toMatchObject({ state: 'failed', error: { code: 'handoff-orphaned' } })
    }
  })
})
