import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId } from '@podium/model'
import type { Operation } from '@podium/protocol'
import { afterEach, expect, it } from 'vitest'
import { cleanupCanceledServerMove } from './cleanup'
import { TransferJournal } from './journal'
import type { TransferRecord } from './types'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-move-'))
  roots.push(root)
  const packageDir = join(root, '.server-transfer', 'snapshots', 'move', 'initial')
  await mkdir(packageDir, { recursive: true })
  await writeFile(join(packageDir, 'snapshot'), 'staging')
  const record: TransferRecord = {
    operationId: 'move',
    phase: 'preparing',
    bytesCopied: 0,
    totalBytes: 0,
    transferId: 'transfer',
    targetMachineId: asMachineId('target'),
    sourceMachineId: asMachineId('source'),
    sourceInstanceId: 'instance',
    publicUrl: 'https://podium.example.com',
    bindHost: '0.0.0.0',
    port: 443,
    packageDir,
    manifest: null,
    idempotencyKey: 'key',
    targetProof: false,
    sourceConnected: false,
  }
  const journal = new TransferJournal(join(root, '.server-transfer'))
  journal.begin(record)
  const operation: Operation = {
    id: 'move',
    kind: 'server-move',
    state: 'canceled',
    details: { transferId: 'transfer' },
  }
  return { root, packageDir, journal, operation }
}

it('removes only the aborted move’s recorded local package, safely repeated', async () => {
  const { root, packageDir, journal, operation } = await fixture()
  const other = join(root, '.server-transfer', 'snapshots', 'other')
  await mkdir(other)
  await writeFile(join(other, 'keep'), 'other operation')
  journal.abort({ code: 'canceled', message: 'canceled' }, { result: 'cleaned' })
  expect(await cleanupCanceledServerMove(operation, root)).toEqual({ status: 'complete' })
  expect(await cleanupCanceledServerMove(operation, root)).toEqual({ status: 'complete' })
  await expect(readFile(join(packageDir, 'snapshot'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(other, 'keep'), 'utf8')).toBe('other operation')
})

it('keeps an unproven remote release visible after removing local staging', async () => {
  const { root, packageDir, journal, operation } = await fixture()
  journal.abort(
    { code: 'canceled', message: 'canceled' },
    { result: 'pending', detail: 'target offline' },
  )
  expect(await cleanupCanceledServerMove(operation, root)).toEqual({
    status: 'needs-attention',
    pending: [{ what: 'target offline' }],
  })
  await expect(readFile(join(packageDir, 'snapshot'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('leaves active or mismatched moves and linked staging paths untouched', async () => {
  const { root, packageDir, journal, operation } = await fixture()
  expect((await cleanupCanceledServerMove(operation, root)).status).toBe('needs-attention')
  journal.abort({ code: 'canceled', message: 'canceled' }, { result: 'cleaned' })
  expect((await cleanupCanceledServerMove({ ...operation, id: 'another' }, root)).status).toBe(
    'needs-attention',
  )
  const outside = join(root, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'keep'), 'safe')
  await rm(join(packageDir, '..'), { recursive: true })
  await symlink(outside, join(packageDir, '..'))
  expect((await cleanupCanceledServerMove(operation, root)).status).toBe('needs-attention')
  expect(await readFile(join(outside, 'keep'), 'utf8')).toBe('safe')
})
