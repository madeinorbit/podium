import type { MachineId, MachineModelCatalog } from '@podium/model'

/** Version of the saved model-list shape. */
export const MODEL_CATALOG_VERSION = 4
export type ModelCatalogSnapshot = MachineModelCatalog

/** A database read of the machine's last report; no machine is asked and no copy is held. */
export class ModelCatalog {
  constructor(
    private readonly load: (machineId: MachineId) => Promise<ModelCatalogSnapshot | null>,
  ) {}

  async get(machineId: MachineId): Promise<ModelCatalogSnapshot> {
    return (await this.load(machineId)) ?? { machineId, byAgent: {}, fetchedAt: 0 }
  }
}
