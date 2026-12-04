import { asCredentialId, asMachineId, asSessionId, asUserId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RegistryModules } from '../../relay'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import {
  crashBetweenEffectAndFinish,
  expectWithinLoopBudget,
  runJobNow,
  runJobTwice,
} from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { expectReactionsSettle } from '../../test-support/reactions'
import { countStatements, expectConstantStatements } from '../../test-support/statement-count'
import { CredentialHealth, NO_SESSIONS, type SessionStanding } from '../credentials/health'
import { createJobKinds, type JobKinds } from '../jobs/kinds'
import { MEMBER_ACCESS_FOLLOW_UP } from './access-follow-up'
import { memberAccessFollowUp } from './access-follow-up-job'

const MEMBER = asUserId('member-follow-up')
const SESSION = asSessionId('session-member-follow-up')
const CREDENTIAL = asCredentialId('credential-member-follow-up')

let store: SessionStore

beforeEach(async () => {
  store = await openTestStore(':memory:')
  await memberFacts(store).create({
    id: MEMBER,
    displayName: 'Member',
    role: 'member',
    createdAt: '2026-12-01T00:00:00.000Z',
    disabledAt: null,
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await store.close()
})

const target = () => ({
  kind: MEMBER_ACCESS_FOLLOW_UP.kind,
  workspace: store.workspaceId,
  key: MEMBER,
})
const job = () => store.database.jobs.get(store.workspaceId, MEMBER_ACCESS_FOLLOW_UP.kind, MEMBER)

/** Real health service and rows; only its session runtime port is simulated. */
async function fixture() {
  await store.credentials.insert({
    id: CREDENTIAL,
    ownerUserId: MEMBER,
    type: 'anthropic-api-key',
    label: 'Test credential',
  })
  await store.credentials.putSecret(
    CREDENTIAL,
    { keyId: 'test-key', ciphertext: Buffer.from('fake-sealed-secret'), nonce: Buffer.alloc(12) },
    0,
  )
  let standing: SessionStanding = 'between-turns'
  let linked = true
  let stops = 0
  const flags = new Set<string>()
  const health = new CredentialHealth({
    store,
    sessions: {
      ...NO_SESSIONS,
      runningSessions: () =>
        standing === 'not-running'
          ? []
          : [{ sessionId: SESSION, ownerUserId: MEMBER, credentialId: CREDENTIAL }],
      liveSessionIds: async () => (standing === 'not-running' ? [] : [SESSION]),
      standing: async () => standing,
      stop: async () => {
        stops++
        standing = 'not-running'
      },
      flagOwnerLeft: async (_session, change) => {
        flags.add(change)
      },
      flagWithdrawn: async () => {
        flags.add('revoked')
      },
      unflagOwnerLeft: async () => {
        flags.delete('disabled')
      },
    },
    schedule: () => ({ cancel() {} }),
  })
  const modules = {
    workspaceId: store.workspaceId,
    credentialHealth: health,
    machines: { onlineMachineIds: () => (linked ? [asMachineId('test-member-machine')] : []) },
  } as RegistryModules
  // The job helpers build a runner without process modules. Supply this fixture's runtime
  // to the real handler, keeping the real claim, finish, scheduling and crash paths.
  const kinds = createJobKinds()
  kinds.define({
    ...memberAccessFollowUp,
    holdMs: 500,
    run: (ctx) => memberAccessFollowUp.run({ ...ctx, modules }),
  })
  return {
    health,
    kinds,
    stops: () => stops,
    flags,
    inTurn: () => {
      standing = 'in-turn'
    },
    unlink: () => {
      linked = false
    },
    snapshot: async () => ({
      credential: await store.credentials.get(CREDENTIAL),
      secret: await store.credentials.latestSecret(CREDENTIAL),
      audit: await store.settingsAudit.list(),
      standing,
      stops,
      flags: [...flags],
    }),
  }
}

describe('member access follow-up transaction', () => {
  it.each([
    'disabled',
    'removed',
    'enabled',
  ] as const)('saves %s with its job, and rolls both back', async (reason) => {
    const facts = memberFacts(store)
    if (reason === 'enabled') {
      await facts.disable(MEMBER)
      await runJobNow(store.database, (await fixture()).kinds, target())
    }
    const before = await store.users.accessState(MEMBER)
    const change = () =>
      reason === 'removed'
        ? facts.removeMember(MEMBER, MEMBER)
        : reason === 'disabled'
          ? facts.disable(MEMBER)
          : facts.enable(MEMBER)
    await expect(
      store.transact(async () => {
        await change()
        expect(await job()).toMatchObject({ key: MEMBER, payloadJson: null, lane: 'machine-link' })
        throw new Error('rollback access')
      }),
    ).rejects.toThrow('rollback access')
    expect(await store.users.accessState(MEMBER)).toBe(before)
    expect(await job()).toBeUndefined()
    await change()
    expect(await job()).toMatchObject({ key: MEMBER, payloadJson: null, lane: 'machine-link' })
  })

  it('schedules nothing for a role or profile change', async () => {
    await memberFacts(store).setRole(MEMBER, 'admin')
    await memberFacts(store).writeProfile(MEMBER, 'New name', null)
    expect(await job()).toBeUndefined()
  })

  it('adds one scheduling statement at 5 and 200 members, on either engine', async () => {
    await expectConstantStatements(
      {
        name: 'one access follow-up schedule',
        setup: async (size) => {
          for (let i = 0; i < size; i++) {
            await memberFacts(store).create({
              id: asUserId(`unrelated-${size}-${i}`),
              displayName: 'Other member',
              role: 'member',
              createdAt: '2026-12-01T00:00:00.000Z',
              disabledAt: null,
            })
          }
          await memberFacts(store).enable(MEMBER)
          return store
        },
        target: (s) => s,
        run: () => memberFacts(store).disable(MEMBER),
        count: async (s, run) => {
          const tally = await countStatements(s, run)
          const schedules = [...tally.byQuery].filter(([sql]) =>
            /insert into ["`]?jobs["`]?/i.test(sql),
          )
          return {
            result: tally.result,
            statements: schedules.reduce((n, [, count]) => n + count, 0),
            byQuery: new Map(schedules),
          }
        },
      },
      1,
    )
  })
})

describe('current state and recovery', () => {
  it('keeps failed credential cleanup owed while still stopping the removed member sessions', async () => {
    const f = await fixture()
    const machineId = asMachineId('machine-interrupted-cleanup')
    await store.credentials.recordPlacement({ credentialId: CREDENTIAL, machineId, kind: 'home' })
    vi.spyOn(store.credentials, 'listPlacements').mockRejectedValueOnce(
      new Error('interrupted after revocation'),
    )
    await memberFacts(store).removeMember(MEMBER, MEMBER)
    expect((await runJobNow(store.database, f.kinds, target()))?.outcome).toBe('failed')
    expect(await job()).toMatchObject({ attempt: 1, holder: null })
    expect(await store.credentials.get(CREDENTIAL)).toMatchObject({ status: 'revoked' })
    expect(f.stops()).toBe(1)
    expect((await store.credentials.listPlacements(CREDENTIAL))[0]?.state).toBe('present')
    const audit = await store.settingsAudit.list()

    expect((await runJobNow(store.database, f.kinds, target()))?.outcome).toBe('done')
    expect(await job()).toBeUndefined()
    expect((await store.credentials.listPlacements(CREDENTIAL))[0]?.state).toBe('removal-pending')
    expect(await store.settingsAudit.list()).toEqual(audit)
    expect(f.stops()).toBe(1)
  })

  it('removes credentials and finishes with no enrolled machine, even without a link', async () => {
    const f = await fixture()
    f.unlink()
    for (const machine of await store.machines.listMachines())
      await store.machines.revokeMachine(machine.id)
    await memberFacts(store).removeMember(MEMBER, MEMBER)
    expect((await runJobNow(store.database, f.kinds, target()))?.outcome).toBe('done')
    expect(await store.credentials.latestSecret(CREDENTIAL)).toBeNull()
    expect(await job()).toBeUndefined()
  })

  it.each([
    'disabled',
    'removed',
    'enabled',
  ] as const)('delays an unlinked claimant by one second for %s', async (state) => {
    const f = await fixture()
    f.unlink()
    await store.machines.upsertMachine({
      id: 'test-member-machine',
      name: 'Test machine',
      hostname: 'example.test',
      tokenHash: 'fake-token-hash',
      ownerUserId: null,
    })
    if (state === 'removed') await memberFacts(store).removeMember(MEMBER, MEMBER)
    else {
      await memberFacts(store).disable(MEMBER)
      if (state === 'enabled') await memberFacts(store).enable(MEMBER)
    }
    const before = Date.now()
    expect((await runJobNow(store.database, f.kinds, target()))?.outcome).toBe('again')
    expect(f.stops()).toBe(0)
    expect(await store.credentials.latestSecret(CREDENTIAL)).not.toBeNull()
    expect(await job()).toMatchObject({ attempt: 0 })
    expect((await job())?.dueAt).toBeGreaterThanOrEqual(before + 900)
    expect((await job())?.dueAt).toBeLessThanOrEqual(Date.now() + 1_100)
    // `again` resets the attempt: a second unlinked run still waits a second.
    const retriedAt = Date.now()
    expect((await runJobNow(store.database, f.kinds, target()))?.outcome).toBe('again')
    expect((await job())?.dueAt).toBeGreaterThanOrEqual(retriedAt + 900)
  })

  it('disabling then enabling coalesces to one run, without stopping a session', async () => {
    const f = await fixture()
    await memberFacts(store).disable(MEMBER)
    await memberFacts(store).enable(MEMBER)
    expect(
      await store.database.jobs.ofKind(store.workspaceId, MEMBER_ACCESS_FOLLOW_UP.kind),
    ).toHaveLength(1)
    const result = await runJobNow(store.database, f.kinds, target())
    expect(result?.outcome).toBe('done')
    expect(f.stops()).toBe(0)
    expect(f.flags.size).toBe(0)
    expect(await job()).toBeUndefined()
    await expectReactionsSettle(store)
  })

  it('re-enabling lifts a disable stop waiting for a turn boundary', async () => {
    const f = await fixture()
    f.inTurn()
    await memberFacts(store).disable(MEMBER)
    await runJobNow(store.database, f.kinds, target())
    expect(f.flags.has('disabled')).toBe(true)
    expect(f.health.holdsInput(SESSION, CREDENTIAL)).toBe(true)
    await memberFacts(store).enable(MEMBER)
    await runJobNow(store.database, f.kinds, target())
    expect(f.stops()).toBe(0)
    expect(f.flags.size).toBe(0)
    expect(f.health.holdsInput(SESSION, CREDENTIAL)).toBe(false)
    expect(await job()).toBeUndefined()
  })

  it.each(['removed', 'disabled', 'enabled'] as const)('%s is safe to run twice', async (state) => {
    const f = await fixture()
    if (state === 'removed') await memberFacts(store).removeMember(MEMBER, MEMBER)
    else {
      await memberFacts(store).disable(MEMBER)
      if (state === 'enabled') await memberFacts(store).enable(MEMBER)
    }
    await runJobNow(store.database, f.kinds, target())
    const once = await f.snapshot()
    const results = await runJobTwice(store.database, f.kinds, target())
    expect(await f.snapshot()).toEqual(once)
    for (const result of results) expectWithinLoopBudget(result)
    expect(await job()).toBeUndefined()
    if (state === 'removed') {
      expect(await store.credentials.latestSecret(CREDENTIAL)).toBeNull()
      expect(await store.credentials.get(CREDENTIAL)).toMatchObject({ status: 'revoked' })
      expect(f.stops()).toBe(1)
    } else if (state === 'disabled') {
      expect(await store.credentials.latestSecret(CREDENTIAL)).not.toBeNull()
      expect(f.stops()).toBe(1)
    } else expect(f.stops()).toBe(0)
    await expectReactionsSettle(store)
  })

  it('replays a disabled follow-up after the effect and before the finish, stopping once', async () => {
    const f = await fixture()
    await memberFacts(store).disable(MEMBER)
    await crashBetweenEffectAndFinish(store.database, f.kinds, target())
    expect(f.stops()).toBe(1)
    expect(await job()).toBeUndefined()
  })

  it('keeps the job pending when its process has no credential service', async () => {
    await memberFacts(store).disable(MEMBER)
    const kinds: JobKinds = createJobKinds()
    kinds.define(memberAccessFollowUp)
    await runJobNow(store.database, kinds, target())
    expect((await job())?.dueAt).toBeGreaterThan(Date.now())
  })
})
