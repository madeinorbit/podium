/**
 * FOLDER BROWSING, a machine query (`dir.browse`, POD-8022; POD-814 for the picker).
 *
 * The access check, in order:
 *
 * 1. The member holds `use` of the machine now (ADR 3 D8, the check machine commands make at the
 *    hand-over). A member may not list folders on a machine they may not use. The old
 *    The old folder-browse query never checked this; asked first, so a refusal says nothing about the machine.
 * 2. The machine can host repositories (POD-2700), so the server-only coordinator is refused with
 *    words that name the machine and the reason, instead of a browse that waits on a daemon that
 *    is not there.
 *
 * Whether the machine is connected is the mechanism's to say: a presence rejection here is left to
 * the route, which answers `machine-offline` itself, or passes the query to the link holder.
 */
import { HOST_REPOS, machineRejectionMessage } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { defineQueryKind } from '../machine-queries/kinds'
import { MachineQueryRefused } from '../machine-queries/refusal'

defineQueryKind({
  kind: MACHINE_QUERY_KINDS.dirBrowse,
  mayAsk: async ({ member, machineId, machines, mayUseMachine }) => {
    if (!(await mayUseMachine(member, machineId))) {
      // Named by the id the member sent, never by its record: a machine they may not see and
      // one never paired get the same words (`checkMachineVerb`), so this is no existence oracle.
      throw new MachineQueryRefused(
        'forbidden',
        machineRejectionMessage(machineId, 'unauthorized', 'browse directories'),
      )
    }
    const rejection = await machines.capabilityRejection(machineId, HOST_REPOS)
    if (rejection === undefined || rejection === 'offline' || rejection === 'reconnecting') return
    const name = await machines.machineName(machineId)
    throw new MachineQueryRefused(
      'forbidden',
      machineRejectionMessage(name, rejection, 'browse directories'),
    )
  },
})
