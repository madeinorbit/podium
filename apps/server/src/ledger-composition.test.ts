/**
 * THE LEDGER COMPOSITION WITHOUT A RELAY (POD-7755). A process that serves nothing (the
 * background worker child) composes its workspace's store with `recordWritingStores` and runs
 * the machine command sweep as a job: a Stop whose command expires ends its record in the
 * sweep's transaction, and the record reaches the change log. Over a real store, on both engines.
 */

import {
  asMachineId,
  asWorkspaceId,
  firstAdminMemberId,
  SESSION_INTERRUPT_KIND,
} from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  composedLedgerOf,
  composeLedger,
  ledgerFor,
  recordWritingStores,
} from './ledger-composition'
import { effectPublication } from './modules/effects/published-input'
import { createJobKinds, jobKinds, NO_PAYLOAD } from './modules/jobs/kinds'
import { heldJobStores, JobRunner, type JobRunResult } from './modules/jobs/runner'
import { scheduleJob } from './modules/jobs/schedule'
import { createMachineCommand, getMachineCommand } from './modules/machine-commands'
import { MACHINE_COMMAND_EXPIRE_JOB } from './modules/machine-commands/sweep-jobs'
import { interruptCommandIdFor } from './modules/sessions/interrupt-command'
import './modules/machine-commands/sweep-job-kinds'
import type { SessionStore } from './store'
import { openTestStore } from './test-support/open-test-store'
import { testRecordWritingStores } from './test-support/record-writing-stores'
import { openWorkspaceStores } from './test-support/workspace-stores'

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
    const stores = testRecordWritingStores(store.database, options())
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
      workspaceStore: stores.workspaceStore,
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
    await stores.close()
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

  it("releases a workspace's store when its last job ends, and keeps it while one runs, or until the runner gives up on it (POD-8296)", async () => {
    const [own] = await openWorkspaceStores(['ws_jobs_own'])
    const database = own.database
    const others = [asWorkspaceId('ws_jobs_b'), asWorkspaceId('ws_jobs_c')]
    for (const id of others) await database.provisionWorkspace(id)
    const start = database.workspaceDiagnostics.stores
    const stores = recordWritingStores(database, options(), { idleDropMs: 0 })
    const gates = new Map<string, () => void>()
    const kinds = createJobKinds()
    const kind = kinds.define({
      kind: 'test.store-hold',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async (ctx) => {
        expect(ctx.store?.workspaceId).toBe(ctx.workspaceId)
        if (ctx.key.endsWith('throws')) throw new Error('the run throws')
        if (ctx.key.endsWith('waits'))
          await new Promise<void>((resolve) => gates.set(`${ctx.workspaceId}/${ctx.key}`, resolve))
        return 'done'
      },
    })
    const runner = new JobRunner({
      database,
      kinds,
      lane: 'worker',
      holder: 'store-hold-test',
      workspaceStore: heldJobStores(stores),
    })
    // A drop ends after the store's release: count each, and wait for the one asked for.
    const drops = new Map<string, number>()
    stores.onDropped((id) => drops.set(id, (drops.get(id) ?? 0) + 1))
    const until = async (done: () => boolean) => {
      const deadline = Date.now() + 5_000
      while (!done()) {
        if (Date.now() > deadline) throw new Error('the job store did not drop')
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
    }
    const run = async (workspaceId: (typeof others)[number], key: string) => {
      await scheduleJob(database, kind, { workspaceId, key, payload: undefined })
      return await runner.runNow(kind.kind, workspaceId, key)
    }
    try {
      // One run per workspace, a throwing one included: each store goes when its run ends.
      for (const id of others) {
        expect((await run(id, 'once'))?.outcome).toBe('done')
        await until(() => drops.get(id) === 1)
        expect(database.workspaceDiagnostics.stores).toBe(start)
        expect((await run(id, 'throws'))?.outcome).not.toBe('done')
        await until(() => drops.get(id) === 2)
        expect(database.workspaceDiagnostics.stores).toBe(start)
      }
      // Two runs of one workspace at once: the store stays until the second one ends.
      const [b] = others as [(typeof others)[number]]
      const first = run(b, 'first-waits')
      const second = run(b, 'second-waits')
      const opened = async (key: string) => {
        while (!gates.has(`${b}/${key}`)) await new Promise((resolve) => setTimeout(resolve, 2))
      }
      await opened('first-waits')
      await opened('second-waits')
      expect(stores.loaded(b)).toBeDefined()
      expect(database.workspaceDiagnostics.stores).toBe(start + 1)
      gates.get(`${b}/first-waits`)?.()
      expect((await first)?.outcome).toBe('done')
      expect(stores.loaded(b)).toBeDefined()
      expect(drops.get(b)).toBe(2)
      gates.get(`${b}/second-waits`)?.()
      const ended: JobRunResult | undefined = await second
      expect(ended?.outcome).toBe('done')
      await until(() => drops.get(b) === 3)
      expect(database.workspaceDiagnostics.stores).toBe(start)
      // A run still going when the runner's close gives up on it keeps no store.
      const stuck = run(b, 'stuck-waits')
      await opened('stuck-waits')
      expect(database.workspaceDiagnostics.stores).toBe(start + 1)
      await runner.close(10)
      await until(() => drops.get(b) === 4)
      expect(database.workspaceDiagnostics.stores).toBe(start)
      gates.get(`${b}/stuck-waits`)?.()
      await stuck.catch(() => undefined)
    } finally {
      await runner.close(0)
      await stores.close()
      await own.close()
    }
  })
})
