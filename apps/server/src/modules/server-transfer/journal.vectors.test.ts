import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { TransferJournal } from './journal'
import type { TransferRecord } from './types'

/**
 * THE JOURNAL AS THIS SERVER WRITES IT, FOR THE READERS THAT CANNOT IMPORT IT (POD-9222).
 *
 * The desktop shell (Rust, `apps/desktop/src-tauri/src/bootstrap.rs`) and the payload startup
 * (`packages/runtime/src/desktop-payload-startup.ts`) read `.server-transfer/journal.json` after
 * a move. Their fixtures were written by hand, stayed at an old format, and stayed green while
 * both readers refused every real journal. The checked-in vectors are the bytes the journal class
 * writes. After a change of the journal, write them again with
 * `bun run test:file -- apps/server/src/modules/server-transfer/journal.vectors.test.ts -u`
 * and run the tests of both readers.
 */
const VECTORS = '../../../../../packages/protocol/src/server-transfer-journal.vectors.json'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const toMachine: TransferRecord = {
  operationId: 'operation-1',
  phase: 'preparing',
  bytesCopied: 0,
  totalBytes: 0,
  transferId: '11111111-1111-4111-8111-111111111111',
  targetMachineId: asMachineId('machine-2'),
  publicUrl: 'https://new.example:55555',
  bindHost: '0.0.0.0',
  port: 55555,
  sourceMachineId: asMachineId('machine-1'),
  sourceInstanceId: 'instance-1',
  packageDir: '/state/.server-transfer/snapshots/operation-1',
  manifest: null,
  idempotencyKey: 'key-1',
  targetProof: false,
  sourceConnected: false,
}

const { targetMachineId: _machine, ...withoutMachine } = toMachine
const toCloud: TransferRecord = {
  ...withoutMachine,
  publicUrl: 'https://api.cloud.example',
  port: 443,
  hosted: {
    kind: 'hosted',
    origin: 'https://api.cloud.example',
    appUrl: 'https://app.cloud.example',
    grantSha256: 'a'.repeat(64),
    moverMemberId: 'member-1',
    workspaceId: 'workspace-1',
    slug: 'example',
  },
}

/** Every state a move leaves on disk, each reached through the journal's own methods. */
async function written(record: TransferRecord): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  const open = async (): Promise<TransferJournal> => {
    const root = await mkdtemp(join(tmpdir(), 'podium-journal-vectors-'))
    roots.push(root)
    const journal = new TransferJournal(root, () => new Date('2026-01-02T03:04:05.000Z'))
    journal.begin(record)
    return journal
  }
  const keep = async (name: string, journal: TransferJournal): Promise<void> => {
    out[name] = JSON.parse(await readFile(journal.path, 'utf8'))
  }

  const journal = await open()
  await keep('preparing', journal)
  for (const state of [
    'staged',
    'validated',
    'fence-pending',
    'source-fenced',
    'committing',
  ] as const) {
    journal.transition(state)
    await keep(state, journal)
  }
  journal.commitUncertain({ code: 'commit-uncertain', message: 'the answer was lost' })
  await keep('commit-uncertain', journal)
  journal.resolveCommitted(record)
  await keep('committed', journal)
  journal.recordCleanup({ result: 'pending', detail: 'target acknowledgement was not confirmed' })
  await keep('committed, cleanup pending', journal)

  const aborted = await open()
  aborted.abort({ code: 'canceled', message: 'canceled' }, { result: 'pending', detail: 'offline' })
  await keep('aborted, cleanup pending', aborted)
  aborted.recordAbortCleanup({ result: 'cleaned' })
  await keep('aborted', aborted)
  return out
}

describe('server transfer journal vectors', () => {
  it('are what the journal writes', async () => {
    const vectors = { machine: await written(toMachine), cloud: await written(toCloud) }
    await expect(`${JSON.stringify(vectors, null, 2)}\n`).toMatchFileSnapshot(VECTORS)
  })
})
