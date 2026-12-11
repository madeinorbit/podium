/**
 * ONE WORKSPACE RELEASED, ONE WORKSPACE UNHEALTHY [POD-8089, design POD-8084 3.5, 4.3, 7].
 *
 * A process that serves many workspaces drops one at a time: `releaseWorkspace` ends that
 * workspace's store and a later open makes a fresh one. A failed commit application marks
 * only its workspace unhealthy, and `effectsSettled()` of a workspace waits for that
 * workspace's effects only. Both engines.
 */

import { createIdentityCore, sweepIdentityExpiry } from '@podium/identity'
import { asMachineId, asWorkspaceId, newMemberId, type WorkspaceId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { type SessionStore, StoreDatabase } from '../store'
import {
  clonePgTestDatabase,
  closeBeforeDrop,
  testStoreEngine,
} from '../test-support/pg-test-database'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { StoreUnhealthyError } from './executor/errors'
import { applyAfterCommit } from './executor/executor'
import type { StatementObservation } from './executor/statement-probe'

const WS_A = asWorkspaceId('ws_a')
const WS_B = asWorkspaceId('ws_b')

const opened: SessionStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

/** A database booted for `ws_boot`, with A and B provisioned and open. */
async function threeWorkspaces(): Promise<readonly [SessionStore, SessionStore, SessionStore]> {
  const stores = await openWorkspaceStores(['ws_boot', 'ws_a', 'ws_b'])
  opened.push(stores[0])
  return stores
}

/** One write of `store`'s workspace: a change-log row in its own transaction. */
async function write(store: SessionStore, entityId = 'i1'): Promise<void> {
  await store.transact(
    async () =>
      await store.sync.appendChanges(
        [{ entity: 'issueProjection', entityId, op: 'upsert', payload: '{}' }],
        Date.now(),
      ),
  )
}

/** One read of `store`'s workspace, a statement outside any transaction. */
async function read(store: SessionStore): Promise<number> {
  return (await store.sync.readFeedState()).headSeq
}

/**
 * `attempt` was refused because its workspace (or the whole handle) is unhealthy. A
 * statement's refusal reaches the caller wrapped by Drizzle, so the chain is searched.
 */
async function expectUnhealthy(attempt: Promise<unknown>): Promise<void> {
  const error = await attempt.then(
    () => undefined,
    (failure: unknown) => failure,
  )
  for (let at: unknown = error, depth = 0; depth < 8; depth++) {
    if (at instanceof StoreUnhealthyError) return
    if (!(at instanceof Error)) break
    at = at.cause
  }
  throw new Error(`expected a StoreUnhealthyError, got ${String(error)}`)
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Whether `promise` settles within a few turns of the event loop. */
async function settlesSoon(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  void promise.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    },
  )
  for (let i = 0; i < 20 && !settled; i++)
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  return settled
}

/**
 * Count the listeners stores hold on `database.onForeignCommit`, the one subscription a
 * workspace's store makes on the database (store.ts, `forgetForeignWrites`).
 */
function countForeignCommitListeners(database: StoreDatabase): { live(): number } {
  let live = 0
  const subscribe = database.onForeignCommit.bind(database)
  database.onForeignCommit = (listener) => {
    live++
    const off = subscribe(listener)
    let ended = false
    return () => {
      if (!ended) {
        ended = true
        live--
      }
      off()
    }
  }
  return { live: () => live }
}

describe('StoreDatabase.releaseWorkspace', () => {
  it("drops the workspace's store, and a later open makes a fresh one that works", async () => {
    const [boot, a, b] = await threeWorkspaces()
    const database = boot.database
    // The test file's store keeps its rows between tests: counts are relative.
    const startA = await read(a)
    const startB = await read(b)
    await write(a)
    await database.releaseWorkspace(WS_A)
    expect(database.workspaceDiagnostics.stores).toBe(2)

    const again = await database.workspace(WS_A)
    expect(again).not.toBe(a)
    expect(again.workspaceId).toBe(WS_A)
    expect(await read(again)).toBe(startA + 1)
    await write(again, 'i2')
    expect(await read(again)).toBe(startA + 2)
    // The other workspaces never noticed.
    expect(await database.workspace(WS_B)).toBe(b)
    await write(b)
    expect(await read(b)).toBe(startB + 1)
    // Releasing a workspace that is not open does nothing.
    await database.releaseWorkspace(asWorkspaceId('ws_not_open'))
  })

  it('waits for the workspace effects in flight and writes its grouped event appends', async () => {
    const [boot, a] = await threeWorkspaces()
    const slow = deferred()
    a.effect(async () => await slow.promise, 'test:slow')
    const releasing = boot.database.releaseWorkspace(WS_A)
    expect(await settlesSoon(releasing)).toBe(false)
    slow.resolve()
    await releasing
    expect(boot.database.workspaceDiagnostics).toMatchObject({
      stores: 2,
      releasing: 0,
      workspacesWithEffects: 0,
    })
  })

  it('an open during a release waits for it and gets a fresh store', async () => {
    const [boot, a] = await threeWorkspaces()
    const start = await read(a)
    const slow = deferred()
    a.effect(async () => await slow.promise, 'test:slow')
    const releasing = boot.database.releaseWorkspace(WS_A)
    const opening = boot.database.workspace(WS_A)
    expect(await settlesSoon(opening)).toBe(false)
    slow.resolve()
    await releasing
    const fresh = await opening
    expect(fresh).not.toBe(a)
    expect(await read(fresh)).toBe(start)
  })

  it('loads and releases 300 workspaces in turn and is back where it started', {
    timeout: 300_000,
  }, async () => {
    const [boot] = await threeWorkspaces()
    const database = boot.database
    const listeners = countForeignCommitListeners(database)
    await database.effectsSettled()
    const before = database.workspaceDiagnostics
    const ids: WorkspaceId[] = []
    for (let i = 0; i < 300; i++) ids.push(asWorkspaceId(`ws_many_${i}`))
    for (const id of ids) await database.provisionWorkspace(id)
    for (const id of ids) {
      const store = await database.workspace(id)
      await write(store)
      await database.releaseWorkspace(id)
      expect(listeners.live()).toBe(0)
    }
    expect(database.workspaceDiagnostics).toEqual(before)
    expect(listeners.live()).toBe(0)
    // Every workspace still opens fresh and kept what it wrote.
    const last = await database.workspace(ids[299] as WorkspaceId)
    expect(await read(last)).toBeGreaterThan(0)
  })
})

describe('health per workspace', () => {
  it('refuses identity root reads and writes of the unhealthy workspace while another identity keeps working', async () => {
    const [boot, a, b] = await threeWorkspaces()
    const identity = async (store: SessionStore) =>
      await createIdentityCore({
        database: store.identityDatabase(),
        secret: 'workspace-root-identity-test-secret-0123456789',
        loginMethods: { password: true },
        mail: null,
        selfSignUp: false,
        accounts: 'local',
        hosts: { kind: 'self-hosted' },
        sameMachine: null,
        rateLimit: { storage: 'memory' },
        newMemberId,
      })
    const identityA = await identity(a)
    const identityB = await identity(b)
    const dbA = a.identityDatabase().db
    expect(a.identityDatabase().db).toBe(dbA)
    expect(b.identityDatabase().db).not.toBe(dbA)
    const account = await identityA.accounts.create({ name: 'Root statement member' })
    const facts = { scheme: 'https' as const, sameMachine: false, clientAddress: null }
    const signIn = await identityA.deviceSignIns.create(
      account.id,
      { kind: 'phone' },
      'bearer',
      facts,
    )
    // Warm both package statements before the failure: their cached prepared queries
    // must keep A's workspace on later executions outside a transaction.
    expect((await identityA.accounts.get(account.id))?.id).toBe(account.id)
    expect(await identityA.deviceSignIns.revoke('missing-root-sign-in')).toMatchObject({
      revoked: false,
    })

    await expect(
      a.transact(async () => {
        applyAfterCommit(() => {
          throw new Error('the identity workspace projection broke')
        }, 'test:identity-workspace-unhealthy')
      }),
    ).rejects.toBeInstanceOf(StoreUnhealthyError)

    await expectUnhealthy(identityA.accounts.get(account.id))
    await expectUnhealthy(identityA.deviceSignIns.revoke(signIn.deviceSignInId))
    // The sign-in library's own root statement uses the same workspace-bound client.
    await expectUnhealthy(
      identityA.deviceSignIns.create(account.id, { kind: 'phone' }, 'bearer', facts),
    )

    expect((await identityB.accounts.get(account.id))?.id).toBe(account.id)
    expect(
      (await identityB.deviceSignIns.listForAccount(account.id)).map((row) => row.id),
    ).toContain(signIn.deviceSignInId)
    expect(await identityB.deviceSignIns.revoke(signIn.deviceSignInId)).toMatchObject({
      revoked: true,
    })
    const other = await identityB.deviceSignIns.create(
      account.id,
      { kind: 'phone' },
      'bearer',
      facts,
    )
    expect(
      (await identityB.deviceSignIns.listForAccount(account.id)).map((row) => row.id),
    ).toContain(other.deviceSignInId)
    // Account-level expiry is intentionally global, and still runs while A is sick.
    await sweepIdentityExpiry(boot.database.identityCodesDatabase(), { now: new Date(), limit: 1 })
    expect(boot.database.workspaceHealthy(WS_B)).toBe(true)

    await boot.database.releaseWorkspace(WS_A)
    const fresh = await boot.database.workspace(WS_A)
    expect(fresh.identityDatabase().db).not.toBe(dbA)
    expect((await (await identity(fresh)).accounts.get(account.id))?.id).toBe(account.id)
  })

  it('refuses only the workspace whose commit application failed, until it is released', async () => {
    const [boot, a, b] = await threeWorkspaces()
    const database = boot.database
    const marked: WorkspaceId[] = []
    database.onWorkspaceUnhealthy((id) => marked.push(id))
    const startA = await read(a)
    const startB = await read(b)
    const startBoot = await read(boot)

    const failing = a.transact(async () => {
      await a.sync.appendChanges(
        [{ entity: 'issueProjection', entityId: 'i1', op: 'upsert', payload: '{}' }],
        Date.now(),
      )
      applyAfterCommit(() => {
        throw new Error('the projection broke')
      }, 'test:failing-application')
    })
    await expect(failing).rejects.toBeInstanceOf(StoreUnhealthyError)
    await expect(failing).rejects.toMatchObject({ committed: true })
    expect(marked).toEqual([WS_A])
    expect(database.workspaceHealthy(WS_A)).toBe(false)

    // Workspace B reads and writes as before, and so does the install's global work.
    await write(b)
    expect(await read(b)).toBe(startB + 1)
    await database.provisionWorkspace(asWorkspaceId('ws_after'))
    expect(await read(boot)).toBe(startBoot)

    // A's statements are refused: a transaction, a root read, a transaction by context.
    await expect(write(a, 'i2')).rejects.toBeInstanceOf(StoreUnhealthyError)
    await expectUnhealthy(read(a))
    await expect(
      a.database.transactFor({ kind: 'workspace', workspaceId: WS_A }, async () => 1),
    ).rejects.toBeInstanceOf(StoreUnhealthyError)
    // Told once.
    expect(marked).toEqual([WS_A])

    await database.releaseWorkspace(WS_A)
    expect(database.workspaceHealthy(WS_A)).toBe(true)
    const fresh = await database.workspace(WS_A)
    // The failed transaction committed: its row is there.
    expect(await read(fresh)).toBe(startA + 1)
    await write(fresh, 'i2')
    expect(await read(fresh)).toBe(startA + 2)
    expect(database.workspaceDiagnostics.unhealthyWorkspaces).toBe(0)
  })

  it('a failed commit application of work that names no workspace still stops the whole handle', async () => {
    const [boot, a] = await threeWorkspaces()
    const failing = boot.database.queries.createOrJoinTransaction(async () => {
      applyAfterCommit(() => {
        throw new Error('the install projection broke')
      }, 'test:global-application')
    })
    await expect(failing).rejects.toBeInstanceOf(StoreUnhealthyError)
    await expectUnhealthy(read(a))
    await expectUnhealthy(read(boot))
  })
})

describe("a workspace's effectsSettled", () => {
  it('settles while another workspace has a slow after-commit effect in flight', async () => {
    const [, a, b] = await threeWorkspaces()
    const slow = deferred()
    // B's slow effect, registered in B's transaction; A's own effect, outside one.
    await b.transact(async () => {
      await b.sync.appendChanges(
        [{ entity: 'issueProjection', entityId: 'i1', op: 'upsert', payload: '{}' }],
        Date.now(),
      )
      b.effect(async () => await slow.promise, 'test:slow-b')
    })
    let ranA = false
    a.effect(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1))
      ranA = true
    }, 'test:quick-a')
    await write(a)

    await a.effectsSettled()
    expect(ranA).toBe(true)
    const settledB = b.effectsSettled()
    expect(await settlesSoon(settledB)).toBe(false)
    slow.resolve()
    await settledB
  })
})

describe.runIf(testStoreEngine() === 'pg')(
  'a Postgres StoreDatabase opened with no boot workspace',
  () => {
    async function openProbed(
      bootWorkspace: WorkspaceId | undefined,
    ): Promise<{ database: StoreDatabase; statements: string[] }> {
      const clone = await clonePgTestDatabase()
      const statements: string[] = []
      const database = await StoreDatabase.open(
        clone.url,
        { id: asMachineId('m_boot_probe') },
        {
          ...(bootWorkspace === undefined ? {} : { bootWorkspace }),
          poolSize: 3,
          bootStatementProbe: (observation: StatementObservation) => {
            statements.push(observation.sql)
          },
        },
      )
      closeBeforeDrop(clone.name, async () => await database.close())
      return { database, statements }
    }

    const provisions = (sql: string) => /insert into "(sync_feed|jobs)"/i.test(sql)
    const readsSettings = (sql: string) => /^\s*select\b[\s\S]*\bfrom "workspace_meta"/i.test(sql)

    it('provisions nothing and reads no settings row', async () => {
      // The probe sees the boot: with a boot workspace it provisions and reads its settings.
      const booted = await openProbed(asWorkspaceId('ws_probe_boot'))
      expect(booted.statements.some(provisions)).toBe(true)
      expect(booted.statements.some(readsSettings)).toBe(true)
      await booted.database.close()

      const { database, statements } = await openProbed(undefined)
      expect(statements.filter(provisions)).toEqual([])
      expect(statements.filter(readsSettings)).toEqual([])
      expect(database.searchIndexEnabled).toBe(false)
      expect(database.workspaceDiagnostics.stores).toBe(0)
      // A workspace opens on demand once someone provisioned it.
      await database.provisionWorkspace(WS_A)
      const a = await database.workspace(WS_A)
      await write(a)
      expect(await read(a)).toBe(1)
      await database.close()
    })
  },
)
