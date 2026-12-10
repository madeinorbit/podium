/** Real dock claims: the sync-write entry, ledger, repositories and write transaction. */
import { asMutationId, asUserId, type SessionId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../relay'
import type { SessionStore } from '../../store'
import {
  type WorkspaceWriteObservation,
  workspaceWriteMetrics,
} from '../../store/executor/workspace-write-metrics'
import {
  composeDockClaimData,
  DEAD_DOCK_SESSION,
  DOCK_WORKTREE,
  type DockSeed,
  dockLaunches,
  seedDockShell,
  submitDockShell,
  watchDockResidency,
} from '../../test-support/dock-shell-scenarios'
import { TransactionFault } from '../../test-support/effect-once'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { currentWriteProvenance } from '../../write-provenance'

const registries: SessionRegistry[] = []
const stores: SessionStore[] = []

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const store of stores.splice(0)) await store.close()
})

async function open(store?: SessionStore) {
  if (!store) {
    store = await openTestStore(':memory:', null)
    stores.push(store)
  }
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'dock-claims',
    liveLoops: false,
  })
  registries.push(registry)
  return registry
}

async function expectClaim(
  registry: Pick<SessionRegistry, 'sessionStore'>,
  sessionId: SessionId,
  state: DockSeed,
) {
  const store = registry.sessionStore
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the dock claim needs its owner')
  expect(await store.dockShells.listForUser(asUserId(owner.id))).toEqual({
    [DOCK_WORKTREE]: sessionId,
  })
  const launches = await dockLaunches(registry)
  expect(launches.filter((row) => row.target.id !== DEAD_DOCK_SESSION)).toHaveLength(1)
  expect(launches).toHaveLength(state === 'failed-launch' ? 2 : 1)
  expect(launches.find((row) => row.target.id === sessionId)?.status).toBe('pending')
}

describe('dock shell claims inside the real sync-write transaction (POD-8110)', () => {
  for (const state of ['fresh', 'failed-launch', 'exited'] as const) {
    it(`${state}: separate data compositions share the claim transaction`, async () => {
      const store = await openTestStore(':memory:', null)
      stores.push(store)
      const first = await composeDockClaimData(store)
      const second = await composeDockClaimData(store)
      await seedDockShell(first, state)
      const [a, b] = await Promise.all([
        submitDockShell(first, undefined, {}),
        submitDockShell(second, undefined, {}),
      ])
      expect(a.sessionId).toBe(b.sessionId)
      expect([a.created, b.created].sort()).toEqual([false, true])
      expect(a.sessionId).not.toBe(DEAD_DOCK_SESSION)
      await expectClaim(first, a.sessionId, state)
      expect(first.liveModuleAccesses).toEqual([])
      expect(second.liveModuleAccesses).toEqual([])
    })

    it(`${state}: one call creates one launch and mapping`, async () => {
      const registry = await open()
      await seedDockShell(registry, state)
      const result = await submitDockShell(registry)
      expect(result.created).toBe(true)
      expect(result.sessionId).not.toBe(DEAD_DOCK_SESSION)
      await expectClaim(registry, result.sessionId, state)
    })

    it(`${state}: concurrent calls create once and attach once`, async () => {
      const registry = await open()
      await seedDockShell(registry, state)
      const watch = watchDockResidency(registry)
      try {
        const [first, second] = await Promise.all([
          submitDockShell(registry),
          submitDockShell(registry),
        ])
        expect(first.sessionId).toBe(second.sessionId)
        expect([first.created, second.created].sort()).toEqual([false, true])
        expect(first.sessionId).not.toBe(DEAD_DOCK_SESSION)
        await expectClaim(registry, first.sessionId, state)
        expect(registry.modules.machines.onlineMachineIds()).toEqual([])
        if (state !== 'exited') {
          expect(watch.opened).toEqual([])
          expect(registry.modules.sessions.sessions.size).toBe(0)
        }
      } finally {
        watch.restore()
      }
    })
  }

  it('a rollback discards the claim, launch and receipt together', async () => {
    const store = await openTestStore(':memory:', null)
    stores.push(store)
    const fault = new TransactionFault()
    const data = await composeDockClaimData(store, fault)
    await seedDockShell(data, 'fresh')
    const owner = await store.users.earliestAdmin()
    if (!owner) throw new Error('the dock claim needs its owner')
    const mutationId = asMutationId('dock-claim-rollback')
    fault.arm()
    await expect(submitDockShell(data, mutationId, {})).rejects.toThrow(
      'the process died before the commit',
    )
    expect(fault.fired).toBe(1)
    expect(await dockLaunches(data)).toEqual([])
    expect(await store.dockShells.get(asUserId(owner.id), DOCK_WORKTREE)).toBeUndefined()
    // A new composition executes the same id: the rolled-back receipt must not replay.
    const restarted = await composeDockClaimData(store)
    const retry = await submitDockShell(restarted, mutationId, {})
    expect(retry.created).toBe(true)
    await expectClaim(restarted, retry.sessionId, 'fresh')
  })

  // Known live-path blocker, retained for the session request route conversion (POD-8156).
  // Removing `fails` belongs to that conversion: this request must never restore a Session.
  it.fails('exited-shell replacement must not open a resident session in the request', async () => {
    const registry = await open()
    await seedDockShell(registry, 'exited')
    const watch = watchDockResidency(registry)
    try {
      expect((await submitDockShell(registry)).created).toBe(true)
      expect(watch.opened).toEqual([])
      expect(registry.modules.sessions.sessions.size).toBe(0)
    } finally {
      watch.restore()
    }
  })

  it('the same person and path in two workspaces get separate rows and launches', async () => {
    const workspaceStores = await openWorkspaceStores(['ws_dock_a', 'ws_dock_b'])
    stores.push(workspaceStores[0])
    const person = asUserId('usr_dock_claims')
    for (const store of workspaceStores) {
      await store.users.memberRows.write({
        memberId: person,
        version: 1,
        state: 'active',
        role: 'admin',
        accountId: 'account-dock-claims',
        profile: { name: 'Shell owner', email: 'person@example.com', image: null },
        actor: { system: 'setup' },
      })
    }
    const [first, second] = await Promise.all([
      composeDockClaimData(workspaceStores[0]),
      composeDockClaimData(workspaceStores[1]),
    ])
    await seedDockShell(first, 'fresh')
    await seedDockShell(second, 'fresh')
    const [a, b] = await Promise.all([
      submitDockShell(first, undefined, {}),
      submitDockShell(second, undefined, {}),
    ])
    expect(a.created).toBe(true)
    expect(b.created).toBe(true)
    expect(a.sessionId).not.toBe(b.sessionId)
    await expectClaim(first, a.sessionId, 'fresh')
    await expectClaim(second, b.sessionId, 'fresh')
    const again = await Promise.all([
      submitDockShell(first, undefined, {}),
      submitDockShell(second, undefined, {}),
    ])
    expect(again).toEqual([
      { sessionId: a.sessionId, created: false },
      { sessionId: b.sessionId, created: false },
    ])
  })

  it('measures one Postgres claim lock hold at the driver seam', async () => {
    const registry = await open()
    await seedDockShell(registry, 'fresh')
    if (testStoreEngine() !== 'pg') {
      await submitDockShell(registry)
      return
    }
    const samples: WorkspaceWriteObservation[] = []
    const mutationId = asMutationId('dock-claim-lock-measurement')
    const detach = workspaceWriteMetrics.probe((sample) => {
      if (
        sample.workspaceId === registry.sessionStore.workspaceId &&
        currentWriteProvenance()?.mutationId === mutationId
      )
        samples.push(sample)
    })
    try {
      await submitDockShell(registry, mutationId)
    } finally {
      detach()
    }
    expect(samples).toHaveLength(1)
    expect(samples[0]?.outcome).toBe('committed')
    console.info('dock claim Postgres lock hold', JSON.stringify(samples[0]))
  })
})
