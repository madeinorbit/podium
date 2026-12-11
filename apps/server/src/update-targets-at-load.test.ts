/**
 * A WORKSPACE LOADS INTO A PROCESS WHOSE UPDATE TARGETS MOVED ON (POD-8192).
 *
 * The registry's load hands the workspace's checkpoint to the process's targets: a checkpoint
 * planned against an older version is reset in that load, in one write, so the workspace never
 * hands that version out; one planned against the current target is left alone.
 *
 * Two workspaces of one database follow the same targets, each with its own checkpoint row in
 * `workspace_meta`: one workspace's rollout never touches the other's rows.
 */

import { asMachineId } from '@podium/model'
import type { UpdateTarget } from '@podium/protocol'
import { updateFingerprint } from '@podium/runtime/machine-update'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelTargets } from './modules/updates/channel-targets'
import type { UpdateRecoverySnapshot } from './modules/updates/recovery-store'
import { SessionRegistry } from './relay'
import type { SessionStore } from './store'
import { storeSql } from './test-support/store-sql'
import { openWorkspaceStores } from './test-support/workspace-stores'

const registries: SessionRegistry[] = []
const stores: { close(): Promise<void> }[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const store of stores.splice(0)) await store.close()
})

const target = (version: string): UpdateTarget => ({
  version,
  critical: false,
  artifacts: { headless: { delivery: 'feed', platforms: {} } },
})

/** One machine downloading `planned` under a pending grant. */
const checkpoint = (planned: UpdateTarget, machine = 'box'): UpdateRecoverySnapshot => ({
  format: 1,
  lastGrantAuthority: 0,
  targets: [['stable', planned]],
  withdrawnTargets: [],
  machines: [
    [
      machine,
      {
        channel: 'stable',
        state: 'downloading',
        version: '0.4.1',
        grantId: `${machine}-grant`,
        targetVersion: planned.version,
      },
    ],
  ],
  grants: [
    [
      machine,
      {
        targetFingerprint: updateFingerprint(planned),
        channel: 'stable',
        grantId: `${machine}-grant`,
        issuedAt: 1,
      },
    ],
  ],
  retiredGrants: [],
  rollouts: [],
})

/** Load `store`'s workspace into a registry of the process whose targets are `targets`. */
async function load(store: SessionStore, targets: ChannelTargets) {
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'update-targets-at-load-test',
    // A workspace of a process without an installation: its checkpoint never seeds the process.
    installation: null,
    channelTargets: targets,
  })
  registries.push(registry)
  return registry
}

async function loadInto(targets: ChannelTargets, planned: UpdateTarget) {
  const [store] = await openWorkspaceStores(['ws_targets_at_load'], { path: ':memory:' })
  stores.push(store)
  await store.updateRecovery.write(() => checkpoint(planned))
  const write = vi.spyOn(store.updateRecovery, 'write')
  const registry = await load(store, targets)
  return { store, registry, write }
}

/** Every update row of the database, by workspace: the checkpoint and the fleet channel. */
const updateRows = async (store: SessionStore) =>
  await storeSql(store).all<Record<string, unknown>>(
    sql`SELECT workspace_id, key, value FROM workspace_meta
      WHERE key IN ('updates.execution.v1', 'machines.fleet-channel.v1')
      ORDER BY workspace_id, key`,
  )

describe('the registry load follows the process’s update targets', () => {
  it('resets a checkpoint planned against an older version, in one write', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    await targets.setTarget('stable', target('0.4.3'))

    const { store, registry, write } = await loadInto(targets, target('0.4.2'))

    expect(write).toHaveBeenCalledTimes(1)
    expect(await store.updateRecovery.read()).toMatchObject({
      targets: [['stable', target('0.4.3')]],
      machines: [],
      grants: [],
    })
    expect(await registry.modules.updates.operationActive('stable')).toBe(false)
    expect(registry.modules.updates.target('stable')?.version).toBe('0.4.3')
  })

  it('leaves a checkpoint planned against the current target as it is', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    await targets.setTarget('stable', target('0.4.2'))

    const { store, registry, write } = await loadInto(targets, target('0.4.2'))

    expect(write).not.toHaveBeenCalled()
    expect((await store.updateRecovery.read())?.grants.map(([id]) => id)).toEqual(['box'])
    expect(await registry.modules.updates.operationActive('stable')).toBe(true)
  })
})

describe('two workspaces of one database follow one process', () => {
  it('one workspace’s rollout never touches the other’s rows', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    await targets.setTarget('stable', target('0.4.2'))
    const [a, b] = await openWorkspaceStores(['ws_rollout_a', 'ws_rollout_b'], {
      path: ':memory:',
    })
    stores.push(b, a)
    const boxA = asMachineId('box-a')
    await a.machines.upsertMachine({
      id: boxA,
      name: 'box-a',
      hostname: 'box-a',
      tokenHash: 'hash-a',
      ownerUserId: null,
    })
    await a.updateRecovery.write(() => checkpoint(target('0.4.2'), 'box-a'))
    await b.updateRecovery.write(() => checkpoint(target('0.4.2'), 'box-b'))
    const registryA = await load(a, targets)
    const registryB = await load(b, targets)
    const before = await updateRows(a)
    const rowsOfB = (rows: Record<string, unknown>[]) =>
      rows.filter((row) => row.workspace_id === 'ws_rollout_b')
    expect(rowsOfB(before)).toHaveLength(1)

    // A's machine fails its update: A retires the grant and checkpoints.
    await registryA.modules.updates.onStatus(boxA, {
      type: 'updateStatus',
      grantId: 'box-a-grant',
      targetVersion: '0.4.2',
      state: 'rejected',
      version: '0.4.1',
      detail: 'the download failed',
    })

    const after = await updateRows(a)
    expect(after.filter((row) => row.workspace_id === 'ws_rollout_a')).not.toEqual(
      before.filter((row) => row.workspace_id === 'ws_rollout_a'),
    )
    expect((await a.updateRecovery.read())?.grants).toEqual([])
    // B's rows are byte for byte what they were, and its grant is still in flight.
    expect(rowsOfB(after)).toEqual(rowsOfB(before))
    expect((await b.updateRecovery.read())?.grants.map(([id]) => id)).toEqual(['box-b'])
    expect(await registryB.modules.updates.operationActive('stable')).toBe(true)
    expect(await registryA.modules.updates.operationActive('stable')).toBe(false)
  })
})
