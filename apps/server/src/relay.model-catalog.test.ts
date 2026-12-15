import { asMachineId, asUserId, firstAdminMemberId, machineAccessRowId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import { SessionRegistry } from './live/relay'
import { MODEL_CATALOG_VERSION } from './model-catalog'
import { appRouter } from './router'
import { serverRecordBuilders } from './sync/record-builders'
import { assignHostMachine, attachHostDaemon } from './test-support/host-daemon'
import { loggedRows } from './test-support/logged-rows'
import { reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { requestPartsOf } from './test-support/request-parts'
import { countStatements, quietBackgroundWork } from './test-support/statement-count'
import type { Context } from './trpc'

const closers: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})
const report = {
  byAgent: { codex: [{ value: 'reported', label: 'Reported', efforts: ['high', 'max'] }] },
  byHome: { home: { codex: [{ value: 'home', label: 'Home' }] } },
  probedAt: 1,
}
async function fixture() {
  const store = await openTestStore(':memory:')
  closers.push(() => store.close())
  await assignHostMachine(store)
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  closers.push(() => registry.dispose())
  const frames: ControlMessage[] = []
  await attachHostDaemon(registry, (frame) => frames.push(frame))
  await quietBackgroundWork(registry)
  const machineId = store.hostMachine!.id
  return { store, registry, machineId, frames }
}

describe('models.catalog member visibility', () => {
  it.each([
    false,
    true,
  ])('hides another member’s catalog with default selector=%s', async (useDefault) => {
    const { registry, store, machineId } = await fixture()
    await reportToServer(registry, machineId, 'machineModels', report)
    const owner = await firstAdminMemberId(store)
    const caller = (user: typeof owner) => {
      const principal = userCommandPrincipal(store.workspaceId, user, 'member')
      return appRouter.createCaller({
        ...requestPartsOf(registry),
        repos: registry.services.repos,
        principal,
        capability: principal.capability,
      } as Context)
    }
    const input = useDefault ? undefined : { machineId }
    expect((await caller(owner).models.catalog(input)).byAgent).toEqual(report.byAgent)
    const bobId = asUserId('mem_catalog_bob')
    const bob = caller(bobId)
    await expect(bob.models.catalog(input)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'machine not found',
    })
    await expect(bob.models.catalog({ machineId: asMachineId('missing') })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'machine not found',
    })
    // Visibility alone admits the catalog; running agents on this machine is a separate grant.
    await store.grants.upsert({
      resourceKind: 'machine',
      resourceId: machineId,
      grantee: bobId,
      verb: 'see',
      owner,
      visibility: 'shared',
      createdAt: new Date().toISOString(),
      actorKind: 'user',
      actorId: owner,
      onBehalfOf: owner,
    })
    expect((await bob.models.catalog(input)).byAgent).toEqual(report.byAgent)
    await store.grants.remove('machine', machineId, bobId, 'see')
    await expect(bob.models.catalog(input)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'machine not found',
    })
  })
})

describe('saved machine model list wiring', () => {
  it('serves an empty saved answer without asking any machine', async () => {
    const { registry, machineId, frames } = await fixture()
    expect(await registry.services.settings.getModelCatalog(machineId)).toEqual({
      machineId,
      byAgent: {},
      fetchedAt: 0,
    })
    expect(frames.some((frame) => frame.type === 'machineQuery')).toBe(false)
  })

  it('saves a report in the batch transaction and publishes models at USE access', async () => {
    const { store, registry, machineId } = await fixture()
    expect(await reportToServer(registry, machineId, 'machineModels', report)).toBeUndefined()
    expect(await store.machineReports.parkedOfKind('machineModels', 10)).toEqual([])
    expect(registry.machineReports.counters().kinds.machineModels?.applied).toBe(1)
    const snapshot = {
      machineId,
      byAgent: report.byAgent,
      byHome: report.byHome,
      fetchedAt: report.probedAt,
      version: MODEL_CATALOG_VERSION,
    }
    expect(await store.settings.getModelCatalog(machineId)).toEqual(snapshot)
    expect(await registry.services.settings.getModelCatalog(machineId)).toEqual(snapshot)
    const owner = await firstAdminMemberId(store)
    const access = await serverRecordBuilders().build(
      { store, now: Date.now, effectExecutors: registry.live.effects.executors },
      'machineAccess',
      [machineAccessRowId(owner, machineId)],
    )
    expect(access).toHaveLength(1)
    expect(access[0]?.value).toMatchObject({ machineModels: snapshot })
    // The metadata write itself published the machine access record; no after-commit refresh
    // or live registry is responsible for sending the changed models to a client app.
    const changes = await loggedRows(store, 'machineAccess')
    expect(
      changes.some(
        (row) => JSON.parse(row.payload!).machineModels?.byAgent.codex?.[0]?.value === 'reported',
      ),
    ).toBe(true)
  })

  it('a restart reads the saved list immediately with no daemon attached', async () => {
    const { store, registry, machineId } = await fixture()
    await reportToServer(registry, machineId, 'machineModels', report)
    await registry.dispose()
    const second = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    closers.push(() => second.dispose())
    expect((await second.services.settings.getModelCatalog(machineId)).byAgent).toEqual(
      report.byAgent,
    )
    expect(second.live.machineQueries.inFlight).toBe(0)
  })

  it('every read sees a later report, and different machines keep separate snapshots', async () => {
    const { store, registry, machineId } = await fixture()
    const other = asMachineId('other-machine')
    await store.machines.upsertMachine({
      id: other,
      name: 'Other',
      hostname: 'other',
      tokenHash: 'hash',
      ownerUserId: await firstAdminMemberId(store),
    })
    await reportToServer(registry, machineId, 'machineModels', report)
    await store.transact(() =>
      registry.live.machines.applyModelsReport(other, { byAgent: { codex: [] }, probedAt: 2 }),
    )
    expect((await registry.services.settings.getModelCatalog(machineId)).byAgent).toEqual(
      report.byAgent,
    )
    expect((await registry.services.settings.getModelCatalog(other)).byAgent).toEqual({ codex: [] })
    await reportToServer(registry, machineId, 'machineModels', {
      byAgent: { grok: [] },
      probedAt: 3,
    })
    expect((await registry.services.settings.getModelCatalog(machineId)).byAgent).toEqual({
      grok: [],
    })
  })

  it('catalog reads are one statement, including a batch for many machines', async () => {
    const store = await openTestStore(':memory:')
    closers.push(() => store.close())
    const machineId = store.hostMachine!.id
    const one = await countStatements(store, () => store.settings.getModelCatalog(machineId))
    expect(one.statements).toBe(1)
    for (const size of [5, 200]) {
      const many = await countStatements(store, () =>
        store.settings.getModelCatalogs(
          Array.from({ length: size }, (_, i) => asMachineId(`machine-${i}`)),
        ),
      )
      expect(many.statements).toBe(1)
    }
  })
})
