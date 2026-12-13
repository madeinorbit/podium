import { type MachineId, machinePathAncestors, machinePathKey } from '@podium/model'

/** A scalar index of registered roots, refreshed with the existing checkout ingest.
 * Reading one path probes its ancestors and stops as soon as two machines match. */
export class CheckoutMachines {
  private readonly roots = new Map<string, Set<MachineId>>()

  replace(roots: readonly { path: string; machineId: MachineId }[]): void {
    this.roots.clear()
    for (const root of roots) {
      const key = machinePathKey(root.path)
      const machines = this.roots.get(key) ?? new Set<MachineId>()
      machines.add(root.machineId)
      this.roots.set(key, machines)
    }
  }

  get(path: string): MachineId | undefined {
    let target: MachineId | undefined
    for (const ancestor of machinePathAncestors(path)) {
      for (const machine of this.roots.get(machinePathKey(ancestor)) ?? []) {
        if (target !== undefined && target !== machine) {
          throw new Error(
            'This checkout is registered on several machines. Choose a machine and try again.',
          )
        }
        target = machine
      }
    }
    return target
  }

  clear(): void {
    this.roots.clear()
  }
}
