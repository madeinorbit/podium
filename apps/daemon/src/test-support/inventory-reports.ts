/**
 * THE TWO INVENTORY VALUES A PROBE SETS (POD-8005), recorded for a test that looks at what a probe
 * found. Every `set` is kept, as the probe made it; the store's "an equal value stores nothing" is
 * tested against the real store.
 */
import type { Inventory } from '@podium/model'
import type { HarnessDescriptorWire } from '@podium/protocol'
import type { InventoryReports } from '../control/inventory'

export interface RecordedInventoryReports {
  readonly reports: InventoryReports
  /** Every inventory a probe set, oldest first. */
  readonly inventories: Inventory[]
  /** Every descriptor list a probe set, oldest first. */
  readonly descriptors: HarnessDescriptorWire[][]
  /** How many probes set their values. */
  probes(): number
}

export function recordInventoryReports(): RecordedInventoryReports {
  const inventories: Inventory[] = []
  const descriptors: HarnessDescriptorWire[][] = []
  let probes = 0
  return {
    inventories,
    descriptors,
    probes: () => probes,
    reports: {
      inventory: {
        set: (body) => {
          inventories.push(body)
          return inventories.length
        },
      },
      descriptors: {
        set: (body) => {
          descriptors.push(body.descriptors)
          return descriptors.length
        },
      },
      probed: () => {
        probes += 1
      },
    },
  }
}
