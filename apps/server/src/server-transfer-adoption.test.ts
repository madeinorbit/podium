import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId } from '@podium/model'
import { LIVE_WHERE_PATH } from '@podium/protocol'
import { openDatabase } from '@podium/runtime/sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { recoverMove } from '../../cli/src/cli-doctor'
import { runDrizzleMigrations } from './migrations'
import { DRIZZLE_MIGRATIONS } from './migrations/drizzle-manifest.generated'
import { OperationStore } from './modules/operations/store'
import { TransferJournal } from './modules/server-transfer/journal'
import type { TransferRecord } from './modules/server-transfer/types'
import { type ServerHandle, startServer } from './server'
import { selfHostedQueriesOver } from './test-support/self-hosted-queries'

const priorStateDir = process.env.PODIUM_STATE_DIR!
const finalTransferId = '00000000-0000-4000-8000-000000000002'
const finalDigest = 'b'.repeat(64)

const operation = {
  id: 'operation-1',
  kind: 'server-move',
  exclusionGroup: 'lifecycle',
  state: 'running' as const,
  createdAt: 1,
  startedAt: 1,
  updatedAt: 10,
  steps: [
    { id: 'preflight', title: 'Checking the move', state: 'done' as const },
    { id: 'stage', title: 'Copying server state', state: 'done' as const },
    { id: 'validate', title: 'Verifying the copy', state: 'done' as const },
    { id: 'fence', title: 'Pausing this server', state: 'running' as const },
    { id: 'cutover', title: 'Switching servers', state: 'pending' as const },
  ],
  details: {
    transferId: '00000000-0000-4000-8000-000000000001',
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
    _handoff: { stepId: 'fence', sealedAt: 9 },
  },
  awaiting: [],
  deferred: [],
  error: null,
}

const candidateProof = {
  operationId: operation.id,
  transferId: finalTransferId,
  manifestDigest: finalDigest,
  targetMachineId: 'target-1',
  feedId: 'feed-1',
  feedEpoch: 'epoch-1',
  schemaVersion: 'schema-1',
  buildVersion: 'test',
}

function promotingMetadata() {
  return {
    version: 1,
    operationId: operation.id,
    transferId: finalTransferId,
    manifestDigest: finalDigest,
    sourceMachineId: 'source-1',
    targetMachineId: 'target-1',
    publicUrl: 'https://podium.example.com',
    bindHost: '0.0.0.0' as const,
    port: 443,
    state: 'promoting',
    promotion: {
      idempotencyKey: finalTransferId,
      publicUrl: 'https://podium.example.com',
      bindHost: '0.0.0.0' as const,
      port: 443,
      targetMode: 'server',
    },
    proof: candidateProof,
  }
}

function promotedMetadata() {
  return {
    ...promotingMetadata(),
    state: 'promoted',
    servingProof: {
      ...candidateProof,
      publicUrl: 'https://podium.example.com',
      bindHost: '0.0.0.0' as const,
      port: 443,
      health: 'serving',
    },
  }
}

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 2_000
  for (;;) {
    const value = await read()
    if (accept(value)) return value
    if (Date.now() >= deadline) throw new Error('deferred server move did not settle')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('target server deferred move adoption', () => {
  let root: string
  let metadataPath: string
  let handle: ServerHandle

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'podium-server-move-adoption-'))
    process.env.PODIUM_STATE_DIR = root
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        configVersion: 2,
        mode: 'server',
        persistence: 'detached',
        publicUrl: 'https://podium.example.com',
        bindHost: '0.0.0.0',
      }),
    )
    writeFileSync(join(root, 'machine.id'), 'target-1')

    const db = openDatabase(join(root, 'podium.db'))
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
    await new OperationStore(selfHostedQueriesOver(db)).insert(operation)
    db.close()

    const stage = join(root, '.server-transfer', finalTransferId)
    mkdirSync(stage, { recursive: true })
    metadataPath = join(stage, 'state.json')
    writeFileSync(metadataPath, JSON.stringify(promotingMetadata()))
    handle = await startServer({ apiAndMachineInOneProcessForTests: true, port: 0 })
  })

  afterAll(async () => {
    await handle?.close()
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(root, { recursive: true, force: true })
  })

  it('serves health while preserving the row and refusing all data until exact proof settles', async () => {
    const origin = `http://127.0.0.1:${handle.port}`
    expect(await (await fetch(`${origin}/health`)).text()).toBe('ok')
    expect((await fetch(`${origin}/readiness`)).status).toBe(503)
    expect(
      (await handle.registry.live.operations.engine.get(operation.id))?.operation?.updatedAt,
    ).toBe(10)

    const engine = handle.registry.live.operations.engine
    const resume = engine.resumeDeferredAdoption.bind(engine)
    let attempts = 0
    engine.resumeDeferredAdoption = async (...args: Parameters<typeof resume>) => {
      attempts += 1
      if (attempts === 1) throw new Error('transient store failure')
      return resume(...args)
    }

    writeFileSync(metadataPath, JSON.stringify(promotedMetadata()))
    const readiness = await eventually(
      () => fetch(`${origin}/readiness`),
      (response) => response.status === 200,
    )
    expect(await readiness.json()).toMatchObject({ dataPlane: 'available' })
    expect(attempts).toBeGreaterThanOrEqual(2)
    expect(
      (await handle.registry.live.operations.engine.get(operation.id))?.operation,
    ).toMatchObject({
      state: 'done',
      details: { handoff: { role: 'completed-on-target' } },
    })
  })

  it('reboots with durable promoted proof and opens the data plane before binding', async () => {
    await handle.close()
    handle = await startServer({ apiAndMachineInOneProcessForTests: true, port: 0 })

    const response = await fetch(`http://127.0.0.1:${handle.port}/readiness`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ dataPlane: 'available' })
    expect((await handle.registry.live.operations.engine.get(operation.id))?.state).toBe('done')
  })
})

describe('source server deferred move adoption', () => {
  it('keeps HTTP available and resumes the exact move only after its machines connect', async () => {
    const root = mkdtempSync(join(tmpdir(), 'podium-source-move-adoption-'))
    let handle: ServerHandle | undefined
    process.env.PODIUM_STATE_DIR = root
    try {
      writeFileSync(
        join(root, 'config.json'),
        JSON.stringify({
          configVersion: 2,
          mode: 'server',
          persistence: 'detached',
          publicUrl: 'https://podium.example.com',
          bindHost: '0.0.0.0',
        }),
      )
      writeFileSync(join(root, 'machine.id'), 'source-1')

      const { _handoff: _staleSeal, ...sourceDetails } = operation.details
      const sourceOperation = {
        ...operation,
        steps: [
          { id: 'preflight', title: 'Checking the move', state: 'done' as const },
          {
            id: 'stage',
            title: 'Copying server state',
            state: 'running' as const,
            attempts: 1,
            startedAt: 2,
            lastProgressAt: 10,
          },
          { id: 'validate', title: 'Verifying the copy', state: 'pending' as const },
          { id: 'fence', title: 'Pausing this server', state: 'pending' as const },
          { id: 'cutover', title: 'Switching servers', state: 'pending' as const },
        ],
        details: sourceDetails,
      }
      const db = openDatabase(join(root, 'podium.db'))
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
      await new OperationStore(selfHostedQueriesOver(db)).insert(sourceOperation)
      db.close()

      const packageDir = join(root, '.server-transfer', 'snapshots', operation.id, 'initial')
      mkdirSync(packageDir, { recursive: true })
      const record: TransferRecord = {
        operationId: operation.id,
        phase: 'copying',
        bytesCopied: 0,
        totalBytes: 0,
        transferId: sourceDetails.transferId,
        targetMachineId: asMachineId(sourceDetails.targetMachineId),
        publicUrl: sourceDetails.publicUrl,
        bindHost: sourceDetails.bindHost,
        port: sourceDetails.port,
        sourceMachineId: asMachineId(sourceDetails.sourceMachineId),
        sourceInstanceId: 'source-instance',
        packageDir,
        manifest: {
          formatVersion: 2,
          operationId: operation.id,
          transferId: sourceDetails.transferId,
          sourceInstanceId: 'source-instance',
          sourceMachineId: sourceDetails.sourceMachineId,
          targetMachineId: sourceDetails.targetMachineId,
          appVersion: 'test',
          schemaLevel: 'level-1/schema-1',
          package: null,
          requiredBytes: 0,
          digest: sourceDetails.manifestDigest,
        },
        idempotencyKey: sourceDetails.transferId,
        targetProof: false,
        sourceConnected: false,
      }
      new TransferJournal(join(root, '.server-transfer')).begin(record)

      handle = await startServer({ apiAndMachineInOneProcessForTests: true, port: 0 })
      const engine = handle.registry.live.operations.engine
      const deferred = (await engine.get(operation.id))?.operation
      expect(engine.isAdoptionDeferred(operation.id)).toBe(true)
      expect(deferred?.updatedAt).toBe(10)
      expect(deferred?.steps?.find((step) => step.id === 'stage')?.attempts).toBe(1)

      const response = await fetch('http://127.0.0.1:' + handle.port + '/version')
      expect(response.status).toBe(200)

      // The target alone is not enough: the preflight asks this server's own machine too.
      const { live, sessionStore } = handle.registry
      for (const id of [asMachineId('target-1'), asMachineId('source-1')]) {
        await sessionStore.machines.upsertMachine({
          id,
          name: id,
          hostname: id,
          tokenHash: `token-of-${id}`,
          ownerUserId: null,
        })
      }
      await live.machines.attach(asMachineId('target-1'), () => {})
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(engine.isAdoptionDeferred(operation.id)).toBe(true)
      await live.machines.attach(asMachineId('source-1'), () => {})
      const resumed = await eventually(
        async () => (await engine.get(operation.id))?.operation,
        (current) => (current?.steps?.find((step) => step.id === 'stage')?.attempts ?? 0) > 1,
      )
      expect(engine.isAdoptionDeferred(operation.id)).toBe(false)
      expect(resumed?.id).toBe(operation.id)
      expect(resumed?.details).toMatchObject({ transferId: sourceDetails.transferId })
    } finally {
      await handle?.close()
      process.env.PODIUM_STATE_DIR = priorStateDir
      rmSync(root, { recursive: true, force: true })
    }
  })
})

it('reaches the machine role from the operator CLI after an interrupted switch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'podium-move-recovery-'))
  process.env.PODIUM_STATE_DIR = root
  let handle: ServerHandle | undefined
  try {
    const boot = () => startServer({ roles: ['machine'], port: 0, skipSyncWorkerForTests: true })
    handle = await boot()
    await expect(recoverMove()).rejects.toMatchObject({ code: 'ENOENT' })
    await handle.close()
    handle = undefined

    const journal = new TransferJournal(join(root, '.server-transfer'))
    journal.begin({
      operationId: operation.id,
      phase: 'preparing',
      bytesCopied: 0,
      totalBytes: 0,
      transferId: operation.details.transferId,
      targetMachineId: asMachineId('target-1'),
      publicUrl: operation.details.publicUrl,
      bindHost: operation.details.bindHost,
      port: operation.details.port,
      sourceMachineId: asMachineId('source-1'),
      sourceInstanceId: 'source-instance',
      packageDir: join(root, 'package'),
      manifest: null,
      idempotencyKey: operation.details.transferId,
      targetProof: false,
      sourceConnected: false,
    })
    for (const step of [
      'staged',
      'validated',
      'fence-pending',
      'source-fenced',
      'committing',
    ] as const)
      journal.transition(step)

    handle = await boot()
    expect(handle.recoveryOnly).toBe(true)
    // An unreachable target cannot prove the switch either way. The fence must stay up.
    await expect(recoverMove()).rejects.toThrow('The move is not finished')
    expect(journal.read()?.state).toBe('commit-uncertain')
    await handle.close()
    handle = undefined
    await expect(recoverMove()).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await handle?.close()
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(root, { recursive: true, force: true })
  }
})

// POD-9149: a source restarted while the move switches boots recovery-only and keeps `/daemon`
// open so its machines come back for the endpoint handoff. A daemon asks the live directory
// before it dials; the recovery gate must let that ask through, or the daemon reads the gate's
// bare 404 as "the server is older than this machine" and never dials.
it('answers the live directory while a switch waits for recovery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'podium-move-recovery-directory-'))
  process.env.PODIUM_STATE_DIR = root
  let handle: ServerHandle | undefined
  try {
    // The installation exists before the move: a recovery-only boot opens it read-only.
    handle = await startServer({ apiAndMachineInOneProcessForTests: true, port: 0 })
    await handle.close()
    handle = undefined
    const journal = new TransferJournal(join(root, '.server-transfer'))
    journal.begin({
      operationId: operation.id,
      phase: 'preparing',
      bytesCopied: 0,
      totalBytes: 0,
      transferId: operation.details.transferId,
      targetMachineId: asMachineId('target-1'),
      publicUrl: operation.details.publicUrl,
      bindHost: operation.details.bindHost,
      port: operation.details.port,
      sourceMachineId: asMachineId('source-1'),
      sourceInstanceId: 'source-instance',
      packageDir: join(root, 'package'),
      manifest: null,
      idempotencyKey: operation.details.transferId,
      targetProof: false,
      sourceConnected: false,
    })
    for (const step of [
      'staged',
      'validated',
      'fence-pending',
      'source-fenced',
      'committing',
    ] as const)
      journal.transition(step)

    handle = await startServer({ apiAndMachineInOneProcessForTests: true, port: 0 })
    expect(handle.recoveryOnly).toBe(true)
    const origin = `http://127.0.0.1:${handle.port}`
    // The directory answers (here a loopback ask, which it trusts): the address and a connect
    // token for one dial, which the daemon takes to `/daemon`.
    const asked = await fetch(`${origin}${LIVE_WHERE_PATH}?use=machine`, {
      headers: { accept: 'application/json' },
    })
    expect(asked.status).toBe(200)
    expect(await asked.json()).toMatchObject({
      token: expect.any(String),
      base: expect.any(String),
    })
    // Everything else still stays shut.
    expect((await fetch(`${origin}/trpc/issues.list`)).status).toBe(404)
  } finally {
    await handle?.close()
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(root, { recursive: true, force: true })
  }
})
