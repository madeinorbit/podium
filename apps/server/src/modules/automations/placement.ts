import {
  type AgentKind,
  agentExecutionRejection,
  harnessRejection,
  isMachinePathWithinRoot,
  structuralRejection,
} from '@podium/model'
import type { CommandPrincipal } from '../../command-principal'
import { machineUseDecision, ownershipSnapshotFromMachines } from '../../machine-access'
import type { SessionStore } from '../../store'
import { storedMachineRows } from '../machine-queries/stored-access'
import { MachineHomeUnavailableError, type MachineReads } from '../machines/machine-reads'

/**
 * A scheduled start can wait for its machine. Keep repository affinity even when another
 * machine is connected. Only fall back to the fleet default for a path no machine reports.
 * Among suitable machines prefer a connected one, then the first enrolled.
 */
export async function placeAutomation(
  store: SessionStore,
  machines: Pick<MachineReads, 'listMachines'>,
  principal: CommandPrincipal,
  repoPath: string | null,
  agentKind: AgentKind,
) {
  const ownership = await ownershipSnapshotFromMachines(storedMachineRows(store))
  const fleet = await machines.listMachines((id) => machineUseDecision(principal, id, ownership))
  const roots =
    repoPath === null
      ? []
      : (await store.repos.listRepos()).filter((repo) =>
          isMachinePathWithinRoot(repo.path, repoPath),
        )
  const hosts = new Set(roots.map((repo) => repo.machineId))
  const eligible = fleet.filter(
    (machine) =>
      (!hosts.size || hosts.has(machine.id)) &&
      machine.use === 'granted' &&
      !machine.supersededBy &&
      !structuralRejection(machine) &&
      agentExecutionRejection(machine) !== 'agents-disabled' &&
      !harnessRejection(machine, agentKind) &&
      (agentKind === 'shell' ||
        machine.inventory?.agents.find((agent) => agent.kind === agentKind)?.login.state !== 'out'),
  )
  const target = eligible.find((machine) => machine.availability?.daemon) ?? eligible[0]
  if (!target) throw new Error('no assigned machine the automation owner can use for this agent')
  const cwd = repoPath ?? target.inventory?.homePath
  if (!cwd) throw new MachineHomeUnavailableError(target.id, target.name, 'home-unreported')
  return { machineId: target.id, cwd }
}
