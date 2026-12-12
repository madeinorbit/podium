/** A hosted identity core outlives each data load and each background job's store. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIdentityCore, type IdentityCore, type WorkspaceIdentity } from '@podium/identity'
import { asUserId, asWorkspaceId, newMemberId, type WorkspaceId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type BackgroundWorker, startBackgroundWorker } from './background-worker'
import { IDENTITY_MEMBERSHIP_CATCH_UP } from './identity/change-notice-refs'
import type { IdentitySeamDeps } from './identity/server-identity'
import { scheduleJob } from './modules/jobs/schedule'
import { SessionRegistry } from './relay'
import { startServer } from './server'
import { DATABASE_URL_ENV, type SessionStore } from './store'
import { openTestStore, testStoreLocation } from './test-support/open-test-store'

const A = asWorkspaceId('ws_identity_load_a')
const B = asWorkspaceId('ws_identity_load_b')

describe('hosted identity binding lifetimes', () => {
  let stateDir: string
  let location: string
  let identityStore: SessionStore
  let core: IdentityCore
  let server: Awaited<ReturnType<typeof startServer>> | undefined
  let worker: BackgroundWorker | undefined
  let prior: Record<string, string | undefined>
  const members = new Map<WorkspaceId, { memberId: string; accountId: string }>()
  const openings: {
    id: WorkspaceId
    deps: IdentitySeamDeps
    identity: WorkspaceIdentity
  }[] = []
  const workspaces = {
    identity: (id: WorkspaceId) => (deps: IdentitySeamDeps) => {
      const identity = core.workspace(id, {
        rows: deps.memberRows,
        cursor: deps.appliedCursor,
        sameDatabase: false,
      })
      vi.spyOn(identity, 'release')
      openings.push({ id, deps, identity })
      return identity
    },
  }

  beforeEach(async () => {
    prior = Object.fromEntries(
      ['PODIUM_STATE_DIR', DATABASE_URL_ENV, 'PODIUM_DEVELOPMENT'].map((key) => [
        key,
        process.env[key],
      ]),
    )
    stateDir = mkdtempSync(join(tmpdir(), 'podium-identity-lifecycle-'))
    process.env.PODIUM_STATE_DIR = stateDir
    process.env.PODIUM_DEVELOPMENT = '1'
    openings.length = 0
    members.clear()
    const path = join(stateDir, 'podium.db')
    const seed = await openTestStore(path, null)
    try {
      location = await testStoreLocation(path)
      for (const id of [A, B]) await seed.database.provisionWorkspace(id)
      // The store image seeds housekeeping jobs. Keep them out of this identity-only run.
      for (const row of await seed.database.jobs.due('worker', 100)) {
        const claimed = await seed.database.jobs.claim({
          workspace: row.workspaceId,
          kind: row.kind,
          key: row.key,
          lane: 'worker',
          holder: 'identity-fixture',
          holdMs: 1_000,
        })
        if (claimed)
          await seed.database.jobs.finish(
            {
              workspaceId: row.workspaceId,
              kind: row.kind,
              key: row.key,
              holder: 'identity-fixture',
              attempt: claimed.attempt,
            },
            { kind: 'again', delayMs: 86_400_000 },
          )
      }
    } finally {
      await seed.close()
    }
    if (location.startsWith('postgres')) process.env[DATABASE_URL_ENV] = location
    else delete process.env[DATABASE_URL_ENV]
    identityStore = await openTestStore(':memory:', null)
    core = await createIdentityCore({
      database: identityStore.identityDatabase(),
      secret: 'test-hosted-identity-secret-with-no-production-use',
      loginMethods: { password: true },
      mail: null,
      selfSignUp: false,
      accounts: 'local',
      hosts: { kind: 'self-hosted' },
      sameMachine: null,
      rateLimit: { storage: 'memory' },
      newMemberId,
    })
    for (const id of [A, B]) {
      // The control plane writes memberships without a workspace's member-row store loaded.
      const control = core.workspace(id, { rows: { write: async () => {} }, sameDatabase: true })
      try {
        const member = await control.memberships.adopt({
          by: 'setup',
          role: 'admin',
          status: 'active',
          account: { kind: 'new', name: id },
        })
        if (!member.account) throw new Error('an active member needs an account')
        members.set(id, { memberId: member.memberId, accountId: member.account.id })
      } finally {
        control.release()
      }
    }
  })

  afterEach(async () => {
    await worker?.close()
    worker = undefined
    await server?.close()
    server = undefined
    await identityStore?.close()
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(stateDir, { recursive: true, force: true })
  })

  function member(id: WorkspaceId) {
    const found = members.get(id)
    if (!found) throw new Error(`no seeded member for ${id}`)
    return found
  }

  async function boot(roles: readonly string[], extra: Parameters<typeof startServer>[0] = {}) {
    server = await startServer({
      port: 0,
      mode: 'hosted',
      roles,
      skipSyncWorkerForTests: true,
      idleDropMs: 0,
      workspaces,
      ...extra,
    })
    return server
  }

  it('load, drop, load binds the fresh store and catches up changes made while unloaded', async () => {
    const registries = SessionRegistry.constructed
    const handle = await boot(['api'])
    const first = await handle.hosts.data.acquire(A, 'request')
    const oldStore = first.workspace.store
    expect(await oldStore.users.get(asUserId(member(A).memberId))).toMatchObject({ displayName: A })
    first.release()
    await handle.hosts.data.drain(A, 'moved')
    expect(openings[0]?.identity.release).toHaveBeenCalledOnce()
    await core.accounts.updateProfile(member(A).accountId, { name: 'Changed while unloaded' })
    const next = await handle.hosts.data.acquire(A, 'request')
    try {
      expect(next.workspace.store).not.toBe(oldStore)
      expect(await next.workspace.store.users.get(asUserId(member(A).memberId))).toMatchObject({
        displayName: 'Changed while unloaded',
      })
      await core.accounts.updateProfile(member(A).accountId, { name: 'Changed after reload' })
      await next.workspace.identity.workspace.catchUp()
      expect(await next.workspace.store.users.get(asUserId(member(A).memberId))).toMatchObject({
        displayName: 'Changed after reload',
      })
      expect(openings[1]?.deps.memberRows).not.toBe(openings[0]?.deps.memberRows)
      expect(handle.hosts.live).toBeUndefined()
      expect(SessionRegistry.constructed).toBe(registries)
      expect(handle.jobs().runners.some((runner) => runner.lane === 'identity')).toBe(false)
    } finally {
      next.release()
    }
  })

  it('a failed data load releases its binding before another load', async () => {
    let fail = true
    const handle = await boot(['api'], {
      failedLoadBackoffMs: 0,
      plugins: [
        {
          name: 'fail-one-load',
          register: () => {},
          onWorkspace: () => {
            if (fail) throw new Error('this workspace load fails')
          },
        },
      ],
    })
    await expect(handle.hosts.data.acquire(A, 'request')).rejects.toThrow()
    expect(openings[0]?.identity.release).toHaveBeenCalled()
    await core.accounts.updateProfile(member(A).accountId, { name: 'After a failed load' })
    fail = false
    const held = await handle.hosts.data.acquire(A, 'request')
    try {
      expect(await held.workspace.store.users.get(asUserId(member(A).memberId))).toMatchObject({
        displayName: 'After a failed load',
      })
    } finally {
      held.release()
    }
  })

  it('a worker-role process with workspaces runs identity jobs and releases each data load', async () => {
    const registries = SessionRegistry.constructed
    const handle = await boot(['worker'])
    await vi.waitFor(() => expect(handle.started()).toContain('worker.identityChanges'), {
      timeout: 10_000,
    })
    expect(
      handle
        .jobs()
        .runners.map((runner) => runner.lane)
        .sort(),
    ).toEqual(['identity', 'worker'])
    expect(handle.hosts.data.loadedIds()).toEqual([])
    for (const id of [A, B])
      await scheduleJob(handle.database, IDENTITY_MEMBERSHIP_CATCH_UP, {
        workspaceId: id,
        payload: undefined,
      })
    const completed = (runs: number) =>
      vi.waitFor(
        () => {
          const diagnostics = handle.jobs().runners.find((runner) => runner.lane === 'identity')
          expect(diagnostics?.kinds[IDENTITY_MEMBERSHIP_CATCH_UP.kind]).toMatchObject({
            runs,
            done: runs,
          })
          expect(handle.hosts.data.counts()).toMatchObject({ loaded: 0, loading: 0, draining: 0 })
        },
        { timeout: 10_000 },
      )
    await completed(2)
    for (const [id, other] of [
      [A, B],
      [B, A],
    ] as const) {
      const store = await handle.database.workspace(id)
      expect(await store.users.get(asUserId(member(id).memberId))).toMatchObject({
        displayName: id,
      })
      expect(await store.users.get(asUserId(member(other).memberId))).toBeFalsy()
      await handle.database.releaseWorkspace(id)
    }
    await core.accounts.updateProfile(member(A).accountId, { name: 'After the worker dropped A' })
    await scheduleJob(handle.database, IDENTITY_MEMBERSHIP_CATCH_UP, {
      workspaceId: A,
      payload: undefined,
    })
    await completed(3)
    const store = await handle.database.workspace(A)
    expect(await store.users.get(asUserId(member(A).memberId))).toMatchObject({
      displayName: 'After the worker dropped A',
    })
    await handle.database.releaseWorkspace(A)
    const loadsOfA = openings.filter((opening) => opening.id === A)
    expect(loadsOfA).toHaveLength(2)
    expect(loadsOfA[1]?.deps.memberRows).not.toBe(loadsOfA[0]?.deps.memberRows)
    for (const opening of openings) expect(opening.identity.release).toHaveBeenCalledOnce()
    expect(handle.hosts.live).toBeUndefined()
    expect(SessionRegistry.constructed).toBe(registries)
  })

  it('a background-worker job releases its binding before its store closes and another run rebinds', async () => {
    // Its primary owns SQLite's wake-up listener, as the real worker's parent does.
    await boot(['api'])
    const start = async () => {
      worker = await startBackgroundWorker({
        mode: 'hosted',
        location,
        hostMachine: null,
        secondWriter: !location.startsWith('postgres'),
        effectKinds: [],
        workspaces,
      })
      await scheduleJob(worker.database, IDENTITY_MEMBERSHIP_CATCH_UP, {
        workspaceId: A,
        payload: undefined,
      })
      await vi.waitFor(
        () =>
          expect(
            worker?.identityRunner?.diagnostics().kinds[IDENTITY_MEMBERSHIP_CATCH_UP.kind],
          ).toMatchObject({ runs: 1, done: 1 }),
        { timeout: 10_000 },
      )
      return worker
    }
    await start()
    expect(openings[0]?.identity.release).toHaveBeenCalledOnce()
    await worker?.close()
    worker = undefined
    await core.accounts.updateProfile(member(A).accountId, { name: 'After worker restart' })
    const restarted = await start()
    expect(openings[1]?.deps.memberRows).not.toBe(openings[0]?.deps.memberRows)
    const store = await restarted.database.workspace(A)
    expect(await store.users.get(asUserId(member(A).memberId))).toMatchObject({
      displayName: 'After worker restart',
    })
    expect(openings[1]?.identity.release).toHaveBeenCalledOnce()
  })
})
