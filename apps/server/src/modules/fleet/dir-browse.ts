/**
 * FOLDER BROWSING, a machine query (`dir.browse`, POD-8022; POD-814 for the picker).
 *
 * The access check is the one the old `repos.browse` made (POD-2700): the machine must be able
 * to host repositories, so the server-only coordinator is refused with words that name the
 * machine and the reason, instead of a browse that waits on a daemon that is not there. Whether
 * the machine is connected is the mechanism's to say: a presence rejection here is left to the
 * route, which answers `machine-offline` (or `not-linked-here`) itself.
 */
import { HOST_REPOS, machineRejectionMessage } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { defineQueryKind } from '../machine-queries/kinds'
import { MachineQueryRefused } from '../machine-queries/refusal'

defineQueryKind({
  kind: MACHINE_QUERY_KINDS.dirBrowse,
  mayAsk: async ({ machineId, machines }) => {
    const rejection = await machines.capabilityRejection(machineId, HOST_REPOS)
    if (rejection === undefined || rejection === 'offline' || rejection === 'reconnecting') return
    const name = await machines.machineName(machineId)
    throw new MachineQueryRefused(
      'forbidden',
      machineRejectionMessage(name, rejection, 'browse directories'),
    )
  },
})
