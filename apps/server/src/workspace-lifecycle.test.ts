/**
 * THE WORKSPACE LIFECYCLE (POD-8490): provisioning records a workspace once; a suspension
 * refuses every write of its workspace and no other's, from the moment it commits, and a lift
 * gives them back; a system write passes a suspended workspace's lock. On the run's engine: the
 * `server-store-pg` leg runs this file on Postgres, the store shard on SQLite.
 *
 * The cross-process wake-up is `store/workspace-wake-up.test.ts`; the operator routes'
 * answers `operator-routes.test.ts`; who may import the system write pass
 * `workspace-lifecycle-system-write.test.ts`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createJobKinds, NO_PAYLOAD } from './modules/jobs/kinds'
import { JobRunner } from './modules/jobs/runner'
import type { SessionStore } from './store'
import { WorkspaceSuspendedError } from './store/executor/errors'
import { systemWriteQueries } from './store/executor/sync-drizzle'
import { WorkspaceUsageStatements } from './store/workspace-usage'
import { openTestStore } from './test-support/open-test-store'
import { connectPgTest, testStoreEngine } from './test-support/pg-test-database'
import { countStatements } from './test-support/statement-count'
import { openWorkspaceStores } from './test-support/workspace-stores'
import { LifecycleRefusal, systemWrite, type WorkspaceLifecycle } from './workspace-lifecycle'

const engine = testStoreEngine()
const opened: SessionStore[] = []
const directory = mkdtempSync(join(tmpdir(), 'workspace-lifecycle-'))

afterEach(async () => {
  for (const store of opened.splice(0).reverse()) await store.close()
})
afterAll(() => rmSync(directory, { recursive: true, force: true }))

async function storeOf(workspace?: string): Promise<SessionStore> {
  const store = await openTestStore(':memory:', undefined, undefined, {
    workspace: workspace === undefined ? undefined : asWorkspaceId(workspace),
  })
  opened.push(store)
  await store.database.workspaceLifecycle.provision(store.workspaceId)
  return store
}

/**
 * The holder, the suspension and the waiter of the lock test, each in a process of its own.
 * On Postgres a process queues the writes of one workspace in its scheduler before they reach
 * the database's lock, so the three are three stores on one database, and each waits at the
 * lock. On SQLite the process's writer queue is the lock: one store plays all three.
 */
async function processesOf(workspace: string): Promise<[SessionStore, SessionStore, SessionStore]> {
  if (engine !== 'pg') {
    const store = await storeOf(workspace)
    return [store, store, store]
  }
  const path = join(directory, `${workspace}.db`)
  const stores: SessionStore[] = []
  for (let i = 0; i < 3; i++) {
    const store = await openTestStore(path, undefined, undefined, {
      workspace: asWorkspaceId(workspace),
    })
    opened.push(store)
    stores.push(store)
  }
  const [holder, suspender, waiter] = stores as [SessionStore, SessionStore, SessionStore]
  await holder.database.workspaceLifecycle.provision(holder.workspaceId)
  return [holder, suspender, waiter]
}

let entities = 0

/** One synced write of `store`'s workspace in its own write transaction. */
async function write(store: SessionStore, during?: () => Promise<void>): Promise<void> {
  await store.transact(async () => {
    await store.sync.appendChanges(
      [{ entity: 'agentProfile', entityId: `ap_${++entities}`, op: 'upsert', payload: '{}' }],
      Date.now(),
    )
    await during?.()
  })
}

const suspend = (lifecycle: WorkspaceLifecycle, id: WorkspaceId, kind: 'abuse' | 'billing') =>
  lifecycle.suspend(id, { kind, level: 'suspended', reason: `${kind} test`, by: 'test' })

/** Rows of the store's database, by plain SQL on either engine. */
async function rowsOf(store: SessionStore, query: string): Promise<Record<string, unknown>[]> {
  return (await store.database.queries.rootDb.all(sql.raw(query))) as Record<string, unknown>[]
}

function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

/**
 * Wait until `count` transactions of the store's database wait on a row lock: the order the
 * lock grants them in is the order they queued in. On SQLite the writers queue in the process,
 * in call order, so a turn of the event loop puts each in place.
 */
async function lockWaiters(store: SessionStore, count: number): Promise<void> {
  if (engine !== 'pg') {
    await new Promise((resolve) => setTimeout(resolve, 50))
    return
  }
  const admin = connectPgTest(store.database.location)
  try {
    const deadline = Date.now() + 4_000
    for (;;) {
      const [row] = await admin.unsafe<{ waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      )
      if ((row?.waiting ?? 0) >= count) return
      if (Date.now() > deadline) throw new Error(`fewer than ${count} lock waiters`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  } finally {
    await admin.close()
  }
}

describe(`the workspace lifecycle (${engine})`, () => {
  it('provisioning twice leaves one state row and one provisioned event', async () => {
    const store = await storeOf('ws_lifecycle_twice')
    await store.database.workspaceLifecycle.provision(store.workspaceId)
    await store.database.provisionWorkspace(store.workspaceId)
    const id = store.workspaceId
    expect(
      await rowsOf(store, `SELECT workspace_id FROM workspace_state WHERE workspace_id = '${id}'`),
    ).toHaveLength(1)
    expect(
      await rowsOf(
        store,
        `SELECT event FROM workspace_lifecycle_events WHERE workspace_id = '${id}' AND event = 'provisioned'`,
      ),
    ).toHaveLength(1)
    expect(await store.database.workspaceLifecycle.stateOf(id)).toEqual({
      exists: true,
      deletedAt: null,
      suspensions: [],
      level: 'none',
    })
  })

  it('a writer waiting on the lock is refused once a suspend commits', async () => {
    const [holder, suspender, waiter] = await processesOf('ws_lifecycle_waiter')
    const held = gate()
    const inside = gate()
    try {
      // The first writer holds the workspace's lock until the test lets it go.
      const first = write(holder, async () => {
        inside.open()
        await held.opened
      })
      await inside.opened
      // The suspension waits for it, and a second writer waits behind the suspension.
      const suspended = suspend(
        suspender.database.workspaceLifecycle,
        suspender.workspaceId,
        'abuse',
      )
      await lockWaiters(holder, 1)
      const second = write(waiter).then(
        () => 'written',
        (error: unknown) => error,
      )
      await lockWaiters(holder, 2)
      held.open()
      // The writer that started first finishes; the suspension commits; the waiter is refused.
      await expect(first).resolves.toBeUndefined()
      await expect(suspended).resolves.toBe(true)
      const refused = await second
      expect(refused).toBeInstanceOf(WorkspaceSuspendedError)
      expect(refused).toMatchObject({ code: 'workspace_suspended', level: 'suspended' })
    } finally {
      held.open()
    }
  })

  it('refuses every write of a suspended workspace and allows them again after the lift', async () => {
    const store = await storeOf('ws_lifecycle_lift')
    const lifecycle = store.database.workspaceLifecycle
    await suspend(lifecycle, store.workspaceId, 'billing')
    await expect(write(store)).rejects.toBeInstanceOf(WorkspaceSuspendedError)
    // A single statement outside a transaction is refused as well.
    await expect(
      store.sync.appendChanges(
        [{ entity: 'agentProfile', entityId: 'ap_single', op: 'upsert', payload: '{}' }],
        Date.now(),
      ),
    ).rejects.toBeInstanceOf(WorkspaceSuspendedError)
    expect(await lifecycle.lift(store.workspaceId, 'billing', 'test')).toBe(true)
    await expect(write(store)).resolves.toBeUndefined()
    expect((await lifecycle.stateOf(store.workspaceId)).level).toBe('none')
  })

  it("lifting one of two kinds keeps the other's level", async () => {
    const store = await storeOf('ws_lifecycle_two_kinds')
    const lifecycle = store.database.workspaceLifecycle
    const id = store.workspaceId
    await lifecycle.suspend(id, { kind: 'billing', level: 'read_only', reason: 'r', by: 'test' })
    // Read-only alone refuses no write here: what it refuses is POD-8493's.
    await expect(write(store)).resolves.toBeUndefined()
    await suspend(lifecycle, id, 'abuse')
    expect((await lifecycle.stateOf(id)).level).toBe('suspended')
    await lifecycle.lift(id, 'abuse', 'test')
    const state = await lifecycle.stateOf(id)
    expect(state.level).toBe('read_only')
    expect(state.suspensions.map((row) => [row.kind, row.level])).toEqual([
      ['billing', 'read_only'],
    ])
    await expect(write(store)).resolves.toBeUndefined()
    // And the other way round: lifting the weaker kind keeps the stronger refusal.
    await suspend(lifecycle, id, 'abuse')
    await lifecycle.lift(id, 'billing', 'test')
    expect((await lifecycle.stateOf(id)).level).toBe('suspended')
    await expect(write(store)).rejects.toBeInstanceOf(WorkspaceSuspendedError)
  })

  it("a suspension of one workspace leaves another's writes alone", async () => {
    const [a, b] = await openWorkspaceStores(['ws_lifecycle_a', 'ws_lifecycle_b'])
    opened.push(a)
    await a.database.workspaceLifecycle.provision(a.workspaceId)
    await suspend(a.database.workspaceLifecycle, a.workspaceId, 'abuse')
    await expect(write(a)).rejects.toBeInstanceOf(WorkspaceSuspendedError)
    await expect(write(b)).resolves.toBeUndefined()
    const states = await a.database.workspaceLifecycle.statesOf([a.workspaceId, b.workspaceId])
    expect(states.get(a.workspaceId)?.level).toBe('suspended')
    expect(states.get(b.workspaceId)?.level).toBe('none')
  })

  it("a system write passes a suspended workspace's lock; a plain write is refused", async () => {
    const store = await storeOf('ws_lifecycle_system')
    await suspend(store.database.workspaceLifecycle, store.workspaceId, 'abuse')
    await expect(write(store)).rejects.toBeInstanceOf(WorkspaceSuspendedError)
    const system = systemWriteQueries(store.database.queries, store.workspaceId, systemWrite)
    await system.createOrJoinTransaction(async () => {
      await store.sync.appendChanges(
        [{ entity: 'agentProfile', entityId: 'ap_system', op: 'upsert', payload: '{}' }],
        Date.now(),
      )
    })
    expect(
      await rowsOf(
        store,
        `SELECT entity_id FROM changes WHERE workspace_id = '${store.workspaceId}' AND entity_id = 'ap_system'`,
      ),
    ).toHaveLength(1)
    await expect(write(store)).rejects.toBeInstanceOf(WorkspaceSuspendedError)
  })

  it('is idempotent, and records each change once', async () => {
    const store = await storeOf('ws_lifecycle_idempotent')
    const lifecycle = store.database.workspaceLifecycle
    const id = store.workspaceId
    expect(await suspend(lifecycle, id, 'abuse')).toBe(true)
    expect(await suspend(lifecycle, id, 'abuse')).toBe(false)
    expect(await lifecycle.lift(id, 'abuse', 'test')).toBe(true)
    expect(await lifecycle.lift(id, 'abuse', 'test')).toBe(false)
    expect(
      (
        await rowsOf(
          store,
          `SELECT event FROM workspace_lifecycle_events WHERE workspace_id = '${id}' ORDER BY at, event`,
        )
      ).map((row) => row.event),
    ).toEqual(['provisioned', 'suspended', 'suspension lifted'])
  })

  it('refuses the deleting level, a deleting row and a workspace never provisioned', async () => {
    const store = await storeOf('ws_lifecycle_refusals')
    const lifecycle = store.database.workspaceLifecycle
    const id = store.workspaceId
    await expect(
      lifecycle.suspend(id, {
        kind: 'deletion',
        level: 'deleting' as 'suspended',
        reason: 'r',
        by: 'test',
      }),
    ).rejects.toMatchObject({ code: 'suspension_invalid' })
    // The purge (POD-8495) sets `deleting`; a lift never clears it.
    await store.database.queries.rootDb.run(
      sql.raw(
        `INSERT INTO workspace_suspensions (workspace_id, kind, level, reason, set_by, set_at) VALUES ('${id}', 'deletion', 'deleting', 'purge', 'purge', 1)`,
      ),
    )
    await expect(lifecycle.lift(id, 'deletion', 'test')).rejects.toMatchObject({
      code: 'suspension_deleting',
    })
    const never = asWorkspaceId('ws_lifecycle_never')
    const refused = await suspend(lifecycle, never, 'abuse').catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(LifecycleRefusal)
    expect(refused).toMatchObject({ code: 'workspace_not_provisioned' })
    expect(await lifecycle.stateOf(never)).toEqual({
      exists: false,
      deletedAt: null,
      suspensions: [],
      level: 'none',
    })
  })
})

describe(`workspace deletion (${engine})`, () => {
  const request = { by: 'owner', graceMs: 0 }
  it('schedule is idempotent and cancellation lifts only deletion', async () => {
    const store = await storeOf('ws_delete')
    const { workspaceId: id, database } = store
    const lifecycle = database.workspaceLifecycle
    const notices: (number | null)[] = []
    lifecycle.onDeletionChange(async ({ dueAt }) => {
      notices.push(dueAt)
    })
    await suspend(lifecycle, id, 'billing')
    const scheduled = await countStatements(store, () =>
      lifecycle.scheduleDeletion(id, { ...request, graceMs: 86400000 }),
    )
    expect(scheduled.result).toBe(true)
    const [job] = await database.jobs.ofKind(id, 'workspace.purge')
    expect(job!.dueAt).toBeGreaterThan(Date.now())
    expect(await lifecycle.scheduleDeletion(id, request)).toBe(false)
    expect(await database.jobs.ofKind(id, 'workspace.purge')).toEqual([job])
    expect(await lifecycle.admission(id)).toEqual({
      refused: 'workspace_suspended',
      suspension: {
        kind: 'deletion',
        message: `Scheduled for deletion on ${new Date(job!.dueAt!).toISOString()}`,
      },
    })
    await expect(lifecycle.startPurge(id, job!.key)).rejects.toThrow('grace period')
    await expect(lifecycle.lift(id, 'deletion', 'operator')).rejects.toMatchObject({
      code: 'suspension_invalid',
    })
    const cancelled = await countStatements(store, () => lifecycle.cancelDeletion(id, 'operator'))
    expect(cancelled.result).toBe(true)
    expect(await lifecycle.cancelDeletion(id, 'operator')).toBe(false)
    expect(await database.jobs.ofKind(id, 'workspace.purge')).toEqual([])
    expect(await lifecycle.admission(id)).toMatchObject({ suspension: { kind: 'billing' } })
    expect(notices).toEqual([job!.dueAt, null])
    expect(
      await rowsOf(
        store,
        `SELECT event FROM workspace_lifecycle_events WHERE workspace_id = '${id}' AND event LIKE 'deletion %' ORDER BY event`,
      ),
    ).toEqual([{ event: 'deletion cancelled' }, { event: 'deletion scheduled' }])
    expect(scheduled.statements).toBe(6)
    expect(cancelled.statements).toBe(7)
  })

  it('a stale claim cannot start the next deletion and a started purge cannot be cancelled', async () => {
    const store = await storeOf('ws_reschedule')
    const { workspaceId: id, database } = store
    const lifecycle = database.workspaceLifecycle
    await lifecycle.scheduleDeletion(id, request)
    const [old] = await database.jobs.ofKind(id, 'workspace.purge')
    await lifecycle.cancelDeletion(id, 'owner')
    await lifecycle.scheduleDeletion(id, request)
    const [job] = await database.jobs.ofKind(id, 'workspace.purge')
    expect(await lifecycle.startPurge(id, old!.key)).toBe('cancelled')
    const started = await countStatements(store, () => lifecycle.startPurge(id, job!.key))
    expect(started.result).toBe('started')
    expect(await lifecycle.startPurge(id, job!.key)).toBe('resuming')
    await expect(lifecycle.cancelDeletion(id, 'owner')).rejects.toMatchObject({
      code: 'suspension_deleting',
    })
    await expect(lifecycle.scheduleDeletion(id, request)).rejects.toMatchObject({
      code: 'suspension_deleting',
    })
    expect(await lifecycle.admission(id)).toEqual({ refused: 'workspace_deleted' })
    expect(
      await rowsOf(
        store,
        `SELECT event FROM workspace_lifecycle_events WHERE workspace_id = '${id}' AND event = 'purge started'`,
      ),
    ).toHaveLength(1)
    expect(
      await rowsOf(
        store,
        `SELECT workspace_id FROM workspace_state WHERE workspace_id = '${id}' AND purge_started_at IS NOT NULL`,
      ),
    ).toHaveLength(1)
    expect(started.statements).toBe(7)
  })

  it('cancel and purge start never both succeed', async () => {
    const [store, worker] = await processesOf('ws_delete_race')
    const owner = store.database.workspaceLifecycle
    const purge = worker.database.workspaceLifecycle
    for (let i = 0; i < 50; i++) {
      const id = asWorkspaceId(`ws_delete_race_${i}`)
      await owner.provision(id)
      await owner.scheduleDeletion(id, request)
      const [job] = await store.database.jobs.ofKind(id, 'workspace.purge')
      const cancel = () =>
        owner.cancelDeletion(id, 'owner').catch((error: unknown) => {
          if (error instanceof LifecycleRefusal && error.code === 'suspension_deleting')
            return false
          throw error
        })
      const start = () => purge.startPurge(id, job!.key)
      const [cancelled, result] = await Promise.all(
        i % 2 ? [cancel(), start()] : [start(), cancel()].reverse(),
      )
      expect([cancelled, result]).toEqual(cancelled ? [true, 'cancelled'] : [false, 'started'])
      expect((await owner.stateOf(id)).level).toBe(cancelled ? 'none' : 'deleting')
      expect(await store.database.jobs.ofKind(id, 'workspace.purge')).toHaveLength(
        cancelled ? 0 : 1,
      )
    }
  }, 60000)
})

describe(`a suspended workspace in the hosts and the job queue (POD-8491, ${engine})`, () => {
  const due = (store: SessionStore, kind: string, workspace: string) =>
    store.database.jobs.schedule({
      workspace: workspace as never,
      kind,
      key: '',
      lane: 'worker',
      dueAt: 0,
      payloadJson: null,
    })
  const plain = 'test.suspension-plain'
  const anytime = 'test.suspension-anytime'

  it("answers a host's admission from the state: suspended with the kind, deleted, or served", async () => {
    const store = await storeOf('ws_admission_a')
    const lifecycle = store.database.workspaceLifecycle
    const id = store.workspaceId
    expect(await lifecycle.admission(id)).toBe(true)
    await lifecycle.suspend(id, { kind: 'billing', level: 'read_only', reason: 'r', by: 'test' })
    // Read-only is POD-8493's: the hosts still load it.
    expect(await lifecycle.admission(id)).toBe(true)
    await lifecycle.suspend(id, { kind: 'abuse', level: 'suspended', reason: 'spam', by: 'test' })
    expect(await lifecycle.admission(id)).toEqual({
      refused: 'workspace_suspended',
      suspension: { kind: 'abuse', message: 'spam' },
    })
    await store.database.queries.rootDb.run(
      sql.raw(
        `INSERT INTO workspace_suspensions (workspace_id, kind, level, reason, set_by, set_at) VALUES ('${id}', 'deletion', 'deleting', 'purge', 'purge', 1)`,
      ),
    )
    expect(await lifecycle.admission(id)).toEqual({ refused: 'workspace_deleted' })
    expect(await lifecycle.admission(asWorkspaceId('ws_admission_nobody'))).toBe(false)
  })

  it("passes over a suspended workspace's due rows, keeps the install's and the flagged kinds', and the lift brings them back", async () => {
    const [a, b] = await openWorkspaceStores(['ws_jobs_suspended_a', 'ws_jobs_suspended_b'])
    opened.push(a)
    const jobs = a.database.jobs
    const A = a.workspaceId
    const B = b.workspaceId
    for (const [kind, workspace] of [
      [plain, A],
      [anytime, A],
      [plain, B],
      [plain, ''],
    ] as const)
      await due(a, kind, workspace)
    await suspend(a.database.workspaceLifecycle, A, 'billing')
    const ours = (rows: readonly { kind: string; workspaceId: string }[]) =>
      rows
        .filter((row) => row.kind === plain || row.kind === anytime)
        .map((row) => `${row.workspaceId || 'install'} ${row.kind}`)
        .sort()
    const expected = [`${A} ${anytime}`, `${B} ${plain}`, `install ${plain}`].sort()
    expect(ours(await jobs.due('worker', 100, undefined, [], [anytime]))).toEqual(expected)
    expect(ours(await jobs.due('worker', 100, [A, B, ''], [], [anytime]))).toEqual(expected)
    // Without the flag, A's row of that kind waits too.
    expect(ours(await jobs.due('worker', 100, [A], [], []))).toEqual([])
    // The look-ahead and the lag see none of A's waiting rows.
    expect((await jobs.nextDue('worker', [A], [])).dueAt).toBeNull()
    expect(
      (await jobs.lag('worker', [A], [])).filter(
        (row) => row.kind === plain || row.kind === anytime,
      ),
    ).toEqual([])
    await a.database.workspaceLifecycle.lift(A, 'billing', 'test')
    expect(ours(await jobs.due('worker', 100, [A], [], []))).toEqual(
      [`${A} ${anytime}`, `${A} ${plain}`].sort(),
    )
    expect((await jobs.nextDue('worker', [A], [])).dueAt).not.toBeNull()
  })

  it('names workspace_suspensions in the due scan, the look-ahead and the lag', () => {
    const source = readFileSync(join(__dirname, 'store/jobs.ts'), 'utf8')
    const filter = source.slice(source.indexOf('function notSuspended('))
    expect(filter.slice(0, filter.indexOf('\n}\n'))).toContain('t.workspaceSuspensions')
    // Each statement's body, up to the next definition, applies the filter.
    for (const name of [
      'dueScan',
      'dueScanOfSet',
      'lagOfLane',
      'lagOfSet',
      'nextDueOfLane',
      'nextDueOfSet',
    ]) {
      const body = source.slice(source.indexOf(`const ${name} = preparedGlobal(`))
      const end = body.indexOf('\nconst ', 1)
      expect(body.slice(0, end), name).toContain('notSuspended(db, t,')
    }
  })

  /** Postpone every due row of `workspaces` a fixture seeded, so only a test's own rows are due. */
  async function onlyOwnRowsDue(store: SessionStore, workspaces: readonly string[]) {
    for (const row of await store.database.jobs.due('worker', 500, [...workspaces, ''])) {
      if (row.kind === plain || row.kind === anytime) continue
      const claimed = await store.database.jobs.claim({
        workspace: row.workspaceId,
        kind: row.kind,
        key: row.key,
        lane: 'worker',
        holder: 'fixture',
        holdMs: 1_000,
      })
      if (claimed)
        await store.database.jobs.finish(
          {
            workspaceId: row.workspaceId,
            kind: row.kind,
            key: row.key,
            holder: 'fixture',
            attempt: claimed.attempt,
          },
          { kind: 'again', delayMs: 86_400_000 },
        )
    }
  }

  it('a sleeping runner stays asleep over a suspended workspace, and runs its row within 2 s of the lift', async () => {
    const [a, b] = await openWorkspaceStores(['ws_jobs_sleep_a', 'ws_jobs_sleep_b'])
    opened.push(a)
    const kinds = createJobKinds(new Map())
    const ran: string[] = []
    kinds.define({
      kind: plain,
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async (ctx) => {
        ran.push(String(ctx.workspaceId))
        return 'done'
      },
    })
    const A = a.workspaceId
    const B = b.workspaceId
    await onlyOwnRowsDue(a, [A, B])
    await suspend(a.database.workspaceLifecycle, A, 'abuse')
    await due(a, plain, A)
    const runner = new JobRunner({
      database: a.database,
      kinds,
      lane: 'worker',
      sleepUntilDue: true,
      pollMs: 60_000,
      workspaces: () => [A, B],
    })
    runner.start()
    try {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const scans = runner.diagnostics().scans
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      expect(runner.diagnostics().scans).toBe(scans)
      expect(ran).toEqual([])
      // B is untouched: its row runs at once while A sleeps.
      await due(a, plain, B)
      a.database.wakeUps.publishJob(B)
      await waitFor(() => ran.includes(String(B)), 2_000, "B's row")
      const lifted = Date.now()
      await a.database.workspaceLifecycle.lift(A, 'abuse', 'test')
      await waitFor(() => ran.includes(String(A)), 2_000, "A's row after the lift")
      expect(Date.now() - lifted).toBeLessThan(2_000)
    } finally {
      await runner.close(0)
    }
  }, 20_000)

  it('a flagged kind runs and writes while its workspace is suspended; a plain run that is refused backs off, never parks', async () => {
    const store = await storeOf('ws_jobs_flagged')
    const id = store.workspaceId
    const kinds = createJobKinds(new Map())
    kinds.define({
      kind: anytime,
      payload: NO_PAYLOAD,
      maxItems: 1,
      runsWhileSuspended: true,
      run: async (ctx) => {
        // No store is held for it: it writes by the workspace's id, as a system write.
        expect(ctx.store).toBeUndefined()
        const system = systemWriteQueries(ctx.database.queries, id, systemWrite)
        return await system.createOrJoinTransaction(
          async () =>
            await ctx.commit(async () => {
              await new WorkspaceUsageStatements(ctx.database.queries.db).measured(
                id,
                1,
                2,
                0,
                new Date().toISOString(),
              )
            }, 'done'),
        )
      },
    })
    kinds.define({
      kind: plain,
      payload: NO_PAYLOAD,
      maxItems: 1,
      retry: { limit: 1 },
      run: async (ctx) =>
        await ctx.commit(async () => {
          await ctx.store?.sync.appendChanges(
            [{ entity: 'agentProfile', entityId: 'ap_plain_job', op: 'upsert', payload: '{}' }],
            Date.now(),
          )
        }, 'done'),
    })
    await suspend(store.database.workspaceLifecycle, id, 'billing')
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      pollMs: 60_000,
    })
    try {
      await due(store, anytime, id)
      expect((await runner.runNow(anytime, id))?.outcome).toBe('done')
      expect(
        await rowsOf(
          store,
          `SELECT stored_row_bytes FROM workspace_usage WHERE workspace_id = '${id}'`,
        ),
      ).toHaveLength(1)
      // A run already in progress when the suspension landed: its write is refused, and the row
      // backs off with its attempts reset, at its retry limit of 1 included.
      await due(store, plain, id)
      const refused = await runner.runNow(plain, id)
      expect(refused?.outcome).toBe('failed')
      expect(refused?.error).toMatch(/suspended/)
      const row = await store.database.jobs.get(id, plain, '')
      expect(row?.parkedAt ?? null).toBeNull()
      expect(row?.dueAt).not.toBeNull()
    } finally {
      await runner.close(0)
    }
  })
})

async function waitFor(check: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
