/**
 * POD-679 — `issues.setPlacement`: where discovered work lives.
 *
 * The two placements are already expressible as `reparent` + `depAdd`/
 * `depRemove`, and that is exactly why this command exists: the halves can land
 * separately, and an issue that lost its parent before it gained its
 * provenance edge is work with no way back to what discovered it. So the
 * assertions here are about the RESULTING SHAPE — parent link and edge
 * together — not about the calls made to get there.
 *
 * Driven against the real dispatcher (`asIssueTrpc`), the same object the web
 * client and the in-process MCP tools call.
 */
import { asIssueId, asSessionId, type Capability, firstAdminMemberId } from '@podium/model'
import { afterAll, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { OPERATOR } from '../../test-support/capabilities'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'

const registries: SessionRegistry[] = []
const fresh = async (): Promise<SessionRegistry> => {
  const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
  registries.push(registry)
  // Issues are placed under a machine that REPORTED their repo (2b803efb5).
  await registry.sessionStore.repos.addRepo('/r', TEST_MACHINE_ID)
  return registry
}
afterAll(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
})

/** origin + the work an agent filed under it, as a sub-issue. */
async function discovered() {
  const registry = await fresh()
  const origin = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
    repoPath: '/r',
    title: 'Origin',
    startNow: false,
  })
  const found = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
    repoPath: '/r',
    title: 'Found while working',
    parentId: origin.id,
    startNow: false,
  })
  return { registry, origin, found, client: registry.issueCommands.asIssueTrpc(OPERATOR) }
}

const depsOf = async (registry: SessionRegistry, id: string, type: string): Promise<string[]> =>
  ((await registry.issues.reports.get(id))?.deps ?? [])
    .filter((dep) => dep.type === type)
    .map((dep) => dep.id)

describe('issues.setPlacement', () => {
  it('sends a sub-task out on its own — top level, with the way back intact', async () => {
    const { registry, origin, found, client } = await discovered()

    await client.issues.setPlacement.mutate({
      id: found.id,
      placement: 'own',
      originId: origin.id,
    })

    const moved = await registry.issues.reports.get(found.id)
    expect(moved?.parentId ?? null).toBeNull()
    // The edge is the whole point: without it the work is orphaned, and the
    // mission it came from can no longer say what left.
    expect(await depsOf(registry, found.id, 'discovered-from')).toEqual([origin.id])
  })

  it('takes a spin-off back into the mission, edge and all', async () => {
    const { registry, origin, found, client } = await discovered()
    await client.issues.setPlacement.mutate({
      id: found.id,
      placement: 'own',
      originId: origin.id,
    })

    await client.issues.setPlacement.mutate({
      id: found.id,
      placement: 'mission',
      originId: origin.id,
    })

    expect((await registry.issues.reports.get(found.id))?.parentId).toBe(origin.id)
    // The stale edge must go: departure keys on it, so leaving it behind would
    // leave the work showing as gone from the very mission it just rejoined.
    expect(await depsOf(registry, found.id, 'discovered-from')).toEqual([])
  })

  it('leaves an unrelated provenance edge alone', async () => {
    const { registry, origin, found, client } = await discovered()
    const elsewhere = await registry.issues.crud.create(
      registry.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Somewhere else',
        startNow: false,
      },
    )
    await registry.issues.hierarchy.addDep(
      registry.issues.reports.store.serverWriter,
      found.id,
      elsewhere.id,
      'discovered-from',
    )

    await client.issues.setPlacement.mutate({
      id: found.id,
      placement: 'mission',
      originId: origin.id,
    })

    expect(await depsOf(registry, found.id, 'discovered-from')).toEqual([elsewhere.id])
  })

  it('is the operator’s decision — a scoped worker is refused', async () => {
    const { origin, found, registry } = await discovered()
    await seedAgentSessions(registry.sessionStore, ['s-agent'])
    const worker: Capability = {
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(origin.id) },
      actorSessionId: asSessionId('s-agent'),
      onBehalfOf: firstAdminMemberId(),
    }
    const asWorker = registry.issueCommands.asIssueTrpc(worker)

    await expect(
      asWorker.issues.setPlacement.mutate({
        id: found.id,
        placement: 'own',
        originId: origin.id,
      }),
    ).rejects.toThrow(/only an operator/)
  })

  it('refuses an issue as its own origin rather than writing a self-edge', async () => {
    const { found, client } = await discovered()

    await expect(
      client.issues.setPlacement.mutate({
        id: found.id,
        placement: 'own',
        originId: found.id,
      }),
    ).rejects.toThrow(/its own origin/)
  })
})
