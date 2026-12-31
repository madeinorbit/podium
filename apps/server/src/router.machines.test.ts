import { asMachineId, asUserId, type Capability, firstAdminMemberId } from '@podium/model'
import { hashPassword } from '@podium/runtime/auth-store'
import { TRPCError } from '@trpc/server'
import { describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import { PairingManager } from './hub/pairing'
import { SessionRegistry } from './live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { memberFacts } from './store/fixtures/test-support'
import { OPERATOR, permissiveFixturePrincipal } from './test-support/capabilities'
import { attachDaemonWithInventory, fixtureInventory } from './test-support/daemon-inventory'
import { followingCaller } from './test-support/following-caller'
import { attachHostDaemon } from './test-support/host-daemon'
import { renameMachine } from './test-support/machine-records'
import { addMachine, addMember } from './test-support/member-machine-fixture'
import { openTestStore } from './test-support/open-test-store'
import { requestPartsOf } from './test-support/request-parts'
import { seedRows } from './test-support/seed-rows'
import {
  expectConstantStatements,
  quietBackgroundWork,
  settlePostCommitWork,
} from './test-support/statement-count'
import { SERVER_BEING_MOVED } from './trpc'

async function machineCaller() {
  const store = await openTestStore(':memory:')
  // Pre-register a machine so listMachines returns it
  await store.machines.upsertMachine({
    id: 'm1',
    name: 'machine-one',
    hostname: 'host-one',
    tokenHash: 'h1',
    ownerUserId: firstAdminMemberId(),
  })
  // Pairing is a hub-role capability, injected the way server assembly does it.
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    pairing: new PairingManager({ store }),
  })
  // The host row setup enrollment writes — owned, and assigned agent execution
  // (34aa06cf2) — BEFORE the rename, which keeps the row's custodian and would
  // otherwise leave the host ownerless (6fd4f7221: boot no longer creates it).
  await attachHostDaemon(registry, () => {})
  await registry.live.machines.ensureHostMachine('machine-under-test', undefined, {
    server: true,
    agentExecution: true,
  })
  const repos = registry.services.repos

  return {
    registry,
    call: followingCaller(registry, {
      ...requestPartsOf(registry),
      repos,
      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    }),
  }
}

describe('machines router', () => {
  it('machines.list returns registered machines', async () => {
    const { call } = await machineCaller()
    const machines = await call.machines.list()
    const m1 = machines.find((m) => m.id === 'm1')
    expect(m1).toBeDefined()
    expect(m1?.name).toBe('machine-one')
    expect(m1?.hostname).toBe('host-one')
    // m1 daemon not attached, so online = false
    expect(m1?.online).toBe(false)
  })

  it.each([
    'admin',
    'member',
  ] as const)('lists the same machines as Settings for a signed-in %s and scopes checkout paths', async (role) => {
    const { registry } = await machineCaller()
    const store = registry.sessionStore
    const member = asUserId('machine-list-member')
    await addMember(store, member, 'member')
    await addMachine(store, asMachineId('m2'), member)
    await store.repos.addRepo('/admin/project', asMachineId('m1'))
    await store.repos.addRepo('/member/project', asMachineId('m2'))
    const principal = userCommandPrincipal(
      store.workspaceId,
      role === 'admin' ? firstAdminMemberId() : member,
      role,
    )
    const call = followingCaller(registry, {
      ...requestPartsOf(registry),
      repos: registry.services.repos,
      principal,
      capability: principal.capability,
    })
    const fleet = await call.machines.listWithRepos()
    expect(fleet.machines).toEqual(await call.machines.list())
    expect(fleet.repos).toEqual([
      { machineId: role === 'admin' ? 'm1' : 'm2', path: `/${role}/project` },
    ])
    if (role === 'member') expect(fleet.machines.some((m) => m.id === 'm1')).toBe(false)
  })

  it('reads the CLI fleet in a fixed number of statements', async () => {
    await expectConstantStatements(
      {
        name: 'machines.listWithRepos',
        sizes: [2, 20],
        setup: async (size) => {
          const fixture = await machineCaller()
          const store = fixture.registry.sessionStore
          await quietBackgroundWork(fixture.registry)
          await seedRows(store, async () => {
            for (let i = 0; i < size; i++) {
              const id = asMachineId(`extra-${i}`)
              await addMachine(store, id, firstAdminMemberId())
              await store.repos.addRepo(`/project/${i}`, id)
            }
          })
          await settlePostCommitWork(store)
          return fixture
        },
        target: ({ registry }) => registry.sessionStore,
        run: ({ call }) => call.machines.listWithRepos(),
        check: (fleet, _, size) => expect(fleet).toMatchObject({ repos: { length: size } }),
      },
      11,
    )
  })

  it('records.machine.edit renames it, and machines.list serves the new name', async () => {
    const { call } = await machineCaller()
    await renameMachine(call, 'm1', 'renamed-machine')
    const m1 = (await call.machines.list()).find((m) => m.id === 'm1')
    expect(m1?.name).toBe('renamed-machine')
  })

  it('records.machine.edit refuses an empty or over-long name', async () => {
    const { call } = await machineCaller()
    await expect(renameMachine(call, 'm1', '')).rejects.toThrow()
    await expect(renameMachine(call, 'm1', 'x'.repeat(81))).rejects.toThrow()
  })

  it('machines.revoke retains the owned recovery row with execution denied', async () => {
    const { call } = await machineCaller()
    const before = await call.machines.list()
    expect(before.find((m) => m.id === 'm1')).toBeDefined()
    const after = await call.machines.revoke({ id: 'm1' })
    const revoked = after.find((m) => m.id === 'm1')
    expect(revoked).toMatchObject({
      owned: true,
      use: 'denied',
      serviceAssignment: { server: false, agentExecution: false },
    })
    expect(revoked?.revokedAt).toBeTruthy()
    expect(revoked?.online).toBe(false)
    expect(revoked?.transferable).toBe(false)
  })

  it('machines.pairingCode reports a server move and works again after release', async () => {
    const { call, registry } = await machineCaller()
    const store = registry.sessionStore
    const mint = vi.spyOn(registry.services.machines, 'mintPairingCode')
    await store.beginTransferFence()
    try {
      await expect(call.machines.pairingCode({ podiumManaged: false })).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: SERVER_BEING_MOVED,
      })
      expect(mint).not.toHaveBeenCalled()
    } finally {
      await store.endTransferFence()
    }
    const result = await call.machines.pairingCode({ podiumManaged: false })
    expect(result.code.length).toBeGreaterThan(0)
    expect(mint).toHaveBeenCalledTimes(1)
  })

  it('machines.pairingCode returns a non-empty code string', async () => {
    const { call } = await machineCaller()
    const result = await call.machines.pairingCode()
    expect(result).toHaveProperty('code')
    expect(typeof result.code).toBe('string')
    expect(result.code.length).toBeGreaterThan(0)
  })
})

/**
 * `machines.pairingCode` is a plain registration (POD-6593): its contract's
 * action is `write`, so the front door admits a member, and the fleet gate
 * decides who may mint which code. Any member mints a new enrollment into their
 * own custody (POD-6883); a retained (revoked) machine's grantee mints only its
 * replacement.
 */
describe('machines.pairingCode as a member', () => {
  const MEMBER = asUserId('user:pairing-member')
  const MEMBER_CAPABILITY: Capability = {
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    role: 'worker',
    scope: { kind: 'owned', userId: MEMBER },
    actorUser: MEMBER,
    onBehalfOf: MEMBER,
  }

  async function memberCaller() {
    const store = await openTestStore(':memory:')
    await memberFacts(store).create(
      {
        id: MEMBER,
        displayName: 'Member',
        role: 'member',
        createdAt: new Date().toISOString(),
        disabledAt: null,
      },
      await hashPassword('member-password'),
    )
    for (const [id, owner] of [
      ['mine', MEMBER],
      ['theirs', firstAdminMemberId()],
    ] as const) {
      await store.machines.upsertMachine({
        id,
        name: id,
        hostname: `host-${id}`,
        tokenHash: `h-${id}`,
        ownerUserId: owner,
      })
      await store.machines.revokeMachine(asMachineId(id))
    }
    const registry = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      pairing: new PairingManager({ store }),
    })
    const repos = registry.services.repos

    return followingCaller(registry, {
      ...requestPartsOf(registry),
      repos,
      capability: MEMBER_CAPABILITY,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, MEMBER_CAPABILITY, {
        parentSessionOf: () => undefined,
      }),
    })
  }

  async function refusalOf(call: Promise<unknown>): Promise<TRPCError> {
    try {
      await call
    } catch (error) {
      if (error instanceof TRPCError) return error
      throw error
    }
    throw new Error('expected a refusal')
  }

  it("mints the replacement code for the member's own retained machine", async () => {
    const call = await memberCaller()
    const result = await call.machines.pairingCode({ replaceMachineId: 'mine' })
    expect(typeof result.code).toBe('string')
    expect(result.code.length).toBeGreaterThan(0)
  })

  it('refuses a member the replacement of a machine they are not the grantee of', async () => {
    const call = await memberCaller()
    const refusal = await refusalOf(call.machines.pairingCode({ replaceMachineId: 'theirs' }))
    expect(refusal.code).toBe('FORBIDDEN')
  })

  it("mints a member's new enrollment, bound to the member (POD-6883)", async () => {
    const call = await memberCaller()
    const result = await call.machines.pairingCode()
    expect(typeof result.code).toBe('string')
    expect(result.code.length).toBeGreaterThan(0)
  })
})

describe('sessions.create with machineId', () => {
  it('sessions.create accepts and forwards machineId', async () => {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'm2',
      name: 'machine-two',
      hostname: 'host-two',
      tokenHash: 'h2',
      ownerUserId: firstAdminMemberId(),
      // A daemon machine that may run agents (34aa06cf2).
      assignment: { server: false, agentExecution: true },
    })
    const inventory = fixtureInventory({
      agents: [{ kind: 'claude-code', installed: true, login: { state: 'in' } }],
    })
    await store.machines.setMachineInventory('m2', JSON.stringify(inventory))
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachDaemonWithInventory(registry, 'm2', () => {}, inventory)
    const repos = registry.services.repos

    const call = followingCaller(registry, {
      ...requestPartsOf(registry),
      repos,
      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })

    const { sessionId } = await call.sessions.create({
      agentKind: 'claude-code',
      cwd: '/home/test',
      machineId: 'm2',
    })

    const list = await call.sessions.list()
    const session = list.find((s) => s.sessionId === sessionId)
    expect(session?.machineId).toBe('m2')
  })

  it('sessions.create works without machineId (falls back to local)', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    // The host row setup enrollment writes — owned, and assigned agent execution
    // (34aa06cf2) — BEFORE the rename, which keeps the row's custodian and would
    // otherwise leave the host ownerless (6fd4f7221: boot no longer creates it).
    await attachHostDaemon(registry, () => {})
    await registry.live.machines.ensureHostMachine('machine-under-test', undefined, {
      server: true,
      agentExecution: true,
    })
    const repos = registry.services.repos

    const call = followingCaller(registry, {
      ...requestPartsOf(registry),
      repos,
      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })

    const { sessionId } = await call.sessions.create({
      agentKind: 'claude-code',
      cwd: '/home/test',
    })

    const list = await call.sessions.list()
    expect(list.find((s) => s.sessionId === sessionId)).toBeDefined()
  })
})
