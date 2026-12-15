/**
 * A hosted identity core outlives each data load and each background job's store. On Postgres,
 * a separate identity database's notices reach a workspace held live in a `machine` process
 * through jobs on the background worker (POD-8406).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createIdentityCore,
  type IdentityChangeNotices,
  type IdentityConfig,
  type IdentityCore,
  type WorkspaceIdentity,
} from '@podium/identity'
import { asUserId, asWorkspaceId, newMemberId, type WorkspaceId } from '@podium/model'
import postgres from 'postgres'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildIdentity } from '../../../packages/identity/src/core'
import { saveInvitation } from '../../../packages/identity/src/expiry'
import { invitationById } from '../../../packages/identity/src/membership/statements'
import { type BackgroundWorker, startBackgroundWorker } from './background-worker'
import {
  IDENTITY_MEMBERSHIP_CATCH_UP,
  IDENTITY_SEPARATE_INVITATION_EXPIRY,
} from './identity/change-notice-refs'
import type { IdentitySeamDeps } from './identity/server-identity'
import { SessionRegistry } from './live/relay'
import { scheduleJob } from './modules/jobs/schedule'
import { startServer } from './server'
import { DATABASE_URL_ENV, type SessionStore } from './store'
import { openTestStore, testStoreLocation } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'

const A = asWorkspaceId('ws_identity_load_a')
const B = asWorkspaceId('ws_identity_load_b')

function identityConfig(database: IdentityConfig['database']): IdentityConfig {
  return {
    database,
    secret: 'test-hosted-identity-secret-with-no-production-use',
    loginMethods: { password: true },
    mail: null,
    selfSignUp: false,
    accounts: 'local',
    hosts: { kind: 'self-hosted' },
    sameMachine: null,
    rateLimit: { storage: 'memory' },
    newMemberId,
  }
}

/**
 * The platform's identity database, on a store of its own: an expiry it records is the notice's
 * to schedule, never a job of the store's own workspace.
 */
function platformDatabase(store: SessionStore): IdentityConfig['database'] {
  const { expiryCreated: _scheduledInTheStore, ...platform } = store.identityDatabase()
  return platform as IdentityConfig['database']
}

/** Provision `ids` in the store at `path` and return its location, for the server's env. */
async function seedWorkspaces(path: string, ids: readonly WorkspaceId[]): Promise<string> {
  const seed = await openTestStore(path, null)
  let location: string
  try {
    location = await testStoreLocation(path)
    // The SQLite image has legacy install keys; hosted readers require sealed envelopes.
    await seed.database.sealInstallSecrets()
    for (const id of ids) await seed.database.provisionWorkspace(id)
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
  return location
}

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
    location = await seedWorkspaces(join(stateDir, 'podium.db'), [A, B])
    identityStore = await openTestStore(':memory:', null)
    core = await createIdentityCore(identityConfig(platformDatabase(identityStore)))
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

  it('the api data host refuses another workspace while its capacity is held', async () => {
    const handle = await boot(['api'], { workspaceLimits: { maxLoaded: 1 } })
    const first = await handle.hosts.data.acquire(A, 'request')
    try {
      await expect(handle.hosts.data.acquire(B, 'request')).rejects.toMatchObject({
        code: 'server_at_capacity',
      })
      expect(handle.hosts.data.counts()).toMatchObject({
        loaded: 1,
        loads: 1,
        refusals: { server_at_capacity: 1 },
      })
      expect(await first.workspace.store.users.get(asUserId(member(A).memberId))).toBeDefined()
      expect(handle.hosts.live).toBeUndefined()
    } finally {
      first.release()
    }
  })

  it('the api data host queues concurrent workspace loads behind its load gate', async () => {
    let markEntered = () => {}
    let finishLoad = () => {}
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const finish = new Promise<void>((resolve) => {
      finishLoad = resolve
    })
    const handle = await boot(['api'], {
      workspaceLimits: { loadConcurrency: 1 },
      workspaces: {
        identity: (id) => async (deps) => {
          markEntered()
          await finish
          return workspaces.identity(id)(deps)
        },
      },
    })
    const first = handle.hosts.data.acquire(A, 'request')
    await entered
    const second = handle.hosts.data.acquire(B, 'request')
    try {
      await vi.waitFor(() =>
        expect(handle.hosts.data.counts()).toMatchObject({ loadsRunning: 1, loadsQueued: 1 }),
      )
    } finally {
      finishLoad()
      for (const hold of await Promise.all([first, second])) hold.release()
    }
    expect(handle.hosts.data.counts()).toMatchObject({ loads: 2, loadsRunning: 0, loadsQueued: 0 })
  })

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

  it.each([
    'worker role',
    'background worker',
  ] as const)('%s heals a lost identity job wake within 20 seconds without a reconnect', async (placement) => {
    const handle = await boot(placement === 'worker role' ? ['worker'] : ['api'])
    if (placement === 'background worker') {
      worker = await startBackgroundWorker({
        mode: 'hosted',
        location,
        hostMachine: null,
        secondWriter: !location.startsWith('postgres'),
        effectKinds: [],
        workspaces,
      })
    }
    const diagnostics = () =>
      worker?.identityRunner?.diagnostics() ??
      handle.jobs().runners.find((runner) => runner.lane === 'identity')
    await vi.waitFor(() => expect(diagnostics()).toBeDefined(), { timeout: 10_000 })
    const database = worker?.database ?? handle.database
    const control = core.workspace(A)
    try {
      const actor = { memberId: member(A).memberId }
      const invitation = await control.memberships.invite({ actor, role: 'member' })
      const removed = await control.memberships.accept({
        token: invitation.invitation.token,
        account: { kind: 'new', name: 'Removed member' },
      })
      await scheduleJob(database, IDENTITY_MEMBERSHIP_CATCH_UP, {
        workspaceId: A,
        payload: undefined,
      })
      await vi.waitFor(
        () => expect(diagnostics()?.kinds[IDENTITY_MEMBERSHIP_CATCH_UP.kind]?.done).toBe(1),
        { timeout: 10_000 },
      )
      // Wait for the idle runner's look-ahead; its next timer is the one-hour cap.
      await new Promise((resolve) => setTimeout(resolve, 100))
      const store = await handle.database.workspace(A)
      const memberId = asUserId(removed.memberId)
      expect(await store.users.accessState(memberId)).toBe('active')

      // Only the hint is lost. The transport stays up and the durable job commits normally.
      const receive = vi.spyOn(database.wakeUps, 'receive').mockImplementation(() => {})
      try {
        const started = Date.now()
        await control.memberships.remove({ actor, memberId })
        await scheduleJob(handle.database, IDENTITY_MEMBERSHIP_CATCH_UP, {
          workspaceId: A,
          payload: undefined,
        })
        await handle.database.wakeUps.settled()
        await vi.waitFor(() => expect(receive).toHaveBeenCalled(), { timeout: 5_000 })
        await vi.waitFor(
          async () => expect(await store.users.accessState(memberId)).toBe('removed'),
          { timeout: 20_000, interval: 25 },
        )
        expect(Date.now() - started).toBeLessThan(20_000)
        await vi.waitFor(() =>
          expect(diagnostics()?.kinds[IDENTITY_MEMBERSHIP_CATCH_UP.kind]?.done).toBe(2),
        )
      } finally {
        receive.mockRestore()
      }
    } finally {
      control.release()
    }
  }, 40_000)
})

describe.runIf(testStoreEngine() === 'pg')('hosted identity notices across processes', () => {
  let stateDir: string
  let location: string
  let identityStore: SessionStore
  let prior: Record<string, string | undefined>
  const closers: (() => Promise<unknown>)[] = []

  beforeEach(async () => {
    prior = Object.fromEntries(
      ['PODIUM_STATE_DIR', DATABASE_URL_ENV, 'PODIUM_DEVELOPMENT'].map((key) => [
        key,
        process.env[key],
      ]),
    )
    stateDir = mkdtempSync(join(tmpdir(), 'podium-identity-notices-'))
    process.env.PODIUM_STATE_DIR = stateDir
    process.env.PODIUM_DEVELOPMENT = '1'
    location = await seedWorkspaces(join(stateDir, 'podium.db'), [A])
    identityStore = await openTestStore(join(stateDir, 'identity.db'), null)
  })

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close()
    await identityStore?.close()
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(stateDir, { recursive: true, force: true })
  })

  /** The real listen port: postgres.js on a connection of its own, counting its listens. */
  async function realListen(listens: string[] = []): Promise<IdentityChangeNotices> {
    const sql = postgres(await testStoreLocation(join(stateDir, 'identity.db')), {
      max: 1,
      onnotice: () => {},
    })
    closers.push(async () => await sql.end({ timeout: 5 }))
    return {
      listen: async (channel, onNotice, onListening) => {
        listens.push(channel)
        return await sql.listen(channel, onNotice, onListening)
      },
    }
  }

  it('a change by another process reaches the member rows a machine process holds live, without a reload; an invitation expires once', async () => {
    // PROCESS A: the control plane, writing to the identity database; its writes announce.
    const control = await buildIdentity({
      ...identityConfig(platformDatabase(identityStore)),
      changeNotices: await realListen(),
    })
    const elsewhere = control.core.workspace(A, {
      rows: { write: async () => {} },
      cursor: { read: async () => 0, write: async () => {} },
      sameDatabase: false,
    })
    closers.push(async () => elsewhere.release())
    // THE POOL'S SEAMS, in every process: the same core, listening through one port.
    const listens: string[] = []
    const pool = await createIdentityCore({
      ...identityConfig(platformDatabase(identityStore)),
      changeNotices: await realListen(listens),
    })
    const workspaces = {
      identity: (id: WorkspaceId) => (deps: IdentitySeamDeps) =>
        pool.workspace(id, {
          rows: deps.memberRows,
          cursor: deps.appliedCursor,
          sameDatabase: false,
        }),
    }
    // THE WORKER: lane `identity` for every workspace; it listens for nothing.
    const worker = await startBackgroundWorker({
      mode: 'hosted',
      location,
      hostMachine: null,
      secondWriter: false,
      effectKinds: [],
      workspaces,
    })
    closers.push(async () => await worker.close())
    const identityRuns = (kind: string) => worker.identityRunner?.diagnostics().kinds[kind]
    // PROCESS B: a `machine` process. A data load alone listens for nothing; the live load does.
    const machine = await startServer({
      port: 0,
      mode: 'hosted',
      roles: ['machine'],
      skipSyncWorkerForTests: true,
      workspaces,
    })
    closers.push(async () => await machine.close())
    const data = await machine.hosts.data.acquire(A, 'request')
    closers.push(async () => data.release())
    expect(listens).toEqual([])
    const live = machine.hosts.live
    if (!live) throw new Error('a machine process has a live host')
    const held = await live.acquire(A, 'client-socket')
    closers.push(async () => held.release({ linger: false }))
    expect(held.workspace.data).toBe(data.workspace)
    expect(listens).toHaveLength(1)
    expect(machine.started()).toContain('machine.identityNotices')
    expect(machine.jobs().runners.some((runner) => runner.lane === 'identity')).toBe(false)
    const store = data.workspace.store
    // Listening scheduled every job due now: the worker runs them, the sweep finds nothing.
    await vi.waitFor(
      () => {
        expect(identityRuns(IDENTITY_MEMBERSHIP_CATCH_UP.kind)?.done).toBeGreaterThanOrEqual(1)
        expect(identityRuns(IDENTITY_SEPARATE_INVITATION_EXPIRY.kind)?.done).toBe(1)
        expect(worker.identityRunner?.diagnostics().running).toBe(0)
      },
      { timeout: 10_000, interval: 20 },
    )
    const loads = machine.hosts.data.counts().loads

    // A membership change made by A reaches B's member rows by its notice and the worker's job.
    const caughtUp = identityRuns(IDENTITY_MEMBERSHIP_CATCH_UP.kind)?.done ?? 0
    const admin = await elsewhere.memberships.adopt({
      by: 'setup',
      role: 'admin',
      status: 'active',
      account: { kind: 'new', name: 'Added elsewhere' },
    })
    await vi.waitFor(
      async () =>
        expect(await store.users.get(asUserId(admin.memberId))).toMatchObject({
          displayName: 'Added elsewhere',
        }),
      { timeout: 10_000, interval: 20 },
    )
    // By the worker's job: a run is counted once its commit returned.
    await vi.waitFor(() =>
      expect(identityRuns(IDENTITY_MEMBERSHIP_CATCH_UP.kind)?.done).toBeGreaterThan(caughtUp),
    )
    // No reload: the same data load, the same store, the one listen.
    expect(machine.hosts.data.counts().loads).toBe(loads)
    expect(machine.hosts.data.loaded(A)?.store).toBe(store)
    expect(listens).toHaveLength(1)

    // An invitation A creates is swept at its deadline, once.
    const expiresAt = new Date(Date.now() + 500)
    await saveInvitation(control.runtime, {
      id: 'expires-soon',
      workspaceId: A,
      memberId: 'invited',
      tokenHash: 'c'.repeat(64),
      email: null,
      createdBy: 'setup',
      now: new Date(),
      expiresAt,
    })
    await vi.waitFor(
      async () => {
        const row = await worker.database.jobs.get(A, IDENTITY_SEPARATE_INVITATION_EXPIRY.kind, '')
        expect(row?.dueAt).toBe(expiresAt.getTime())
      },
      { timeout: 10_000, interval: 20 },
    )
    await vi.waitFor(
      async () =>
        expect(await invitationById(control.runtime.db()).run({ id: 'expires-soon' })).toEqual([]),
      { timeout: 10_000, interval: 20 },
    )
    // Once: the run at listening found nothing; the run at the deadline swept it, and no other.
    await vi.waitFor(() =>
      expect(identityRuns(IDENTITY_SEPARATE_INVITATION_EXPIRY.kind)).toMatchObject({
        runs: 2,
        done: 2,
      }),
    )
    // Nothing is left to sweep: a done run deletes its row.
    expect(
      await worker.database.jobs.get(A, IDENTITY_SEPARATE_INVITATION_EXPIRY.kind, ''),
    ).toBeUndefined()
  })
})
