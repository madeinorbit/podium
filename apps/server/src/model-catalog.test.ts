import { asMachineId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { MODEL_CATALOG_VERSION, ModelCatalog, type ModelCatalogSnapshot } from './model-catalog'

const machineId = asMachineId('machine')
const saved: ModelCatalogSnapshot = {
  machineId,
  byAgent: { codex: [{ value: 'saved', label: 'Saved' }] },
  fetchedAt: 1,
  version: MODEL_CATALOG_VERSION,
}

describe('saved machine model catalog', () => {
  it('reads the saved list immediately regardless of age', async () => {
    const load = vi.fn(async () => saved)
    const catalog = new ModelCatalog(load)
    expect(await catalog.get(machineId)).toEqual(saved)
    expect(load).toHaveBeenCalledExactlyOnceWith(machineId)
  })

  it('every read sees database changes from another server process', async () => {
    const load = vi.fn(async () => saved)
    const catalog = new ModelCatalog(load)
    await catalog.get(machineId)
    load.mockResolvedValue({ ...saved, byAgent: { codex: [] } })
    expect((await catalog.get(machineId)).byAgent).toEqual({ codex: [] })
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('a machine that never reported has an empty saved answer', async () => {
    const catalog = new ModelCatalog(async () => null)
    expect(await catalog.get(machineId)).toEqual({ machineId, byAgent: {}, fetchedAt: 0 })
  })
})
