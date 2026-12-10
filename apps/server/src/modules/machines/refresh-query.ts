/** Machine inventory and model probes use the ordinary machine-query access and routing. */
import { machineRejectionMessage } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { defineQueryKind, type MayAskInput } from '../machine-queries/kinds'
import { MachineQueryRefused } from '../machine-queries/refusal'

async function mayProbe({ member, machineId, mayUseMachine }: MayAskInput): Promise<void> {
  if (!(await mayUseMachine(member, machineId))) {
    throw new MachineQueryRefused(
      'forbidden',
      machineRejectionMessage(machineId, 'unauthorized', 'check this machine'),
    )
  }
}

defineQueryKind({
  kind: MACHINE_QUERY_KINDS.machineRefresh,
  mayAsk: async (input) => {
    await mayProbe(input)
    if (
      input.request.what.includes('quota') &&
      (await input.store.machines.custodian(input.machineId)) !== input.member
    ) {
      throw new MachineQueryRefused(
        'forbidden',
        'Only the machine custodian can refresh its plan quota.',
      )
    }
  },
})
