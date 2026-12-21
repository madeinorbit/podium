/**
 * THE FLEET'S MACHINES, FROM ROWS ONLY (POD-8162): what a request reads of a machine in any
 * process. No daemon link, no supervisor plane, no update coordinator is held here.
 *
 * - CONNECTED: the machine's `machine_links` row (POD-8030). A row names the process that holds
 *   the daemon link; nothing renews it, so a list first asks each other holder once
 *   ({@link MachineRows.confirmLinks}, `LinkProbe.probeHolders`): a killed holder's rows go.
 * - THE PLANES (daemon, supervisor, server): the availability the link holder saved on the
 *   machine row at each attach and detach (`machines.availability`).
 * - THE UPDATE TARGET: the targets saved for the fleet (`machines.recordContext`).
 *
 * Not here, because only the machine process holds them: the presence grace after a link
 * drops, the readiness a daemon reported over its link, and the coordinator's reason why a
 * channel has no target. A client app reads the first two from the `machine.condition` live
 * topic; the third is the update coordinator's (POD-8131).
 */
import type { MachineId } from '@podium/model'
import type { MachineRecord } from '../../store'
import type { LinkProbe } from '../machine-queries/link-probe'
import {
  type ChannelTarget,
  type MachinePresence,
  type MachineReadDeps,
  MachineReads,
} from './machine-reads'

export interface MachineRowsDeps extends MachineReadDeps {
  /** Asks the other link holders whether they are still there, before a list. */
  readonly linkProbe?: Pick<LinkProbe, 'probeHolders'>
}

export class MachineRows extends MachineReads {
  constructor(protected override readonly deps: MachineRowsDeps) {
    super(deps)
  }

  /** The grant edges on one machine, from the table. */
  async grantsForMachine(machineId: MachineId) {
    return await this.deps.store.grants.loadForResource('machine', machineId)
  }

  /** The grant edges on many machines, in one read. */
  async grantsForMachines(machineIds: readonly MachineId[]) {
    return await this.deps.store.grants.listForResources('machine', machineIds)
  }

  /** The custodian of an enrolled machine; undefined for one that is not. */
  async effectiveOwner(machineId: MachineId) {
    return (await this.deps.store.machines.getMachine(machineId))
      ? await this.deps.store.machines.custodian(machineId)
      : undefined
  }

  /**
   * Before a machine list: ask each other link holder once, so the rows of a killed holder are
   * gone (at most two seconds, in parallel; see `LinkProbe.probeHolders`).
   */
  async confirmLinks(): Promise<void> {
    await this.deps.linkProbe?.probeHolders()
  }

  protected override async presenceNow(): Promise<MachinePresence> {
    const linked = await this.connectedIds()
    const linkedSet = new Set(linked)
    // The supervisor plane the link holder saw, saved on the row. A supervisor-only machine
    // (mode server) has no daemon link row, and is still online through its supervisor.
    const supervisor = (machine: MachineRecord) => machine.availability?.supervisor === true
    return {
      daemon: (machineId) => linkedSet.has(machineId),
      linkedIds: () => [...linked],
      online: (machine) => linkedSet.has(machine.id) || supervisor(machine),
      supervisor,
      availability: (machine) => ({
        epoch: machine.availability?.epoch ?? '',
        server: machine.id === this.deps.hostMachine?.id,
        daemon: linkedSet.has(machine.id),
        supervisor: supervisor(machine),
      }),
      readiness: () => undefined,
    }
  }

  protected override async channelTargets(): Promise<ChannelTarget> {
    const { targets } = await this.deps.store.machines.recordContext.read()
    return (channel) => {
      const target = targets.get(channel)
      return target ? { version: target.version } : {}
    }
  }
}
