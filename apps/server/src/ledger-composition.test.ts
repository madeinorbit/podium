/**
 * THE LEDGER COMPOSITION WITHOUT A RELAY (POD-7755). A process that serves nothing (the
 * background worker child) composes its workspace's store with `recordWritingStores` and runs
 * the machine command sweep as a job: a Stop whose command expires ends its record in the
 * sweep's transaction, and the record reaches the change log. Over a real store, on both engines.
 */

import { asMachineId, firstAdminMemberId, SESSION_INTERRUPT_KIND } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  composedLedgerOf,
  composeLedger,
  ledgerFor,
  recordWritingStores,
} from './ledger-composition'
import { effectPublication } from './modules/effects/published-input'
import { jobKinds } from './modules/jobs/kinds'
import { JobRunner } from './modules/jobs/runner'
import { createMachineCommand, getMachineCommand } from './modules/machine-commands'
import { MACHINE_COMMAND_EXPIRE_JOB } from './modules/machine-commands/sweep-jobs'
import { interruptCommandIdFor } from './modules/sessions/interrupt-command'
import './modules/machine-commands/sweep-job-kinds'
import type { SessionStore } from './store'
import { openTestStore } from './test-support/open-test-store'

const MACHINE = asMachineId('machine-offline')
const SESSION = 'sess-stop'

let store: SessionStore

beforeEach(async () => {
  store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: MACHINE,
    name: 'offline',
    hostname: 'offline',
    tokenHash: 'token-offline',
    ownerUserId: firstAdminMemberId(),
  })
})

afterEach(async () => {
  await store.close()
})

const options = () => ({
  effectExecutors: effectPublication([SESSION_INTERRUPT_KIND]),
  now: Date.now,
})

describe('the ledger composition', () => {
  it("ends an offline machine's Stop as 'unreachable' when a job runner with no relay expires its command", async () => {
    const stores = recordWritingStores({ workspace: async () => store }, options())
    const composed = await stores.store(store.workspaceId)
    const { writes, ledger } = ledgerFor(composed, options())

    // A Stop's record, running, and its command, never handed over and past its start-by.
    const effectId = 'eff_stop'
    const now = Date.now()
    await writes.system('effects.runner').commit({
      write: async (scope) => {
        await store.effects.insert(
          scope,
          {
            id: effectId,
            kind: SESSION_INTERRUPT_KIND,
            target: { kind: 'session', id: SESSION },
            input: {},
            deadlineAt: now + 30_000,
            createdBy: firstAdminMemberId(),
            actor: 'test',
          },
          now,
        )
        await store.effects.claim(scope, effectId, now)
      },
    })
    await createMachineCommand(store, {
      id: interruptCommandIdFor(effectId),
      machineId: MACHINE,
      kind: 'session.interrupt',
      partition: `session:${SESSION}`,
      body: { sessionId: SESSION, waitMs: 25_000 },
      startBy: now - 1,
    })
    const before = await ledger.cursor()

    // The sweep, as the worker runs it: the job runner hands the job this composed store.
    const runner = new JobRunner({
      database: store.database,
      kinds: jobKinds,
      lane: 'worker',
      holder: 'ledger-composition-test',
      workspaceStore: stores.store,
    })
    try {
      const run = await runner.runNow(MACHINE_COMMAND_EXPIRE_JOB.kind, store.workspaceId, '')
      expect(run?.outcome).toBe('done')
    } finally {
      await runner.close(0)
    }

    expect(await getMachineCommand(store, interruptCommandIdFor(effectId))).toMatchObject({
      state: 'expired',
    })
    // The record ended in the sweep's transaction, not at its last bound ...
    expect(await store.effects.get(effectId)).toMatchObject({
      status: 'failed',
      error: { code: 'unreachable' },
    })
    // ... and reached the change log, which every serving process tails.
    const page = await ledger.authority.committedAfter(before, 100)
    expect(
      page.changes.some(
        (change) =>
          change.entity === 'effect' &&
          change.entityId === effectId &&
          (change.value as { effect?: { status?: string } } | undefined)?.effect?.status ===
            'failed',
      ),
    ).toBe(true)
    await stores.flush()
  })

  it('holds no subscriber but its own observer, and is built once per store', async () => {
    const first = ledgerFor(store, options())
    // The Ledger's own change-log observer; no device, socket or feed subscriber.
    expect(first.ledger.authority.subscribedPrincipals()).toHaveLength(1)
    // A runner asking again takes the store's composition ...
    expect(ledgerFor(store, options())).toBe(first)
    expect(composedLedgerOf(store)).toBe(first)
    // ... and a relay built again over the store composes it anew, as it always re-installed.
    const again = composeLedger(store, options())
    expect(again).not.toBe(first)
    expect(composedLedgerOf(store)).toBe(again)
  })
})
