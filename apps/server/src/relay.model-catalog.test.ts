import { asMachineId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './relay'
import { openTestStore } from './test-support/open-test-store'

async function ready(registry: SessionRegistry, machineId: ReturnType<typeof asMachineId>) {
  await expect
    .poll(async () => (await registry.modules.settings.getModelCatalog(machineId)).fetchedAt)
    .toBeGreaterThan(0)
  return await registry.modules.settings.getModelCatalog(machineId)
}

describe('SessionRegistry model catalog wiring', () => {
  it('defaults to an empty catalog and never shells out when no probe is injected', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const machineId = registry.sessionStore.hostMachine!.id
    // No modelProbe → empty snapshot, and get() must not throw (default no-op probe).
    expect(await registry.modules.settings.getModelCatalog(machineId)).toEqual({
      machineId,
      byAgent: {},
      fetchedAt: 0,
    })
    await registry.dispose()
  })

  it('serves the injected probe result through getModelCatalog', async () => {
    const modelProbe = vi.fn(async () => ({
      grok: [{ value: 'grok-build', label: 'grok-build' }],
      cursor: [{ value: 'composer-2.5', label: 'Composer 2.5' }],
    }))
    const registry = await SessionRegistry.create(undefined, undefined, {
      instanceId: 'default',
      modelProbe,
    })
    const machineId = registry.sessionStore.hostMachine!.id
    const snapshot = await ready(registry, machineId)
    expect(snapshot.machineId).toBe(machineId)
    expect(snapshot.byAgent.grok?.[0]?.value).toBe('grok-build')
    expect(
      (await registry.modules.settings.getModelCatalog(machineId)).byAgent.cursor?.[0]?.value,
    ).toBe('composer-2.5')
    expect(modelProbe).toHaveBeenCalledWith(machineId)
    expect(modelProbe).toHaveBeenCalledTimes(1)
    await registry.dispose()
  })

  it('persists the catalog so a restart serves it instantly without re-probing', async () => {
    const store = await openTestStore(':memory:')
    const machineId = store.hostMachine!.id
    const probe = vi.fn(async () => ({ grok: [{ value: 'grok-build', label: 'grok-build' }] }))

    // First "boot": probe once, which persists to the shared store under this machine.
    const first = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      modelProbe: probe,
    })
    await ready(first, machineId)
    await first.dispose()

    // Second boot hydrates persistence in the background without another probe.
    const probe2 = vi.fn(async () => ({}))
    const second = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      modelProbe: probe2,
    })
    await expect
      .poll(
        async () =>
          (await second.modules.settings.getModelCatalog(machineId)).byAgent.grok?.[0]?.value,
      )
      .toBe('grok-build')
    expect(probe2).not.toHaveBeenCalled()
    await second.dispose()
  })

  /**
   * THE multi-machine property through the settings seam + durable store.
   * Two machines refresh different catalogs; neither get() may return the
   * other's models, and a restart must still keep them separate in meta.
   */
  it('two machines keep distinct catalogs through settings+store — neither sees the other', async () => {
    const store = await openTestStore(':memory:')
    const host = store.hostMachine!.id
    const other = 'other-machine'
    const probe = vi.fn(async (machineId: string) =>
      machineId === host
        ? { grok: [{ value: 'host-model', label: 'host-model' }] }
        : { grok: [{ value: 'other-model', label: 'other-model' }] },
    )
    const registry = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      modelProbe: probe,
    })
    await ready(registry, host)
    await ready(registry, asMachineId(other))
    const hostSnap = await registry.modules.settings.getModelCatalog(host)
    const otherSnap = await registry.modules.settings.getModelCatalog(asMachineId(other))
    expect(hostSnap.machineId, `host snapshot.machineId=${hostSnap.machineId}`).toBe(host)
    expect(otherSnap.machineId, `other snapshot.machineId=${otherSnap.machineId}`).toBe(other)
    expect(
      hostSnap.byAgent.grok?.map((m) => m.value),
      `host models=${JSON.stringify(hostSnap.byAgent.grok)}`,
    ).toEqual(['host-model'])
    expect(
      otherSnap.byAgent.grok?.map((m) => m.value),
      `other models=${JSON.stringify(otherSnap.byAgent.grok)}`,
    ).toEqual(['other-model'])
    expect(hostSnap.byAgent.grok?.some((m) => m.value === 'other-model')).toBe(false)
    expect(otherSnap.byAgent.grok?.some((m) => m.value === 'host-model')).toBe(false)
    // Durable store rows are keyed separately — a global meta key would collapse them.
    expect((await store.settings.getModelCatalog(host))?.byAgent.grok?.[0]?.value).toBe(
      'host-model',
    )
    expect(
      (await store.settings.getModelCatalog(asMachineId(other)))?.byAgent.grok?.[0]?.value,
    ).toBe('other-model')
    await registry.dispose()

    // Restart: each machine still reads its own persisted catalog, not the other's.
    const probe2 = vi.fn(async () => ({}))
    const second = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      modelProbe: probe2,
    })
    await expect
      .poll(
        async () => (await second.modules.settings.getModelCatalog(host)).byAgent.grok?.[0]?.value,
      )
      .toBe('host-model')
    await expect
      .poll(
        async () =>
          (await second.modules.settings.getModelCatalog(asMachineId(other))).byAgent.grok?.[0]
            ?.value,
      )
      .toBe('other-model')
    expect(probe2).not.toHaveBeenCalled()
    await second.dispose()
  })
})
