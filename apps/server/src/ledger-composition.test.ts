/**
 * THE LEDGER COMPOSITION WITHOUT A RELAY (POD-7755). A process that serves nothing (the
 * background worker child) composes its workspace's store with `recordWritingStores` and runs
 * the machine command sweep as a job: a Stop whose command expires ends its record in the
 * sweep's transaction, and the record reaches the change log. Over a real store, on both engines.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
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
import {
  commandIdOfEffect,
  createMachineCommand,
  getMachineCommand,
} from './modules/machine-commands'
import { MACHINE_COMMAND_EXPIRE_JOB } from './modules/machine-commands/sweep-jobs'
import './modules/machine-commands/sweep-job-kinds'
import { SESSION_INTERRUPT_DEADLINE_MS } from './modules/sessions/interrupt-command'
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

    // A Stop's record and its command, never handed over and past its start-by.
    const effectId = 'eff_stop'
    const now = Date.now()
    await createMachineCommand(
      store,
      {
        effectId,
        machineId: MACHINE,
        kind: 'session.interrupt',
        partition: `session-stop:${SESSION}`,
        body: { sessionId: SESSION, waitMs: SESSION_INTERRUPT_DEADLINE_MS },
        startBy: now - 1,
      },
      { now, record: { writer: writes.system('effects.system') } },
    )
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

    expect(await getMachineCommand(store, commandIdOfEffect(effectId))).toMatchObject({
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

/**
 * A REPOSITORY WRITES PLAINLY WHILE ITS CHANGE-LOG HOOK IS MISSING (`throughChangeLog`): right for
 * a store with no change log, refused at commit in production once such a write captures a change
 * (POD-9189). So every hook a repository declares must be installed by the one composition.
 */
describe('the change-log hooks', () => {
  /** `Class.field` of every hook declared in a class of `store/`. */
  const declaredHooks = (text: string): { owner: string; field: string }[] => {
    const hooks: { owner: string; field: string }[] = []
    let owner = ''
    for (const line of text.split('\n')) {
      owner = /^export class (\w+)/.exec(line)?.[1] ?? (line === '}' ? '' : owner)
      const field =
        /^ {2}(?:private )?(\w+)\??: (?:\w*FeedCapture|ChangeLogCommit)(?: \| undefined)?$/.exec(
          line,
        )
      if (owner !== '' && field) hooks.push({ owner, field: field[1] as string })
    }
    return hooks
  }

  it('are all installed by the composition', async () => {
    const dir = join(import.meta.dirname, 'store')
    const declared = readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.includes('.test.'))
      .flatMap((file) => declaredHooks(readFileSync(join(dir, file), 'utf8')))
    // The finder finds them at all.
    expect(declared.length).toBeGreaterThan(10)
    expect(declared).toContainEqual({ owner: 'ChatItemsRepository', field: 'sessionRecordWrite' })

    const bare = await openTestStore(':memory:')
    const stores = testRecordWritingStores(bare.database)
    try {
      const store = await stores.store(bare.workspaceId)
      const repositories = new Map<string, Record<string, unknown>>()
      const collect = (holder: object, depth: number): void => {
        for (const value of Object.values(holder)) {
          // The prototype, not a property: a Postgres store's `db` refuses every property read.
          if (typeof value !== 'object' || value === null) continue
          const name = Object.getPrototypeOf(value)?.constructor?.name ?? ''
          if (!name.endsWith('Repository') || repositories.has(name)) continue
          repositories.set(name, value)
          if (depth > 0) collect(value, depth - 1)
        }
      }
      collect(store, 2)
      const missing = declared
        .filter(({ owner, field }) => typeof repositories.get(owner)?.[field] !== 'function')
        .map(({ owner, field }) => `${owner}.${field}`)
      expect(missing).toEqual([])
    } finally {
      await stores.close()
      await bare.close()
    }
  })
})
