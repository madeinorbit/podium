/**
 * A SEPARATE IDENTITY DATABASE'S CHANGES, FOLLOWED BY JOBS (POD-7947; people and sign-in, 11.3).
 *
 * Two databases, as in the cloud: an identity database (memberships, invitations, codes) and the
 * workspace's own (member rows, the applied cursor, the jobs). A second identity core on the
 * identity database stands for the control plane, whose changes the workspace learns of only by
 * their notices. Both engines with a fake listen; on Postgres also the real one, in the
 * transaction that makes the change.
 */
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IdentityChangeNotices, IdentityConfig, WorkspaceIdentity } from '@podium/identity'
import postgres from 'postgres'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type AnnouncedChange,
  encodeChange,
  followWorkspaceChanges,
  IDENTITY_CHANGE_CHANNEL,
} from '../../../../packages/identity/src/change-notices'
import { buildIdentity } from '../../../../packages/identity/src/core'
import { saveInvitation } from '../../../../packages/identity/src/expiry'
import { invitationById } from '../../../../packages/identity/src/membership/statements'
import { createJobKinds, type JobKindDefinition, type JobKinds } from '../modules/jobs/kinds'
import { type JobRunnerDiagnostics, type JobRunResult, keptJobStore } from '../modules/jobs/runner'
import { scheduleJob } from '../modules/jobs/schedule'
import type { SessionStore } from '../store'
import { probeStatements, type StatementProbeHolder } from '../store/executor/statement-probe'
import { openTestStore, testStoreLocation } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import {
  IDENTITY_MEMBERSHIP_CATCH_UP,
  IDENTITY_SEPARATE_CODE_EXPIRY,
  IDENTITY_SEPARATE_INVITATION_EXPIRY,
} from './change-notice-refs'
import {
  defineIdentityChangeJobs,
  type IdentityListening,
  identityJobRunner,
  listenForIdentityChanges,
  type MembershipCatchUpStatus,
  membershipCatchUpOfJob,
  membershipCatchUpStatusOf,
} from './identity-changes'
import { identitySeamDeps } from './server-identity'

/**
 * One workspace's notices and its lane `identity`, as a hosted deployment splits them (POD-8406):
 * the listen of the `machine` process that holds the workspace and the runner of the background
 * worker, here in one place for this workspace only.
 */
interface IdentityFollowing {
  status(): MembershipCatchUpStatus
  diagnostics(): JobRunnerDiagnostics
  recover(): Promise<void>
  stop(boundMs?: number): Promise<void>
}

/** Undefined when the identity announces no changes, as the listen is. */
async function startIdentityFollowing(options: {
  readonly database: SessionStore['database']
  readonly identity: WorkspaceIdentity
  readonly store: SessionStore
  readonly kinds?: JobKinds
}): Promise<IdentityFollowing | undefined> {
  const { database, identity, store } = options
  if (!identity.followChanges) return undefined
  const workspaceId = store.workspaceId
  let failures = 0
  let listening: IdentityListening | undefined
  const runner = identityJobRunner({
    database,
    workspaces: () => [workspaceId],
    identityOf: async () => ({ identity, release: () => undefined }),
    workspaceStore: keptJobStore(store),
    ...(options.kinds ? { kinds: options.kinds } : {}),
    onRun: (result: JobRunResult) => {
      if (result.workspaceId !== workspaceId) return
      if (result.kind !== IDENTITY_MEMBERSHIP_CATCH_UP.kind) return
      if (result.outcome === 'done') failures = 0
      else if (result.outcome === 'failed' || result.outcome === 'parked') failures = result.attempt
    },
    // A scan means the workspace database answers again: what a failed schedule owes is due.
    afterScan: () => {
      if (listening?.owed) void listening.recover()
    },
  })
  runner.start()
  try {
    listening = await listenForIdentityChanges({ database, identity, workspaceId })
  } catch (err) {
    await runner.close(0)
    throw err
  }
  const started = listening
  if (!started) {
    await runner.close(0)
    return undefined
  }
  let stopping: Promise<void> | undefined
  return {
    status: () => membershipCatchUpStatusOf(failures, started.owed),
    diagnostics: () => runner.diagnostics(),
    recover: () => started.recover(),
    stop: (boundMs = 5_000) => {
      stopping ??= (async () => {
        await started.stop()
        await runner.close(boundMs)
      })()
      return stopping
    },
  }
}

const stores: SessionStore[] = []
const following: IdentityFollowing[] = []
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const f of following.splice(0)) await f.stop(0)
  for (const cleanup of cleanups.splice(0)) await cleanup()
  for (const store of stores.splice(0)) await store.close()
})

function config(database: IdentityConfig['database']): IdentityConfig {
  return {
    database,
    secret: 'test-identity-secret-with-no-production-use',
    loginMethods: { password: true },
    mail: null,
    selfSignUp: false,
    accounts: 'local',
    hosts: { kind: 'self-hosted' },
    sameMachine: null,
    rateLimit: { storage: 'memory' },
    newMemberId: () => randomUUID(),
  }
}

/** The listen port of one process, fed by the test: what Postgres would deliver. */
function fakeListen(installScope = false) {
  const listeners = new Set<{ onNotice(payload: string): void; onListening(): void }>()
  const notices: IdentityChangeNotices = {
    installScope,
    listen: async (channel, onNotice, onListening) => {
      expect(channel).toBe(IDENTITY_CHANGE_CHANNEL)
      const listener = { onNotice, onListening }
      listeners.add(listener)
      onListening()
      return { unlisten: async () => void listeners.delete(listener) }
    },
  }
  return {
    notices,
    deliver(change: AnnouncedChange) {
      for (const listener of listeners) listener.onNotice(encodeChange(change))
    },
    /** The connection came back: every listener is told it listens again. */
    relisten() {
      for (const listener of listeners) listener.onListening()
    },
    get listening() {
      return listeners.size
    },
  }
}

/** A job registry whose retries are quick enough to watch. */
function quickKinds(): JobKinds {
  const kinds = createJobKinds()
  const quick: JobKinds = {
    ...kinds,
    define: <P>(def: JobKindDefinition<P>) =>
      kinds.define({ ...def, retry: { limit: 30, baseMs: 20, maxMs: 40 } }),
  }
  defineIdentityChangeJobs(quick)
  return kinds
}

async function twoDatabases(options: { installScope?: boolean } = {}) {
  const identityStore = await openTestStore(':memory:')
  const app = await openTestStore(':memory:')
  stores.push(identityStore, app)
  // The control plane: changes the memberships; its own binding writes no member row.
  const control = await buildIdentity(config(identityStore.identityDatabase()))
  const elsewhere = control.core.workspace(app.workspaceId, {
    rows: { write: async () => {} },
    cursor: { read: async () => 0, write: async () => {} },
    sameDatabase: false,
  })
  // The workspace's process: its own core on the identity database, bound to its member rows.
  const own = await buildIdentity(config(identityStore.identityDatabase()))
  const deps = identitySeamDeps(app)
  const bound = own.core.workspace(app.workspaceId, {
    rows: deps.memberRows,
    cursor: deps.appliedCursor,
    sameDatabase: false,
  })
  const listen = fakeListen(options.installScope === true)
  const workspace: WorkspaceIdentity = {
    ...bound,
    followChanges: (follower) => followWorkspaceChanges(listen.notices, app.workspaceId, follower),
    sweepsCodes: options.installScope === true,
  }
  // The workspace's first membership, its admin: the only one `adopt` makes.
  const adoptAdmin = async (name: string) =>
    (
      await elsewhere.memberships.adopt({
        by: 'setup',
        role: 'admin',
        status: 'active',
        account: { kind: 'new', name },
      })
    ).memberId
  // Any later change made elsewhere: the organisation invites someone (one more version).
  const invite = async () => {
    await elsewhere.memberships.invite({ actor: { system: 'organisation' }, role: 'member' })
  }
  const applied = () => deps.appliedCursor.read()
  const hasMember = async (memberId: string) =>
    (await deps.existingMembers()).some((member) => member.memberId === memberId)
  return {
    identityStore,
    app,
    control,
    elsewhere,
    own,
    workspace,
    listen,
    deps,
    adoptAdmin,
    invite,
    applied,
    hasMember,
  }
}

async function follow(
  f: Awaited<ReturnType<typeof twoDatabases>>,
  overrides: { identity?: WorkspaceIdentity; kinds?: JobKinds } = {},
) {
  const started = await startIdentityFollowing({
    database: f.app.database,
    identity: overrides.identity ?? f.workspace,
    store: f.app,
    ...(overrides.kinds ? { kinds: overrides.kinds } : {}),
  })
  if (!started) throw new Error('the identity announces no changes')
  following.push(started)
  return started
}

/**
 * Wait until lane `identity` has nothing left to do now: no run, and no row due within the next
 * minute (a sweep stays due at the next stored deadline it found).
 */
async function settled(f: Awaited<ReturnType<typeof twoDatabases>>, following: IdentityFollowing) {
  await vi.waitFor(
    async () => {
      expect(following.diagnostics().running).toBe(0)
      for (const ref of [
        IDENTITY_MEMBERSHIP_CATCH_UP,
        IDENTITY_SEPARATE_INVITATION_EXPIRY,
        IDENTITY_SEPARATE_CODE_EXPIRY,
      ]) {
        const row = await f.app.database.jobs.get(f.app.workspaceId, ref.kind, '')
        if (row) expect(row.dueAt ?? 0).toBeGreaterThan(Date.now() + 60_000)
      }
    },
    { timeout: 10_000, interval: 20 },
  )
}

/** A hosted root's scheduling port over the membership transaction, with no loaded binding. */
async function transactionalMemberships() {
  const [other, target] = await openWorkspaceStores(
    ['ws_membership_other', 'ws_membership_target'],
    { path: ':memory:' },
  )
  stores.push(other)
  const base = target.identityDatabase()
  const expiryCreated = vi.fn(async (expiry: { workspaceId?: string; expiresAt: Date }) => {
    await base.expiryCreated?.(expiry)
  })
  const membershipChanged = vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
    expect(workspaceId).toBe(target.workspaceId)
    expect(control.runtime.inTransaction()).toBe(true)
    await scheduleJob(target.database, IDENTITY_MEMBERSHIP_CATCH_UP, {
      workspaceId: target.workspaceId,
      payload: undefined,
    })
  })
  const control = await buildIdentity(config({ ...base, expiryCreated, membershipChanged }))
  const workspace = control.core.workspace(target.workspaceId)
  return {
    other,
    target,
    control,
    workspace,
    expiryCreated,
    membershipChanged,
    wake: vi.spyOn(target.database.wakeUps, 'publishJob'),
    job: () => target.database.jobs.get(target.workspaceId, IDENTITY_MEMBERSHIP_CATCH_UP.kind, ''),
    adoptAdmin: () =>
      workspace.memberships.adopt({
        by: 'setup',
        role: 'admin',
        status: 'active',
        account: { kind: 'new', name: 'Person' },
      }),
  }
}

describe('a separate identity database followed by its notices', () => {
  it('schedules membership catch-up inside the write transaction without a loaded workspace or listener', async () => {
    const f = await transactionalMemberships()
    await f.control.core.transaction(async () => {
      await f.adoptAdmin()
      expect(f.membershipChanged).toHaveBeenCalledExactlyOnceWith({
        workspaceId: f.target.workspaceId,
      })
      expect(await f.job()).toMatchObject({
        lane: 'identity',
        payloadJson: null,
        dueAt: expect.any(Number),
      })
      expect(f.wake).not.toHaveBeenCalled()
    })
    expect(await f.job()).toBeDefined()
    expect(f.wake).toHaveBeenCalledExactlyOnceWith(f.target.workspaceId)
    expect(f.expiryCreated).not.toHaveBeenCalled()
    expect(
      await f.target.database.jobs.get(f.other.workspaceId, IDENTITY_MEMBERSHIP_CATCH_UP.kind, ''),
    ).toBeUndefined()
  })

  it('rolls back the catch-up job and its wake-up with the membership', async () => {
    const f = await transactionalMemberships()
    await expect(
      f.control.core.transaction(async () => {
        await f.adoptAdmin()
        expect(await f.job()).toBeDefined()
        throw new Error('membership transaction rolled back')
      }),
    ).rejects.toThrow('membership transaction rolled back')
    expect(f.membershipChanged).toHaveBeenCalledOnce()
    expect(await f.workspace.memberships.list()).toEqual([])
    expect(await f.job()).toBeUndefined()
    expect(f.wake).not.toHaveBeenCalled()
  })

  it('refuses the membership write when catch-up scheduling fails', async () => {
    const f = await transactionalMemberships()
    f.membershipChanged.mockRejectedValueOnce(new Error('catch-up schedule unavailable'))
    await expect(f.adoptAdmin()).rejects.toThrow('catch-up schedule unavailable')
    expect(await f.workspace.memberships.list()).toEqual([])
    expect(await f.job()).toBeUndefined()
    expect(f.wake).not.toHaveBeenCalled()
    // The failed schedule rolled the revision and the account back too: setup can retry.
    expect(await f.adoptAdmin()).toMatchObject({ version: 1 })
    expect(await f.job()).toBeDefined()
  })

  it('coalesces membership and profile updates while unchanged operations schedule nothing', async () => {
    const f = await transactionalMemberships()
    await f.adoptAdmin()
    const { invitation } = await f.workspace.memberships.invite({
      actor: { system: 'organisation' },
      role: 'member',
    })
    expect(f.expiryCreated).toHaveBeenCalledOnce()
    const member = await f.workspace.memberships.accept({
      token: invitation.token,
      account: { kind: 'new', name: 'Another person' },
    })
    const dueAt = (await f.job())?.dueAt
    expect(dueAt).toEqual(expect.any(Number))
    f.membershipChanged.mockClear()
    f.expiryCreated.mockClear()
    const input = { actor: { system: 'organisation' as const }, memberId: member.memberId }
    await f.control.core.transaction(async () => {
      await f.workspace.memberships.setRole({ ...input, role: 'member' })
      expect(f.membershipChanged).not.toHaveBeenCalled()
      await f.workspace.memberships.setRole({ ...input, role: 'admin' })
      await f.control.core.accounts.updateProfile(member.accountId, { name: 'Updated person' })
      await f.workspace.memberships.disable(input)
      await f.workspace.memberships.disable(input)
      await f.workspace.memberships.enable(input)
      await f.workspace.memberships.remove(input)
      expect(f.membershipChanged).toHaveBeenCalledTimes(5)
    })
    expect(await f.job()).toMatchObject({ dueAt })
    expect(f.expiryCreated).not.toHaveBeenCalled()
  })

  it('a failed identity job releases its binding before its store hold', async () => {
    const f = await twoDatabases()
    const released: string[] = []
    const runner = identityJobRunner({
      database: f.app.database,
      kinds: quickKinds(),
      workspaceStore: async () => ({ store: f.app, release: () => void released.push('store') }),
      identityOf: async () => ({
        identity: {
          ...f.workspace,
          catchUp: async () => {
            throw new Error('identity unavailable')
          },
        },
        release: () => {
          f.workspace.release()
          released.push('identity')
        },
      }),
    })
    try {
      await f.app.database.jobs.schedule({
        workspace: f.app.workspaceId,
        kind: IDENTITY_MEMBERSHIP_CATCH_UP.kind,
        key: '',
        lane: 'identity',
        delayMs: 0,
        payloadJson: null,
      })
      expect(
        await runner.runNow(IDENTITY_MEMBERSHIP_CATCH_UP.kind, f.app.workspaceId),
      ).toMatchObject({
        outcome: 'failed',
        error: 'identity unavailable',
      })
      expect(released).toEqual(['identity', 'store'])
    } finally {
      await runner.close(0)
    }
  })

  it('shutdown releases an unfinished identity job before its store, once', async () => {
    const f = await twoDatabases()
    const released: string[] = []
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const runner = identityJobRunner({
      database: f.app.database,
      kinds: quickKinds(),
      workspaceStore: async () => ({ store: f.app, release: () => void released.push('store') }),
      identityOf: async () => ({
        identity: {
          ...f.workspace,
          catchUp: async () => {
            entered()
            await gate
            return { applied: 0 }
          },
        },
        release: () => {
          f.workspace.release()
          released.push('identity')
        },
      }),
    })
    await f.app.database.jobs.schedule({
      workspace: f.app.workspaceId,
      kind: IDENTITY_MEMBERSHIP_CATCH_UP.kind,
      key: '',
      lane: 'identity',
      delayMs: 0,
      payloadJson: null,
    })
    const running = runner.runNow(IDENTITY_MEMBERSHIP_CATCH_UP.kind, f.app.workspaceId)
    try {
      await started
      await runner.close(0)
      expect(released).toEqual(['identity', 'store'])
    } finally {
      finish()
      await running
      await runner.close(0)
    }
    expect(released.filter((resource) => resource === 'identity')).toHaveLength(1)
  })

  it('a change made elsewhere reaches the member rows by its notice, through a job', async () => {
    const f = await twoDatabases()
    const following = await follow(f)
    expect(f.listen.listening).toBe(1)
    await settled(f, following)
    const memberId = await f.adoptAdmin('Bob')
    // Nothing polls: without its notice the change waits.
    expect(await f.hasMember(memberId)).toBe(false)
    f.listen.deliver({ kind: 'membership', workspaceId: f.app.workspaceId })
    await vi.waitFor(async () => expect(await f.hasMember(memberId)).toBe(true), {
      timeout: 10_000,
      interval: 20,
    })
    await settled(f, following)
    expect(following.status()).toMatchObject({ state: 'current', consecutiveFailures: 0 })
    expect(await f.deps.appliedCursor.read()).toBeGreaterThan(0)
    expect(following.diagnostics().kinds[IDENTITY_MEMBERSHIP_CATCH_UP.kind]?.done).toBeGreaterThan(
      0,
    )
  })

  it("another workspace's notices, and codes without install scope, schedule nothing", async () => {
    const f = await twoDatabases()
    const following = await follow(f)
    await settled(f, following)
    f.listen.deliver({ kind: 'membership', workspaceId: 'another-workspace' })
    f.listen.deliver({
      kind: 'invitation',
      workspaceId: 'another-workspace',
      expiresAt: new Date(Date.now() + 60_000),
    })
    f.listen.deliver({ kind: 'code', expiresAt: new Date(Date.now() + 60_000) })
    await new Promise((resolve) => setTimeout(resolve, 100))
    for (const ref of [
      IDENTITY_MEMBERSHIP_CATCH_UP,
      IDENTITY_SEPARATE_INVITATION_EXPIRY,
      IDENTITY_SEPARATE_CODE_EXPIRY,
    ]) {
      expect(await f.app.database.jobs.get(f.app.workspaceId, ref.kind, '')).toBeUndefined()
    }
  })

  it('every (re)listen catches up on what was announced while nobody listened', async () => {
    const f = await twoDatabases()
    const following = await follow(f)
    await settled(f, following)
    // Committed while the connection was away: its notice is gone.
    const before = await f.applied()
    await f.invite()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await f.applied()).toBe(before)
    f.listen.relisten()
    await vi.waitFor(async () => expect(await f.applied()).toBe(before + 1), {
      timeout: 10_000,
      interval: 20,
    })
    await settled(f, following)
  })

  it('a dropped listen makes the catch-up job due, and its run applies the missed revocation', async () => {
    const f = await twoDatabases()
    // Each run of the catch-up waits here until the test has read the job row.
    let gate: { reached: () => void; open: Promise<void> } | undefined
    const identity: WorkspaceIdentity = {
      ...f.workspace,
      catchUp: async () => {
        if (gate) {
          gate.reached()
          await gate.open
        }
        return await f.workspace.catchUp()
      },
    }
    const following = await follow(f, { identity })
    await settled(f, following)
    // Alice is the admin; Bob is invited and accepts, and both reach the member rows.
    const aliceId = await f.adoptAdmin('Alice')
    const issued = await f.elsewhere.memberships.invite({
      actor: { memberId: aliceId },
      role: 'member',
    })
    const { memberId: bobId } = await f.elsewhere.memberships.accept({
      token: issued.invitation.token,
      account: { kind: 'new', name: 'Bob' },
    })
    f.listen.deliver({ kind: 'membership', workspaceId: f.app.workspaceId })
    await vi.waitFor(async () => expect(await f.hasMember(bobId)).toBe(true), {
      timeout: 10_000,
      interval: 20,
    })
    await settled(f, following)
    const enabled = async () =>
      (await f.deps.existingMembers()).find((member) => member.memberId === bobId)?.disabled ===
      false

    // The connection is away: Bob is disabled elsewhere, and its notice reaches nobody.
    const before = await f.applied()
    await f.elsewhere.memberships.disable({ actor: { memberId: aliceId }, memberId: bobId })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await enabled()).toBe(true)
    expect(
      await f.app.database.jobs.get(f.app.workspaceId, IDENTITY_MEMBERSHIP_CATCH_UP.kind, ''),
    ).toBeUndefined()

    // It comes back: the catch-up job is due at once, and the identity runner takes it. Read at
    // the start of its run, before the run has applied anything (a held row's due time is its
    // hold's deadline, so the holder is what says it was due and taken).
    let reached = () => {}
    let open = () => {}
    const atGate = new Promise<void>((resolve) => {
      reached = resolve
    })
    gate = {
      reached,
      open: new Promise<void>((resolve) => {
        open = resolve
      }),
    }
    f.listen.relisten()
    await atGate
    const due = await f.app.database.jobs.get(
      f.app.workspaceId,
      IDENTITY_MEMBERSHIP_CATCH_UP.kind,
      '',
    )
    expect(due).toBeDefined()
    expect(due!.holder).toBe(following.diagnostics().holder)
    expect(await enabled()).toBe(true)
    expect(await f.applied()).toBe(before)

    // Its run applies the revocation the notice never brought.
    gate = undefined
    open()
    await vi.waitFor(async () => expect(await enabled()).toBe(false), {
      timeout: 10_000,
      interval: 20,
    })
    expect(await f.applied()).toBeGreaterThan(before)
    await settled(f, following)
    expect(following.status()).toMatchObject({ state: 'current', consecutiveFailures: 0 })
  })

  it('a burst of notices is one row and one run; a replay applies nothing twice', async () => {
    const f = await twoDatabases()
    const following = await follow(f)
    await settled(f, following)
    const before = following.diagnostics().kinds[IDENTITY_MEMBERSHIP_CATCH_UP.kind]?.runs ?? 0
    const cursor = await f.applied()
    for (let n = 0; n < 3; n++) await f.invite()
    for (let n = 0; n < 3; n++) {
      f.listen.deliver({ kind: 'membership', workspaceId: f.app.workspaceId })
    }
    await vi.waitFor(async () => expect(await f.applied()).toBe(cursor + 3), {
      timeout: 10_000,
      interval: 20,
    })
    await settled(f, following)
    const runs =
      (following.diagnostics().kinds[IDENTITY_MEMBERSHIP_CATCH_UP.kind]?.runs ?? 0) - before
    expect(runs).toBeGreaterThanOrEqual(1)
    expect(runs).toBeLessThanOrEqual(3)
    expect(await f.deps.appliedCursor.read()).toBe(cursor + 3)
    // A replayed notice finds nothing above the cursor.
    f.listen.deliver({ kind: 'membership', workspaceId: f.app.workspaceId })
    await settled(f, following)
    expect(await f.deps.appliedCursor.read()).toBe(cursor + 3)
  })

  it('an invitation is swept at its deadline, by a runner that sleeps until then', async () => {
    const f = await twoDatabases()
    const following = await follow(f)
    await settled(f, following)
    const expiresAt = new Date(Date.now() + 400)
    await saveInvitation(f.control.runtime, {
      id: 'soon-expired-invitation',
      workspaceId: f.app.workspaceId,
      memberId: 'invited',
      tokenHash: 'b'.repeat(64),
      email: null,
      createdBy: 'setup',
      now: new Date(),
      expiresAt,
    })
    f.listen.deliver({ kind: 'invitation', workspaceId: f.app.workspaceId, expiresAt })
    await vi.waitFor(async () => {
      const row = await f.app.database.jobs.get(
        f.app.workspaceId,
        IDENTITY_SEPARATE_INVITATION_EXPIRY.kind,
        '',
      )
      expect(row?.dueAt).toBe(expiresAt.getTime())
    })
    await vi.waitFor(
      async () =>
        expect(
          await invitationById(f.control.runtime.db()).run({ id: 'soon-expired-invitation' }),
        ).toEqual([]),
      { timeout: 10_000, interval: 20 },
    )
    await settled(f, following)
  })

  it('codes are swept only by the process with install scope', async () => {
    const f = await twoDatabases({ installScope: true })
    const following = await follow(f)
    await settled(f, following)
    const at = Date.now() + 60_000
    f.listen.deliver({ kind: 'code', expiresAt: new Date(at) })
    await vi.waitFor(async () =>
      expect(
        (await f.app.database.jobs.get(f.app.workspaceId, IDENTITY_SEPARATE_CODE_EXPIRY.kind, ''))
          ?.dueAt,
      ).toBe(at),
    )
  })

  it('a failing catch-up is retried with backoff and reported as retrying, then degraded', async () => {
    const f = await twoDatabases()
    let fail = 0
    const identity: WorkspaceIdentity = {
      ...f.workspace,
      catchUp: async () => {
        if (fail > 0) {
          fail -= 1
          throw new Error('the identity database is away')
        }
        return await f.workspace.catchUp()
      },
    }
    const following = await follow(f, { identity, kinds: quickKinds() })
    await settled(f, following)
    const before = await f.applied()
    await f.invite()
    fail = 12
    f.listen.deliver({ kind: 'membership', workspaceId: f.app.workspaceId })
    await vi.waitFor(
      async () => {
        expect(following.status().state).toBe('degraded')
        // The workspace database tells the same story to a process that runs no lane.
        expect((await membershipCatchUpOfJob(f.app.database, f.app.workspaceId)).state).toBe(
          'degraded',
        )
      },
      { timeout: 10_000, interval: 5 },
    )
    await vi.waitFor(async () => expect(await f.applied()).toBe(before + 1), {
      timeout: 10_000,
      interval: 20,
    })
    // The run that applied it is recorded once its commit returns: the status follows it.
    await vi.waitFor(
      () => expect(following.status()).toMatchObject({ state: 'current', consecutiveFailures: 0 }),
      { timeout: 10_000, interval: 5 },
    )
    expect(await membershipCatchUpOfJob(f.app.database, f.app.workspaceId)).toMatchObject({
      state: 'current',
    })
  })

  it('idle, it costs no statement on either database', async () => {
    const f = await twoDatabases({ installScope: true })
    const following = await follow(f)
    await settled(f, following)
    // The runner's look-ahead after its last scan.
    await new Promise((resolve) => setTimeout(resolve, 100))
    const seen = { identity: 0, app: 0 }
    const detach = [
      probeStatements(f.identityStore as unknown as StatementProbeHolder, () => {
        seen.identity += 1
      }),
      probeStatements(f.app as unknown as StatementProbeHolder, () => {
        seen.app += 1
      }),
    ]
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    } finally {
      for (const off of detach) off()
    }
    expect(seen).toEqual({ identity: 0, app: 0 })
  })

  it('a stop unlistens and stops the lane', async () => {
    const f = await twoDatabases()
    const following = await follow(f)
    await settled(f, following)
    await following.stop()
    expect(f.listen.listening).toBe(0)
  })

  it('an identity without notices is not followed', async () => {
    const f = await twoDatabases()
    const { followChanges: _none, ...plain } = f.workspace
    expect(
      await startIdentityFollowing({
        database: f.app.database,
        identity: plain,
        store: f.app,
      }),
    ).toBeUndefined()
  })

  it('the listen alone schedules the rows and runs none (hosted, POD-8406)', async () => {
    const f = await twoDatabases()
    const listening = await listenForIdentityChanges({
      database: f.app.database,
      identity: f.workspace,
      workspaceId: f.app.workspaceId,
    })
    if (!listening) throw new Error('the identity announces changes')
    cleanups.push(() => listening.stop())
    const row = (kind: string) => f.app.database.jobs.get(f.app.workspaceId, kind, '')
    // Listening scheduled every job due now; nothing here runs them.
    await vi.waitFor(async () => {
      expect(await row(IDENTITY_MEMBERSHIP_CATCH_UP.kind)).toMatchObject({ lane: 'identity' })
      expect(await row(IDENTITY_SEPARATE_INVITATION_EXPIRY.kind)).toMatchObject({
        lane: 'identity',
      })
    })
    expect(await row(IDENTITY_SEPARATE_CODE_EXPIRY.kind)).toBeUndefined()
    await f.adoptAdmin('Bob')
    f.listen.deliver({ kind: 'membership', workspaceId: f.app.workspaceId })
    // A notice is a schedule, never a run: the member row waits for lane `identity`.
    expect(await f.applied()).toBe(0)
    expect(listening.owed).toBe(false)
    await listening.stop()
    expect(f.listen.listening).toBe(0)
  })
})

describe.runIf(testStoreEngine() === 'pg')('the notice on Postgres', () => {
  /** The real port: postgres.js on a connection of its own. */
  async function realListen(url: string, installScope = false): Promise<IdentityChangeNotices> {
    const sql = postgres(url, { max: 1, onnotice: () => {} })
    cleanups.push(async () => await sql.end({ timeout: 5 }))
    return {
      installScope,
      listen: async (channel, onNotice, onListening) =>
        await sql.listen(channel, onNotice, onListening),
    }
  }

  it('is sent in the transaction of the change: a commit announces it, a rollback nothing', async () => {
    const path = join(tmpdir(), `identity-notices-${randomUUID()}.db`)
    const identityStore = await openTestStore(path)
    const app = await openTestStore(':memory:')
    stores.push(identityStore, app)
    const url = await testStoreLocation(path)
    const heard: string[] = []
    const probe = await realListen(url)
    await probe.listen(
      IDENTITY_CHANGE_CHANNEL,
      (payload) => heard.push(payload),
      () => {},
    )

    // The control plane announces; the workspace's process follows with the package's own port.
    const control = await buildIdentity({
      ...config(identityStore.identityDatabase()),
      changeNotices: await realListen(url),
    })
    const own = await buildIdentity({
      ...config(identityStore.identityDatabase()),
      changeNotices: await realListen(url),
    })
    const deps = identitySeamDeps(app)
    const workspace = own.core.workspace(app.workspaceId, {
      rows: deps.memberRows,
      cursor: deps.appliedCursor,
      sameDatabase: false,
    })
    expect(workspace.followChanges).toBeDefined()
    const started = await startIdentityFollowing({
      database: app.database,
      identity: workspace,
      store: app,
    })
    if (!started) throw new Error('not followed')
    following.push(started)
    const elsewhere = control.core.workspace(app.workspaceId, {
      rows: { write: async () => {} },
      cursor: { read: async () => 0, write: async () => {} },
      sameDatabase: false,
    })
    // The workspace's first membership: the rolled-back attempt leaves it the first still.
    const adopt = (name: string) =>
      elsewhere.memberships.adopt({
        by: 'setup',
        role: 'admin',
        status: 'active',
        account: { kind: 'new', name },
      })

    await expect(
      control.core.transaction(async () => {
        await adopt('Rolled back')
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    const { memberId } = await adopt('Committed')
    await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000, interval: 20 })
    // Delivered in commit order: the rolled-back change would have come first.
    expect(JSON.parse(heard[0] ?? '{}')).toEqual({ w: app.workspaceId, k: 'membership' })
    await vi.waitFor(
      async () =>
        expect((await deps.existingMembers()).some((member) => member.memberId === memberId)).toBe(
          true,
        ),
      { timeout: 10_000, interval: 20 },
    )
  })
})
