import { HOST_REPOS, machineRejectionMessage } from '@podium/model'
import { MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import { memoryBreakdownRoots } from '../hosts/memory-roots'
import { defineQueryKind, type MayAskInput } from '../machine-queries/kinds'
import { MachineQueryRefused } from '../machine-queries/refusal'

async function mayUse(input: MayAskInput): Promise<void> {
  if (!(await input.mayUseMachine(input.member, input.machineId)))
    throw new MachineQueryRefused('forbidden', 'You cannot use this machine.')
}

async function mayReadGitHub(input: MayAskInput): Promise<void> {
  await mayUse(input)
  const rejection = await input.machines.capabilityRejection(input.machineId, HOST_REPOS)
  if (rejection === undefined || rejection === 'offline' || rejection === 'reconnecting') return
  throw new MachineQueryRefused(
    'forbidden',
    machineRejectionMessage(
      await input.machines.machineName(input.machineId),
      rejection,
      'read GitHub repositories',
    ),
  )
}

defineQueryKind({
  kind: K.cloudSleepCheck,
  mayAsk: async ({ mayManageMachine, member, machineId, store }) => {
    if (
      !(await mayManageMachine?.(member, machineId)) ||
      !(await store.cloudMachines.get(machineId))
    )
      throw new MachineQueryRefused('forbidden', 'You cannot manage this sandbox.')
  },
})
// Asked by the server for `cloud.deletePreview`, which checked who asks.
defineQueryKind({ kind: K.cloudUnsavedWork })
defineQueryKind({ kind: K.githubStatus, mayAsk: mayReadGitHub })
defineQueryKind({ kind: K.githubList, mayAsk: mayReadGitHub })
defineQueryKind({
  kind: K.hostMemoryBreakdown,
  mayAsk: mayUse,
  serverFields: ['roots'],
  forMachine: async (_request, { store, machineId }) => ({
    roots: await memoryBreakdownRoots(store, machineId),
  }),
})
// Only the server's inventory asks this kind, with its own all/free checkout sets.
defineQueryKind({ kind: K.hostDiskReclaimEstimate })
defineQueryKind({
  kind: K.harnessHomeInfo,
  mayAsk: async (input) => {
    if (!(await input.mayManageMachine?.(input.member, input.machineId)))
      throw new MachineQueryRefused(
        'forbidden',
        'You cannot manage harness installs on this machine.',
      )
  },
})
defineQueryKind({ kind: K.harnessChanges, mayAsk: mayUse })
defineQueryKind({ kind: K.transcriptPaths })
