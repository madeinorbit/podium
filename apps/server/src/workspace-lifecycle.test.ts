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
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from './store'
import { WorkspaceSuspendedError } from './store/executor/errors'
import { systemWriteQueries } from './store/executor/sync-drizzle'
import { openTestStore } from './test-support/open-test-store'
import { connectPgTest, testStoreEngine } from './test-support/pg-test-database'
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
