/**
 * A CLIENT APP'S WRITE RUNS ONCE IN ONE PROCESS AND ACROSS A RESTART (POD-8100), on the real
 * store and the real wiring: a server registry over one database, opened again for each
 * "restart". The write is the scenario `sync.mutation-receipt`: a comment through the sync write
 * entry point, under one mutation id.
 *
 *  - twice: the same write twice in one process comments once; the second answers the first's
 *    result as a replay;
 *  - restart: the first delivery's transaction fails before its commit (no receipt, no comment);
 *    a new instance gets the retry and comments once, and another new instance replays it.
 *
 * The two-process check is `mutation-receipt.core-process.bun.test.ts`.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId } from '@podium/model'
import type { MutationUnitOfWork } from '@podium/sync'
import { describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import {
  type EffectOnceCase,
  expectEffectOnceAcrossRestart,
  expectEffectOnceTwice,
  TransactionFault,
} from '../../test-support/effect-once'
import {
  type ReceiptAnswer,
  receiptComments,
  seedReceiptIssue,
  submitReceiptComment,
} from '../../test-support/mutation-receipt-scenarios'
import { openTestStore } from '../../test-support/open-test-store'

const TEST_MACHINE = asMachineId('mutation-receipt-machine')

interface Instance {
  readonly store: SessionStore
  readonly registry: SessionRegistry
}

/** The entry point's one unit of work, the transaction a crash breaks. */
interface EntryInside {
  deps: { unitOfWork: MutationUnitOfWork }
}

async function open(file: string, fault: TransactionFault): Promise<Instance> {
  const store = await openTestStore(file, TEST_MACHINE)
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  const deps = (registry.services.syncWrite as unknown as EntryInside).deps
  deps.unitOfWork = fault.wrap(deps.unitOfWork)
  return { store, registry }
}

async function close({ store, registry }: Instance): Promise<void> {
  await registry.dispose()
  await store.close()
}

/** A database holding the task; each instance sends the same comment write. */
async function receiptCase(seen: ReceiptAnswer[]): Promise<EffectOnceCase<Instance>> {
  const file = join(mkdtempSync(join(tmpdir(), 'podium-receipt-')), 'podium.db')
  const seeded = await open(file, new TransactionFault())
  try {
    await seedReceiptIssue(seeded.registry, TEST_MACHINE)
  } finally {
    await close(seeded)
  }
  return {
    open: async (fault) => await open(file, fault),
    trigger: async ({ registry }) => {
      seen.push(await submitReceiptComment(registry))
    },
    count: async ({ registry }) => await receiptComments(registry),
    close,
  }
}

describe('a client write under one mutation id runs once (POD-8100)', () => {
  it('sent twice in one process: one comment, and the second answers the first as a replay', async () => {
    const seen: ReceiptAnswer[] = []
    await expectEffectOnceTwice(await receiptCase(seen))
    expect(seen.map((answer) => answer.replayed)).toEqual([false, true])
    expect(seen[1]?.result).toEqual(seen[0]?.result)
  })

  it('a transaction that fails before its commit stores nothing; new instances apply once, then replay', async () => {
    const seen: ReceiptAnswer[] = []
    const target = await receiptCase(seen)
    await expectEffectOnceAcrossRestart(target)
    // The failed delivery answered nothing; the first new instance applied, the second replayed.
    expect(seen.map((answer) => answer.replayed)).toEqual([false, true])
    expect(seen[1]?.result).toEqual(seen[0]?.result)
  })
})
